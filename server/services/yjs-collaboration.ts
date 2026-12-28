import * as Y from 'yjs';
import { Server as SocketIOServer, Socket } from 'socket.io';
import { DBStorage } from '../storage.js';
import logger from './logger.js';
import {
  keepUnsavedBody,
  savePage,
  storagePageSaveStore,
  withoutSyncedCopies,
} from './page-save.js';
import { withPageBodyGate } from './page-body-gate.js';
import { blocksForPage } from '../../shared/block-markdown.js';
import { normalizeBlockTree } from '../../shared/block-tree.js';
import { jsonEqual } from '../../shared/json-equal.js';
import { randomUUID } from 'node:crypto';
import {
  BLOCK_MAPS_KEY,
  BLOCK_ORDER_KEY,
  blockMaps,
  blockOrder,
  readBlocks,
  seedBlocks,
  visibleBlockIds,
  YJS_SCHEMA_VERSION,
} from '../../shared/yjs-blocks.js';
import { BLOCK_ID_MAX } from './comment-threads.js';
import { verifyActiveAccessToken } from '../auth-tokens.js';
import { config } from '../config.js';
import type { Block } from '../../shared/schema.js';
import {
  onPageAccessChanged,
  onPageGrantsChanged,
  onPageRestored,
  onSessionsEnded,
  sessionEndMark,
  sessionsEndedSince,
} from './page-access-events.js';

/**
 * Collaboration robustness (Phase 3)
 *
 * Goals:
 * - Persistence policy: debounced saves + periodic snapshots while active
 * - Lifecycle management: TTL unload + max-docs-in-memory (LRU eviction)
 * - Safety guards: rate limiting + max clients/doc + strong validation
 */
type PermissionLevel = 'owner' | 'editor' | 'commenter' | 'viewer';
type SaveReason = 'debounce' | 'interval' | 'manual' | 'ttl' | 'eviction' | 'restore' | 'shutdown';

export type CollabConfig = {
  saveDebounceMs: number;
  /** The longest an edit waits for a pause in typing before it is saved. */
  saveMaxWaitMs?: number;
  /** How long after a failed or throttled save the next attempt is made. */
  saveRetryMs?: number;
  snapshotIntervalMs: number;
  docTtlMs: number;
  maxDocs: number;
  maxClientsPerDoc: number;
  rateLimitUpdatesPerSec: number;
  rateLimitAwarenessPerSec: number;
  rateLimitSavesPerMin: number;
  maxUpdateBytes: number;
  requireAuth: boolean;
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function getCollabConfig(): CollabConfig {
  const requireAuth = config.isProduction ? true : process.env.COLLAB_REQUIRE_AUTH !== '0';
  const saveDebounceMs = clampInt(process.env.COLLAB_SAVE_DEBOUNCE_MS, 3000, 500, 60000);
  const saveMaxWaitMs = clampInt(process.env.COLLAB_SAVE_MAX_WAIT_MS, 10_000, 1000, 60_000);
  const saveRetryMs = clampInt(process.env.COLLAB_SAVE_RETRY_MS, 5000, 100, 60_000);
  const snapshotIntervalMs = clampInt(
    process.env.COLLAB_SNAPSHOT_INTERVAL_MS,
    60000,
    5000,
    10 * 60 * 1000
  );
  const docTtlMs = clampInt(process.env.COLLAB_DOC_TTL_MS, 5 * 60 * 1000, 10_000, 60 * 60 * 1000);
  const maxDocs = clampInt(process.env.COLLAB_MAX_DOCS, 50, 1, 500);
  const maxClientsPerDoc = clampInt(process.env.COLLAB_MAX_CLIENTS_PER_DOC, 20, 1, 200);
  const rateLimitUpdatesPerSec = clampInt(
    process.env.COLLAB_RATE_LIMIT_UPDATES_PER_SEC,
    200,
    10,
    5000
  );
  const rateLimitAwarenessPerSec = clampInt(
    process.env.COLLAB_RATE_LIMIT_AWARENESS_PER_SEC,
    100,
    10,
    2000
  );
  const rateLimitSavesPerMin = clampInt(process.env.COLLAB_RATE_LIMIT_SAVES_PER_MIN, 30, 1, 60);
  const maxUpdateBytes = clampInt(
    process.env.COLLAB_MAX_PAYLOAD_BYTES,
    512 * 1024,
    16 * 1024,
    5 * 1024 * 1024
  );

  // Ensure snapshot interval isn't smaller than debounce (to avoid pathological configs)
  const safeSnapshotIntervalMs = Math.max(snapshotIntervalMs, saveDebounceMs);

  return {
    requireAuth,
    saveDebounceMs,
    saveMaxWaitMs: Math.max(saveMaxWaitMs, saveDebounceMs),
    saveRetryMs,
    snapshotIntervalMs: safeSnapshotIntervalMs,
    docTtlMs,
    maxDocs,
    maxClientsPerDoc,
    rateLimitUpdatesPerSec,
    rateLimitAwarenessPerSec,
    rateLimitSavesPerMin,
    maxUpdateBytes,
  };
}

/** Transaction origin for server-side reloads: broadcast to clients, but not a new edit to save. */
const RELOAD_ORIGIN = 'papyrus:reload-from-db';

function parseDocumentId(
  documentId: unknown
): { ok: true; pageId: number } | { ok: false; reason: string } {
  if (typeof documentId !== 'string') return { ok: false, reason: 'documentId must be a string' };
  const m = /^page-(\d+)$/.exec(documentId);
  if (!m) return { ok: false, reason: 'documentId must match page-{id}' };
  const pageId = Number(m[1]);
  if (!Number.isInteger(pageId) || pageId <= 0) return { ok: false, reason: 'invalid pageId' };
  return { ok: true, pageId };
}

function parsePositiveInt(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

type SocketIdentity = {
  userId?: number;
  userEmail?: string;
};

/**
 * Extract the accessToken from a raw Cookie header string.
 */
function extractCookieToken(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  const match = cookieHeader.match(/(?:^|;\s*)accessToken=([^;]+)/);
  return match ? match[1] : undefined;
}

/**
 * The account behind a socket's access token, when that account is active now; nothing otherwise
 * (no token, not an access token, a deactivated or unknown account, an account that cannot be read).
 */
async function getSocketIdentity(
  socket: Socket,
  cfg: CollabConfig,
  storage: DBStorage
): Promise<SocketIdentity> {
  if (!cfg.requireAuth) return {};
  const token =
    (socket.handshake.headers?.authorization as string | undefined)?.replace('Bearer ', '') ||
    extractCookieToken(socket.handshake.headers?.cookie as string | undefined);
  if (!token || typeof token !== 'string') return {};
  try {
    const decoded = (await verifyActiveAccessToken(token, storage as any)) as {
      id: number;
      email?: string;
    };
    return { userId: decoded.id, userEmail: decoded.email };
  } catch {
    return {};
  }
}

type RateWindow = { startedAt: number; count: number };

function createRateLimiter() {
  const windows = new Map<string, RateWindow>();
  return {
    allow(key: string, limitPerSec: number): boolean {
      const now = Date.now();
      const win = windows.get(key);
      if (!win || now - win.startedAt >= 1000) {
        windows.set(key, { startedAt: now, count: 1 });
        return true;
      }
      if (win.count >= limitPerSec) return false;
      win.count += 1;
      return true;
    },
  };
}

type SaveWindow = { startedAt: number; count: number };

function createSaveLimiter() {
  const windows = new Map<string, SaveWindow>();
  return {
    allow(key: string, limitPerMin: number): boolean {
      const now = Date.now();
      const win = windows.get(key);
      if (!win || now - win.startedAt >= 60_000) {
        windows.set(key, { startedAt: now, count: 1 });
        return true;
      }
      if (win.count >= limitPerMin) return false;
      win.count += 1;
      return true;
    },
  };
}

/** How a save ended: written, refused because the page is no longer editable, skipped, or failed. */
export type SaveOutcome = 'saved' | 'not-editable' | 'skipped' | 'failed';

type DocMetrics = {
  savesAttempted: number;
  savesSucceeded: number;
  savesFailed: number;
  /** Saves refused because the page was trashed (or is gone) while the document was open. */
  savesRefused: number;
  lastSaveAt?: number;
  lastSaveReason?: SaveReason;
  lastSaveDurationMs?: number;
};

type ReloadOptions = { gateHeld?: boolean; keepUnsaved?: boolean };

type DocState = {
  documentId: string;
  pageId: number;
  ydoc: Y.Doc;
  /**
   * Names this incarnation of the document. A document rebuilt from the database (after an unload,
   * an eviction, a restart, or a restore) gets a new epoch, so a client that kept an earlier one
   * knows its copy is not a replica of this document.
   */
  epoch: string;
  clients: Set<string>;
  lastAccessAt: number;
  dirty: boolean;
  /** Counts the edits, so a save knows whether one arrived after it read the document. */
  edits: number;
  /** The edits (by the same count) the page is known to hold. */
  storedEdits: number;
  /** When the oldest edit not yet saved was made. */
  dirtySince?: number;
  /** The save being written; the next one waits for it, so an older one never lands last. */
  saving?: Promise<SaveOutcome>;
  /** Set once a save found the page no longer editable: nothing more is saved until a rejoin. */
  pageNotEditable?: boolean;
  updateListener: (update: Uint8Array, origin: any) => void;
  debounceTimer?: NodeJS.Timeout;
  snapshotTimer?: NodeJS.Timeout;
  ttlTimer?: NodeJS.Timeout;
  metrics: DocMetrics;
};

/** What a document reads as, in the form a realtime save would write it. */
function savedForm(blocks: Block[]) {
  return normalizeBlockTree(withoutSyncedCopies(blocks));
}

/** How much larger than a fresh build of the same blocks a stored state may be. */
const STORED_STATE_GROWTH = 8;
const STORED_STATE_ALLOWANCE = 64 * 1024;

/** Keys of a block's map that `readBlocks` does not read back. */
const UNREAD_BLOCK_KEYS = ['order', '__proto__', 'constructor', 'prototype'];

/** A block's map as the editor writes it: all it holds is read back by every view. */
function isPlainBlock(map: unknown): boolean {
  if (!(map instanceof Y.Map)) return false;
  const content = map.get('content');
  return (
    typeof map.get('type') === 'string' &&
    content instanceof Y.Text &&
    // Text only: no embedded objects and no formatting, which no view shows
    content.toDelta().every((op: any) => typeof op.insert === 'string' && !op.attributes) &&
    map.get('properties') instanceof Y.Map &&
    UNREAD_BLOCK_KEYS.every((key) => !map.has(key))
  );
}

/**
 * Whether the document holds nothing but the block structure every view reads: the two known root
 * types, no update still waiting for something it depends on, block ids of the accepted length in
 * the order (an id whose block is gone is a normal leftover), and a map for no block but those.
 */
function holdsOnlyBlocks(ydoc: Y.Doc): boolean {
  if (ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null) return false;
  for (const key of Array.from(ydoc.share.keys())) {
    if (key !== BLOCK_ORDER_KEY && key !== BLOCK_MAPS_KEY) return false;
  }
  const order = blockOrder(ydoc);
  const maps = blockMaps(ydoc);
  // Neither root carries content of the other kind
  if (order._map.size > 0 || maps._start !== null) return false;
  const validId = (id: unknown) =>
    typeof id === 'string' && id.length > 0 && id.length <= BLOCK_ID_MAX;
  if (!order.toArray().every(validId)) return false;
  const shown = new Set(visibleBlockIds(ydoc));
  return Array.from(maps.keys()).every((id) => shown.has(id) && isPlainBlock(maps.get(id)));
}

/**
 * A document holding the stored `state`, or null when it cannot stand in for `seeded`, the
 * document just built from the page's blocks. It can only when both read as the same blocks: then
 * nothing has changed the page since the state was stored (whoever writes blocks, they differ),
 * or the change left the same blocks. A state holding anything a view does not read, or a copy of
 * a synced block's original (saves drop such copies), is not taken: it holds what the page does not.
 */
function restoreDoc(state: Buffer, seeded: Y.Doc): Y.Doc | null {
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, state);
    if (!holdsOnlyBlocks(ydoc)) {
      ydoc.destroy();
      return null;
    }
    const held = readBlocks(ydoc);
    if (
      withoutSyncedCopies(held) === held &&
      jsonEqual(savedForm(held), savedForm(readBlocks(seeded)))
    ) {
      return ydoc;
    }
  } catch {
    // Bytes that do not decode are not a document
  }
  ydoc.destroy();
  return null;
}

class PageNotFoundError extends Error {
  constructor(pageId: number) {
    super(`Page ${pageId} not found`);
  }
}

export class YjsCollaborationManager {
  private docs = new Map<string, DocState>();
  // Documents being created, so that two first joins at once share one document
  private pending = new Map<string, Promise<DocState>>();
  private socketDocuments = new Map<string, string>();
  // Counts a socket's successful joins, so a re-check that started before a rejoin is dropped
  private joinSeq = new Map<string, number>();
  private saveLimiter = createSaveLimiter();

  constructor(
    private namespace: ReturnType<SocketIOServer['of']>,
    private storage: DBStorage,
    private cfg: CollabConfig
  ) {}

  getDoc(documentId: string): DocState | undefined {
    return this.docs.get(documentId);
  }

  getUserCount(documentId: string): number {
    return this.docs.get(documentId)?.clients.size || 0;
  }

  holdsBody(pageId: number): boolean {
    return Array.from(this.docs.values()).some(
      (d) => d.pageId === pageId && (d.clients.size > 0 || d.dirty || d.saving !== undefined)
    );
  }

  getActiveDocuments(): string[] {
    return Array.from(this.docs.keys());
  }

  private async createDoc(documentId: string, pageId: number): Promise<DocState> {
    if (this.docs.size >= this.cfg.maxDocs) await this.makeRoomFor(documentId);

    // Load persisted state before attaching update listeners.
    const page = await this.storage.getWikiPage(pageId);
    if (!page) throw new PageNotFoundError(pageId);
    // Pages saved without blocks (API-, template- or import-created) open as the blocks their
    // Markdown content describes, seeded once per document so collaborators share the same blocks
    // instead of an empty array.
    const initialBlocks = blocksForPage(page);
    const seeded = new Y.Doc();
    if (initialBlocks.length > 0) {
      seedBlocks(seeded, initialBlocks);
      logger.info('Loaded Yjs document state from database', {
        documentId,
        pageId,
        blockCount: initialBlocks.length,
      });
    }

    // The stored state of this page's document keeps its identity (content and epoch) while it
    // still reads as the page does; otherwise the document starts over from the blocks.
    const { ydoc, epoch, restored } = await this.loadStoredDoc(pageId, seeded);
    // Stored from the start, so that a client that never edits also keeps its copy across a restart
    if (!restored) await this.storeState(pageId, Y.encodeStateAsUpdate(ydoc), epoch);

    const state: DocState = {
      documentId,
      pageId,
      ydoc,
      epoch,
      clients: new Set(),
      lastAccessAt: Date.now(),
      dirty: false,
      edits: 0,
      storedEdits: 0,
      updateListener: (update: Uint8Array, origin: any) => {
        // Broadcast to all other clients in the room
        const originSocketId = typeof origin === 'string' ? origin : undefined;
        if (originSocketId) {
          this.namespace
            .to(documentId)
            // Socket.IO v4 supports except(); types may not include it everywhere, so cast.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .except(originSocketId as any)
            .emit('yjs:update', { update: Buffer.from(update).toString('base64') });
        } else {
          this.namespace.to(documentId).emit('yjs:update', {
            update: Buffer.from(update).toString('base64'),
          });
        }

        // Persistence: debounced save + periodic snapshots while active. A reload from the
        // database is already persisted, so it is broadcast but not saved again.
        if (origin === RELOAD_ORIGIN) return;
        this.markDirty(documentId);
      },
      metrics: {
        savesAttempted: 0,
        savesSucceeded: 0,
        savesFailed: 0,
        savesRefused: 0,
      },
    };

    ydoc.on('update', state.updateListener);
    this.docs.set(documentId, state);
    logger.info('Created new Yjs document', { documentId, pageId });
    return state;
  }

  private async loadStoredDoc(
    pageId: number,
    seeded: Y.Doc
  ): Promise<{ ydoc: Y.Doc; epoch: string; restored: boolean }> {
    try {
      const row = await this.storage.getPageYjsState(pageId);
      if (row) {
        // A state close to the realtime limit, or far larger than a fresh build of the same
        // blocks, has grown over its lifetimes: it is replaced by a compact one while joins
        // still fit.
        const bound = Math.min(
          this.cfg.maxUpdateBytes / 2,
          STORED_STATE_GROWTH * Y.encodeStateAsUpdate(seeded).byteLength + STORED_STATE_ALLOWANCE
        );
        const stored = row.state.byteLength <= bound ? restoreDoc(row.state, seeded) : null;
        if (stored) {
          seeded.destroy();
          return { ydoc: stored, epoch: row.epoch, restored: true };
        }
        await this.storage.deletePageYjsState(pageId);
      }
    } catch (error) {
      logger.warn('Could not read the stored Yjs state; starting from the page blocks', {
        pageId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
    return { ydoc: seeded, epoch: randomUUID(), restored: false };
  }

  /**
   * Stores a document's state and epoch for the next time it is created. Never fails the caller.
   * A state over the realtime limit is not kept, and a row that could not be replaced is removed.
   */
  private async storeState(pageId: number, state: Uint8Array, epoch: string): Promise<void> {
    try {
      if (state.byteLength > this.cfg.maxUpdateBytes) {
        await this.storage.deletePageYjsState(pageId);
      } else {
        await this.storage.savePageYjsState(pageId, Buffer.from(state), epoch);
      }
    } catch (error) {
      logger.warn('Failed to store the Yjs state', {
        pageId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      await this.dropState(pageId);
    }
  }

  private async dropState(pageId: number): Promise<void> {
    try {
      await this.storage.deletePageYjsState(pageId);
    } catch (error) {
      // A row left behind is still only used while it reads as the page does
      logger.warn('Failed to remove the stored Yjs state', {
        pageId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  private async makeRoomFor(incomingDocId: string): Promise<void> {
    // Prefer evicting docs with no active clients (LRU), those with nothing left to save first:
    // one that cannot be saved stays (see unloadDoc).
    const candidates = Array.from(this.docs.values())
      .filter((d) => d.clients.size === 0)
      .sort((a, b) => Number(a.dirty) - Number(b.dirty) || a.lastAccessAt - b.lastAccessAt);
    for (const victim of candidates) {
      await this.unloadDoc(victim.documentId, 'eviction');
      if (this.docs.size < this.cfg.maxDocs) return;
    }
    throw new Error(
      `Collaboration capacity exceeded (COLLAB_MAX_DOCS=${this.cfg.maxDocs}); cannot open ${incomingDocId}`
    );
  }

  async getOrCreate(documentId: string, pageId: number): Promise<DocState> {
    const existing = this.docs.get(documentId);
    if (existing) {
      existing.lastAccessAt = Date.now();
      return existing;
    }
    let creating = this.pending.get(documentId);
    if (!creating) {
      creating = this.createDoc(documentId, pageId).finally(() => this.pending.delete(documentId));
      this.pending.set(documentId, creating);
    }
    return await creating;
  }

  /** What a socket may do is tied to the document it joined: leaving one leaves no right behind. */
  private clearSocketRights(socket: Socket): void {
    socket.data.documentId = undefined;
    socket.data.pageId = undefined;
    socket.data.userPermission = null;
    socket.data.canEdit = false;
  }

  /** Whether the socket is a member of this document (its room and its client set). */
  isJoined(socket: Socket, documentId: string): boolean {
    return (
      this.socketDocuments.get(socket.id) === documentId && socket.data.documentId === documentId
    );
  }

  /** Whether the socket joined `documentId` and was decided to be allowed to edit it. */
  canEditIn(socket: Socket, documentId: string): boolean {
    return this.isJoined(socket, documentId) && socket.data.canEdit === true;
  }

  private detachSocketFromDocument(socket: Socket, documentId: string): void {
    const doc = this.docs.get(documentId);
    socket.leave(documentId);
    this.socketDocuments.delete(socket.id);
    // A socket that is in no document holds no right to edit one
    if (socket.data.documentId === documentId) this.clearSocketRights(socket);
    if (!doc) return;

    doc.clients.delete(socket.id);
    doc.lastAccessAt = Date.now();
    if (doc.clients.size === 0) {
      this.stopSnapshotTimer(doc);
      this.scheduleTtlUnload(doc);
      // The last person has left: nothing more is coming that a save should wait for
      if (doc.dirty) void this.saveDoc(documentId, 'debounce');
    }
  }

  /**
   * Puts the socket into the document. Nothing about the socket changes until this has succeeded:
   * a join that throws (page not found, room full, capacity) leaves the socket in the document it
   * was in, with the rights it had there. `rights` are the edit decision made for exactly this
   * page; they are stored together with the document they belong to. (Without `rights`, what the
   * socket's data already holds is used, as unit tests that prepare a socket do.)
   */
  async joinDocument(
    socket: Socket,
    documentId: string,
    pageId: number,
    rights?: { canEdit: boolean; permission: PermissionLevel | null }
  ): Promise<{ canEdit: boolean; permission: PermissionLevel | null }> {
    const doc = await this.getOrCreate(documentId, pageId);
    doc.lastAccessAt = Date.now();
    // A new join checks the page again: the next save finds out whether it can be written
    doc.pageNotEditable = false;

    if (!doc.clients.has(socket.id) && doc.clients.size >= this.cfg.maxClientsPerDoc) {
      throw new Error(
        `Room is full (COLLAB_MAX_CLIENTS_PER_DOC=${this.cfg.maxClientsPerDoc}) for ${documentId}`
      );
    }

    const previousDocumentId = this.socketDocuments.get(socket.id);
    if (previousDocumentId && previousDocumentId !== documentId) {
      this.detachSocketFromDocument(socket, previousDocumentId);
    }

    if (doc.ttlTimer) {
      clearTimeout(doc.ttlTimer);
      doc.ttlTimer = undefined;
    }

    doc.clients.add(socket.id);
    this.socketDocuments.set(socket.id, documentId);
    socket.join(documentId);
    this.ensureSnapshotTimer(doc);

    const permission = rights
      ? rights.permission
      : ((socket.data.userPermission as PermissionLevel | null) ?? null);
    const canEdit = rights ? rights.canEdit : !!socket.data.canEdit;
    socket.data.documentId = documentId;
    socket.data.pageId = pageId;
    socket.data.userPermission = permission;
    socket.data.canEdit = canEdit;
    this.joinSeq.set(socket.id, (this.joinSeq.get(socket.id) ?? 0) + 1);

    logger.info('User joined Yjs document', {
      documentId,
      pageId,
      socketId: socket.id,
      totalUsers: doc.clients.size,
      userId: socket.data.userId,
      permission,
      canEdit,
    });

    return { canEdit, permission };
  }

  /**
   * Re-checks the page access of every socket of a user, as a fresh yjs:join would. A socket that
   * lost read access leaves its document, so it stops sending and receiving updates, and gets
   * ACCESS_REVOKED; otherwise its edit right is recomputed.
   */
  async revalidateUserAccess(userId: number): Promise<void> {
    for (const socket of this.namespace.sockets.values()) {
      const documentId = this.socketDocuments.get(socket.id);
      if (Number(socket.data.userId) !== userId || !documentId) continue;
      await this.revalidateSocket(socket, documentId, userId);
    }
  }

  /**
   * The same check for every socket on one page, whoever it belongs to (a page's public access
   * changed, which names no account). A socket without an account is checked as signed out.
   */
  async revalidatePageAccess(pageId: number): Promise<void> {
    for (const socket of this.namespace.sockets.values()) {
      const documentId = this.socketDocuments.get(socket.id);
      if (!documentId) continue;
      const parsed = parseDocumentId(documentId);
      if (!parsed.ok || parsed.pageId !== pageId) continue;
      const userId = Number(socket.data.userId);
      await this.revalidateSocket(
        socket,
        documentId,
        Number.isInteger(userId) && userId > 0 ? userId : undefined
      );
    }
  }

  private async revalidateSocket(
    socket: Socket,
    documentId: string,
    userId: number | undefined
  ): Promise<void> {
    const parsed = parseDocumentId(documentId);
    if (!parsed.ok) return;
    const seq = this.joinSeq.get(socket.id);
    const stillJoined = () =>
      this.socketDocuments.get(socket.id) === documentId && this.joinSeq.get(socket.id) === seq;

    const canRead = await this.storage.checkPagePermission(userId, parsed.pageId, 'viewer');
    if (!stillJoined()) return;
    if (!canRead) {
      this.detachSocketFromDocument(socket, documentId);
      this.clearSocketRights(socket);
      socket.emit('yjs:error', {
        message: 'Your access to this page has been revoked.',
        code: 'ACCESS_REVOKED',
      });
      return;
    }

    const canEdit = await this.storage.canEditPage(userId, parsed.pageId);
    if (!stillJoined()) return;
    const changed = socket.data.canEdit !== canEdit;
    socket.data.userPermission = canEdit ? 'editor' : 'viewer';
    socket.data.canEdit = canEdit;
    if (changed) socket.emit('yjs:rights', { canEdit });
  }

  /**
   * Closes the connections of an account whose sessions ended. The client connects again, which
   * verifies the session it then has.
   */
  closeUserConnections(userId: number): void {
    for (const socket of Array.from(this.namespace.sockets.values())) {
      if (Number(socket.data.userId) === userId) socket.conn.close();
    }
  }

  /** Drops what is kept per socket once it has disconnected. */
  forgetSocket(socket: Socket): void {
    this.joinSeq.delete(socket.id);
  }

  leaveDocument(socket: Socket): void {
    const documentId =
      this.socketDocuments.get(socket.id) ?? (socket.data.documentId as string | undefined);
    if (!documentId) return;

    this.detachSocketFromDocument(socket, documentId);
    logger.info('User left Yjs document', {
      documentId,
      socketId: socket.id,
      remainingUsers: this.docs.get(documentId)?.clients.size ?? 0,
    });
  }

  private scheduleDebouncedSave(doc: DocState): void {
    // After a pause in typing, or once the oldest unsaved edit has waited long enough
    const waited = Date.now() - (doc.dirtySince ?? Date.now());
    const longest = Math.max(0, (this.cfg.saveMaxWaitMs ?? Infinity) - waited);
    this.scheduleSave(doc, Math.min(this.cfg.saveDebounceMs, longest));
  }

  private scheduleSave(doc: DocState, delayMs: number): void {
    if (doc.debounceTimer) clearTimeout(doc.debounceTimer);
    doc.debounceTimer = setTimeout(() => {
      doc.debounceTimer = undefined;
      void this.saveDoc(doc.documentId, 'debounce');
    }, delayMs);
  }

  /** A save that was not made is owed: browsers do not send the page's body any other way. */
  private retrySave(doc: DocState): void {
    if (!doc.dirty || doc.pageNotEditable || this.docs.get(doc.documentId) !== doc) return;
    if (!doc.debounceTimer) this.scheduleSave(doc, this.cfg.saveRetryMs ?? 5000);
  }

  /** Tells the document's clients up to which edit the page is stored. */
  private announceStored(doc: DocState): void {
    this.namespace.to(doc.documentId).emit('yjs:stored', { stored: doc.storedEdits });
  }

  private ensureSnapshotTimer(doc: DocState): void {
    if (doc.snapshotTimer) return;
    doc.snapshotTimer = setInterval(() => {
      // While active, snapshot periodically but only if dirty.
      if (doc.clients.size === 0) return;
      if (!doc.dirty) return;
      void this.saveDoc(doc.documentId, 'interval');
    }, this.cfg.snapshotIntervalMs);
  }

  private stopSnapshotTimer(doc: DocState): void {
    if (!doc.snapshotTimer) return;
    clearInterval(doc.snapshotTimer);
    doc.snapshotTimer = undefined;
  }

  private scheduleTtlUnload(doc: DocState): void {
    if (doc.ttlTimer) clearTimeout(doc.ttlTimer);
    doc.ttlTimer = setTimeout(() => {
      doc.ttlTimer = undefined;
      void this.unloadDoc(doc.documentId, 'ttl');
    }, this.cfg.docTtlMs);
  }

  markDirty(documentId: string): void {
    const doc = this.docs.get(documentId);
    if (!doc || doc.pageNotEditable) return;
    if (!doc.dirty) doc.dirtySince = Date.now();
    doc.dirty = true;
    doc.edits += 1;
    doc.lastAccessAt = Date.now();
    this.scheduleDebouncedSave(doc);
  }

  /**
   * Replace the blocks of every loaded document for `pageId` with what the database now holds
   * (after a restore), so connected editors see the restored page and a later save cannot write
   * the pre-restore blocks back. Waits for a save that is being written, unless the caller holds
   * the page's body gate already. With `keepUnsaved`, what a document had not stored is kept as a
   * version.
   */
  reloadFromDatabase(pageId: number, options: ReloadOptions = {}): Promise<number> {
    if (options.gateHeld) return this.reload(pageId, options.keepUnsaved);
    return withPageBodyGate(pageId, () => this.reload(pageId, options.keepUnsaved));
  }

  private async reload(pageId: number, keepUnsaved?: boolean): Promise<number> {
    // A document being created may have read the page as it was: wait for it, then reload it too
    await this.pending.get(`page-${pageId}`)?.catch(() => undefined);
    const docs = Array.from(this.docs.values()).filter((d) => d.pageId === pageId);
    if (docs.length === 0) {
      // Nothing to reload: the next document of this page starts over, so that no client's copy
      // from before the restore (with edits refused while the page was trashed) merges into it
      await this.dropState(pageId);
      return 0;
    }
    const page = await this.storage.getWikiPage(pageId);
    if (!page) return 0;
    const blocks = blocksForPage(page);
    for (const doc of docs) {
      // A browser whose edits are not stored keeps them for its person before they are replaced
      this.namespace.to(doc.documentId).emit('yjs:replacing');
      // Read with nothing awaited before the replacement, so no edit falls between the two
      const unsaved = keepUnsaved && doc.dirty ? readBlocks(doc.ydoc) : null;
      seedBlocks(doc.ydoc, blocks, RELOAD_ORIGIN);
      doc.dirty = false;
      doc.storedEdits = doc.edits;
      // Edits a disconnected client made to the blocks that were just replaced cannot merge into
      // the restored page: a new epoch makes such a client start over and tell its person.
      doc.epoch = randomUUID();
      this.namespace.to(doc.documentId).emit('yjs:epoch', { epoch: doc.epoch });
      this.announceStored(doc);
      doc.pageNotEditable = false;
      if (unsaved) await keepUnsavedBody(storagePageSaveStore(this.storage), page, unsaved);
      // Stored at once, so that a restart right after keeps the new identity
      await this.storeState(pageId, Y.encodeStateAsUpdate(doc.ydoc), doc.epoch);
      // Every connected client's edit right is decided again from the page as it now is (a client
      // that lost it while the page was in the trash gets it back if it still has the right), and
      // periodic snapshots run again while anyone is connected.
      for (const socketId of Array.from(doc.clients)) {
        const socket = this.namespace.sockets.get(socketId);
        const userId = Number(socket?.data.userId);
        if (socket) {
          await this.revalidateSocket(
            socket,
            doc.documentId,
            Number.isInteger(userId) && userId > 0 ? userId : undefined
          );
        }
      }
      if (doc.clients.size > 0) this.ensureSnapshotTimer(doc);
    }
    logger.info('Reloaded Yjs documents from database', { pageId, documents: docs.length });
    return docs.length;
  }

  /**
   * A save found the page trashed (or gone): nothing was written. The document stops saving, its
   * clients lose their edit right, and each of them is told once that the page is no longer editable.
   */
  private refuseSave(doc: DocState, reason: SaveReason): void {
    doc.metrics.savesRefused += 1;
    doc.pageNotEditable = true;
    doc.dirty = false;
    if (doc.debounceTimer) {
      clearTimeout(doc.debounceTimer);
      doc.debounceTimer = undefined;
    }
    this.stopSnapshotTimer(doc);
    for (const socketId of doc.clients) {
      const socket = this.namespace.sockets.get(socketId);
      if (socket) socket.data.canEdit = false;
    }
    logger.warn('Refused Yjs save: the page is no longer editable', {
      documentId: doc.documentId,
      pageId: doc.pageId,
      reason,
    });
    this.namespace.to(doc.documentId).emit('yjs:error', {
      message: 'This page is no longer editable.',
      code: 'PAGE_NOT_EDITABLE',
    });
  }

  async saveDoc(documentId: string, reason: SaveReason): Promise<SaveOutcome> {
    const doc = this.docs.get(documentId);
    if (!doc) return 'skipped';
    // The gate is taken before the blocks are read (see page-body-gate.ts)
    const write = () => withPageBodyGate(doc.pageId, () => this.writeDoc(doc, reason));
    const run = doc.saving ? doc.saving.then(write) : write();
    doc.saving = run;
    try {
      return await run;
    } finally {
      if (doc.saving === run) doc.saving = undefined;
    }
  }

  private async writeDoc(doc: DocState, reason: SaveReason): Promise<SaveOutcome> {
    const { documentId } = doc;
    if (this.docs.get(documentId) !== doc) return 'skipped';
    if (doc.pageNotEditable) return 'not-editable';
    if (!doc.dirty && reason !== 'manual') return 'skipped';

    // Per-doc save limiter to avoid excessive writes even if misconfigured.
    // The last chance to save is not limited.
    if (
      reason !== 'shutdown' &&
      reason !== 'restore' &&
      !this.saveLimiter.allow(documentId, this.cfg.rateLimitSavesPerMin)
    ) {
      logger.warn('Throttled Yjs save (rate limit)', { documentId, reason });
      this.retrySave(doc);
      return 'skipped';
    }

    const startedAt = Date.now();
    doc.metrics.savesAttempted += 1;

    try {
      const blocks = readBlocks(doc.ydoc);
      // Taken with the blocks, before anything is awaited: the stored state is the one they read
      const state = Y.encodeStateAsUpdate(doc.ydoc);
      const { epoch, edits } = doc;

      // Same pipeline as REST autosave (issue #103 E1): keeps `content` (reader, FTS, AI search)
      // in step with the blocks and groups saves into one version per editing session.
      const saved = await savePage(
        storagePageSaveStore(this.storage),
        doc.pageId,
        { blocks },
        'autosave'
      );
      if (!saved) {
        this.refuseSave(doc, reason);
        return 'not-editable';
      }

      // An edit that arrived during the save is not in it: the document stays to be saved
      if (doc.edits === edits) doc.dirty = false;
      else doc.dirtySince = Date.now();
      doc.storedEdits = Math.max(doc.storedEdits, edits);
      this.announceStored(doc);
      doc.metrics.savesSucceeded += 1;
      doc.metrics.lastSaveAt = Date.now();
      doc.metrics.lastSaveReason = reason;
      doc.metrics.lastSaveDurationMs = Date.now() - startedAt;

      // A reload during the save has already stored the document as it now is
      if (doc.epoch === epoch) await this.storeState(doc.pageId, state, epoch);

      logger.info('Saved Yjs document snapshot to database', {
        documentId,
        pageId: doc.pageId,
        blockCount: blocks.length,
        reason,
        savesSucceeded: doc.metrics.savesSucceeded,
        savesFailed: doc.metrics.savesFailed,
        lastSaveDurationMs: doc.metrics.lastSaveDurationMs,
      });
      return 'saved';
    } catch (error) {
      doc.metrics.savesFailed += 1;
      logger.error('Failed to save Yjs document snapshot to database', {
        documentId,
        pageId: doc.pageId,
        reason,
        error: error instanceof Error ? error.message : 'Unknown error',
        stack: error instanceof Error ? error.stack : undefined,
      });
      this.retrySave(doc);
      return 'failed';
    }
  }

  async unloadDoc(documentId: string, reason: Exclude<SaveReason, 'manual'>): Promise<void> {
    const doc = this.docs.get(documentId);
    if (!doc) return;
    if (doc.clients.size > 0) return;

    // Best-effort final save if dirty before unloading.
    if (doc.dirty) {
      await this.saveDoc(documentId, reason);
      // Someone may have joined during the save, or it was not made: the document holds what
      // the page does not, so it stays and the save is tried again.
      if (this.docs.get(documentId) !== doc || doc.clients.size > 0) return;
      if (doc.dirty && !doc.pageNotEditable) {
        this.retrySave(doc);
        this.scheduleTtlUnload(doc);
        return;
      }
    }

    if (doc.debounceTimer) clearTimeout(doc.debounceTimer);
    if (doc.snapshotTimer) clearInterval(doc.snapshotTimer);
    if (doc.ttlTimer) clearTimeout(doc.ttlTimer);

    doc.ydoc.off('update', doc.updateListener);
    doc.clients.clear();
    doc.ydoc.destroy();
    this.docs.delete(documentId);

    logger.info('Unloaded Yjs document from memory', {
      documentId,
      pageId: doc.pageId,
      reason,
      savesSucceeded: doc.metrics.savesSucceeded,
      savesFailed: doc.metrics.savesFailed,
    });
  }

  /** Saves what the page's documents hold and the page does not. */
  async saveNow(pageId: number, reason: SaveReason): Promise<void> {
    const docs = Array.from(this.docs.values()).filter((d) => d.pageId === pageId && d.dirty);
    await Promise.all(docs.map((doc) => this.saveDoc(doc.documentId, reason)));
  }

  /** Before the process ends: takes no more edits and saves every document that has some. */
  async close(): Promise<void> {
    // The connections are closed, not the sockets: a browser told to disconnect by the server
    // does not come back by itself, one that lost its connection does. All of them, whatever
    // namespace they serve: one left open keeps the HTTP server from closing.
    const connections = (this.namespace.server?.engine as any)?.clients ?? {};
    for (const connection of Object.values<any>(connections)) connection.close();
    await Promise.all(
      Array.from(this.docs.values())
        .filter((doc) => doc.dirty || doc.saving)
        .map((doc) => this.saveDoc(doc.documentId, 'shutdown'))
    );
  }
}

// Exposed for diagnostics/testing
let yjsManager: YjsCollaborationManager | null = null;

/**
 * Whether a loaded realtime document of this page holds its body: someone is in it, or it has
 * edits the page does not (a save that is waiting, being written or to be tried again).
 */
export function hasOpenDocument(pageId: number): boolean {
  return yjsManager?.holdsBody(pageId) ?? false;
}

/**
 * Before a version is restored: what people typed last is saved first, so that the restore keeps it
 * in the page's history. Does nothing when realtime is off.
 */
export async function saveCollaborativeDocs(pageId: number): Promise<void> {
  await yjsManager?.saveNow(pageId, 'restore');
}

/** Before the process ends (see YjsCollaborationManager.close). Does nothing when realtime is off. */
export async function closeCollaborativeDocs(): Promise<void> {
  await yjsManager?.close();
}

/**
 * After a restore or a REST write of the body: push the stored blocks into any loaded
 * collaborative document.
 */
export async function reloadCollaborativeDocs(
  pageId: number,
  options?: ReloadOptions
): Promise<void> {
  if (!yjsManager) return;
  try {
    await yjsManager.reloadFromDatabase(pageId, options);
  } catch (error) {
    logger.error('Failed to reload collaborative documents', {
      pageId,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
}

/**
 * Setup Yjs collaboration with Socket.IO
 */
export function setupYjsCollaboration(io: SocketIOServer, storage: DBStorage) {
  const yjsNamespace = io.of('/yjs');
  const cfg = getCollabConfig();
  const manager = new YjsCollaborationManager(yjsNamespace, storage, cfg);
  yjsManager = manager;
  // Sessions check page access once at join; check again when a user's access shrinks
  onSessionsEnded(async (userId) => manager.closeUserConnections(userId));
  onPageAccessChanged((userId) => manager.revalidateUserAccess(userId));
  onPageGrantsChanged((pageId) => manager.revalidatePageAccess(pageId));
  // A page restored from the trash: open documents re-read it and their editors can edit again
  onPageRestored(async (pageId) => {
    await manager.reloadFromDatabase(pageId);
  });

  logger.info('Yjs collaboration server initialized', {
    saveDebounceMs: cfg.saveDebounceMs,
    snapshotIntervalMs: cfg.snapshotIntervalMs,
    docTtlMs: cfg.docTtlMs,
    maxDocs: cfg.maxDocs,
    maxClientsPerDoc: cfg.maxClientsPerDoc,
    requireAuth: cfg.requireAuth,
  });

  // The identity is settled before the connection exists, so no event can arrive ahead of it
  yjsNamespace.use(async (socket, next) => {
    socket.data.sessionMark = sessionEndMark();
    const identity = await getSocketIdentity(socket, cfg, storage);
    socket.data.userId = identity.userId;
    socket.data.userEmail = identity.userEmail;
    next();
  });

  yjsNamespace.on('connection', (socket: Socket) => {
    const identity: SocketIdentity = {
      userId: socket.data.userId,
      userEmail: socket.data.userEmail,
    };

    const rate = createRateLimiter();

    // The account's sessions may have ended while this one was being checked
    if (identity.userId && sessionsEndedSince(Number(identity.userId), socket.data.sessionMark)) {
      socket.conn.close();
      return;
    }

    if (cfg.requireAuth && !identity.userId) {
      logger.warn('Yjs connection rejected: missing/invalid token', { socketId: socket.id });
      socket.emit('yjs:error', { message: 'Authentication required', code: 'AUTH_REQUIRED' });
      socket.disconnect(true);
      return;
    }

    logger.info('Yjs client connected', {
      socketId: socket.id,
      userId: identity.userId,
      userEmail: identity.userEmail,
    });

    // Join document. Joins of one socket run one after the other, so the decisions of two joins
    // never interleave. A socket's rights change only when a join has succeeded (see
    // joinDocument); a refused or failed join leaves the socket as it was.
    let joins: Promise<void> = Promise.resolve();
    socket.on('yjs:join', (data: { documentId: string; pageId: number; userId?: number }) => {
      joins = joins.then(() => handleJoin(data));
    });
    const handleJoin = async (data: { documentId: string; pageId: number; userId?: number }) => {
      try {
        const { documentId } = data;
        const parsed = parseDocumentId(documentId);
        if (!parsed.ok) {
          socket.emit('yjs:error', { message: parsed.reason, code: 'INVALID_DOCUMENT_ID' });
          return;
        }

        const pageId = parsePositiveInt((data as any).pageId) ?? parsed.pageId;
        if (pageId !== parsed.pageId) {
          socket.emit('yjs:error', {
            message: 'pageId does not match documentId',
            code: 'PAGE_MISMATCH',
          });
          return;
        }

        const userId = socket.data.userId as number | undefined;

        // ===== PERMISSION CHECK =====
        // Check if user has at least viewer permission to access this page
        const hasPermission = await storage.checkPagePermission(userId, pageId, 'viewer');
        if (!hasPermission) {
          logger.warn('Permission denied for Yjs document access', {
            socketId: socket.id,
            documentId,
            pageId,
            userId,
          });
          socket.emit('yjs:error', {
            message: 'Permission denied. You do not have access to this page.',
            code: 'PERMISSION_DENIED',
          });
          return;
        }

        // Clients of another document shape would write into types this server never reads.
        if ((data as any).schema !== YJS_SCHEMA_VERSION) {
          socket.emit('yjs:error', {
            message: 'This page editor is out of date. Reload the page.',
            code: 'CLIENT_OUTDATED',
          });
          return;
        }

        // Whether the person may edit this page is decided here, for this page, and handed to the
        // join: it is stored with the document only if the join succeeds. It is
        // checkPagePermission(…, 'editor'), the rule the REST write routes apply, so a page
        // REST lets the person edit is not refused here and one it denies is not accepted.
        const canEdit = await storage.canEditPage(userId, pageId);
        const userPermission: PermissionLevel = canEdit ? 'editor' : 'viewer';

        // Join doc in manager (enforces max clients/doc and capacity)
        const joinResult = await yjsManager!.joinDocument(socket, documentId, pageId, {
          canEdit,
          permission: userPermission,
        });
        logger.info('User permission for Yjs document', {
          socketId: socket.id,
          userId,
          pageId,
          permission: userPermission,
          canEdit,
        });

        const docState = yjsManager!.getDoc(documentId)!;
        const ydoc = docState.ydoc;

        // Send current state to new client
        const stateVector = Y.encodeStateAsUpdate(ydoc);
        // Someone who already holds the document comes back whatever its size, or what they typed
        // could never be saved
        if (stateVector.byteLength > cfg.maxUpdateBytes && (data as any).holds !== true) {
          yjsManager!.leaveDocument(socket);
          socket.emit('yjs:error', {
            message: 'Document is too large for realtime collaboration',
            code: 'DOCUMENT_TOO_LARGE',
          });
          return;
        }
        socket.emit('yjs:init', {
          stateVector: Buffer.from(stateVector).toString('base64'),
          // What this server holds, so the client can send back only what the server lacks
          serverStateVector: Buffer.from(Y.encodeStateVector(ydoc)).toString('base64'),
          epoch: docState.epoch,
          schema: YJS_SCHEMA_VERSION,
          userCount: yjsManager!.getUserCount(documentId),
          edits: docState.edits,
          stored: docState.storedEdits,
          maxUpdateBytes: cfg.maxUpdateBytes,
          permission: joinResult.permission,
          canEdit: joinResult.canEdit,
        });

        logger.info('Client joined Yjs document', {
          socketId: socket.id,
          documentId,
          pageId,
          userCount: yjsManager!.getUserCount(documentId),
          permission: joinResult.permission,
        });
      } catch (error) {
        if (error instanceof PageNotFoundError) {
          socket.emit('yjs:error', { message: 'Page not found', code: 'PAGE_NOT_FOUND' });
          return;
        }
        logger.error('Error joining Yjs document:', {
          error: error instanceof Error ? error.message : 'Unknown error',
          stack: error instanceof Error ? error.stack : undefined,
        });
        socket.emit('yjs:error', { message: 'Failed to join document' });
      }
    };

    // Receive updates from client
    // Each numbered update is answered: taken (with the document's edit count, which `yjs:stored`
    // later reaches) or not, so that a browser never takes an edit for saved that was dropped.
    socket.on('yjs:update', async (data: { documentId: string; update: string; seq?: number }) => {
      const answer = (result: {
        taken: boolean;
        tooLarge?: boolean;
        edits?: number;
        stored?: number;
      }) => {
        if (typeof data?.seq === 'number') socket.emit('yjs:ack', { seq: data.seq, ...result });
      };
      try {
        if (!rate.allow(`${socket.id}:update`, cfg.rateLimitUpdatesPerSec)) {
          logger.warn('Rate-limited Yjs update', { socketId: socket.id });
          answer({ taken: false });
          return;
        }

        const { documentId, update } = data;

        if (typeof documentId !== 'string' || !yjsManager!.isJoined(socket, documentId)) {
          socket.emit('yjs:error', {
            message: 'Not joined to this document',
            code: 'NOT_JOINED',
          });
          answer({ taken: false });
          return;
        }

        // ===== PERMISSION CHECK =====
        // Only allow updates from users with edit permission
        if (!yjsManager!.canEditIn(socket, documentId)) {
          logger.warn('Blocked Yjs update from user without edit permission', {
            socketId: socket.id,
            documentId,
            userId: socket.data.userId,
            permission: socket.data.userPermission,
          });
          socket.emit('yjs:error', {
            message: 'You do not have permission to edit this page.',
            code: 'EDIT_PERMISSION_REQUIRED',
          });
          return;
        }
        // ===== END PERMISSION CHECK =====

        const doc = yjsManager!.getDoc(documentId);
        if (!doc) {
          socket.emit('yjs:error', { message: 'Document not loaded', code: 'DOC_NOT_LOADED' });
          answer({ taken: false });
          return;
        }

        // Apply update to Yjs document
        if (
          typeof update !== 'string' ||
          update.length > Math.ceil((cfg.maxUpdateBytes * 4) / 3) + 4
        ) {
          socket.emit('yjs:error', {
            message: 'Update payload too large',
            code: 'PAYLOAD_TOO_LARGE',
          });
          answer({ taken: false, tooLarge: true });
          return;
        }
        const updateBuffer = Buffer.from(update, 'base64');
        if (updateBuffer.byteLength > cfg.maxUpdateBytes) {
          socket.emit('yjs:error', {
            message: 'Update payload too large',
            code: 'PAYLOAD_TOO_LARGE',
          });
          answer({ taken: false, tooLarge: true });
          return;
        }
        Y.applyUpdate(doc.ydoc, updateBuffer, socket.id); // Use socket.id as origin
        answer({ taken: true, edits: doc.edits, stored: doc.storedEdits });

        logger.debug('Applied Yjs update', {
          documentId,
          socketId: socket.id,
          userId: socket.data.userId,
          updateSize: updateBuffer.length,
        });
      } catch (error) {
        logger.error('Error applying Yjs update:', {
          error: error instanceof Error ? error.message : 'Unknown error',
        });
        answer({ taken: false });
      }
    });

    // Handle awareness (cursor positions, user presence)
    socket.on('yjs:awareness', (data: { documentId: string; awarenessUpdate: string }) => {
      if (!rate.allow(`${socket.id}:awareness`, cfg.rateLimitAwarenessPerSec)) {
        return;
      }
      const { documentId, awarenessUpdate } = data;
      if (typeof documentId !== 'string' || !yjsManager!.isJoined(socket, documentId)) return;
      // Broadcast awareness to other clients
      socket.to(documentId).emit('yjs:awareness', {
        socketId: socket.id,
        awarenessUpdate,
      });
    });

    // Manual save request
    socket.on('yjs:save', async (data: { documentId: string; pageId: number }) => {
      try {
        const { documentId } = data;
        if (typeof documentId !== 'string' || !yjsManager!.isJoined(socket, documentId)) {
          socket.emit('yjs:saved', { success: false, error: 'Not joined' });
          return;
        }

        // Only allow manual save by editors/owners
        if (!yjsManager!.canEditIn(socket, documentId)) {
          socket.emit('yjs:saved', { success: false, error: 'Edit permission required' });
          return;
        }

        const outcome = await yjsManager!.saveDoc(documentId, 'manual');
        socket.emit(
          'yjs:saved',
          outcome === 'saved'
            ? { success: true }
            : {
                success: false,
                error:
                  outcome === 'not-editable'
                    ? 'Page is no longer editable'
                    : outcome === 'skipped'
                      ? 'Save skipped'
                      : 'Save failed',
              }
        );
      } catch (error) {
        logger.error('Error saving document:', {
          error: error instanceof Error ? error.message : 'Unknown error',
        });
        socket.emit('yjs:saved', { success: false, error: 'Save failed' });
      }
    });

    // Handle disconnect
    socket.on('disconnect', () => {
      yjsManager?.forgetSocket(socket);
      const documentId = socket.data.documentId as string | undefined;
      if (documentId) {
        yjsManager?.leaveDocument(socket);
        logger.info('Client disconnected from Yjs', {
          socketId: socket.id,
          documentId,
          remainingUsers: yjsManager?.getUserCount(documentId) ?? 0,
        });
      }
    });
  });

  return yjsNamespace;
}

export { yjsManager };
