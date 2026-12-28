import { Server as SocketIOServer, Socket } from 'socket.io';
import { Server as HTTPServer } from 'http';
import { DBStorage } from '../storage.js';
import { verifyActiveAccessToken, InactiveAccountError } from '../auth-tokens.js';
import { config } from '../config.js';
import logger from './logger.js';
import { isRedisEnabled, getRedisClient, getSubscriberClient } from './redis.js';
import { createAdapter } from '@socket.io/redis-adapter';
import {
  onPageAccessChanged,
  onPageGrantsChanged,
  onPageRestored,
  onSessionsEnded,
  sessionEndMark,
  sessionsEndedSince,
} from './page-access-events.js';

type SaveReason = 'debounce' | 'interval' | 'ttl' | 'eviction';

/**
 * Extract the accessToken from a raw Cookie header string.
 * Avoids pulling in a full cookie-parsing library for a single value.
 */
function extractCookieToken(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  const match = cookieHeader.match(/(?:^|;\s*)accessToken=([^;]+)/);
  return match ? match[1] : undefined;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function parsePositiveInt(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

export type LegacyCollabConfig = {
  requireAuth: boolean;
  saveDebounceMs: number;
  snapshotIntervalMs: number;
  docTtlMs: number;
  maxDocs: number;
  maxClientsPerDoc: number;
  rateLimitDocChangesPerSec: number;
  rateLimitCursorPerSec: number;
  rateLimitTypingPerSec: number;
  rateLimitSavesPerMin: number;
  maxPayloadBytes: number;
  maxRetainedChanges: number;
};

function getLegacyCollabConfig(): LegacyCollabConfig {
  // requireAuth: ONLY local dev may disable it; every other environment requires it.
  const requireAuth = config.isLocalDev ? process.env.COLLAB_REQUIRE_AUTH !== '0' : true;
  const saveDebounceMs = clampInt(process.env.COLLAB_SAVE_DEBOUNCE_MS, 3000, 500, 60000);
  const snapshotIntervalMs = clampInt(
    process.env.COLLAB_SNAPSHOT_INTERVAL_MS,
    60000,
    5000,
    10 * 60 * 1000
  );
  const docTtlMs = clampInt(process.env.COLLAB_DOC_TTL_MS, 5 * 60 * 1000, 10_000, 60 * 60 * 1000);
  const maxDocs = clampInt(process.env.COLLAB_MAX_DOCS, 50, 1, 500);
  const maxClientsPerDoc = clampInt(process.env.COLLAB_MAX_CLIENTS_PER_DOC, 20, 1, 200);
  const rateLimitDocChangesPerSec = clampInt(
    process.env.COLLAB_RATE_LIMIT_DOC_CHANGES_PER_SEC,
    50,
    5,
    2000
  );
  const rateLimitCursorPerSec = clampInt(process.env.COLLAB_RATE_LIMIT_CURSOR_PER_SEC, 30, 5, 2000);
  const rateLimitTypingPerSec = clampInt(process.env.COLLAB_RATE_LIMIT_TYPING_PER_SEC, 20, 5, 2000);
  const rateLimitSavesPerMin = clampInt(process.env.COLLAB_RATE_LIMIT_SAVES_PER_MIN, 6, 1, 60);
  const maxPayloadBytes = clampInt(
    process.env.COLLAB_MAX_PAYLOAD_BYTES,
    512 * 1024,
    16 * 1024,
    5 * 1024 * 1024
  );
  const maxRetainedChanges = clampInt(process.env.COLLAB_MAX_RETAINED_CHANGES, 25, 0, 100);

  const safeSnapshotIntervalMs = Math.max(snapshotIntervalMs, saveDebounceMs);

  return {
    requireAuth,
    saveDebounceMs,
    snapshotIntervalMs: safeSnapshotIntervalMs,
    docTtlMs,
    maxDocs,
    maxClientsPerDoc,
    rateLimitDocChangesPerSec,
    rateLimitCursorPerSec,
    rateLimitTypingPerSec,
    rateLimitSavesPerMin,
    maxPayloadBytes,
    maxRetainedChanges,
  };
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

interface User {
  id: string;
  name: string;
  teamId?: string;
}

interface DocumentChange {
  pageId: number;
  blockId: string;
  type: 'insert' | 'update' | 'delete';
  data?: any;
  timestamp: number;
  userId: string;
}

interface CollaborationSession {
  pageId: number;
  users: Map<string, User>;
  changes: DocumentChange[];
  lastAccessAt: number;
  dirty: boolean;
  /** Set once a save found the page no longer editable: nothing more is saved until a rejoin. */
  pageNotEditable?: boolean;
  latestBlocks?: any[];
  debounceTimer?: NodeJS.Timeout;
  snapshotTimer?: NodeJS.Timeout;
  ttlTimer?: NodeJS.Timeout;
  metrics: {
    savesAttempted: number;
    savesSucceeded: number;
    savesFailed: number;
    lastSaveAt?: number;
    lastSaveReason?: SaveReason;
    lastSaveDurationMs?: number;
  };
}

interface AuthenticatedSocket extends Socket {
  userId?: string;
  userEmail?: string;
  userRole?: string;
}

export class CollaborationManager {
  private sessions = new Map<number, CollaborationSession>();
  private userSessions = new Map<string, number>(); // userId -> pageId
  private saveLimiter = createSaveLimiter();
  /** Told when a save finds the page no longer editable; the socket layer tells the page's room. */
  onPageNotEditable?: (pageId: number) => void;

  constructor(
    private storage: DBStorage,
    private cfg: LegacyCollabConfig
  ) {}

  createSession(pageId: number): CollaborationSession {
    this.ensureCapacityFor(pageId);

    const session: CollaborationSession = {
      pageId,
      users: new Map(),
      changes: [],
      lastAccessAt: Date.now(),
      dirty: false,
      metrics: {
        savesAttempted: 0,
        savesSucceeded: 0,
        savesFailed: 0,
      },
    };
    this.sessions.set(pageId, session);
    return session;
  }

  getSession(pageId: number): CollaborationSession | undefined {
    return this.sessions.get(pageId);
  }

  joinSession(pageId: number, connectionId: string, user: User): void {
    const previousPageId = this.userSessions.get(connectionId);
    if (previousPageId && previousPageId !== pageId) {
      this.leaveSession(connectionId);
    }

    let session = this.getSession(pageId);
    if (!session) {
      session = this.createSession(pageId);
    }

    if (session.ttlTimer) {
      clearTimeout(session.ttlTimer);
      session.ttlTimer = undefined;
    }

    session.lastAccessAt = Date.now();
    // A new join checks the page again: the next save finds out whether it can be written
    session.pageNotEditable = false;
    session.users.set(connectionId, user);
    this.userSessions.set(connectionId, pageId);
    this.ensureSnapshotTimer(session);
  }

  /** The page came back from the trash: its session saves again (the next save finds out). */
  reopenPage(pageId: number): void {
    const session = this.sessions.get(pageId);
    if (!session) return;
    session.pageNotEditable = false;
    // Periodic snapshots run again while anyone is connected
    if (session.users.size > 0) this.ensureSnapshotTimer(session);
  }

  leaveSession(connectionId: string): void {
    const pageId = this.userSessions.get(connectionId);
    if (!pageId) return;

    const session = this.getSession(pageId);
    if (session) {
      session.users.delete(connectionId);
      session.lastAccessAt = Date.now();
      if (session.users.size === 0) {
        this.stopSnapshotTimer(session);
        this.scheduleTtlUnload(session);
      }
    }
    this.userSessions.delete(connectionId);
  }

  addChange(pageId: number, change: DocumentChange): void {
    const session = this.getSession(pageId);
    if (!session) return;

    session.lastAccessAt = Date.now();

    const blocks = change.data?.blocks;
    if (Array.isArray(blocks) && !session.pageNotEditable) {
      session.latestBlocks = blocks;
      this.markDirty(pageId);
    }

    if (this.cfg.maxRetainedChanges > 0) {
      const retainedChange: DocumentChange = Array.isArray(blocks)
        ? { ...change, data: { blockCount: blocks.length } }
        : change;
      session.changes.push(retainedChange);
      const overflow = session.changes.length - this.cfg.maxRetainedChanges;
      if (overflow > 0) session.changes.splice(0, overflow);
    }
  }

  getUsersInSession(pageId: number): User[] {
    const session = this.getSession(pageId);
    return session ? Array.from(session.users.values()) : [];
  }

  getSessionCount(): number {
    return this.sessions.size;
  }

  getUserCount(pageId: number): number {
    return this.sessions.get(pageId)?.users.size || 0;
  }

  private ensureCapacityFor(incomingPageId: number): void {
    if (this.sessions.size < this.cfg.maxDocs) return;

    // Evict least recently used inactive sessions.
    const candidates = Array.from(this.sessions.values()).filter((s) => s.users.size === 0);
    if (candidates.length === 0) {
      throw new Error(
        `Collaboration capacity exceeded (COLLAB_MAX_DOCS=${this.cfg.maxDocs}); cannot open page:${incomingPageId}`
      );
    }

    candidates.sort((a, b) => a.lastAccessAt - b.lastAccessAt);
    const victim = candidates[0];
    void this.unloadSession(victim.pageId, 'eviction');
  }

  private ensureSnapshotTimer(session: CollaborationSession): void {
    if (session.snapshotTimer) return;
    session.snapshotTimer = setInterval(() => {
      if (session.users.size === 0) return;
      if (!session.dirty) return;
      void this.saveSession(session.pageId, 'interval');
    }, this.cfg.snapshotIntervalMs);
  }

  private stopSnapshotTimer(session: CollaborationSession): void {
    if (!session.snapshotTimer) return;
    clearInterval(session.snapshotTimer);
    session.snapshotTimer = undefined;
  }

  private scheduleTtlUnload(session: CollaborationSession): void {
    if (session.ttlTimer) clearTimeout(session.ttlTimer);
    session.ttlTimer = setTimeout(() => {
      session.ttlTimer = undefined;
      void this.unloadSession(session.pageId, 'ttl');
    }, this.cfg.docTtlMs);
  }

  private scheduleDebouncedSave(session: CollaborationSession): void {
    if (session.debounceTimer) clearTimeout(session.debounceTimer);
    session.debounceTimer = setTimeout(() => {
      session.debounceTimer = undefined;
      void this.saveSession(session.pageId, 'debounce');
    }, this.cfg.saveDebounceMs);
  }

  markDirty(pageId: number): void {
    const session = this.sessions.get(pageId);
    if (!session) return;
    session.dirty = true;
    session.lastAccessAt = Date.now();
    this.scheduleDebouncedSave(session);
  }

  async saveSession(pageId: number, reason: SaveReason): Promise<void> {
    const session = this.sessions.get(pageId);
    if (!session) return;
    if (session.pageNotEditable) return;
    if (!session.dirty) return;
    if (!Array.isArray(session.latestBlocks)) return;

    const key = `page:${pageId}`;
    if (!this.saveLimiter.allow(key, this.cfg.rateLimitSavesPerMin)) {
      logger.warn('Throttled legacy collab save (rate limit)', { pageId, reason });
      return;
    }

    session.metrics.savesAttempted += 1;
    const startedAt = Date.now();

    try {
      const updated = await this.storage.updateWikiPage(pageId, { blocks: session.latestBlocks });
      if (!updated) {
        // The page was trashed (or is gone) while open: nothing was written
        session.pageNotEditable = true;
        session.dirty = false;
        session.latestBlocks = undefined;
        if (session.debounceTimer) {
          clearTimeout(session.debounceTimer);
          session.debounceTimer = undefined;
        }
        this.stopSnapshotTimer(session);
        logger.warn('Refused legacy collab save: the page is no longer editable', {
          pageId,
          reason,
        });
        this.onPageNotEditable?.(pageId);
        return;
      }

      session.dirty = false;
      session.metrics.savesSucceeded += 1;
      session.metrics.lastSaveAt = Date.now();
      session.metrics.lastSaveReason = reason;
      session.metrics.lastSaveDurationMs = Date.now() - startedAt;

      logger.info('Saved legacy collab snapshot to database', {
        pageId,
        blockCount: session.latestBlocks.length,
        reason,
        savesSucceeded: session.metrics.savesSucceeded,
        savesFailed: session.metrics.savesFailed,
        lastSaveDurationMs: session.metrics.lastSaveDurationMs,
      });
    } catch (error) {
      session.metrics.savesFailed += 1;
      logger.error('Failed to save legacy collab snapshot to database', {
        pageId,
        reason,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  async unloadSession(pageId: number, reason: Exclude<SaveReason, never>): Promise<void> {
    const session = this.sessions.get(pageId);
    if (!session) return;
    if (session.users.size > 0) return;

    if (session.dirty) {
      await this.saveSession(pageId, reason);
    }

    if (session.debounceTimer) clearTimeout(session.debounceTimer);
    if (session.snapshotTimer) clearInterval(session.snapshotTimer);
    if (session.ttlTimer) clearTimeout(session.ttlTimer);

    session.users.clear();
    session.changes.length = 0;
    session.latestBlocks = undefined;
    this.sessions.delete(pageId);

    logger.info('Unloaded legacy collab session from memory', {
      pageId,
      reason,
      savesSucceeded: session.metrics.savesSucceeded,
      savesFailed: session.metrics.savesFailed,
    });
  }
}

export interface SocketIOFeatureOptions {
  enableCollaboration?: boolean;
  enableNotifications?: boolean;
}

/**
 * Validate realtime configuration at startup.
 *
 * Rules:
 *  - Production AND deployed non-production: auth MUST be on, unsafe CORS MUST be off.
 *  - Only explicit local dev (config.isLocalDev) may use narrowly scoped unsafe escapes.
 *  - Wildcard CORS combined with credentials is always rejected (every environment).
 *
 * Throws an Error for any violation so that setupSocketIO fails fast before binding sockets.
 * Exported for direct unit-testing of config validation logic.
 */
export function validateRealtimeConfig(legacyCfg: LegacyCollabConfig): void {
  const errors: string[] = [];

  if (config.isProduction || !config.isLocalDev) {
    // Production + any deployed non-local environment: unsafe relaxations are fatal.
    if (!legacyCfg.requireAuth) {
      errors.push(
        'COLLAB_REQUIRE_AUTH cannot be disabled in production or deployed environments. ' +
          'Remove COLLAB_REQUIRE_AUTH=0 — it is exclusively for local developer machines.'
      );
    }
    if (process.env.LOCAL_DEV_UNSAFE_CORS === 'true') {
      errors.push(
        'LOCAL_DEV_UNSAFE_CORS=true is not allowed in production or deployed environments. ' +
          'This flag is exclusively for local developer machines. ' +
          'Remove LOCAL_DEV_UNSAFE_CORS from your environment.'
      );
    }
  } else {
    // Genuine local dev: escapes are permitted, but must be loudly logged.
    if (process.env.COLLAB_REQUIRE_AUTH === '0') {
      logger.warn(
        '[Security] COLLAB_REQUIRE_AUTH=0: Socket.IO auth bypass active. ' +
          'LOCAL DEV ONLY — never commit or deploy this setting.'
      );
    }
    if (process.env.LOCAL_DEV_UNSAFE_CORS === 'true') {
      logger.warn(
        '[Security] LOCAL_DEV_UNSAFE_CORS=true: Socket.IO CORS wildcard active. ' +
          'LOCAL DEV ONLY — never commit or deploy this setting.'
      );
    }
  }

  // Wildcard CORS combined with credentials is always invalid in ALL environments.
  // Browsers reject this combination; we fail fast rather than silently misconfigure.
  const allowedOrigins = config.corsAllowedOrigins;
  if (allowedOrigins.includes('*') && config.corsAllowCredentials) {
    errors.push(
      'Wildcard CORS origin ("*") cannot be combined with credentials=true. ' +
        'Remove "*" from CORS_ALLOWED_ORIGINS or set CORS_ALLOW_CREDENTIALS=false.'
    );
  }

  if (errors.length > 0) {
    const msg = `[FATAL] Unsafe realtime configuration:\n  ${errors.join('\n  ')}`;
    logger.error(msg);
    throw new Error(msg);
  }
}

/**
 * Build the Socket.IO CORS options object based on current runtime config.
 *
 * Rules:
 *   - Explicit allowlist (CORS_ALLOWED_ORIGINS): use the list, credentials=true.
 *   - Production / no origins listed: origin=false (deny all cross-origin), credentials=false.
 *   - Local dev + LOCAL_DEV_UNSAFE_CORS=true: origin='*', credentials=false.
 *     (Browsers CANNOT send cookies/credentials with a wildcard origin; combining
 *      them is invalid per the CORS spec and rejected by all browsers.
 *      We explicitly set credentials=false here to match the actual browser behavior
 *      and to avoid a contradictory config that is silently broken.)
 *   - All other (non-prod, non-unsafe-local): origin=false, credentials=false.
 *
 * Exported for direct unit-testing independent of the HTTP server lifecycle.
 */
export function buildSocketCorsOptions(): {
  origin: string | string[] | boolean;
  methods: string[];
  credentials: boolean;
} {
  const localDevUnsafeCors = config.isLocalDev && process.env.LOCAL_DEV_UNSAFE_CORS === 'true';
  const corsOrigin: string | string[] | boolean =
    config.corsAllowedOrigins.length > 0
      ? config.corsAllowedOrigins
      : config.isProduction
        ? false // Production: no origins listed → deny all cross-origin
        : localDevUnsafeCors
          ? '*' // Local dev: explicit opt-in only
          : false; // Non-prod default: deny cross-origin (safe)

  // Wildcard origin ('*') MUST NOT be combined with credentials=true.
  // Browsers reject this combination (CORS spec §3.2.2).
  // When the origin is an explicit allowlist or false, credentials=true is safe.
  const credentials = corsOrigin !== '*' && corsOrigin !== false;

  return { origin: corsOrigin, methods: ['GET', 'POST'], credentials };
}

/**
 * Re-checks the page access of every /collab socket of a user, as a fresh join-document would.
 * A socket that lost read access leaves its page session and room, so it stops sending and
 * receiving changes, and gets ACCESS_REVOKED; otherwise its edit right is recomputed.
 */
export async function revalidateCollabUserAccess(
  namespace: ReturnType<SocketIOServer['of']>,
  storage: Pick<DBStorage, 'checkPagePermission' | 'getUserPagePermission'>,
  collaborationManager: Pick<CollaborationManager, 'leaveSession'>,
  userId: number
): Promise<void> {
  for (const socket of namespace.sockets.values()) {
    const data = socket.data as any;
    if (data.userIdNum !== userId || !data.pageId) continue;
    await revalidateCollabSocket(socket, storage, collaborationManager, userId);
  }
}

/**
 * The same check for every /collab socket on one page, whoever it belongs to (the page's public
 * access changed, which names no account). A socket without an account is checked as signed out.
 */
export async function revalidateCollabPageAccess(
  namespace: ReturnType<SocketIOServer['of']>,
  storage: Pick<DBStorage, 'checkPagePermission' | 'getUserPagePermission'>,
  collaborationManager: Pick<CollaborationManager, 'leaveSession'>,
  pageId: number
): Promise<void> {
  for (const socket of namespace.sockets.values()) {
    const data = socket.data as any;
    if (data.pageId !== pageId) continue;
    const userId = Number(data.userIdNum);
    await revalidateCollabSocket(
      socket,
      storage,
      collaborationManager,
      Number.isInteger(userId) && userId > 0 ? userId : undefined
    );
  }
}

async function revalidateCollabSocket(
  socket: any,
  storage: Pick<DBStorage, 'checkPagePermission' | 'getUserPagePermission'>,
  collaborationManager: Pick<CollaborationManager, 'leaveSession'>,
  userId: number | undefined
): Promise<void> {
  const data = socket.data as any;
  const pageId = data.pageId as number;
  const canRead = await storage.checkPagePermission(userId, pageId, 'viewer');
  if (data.pageId !== pageId) return; // moved to another page meanwhile
  if (!canRead) {
    collaborationManager.leaveSession(socket.id);
    data.pageId = undefined;
    data.userPermission = null;
    data.canEdit = false;
    const roomName = `page:${pageId}`;
    socket.leave(roomName);
    socket.to(roomName).emit('user-left', { userId: String(userId ?? ''), timestamp: Date.now() });
    socket.emit('collab:error', {
      message: 'Your access to this page has been revoked.',
      code: 'ACCESS_REVOKED',
    });
    return;
  }

  const userPermission =
    userId === undefined ? null : await storage.getUserPagePermission(userId, pageId);
  if (data.pageId !== pageId) return;
  data.userPermission = userPermission;
  data.canEdit = userPermission === 'owner' || userPermission === 'editor';
}

/**
 * What a connection must let through so that a realtime update of `maxPayloadBytes` arrives: it
 * travels as base64 in a JSON message. A larger message closes the connection.
 */
export function socketBufferSize(maxPayloadBytes: number): number {
  return Math.ceil((maxPayloadBytes * 4) / 3) + 1024;
}

export async function setupSocketIO(
  server: HTTPServer,
  storage: DBStorage,
  options: SocketIOFeatureOptions = {}
): Promise<SocketIOServer> {
  const enableCollaboration = options.enableCollaboration ?? true;
  const enableNotifications = options.enableNotifications ?? true;

  const legacyCfg = getLegacyCollabConfig();

  // Fail-fast: reject dangerous production config combinations before binding sockets.
  validateRealtimeConfig(legacyCfg);

  const collaborationManager = new CollaborationManager(storage, legacyCfg);

  // CORS policy for Socket.IO:
  //   Production/deployed:              use explicit allowlist or deny all cross-origin (fail-closed).
  //   Local dev + LOCAL_DEV_UNSAFE_CORS: wildcard (explicit local-dev opt-in only).
  //   Default (all other contexts):     deny all cross-origin (safe default).
  //
  // NOTE: config.isLocalDev is false for staging, preview, and CI environments even when
  // NODE_ENV is 'development'. Wildcard CORS is only active when both conditions hold.
  const socketCorsOpts = buildSocketCorsOptions();

  const io = new SocketIOServer(server, {
    cors: socketCorsOpts,
    maxHttpBufferSize: socketBufferSize(legacyCfg.maxPayloadBytes),
  });

  // Setup Redis adapter for horizontal scaling (if Redis is configured)
  if (isRedisEnabled()) {
    try {
      const pubClient = await getRedisClient();
      const subClient = await getSubscriberClient();

      if (pubClient && subClient) {
        io.adapter(createAdapter(pubClient, subClient));
        logger.info('Socket.IO Redis adapter enabled for horizontal scaling');
      }
    } catch (error) {
      logger.warn('Failed to setup Socket.IO Redis adapter, falling back to in-memory', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  } else {
    logger.info('Socket.IO using in-memory adapter (Redis not configured)');
  }

  // Setup /collab namespace with optional JWT authentication
  const collabNamespace = io.of('/collab');

  if (enableCollaboration) {
    // A save of a page that is no longer editable: its editors lose their edit right and are told
    // once (the page's room, whoever is in it)
    collaborationManager.onPageNotEditable = (pageId) => {
      for (const socket of collabNamespace.sockets.values()) {
        if ((socket.data as any).pageId === pageId) (socket.data as any).canEdit = false;
      }
      collabNamespace.to(`page:${pageId}`).emit('collab:error', {
        message: 'This page is no longer editable.',
        code: 'PAGE_NOT_EDITABLE',
      });
    };
    // Sessions check page access once at join; check again when a user's access shrinks
    onPageAccessChanged((userId) =>
      revalidateCollabUserAccess(collabNamespace, storage, collaborationManager, userId)
    );
    onPageGrantsChanged((pageId) =>
      revalidateCollabPageAccess(collabNamespace, storage, collaborationManager, pageId)
    );
    // A page restored from the trash: its editors can edit again
    onPageRestored(async (pageId) => {
      collaborationManager.reopenPage(pageId);
      await revalidateCollabPageAccess(collabNamespace, storage, collaborationManager, pageId);
    });
  }

  // A connection was verified once: when its account's sessions end, it is closed and the client
  // connects again, which verifies the session it then has
  onSessionsEnded(async (userId) => {
    for (const socket of collabNamespace.sockets.values()) {
      if (parsePositiveInt((socket as AuthenticatedSocket).userId) === userId) socket.conn.close();
    }
  });

  // Check if authentication is required (can be disabled for testing, always on in production)
  const requireAuth = config.isProduction ? true : legacyCfg.requireAuth;

  // JWT authentication middleware for /collab namespace
  if (requireAuth) {
    collabNamespace.use(async (socket: AuthenticatedSocket, next) => {
      const token =
        socket.handshake.headers?.authorization?.replace('Bearer ', '') ||
        extractCookieToken(socket.handshake.headers?.cookie);

      if (!token) {
        console.warn('[Socket.IO] Connection rejected: No token provided');
        return next(new Error('Authentication required'));
      }

      try {
        (socket.data as any).sessionMark = sessionEndMark();
        // An access token of an account that is not active (read now) is no session
        const decoded = (await verifyActiveAccessToken(token, storage as any)) as {
          id: string | number;
          email?: string;
          role?: string;
        };
        socket.userId = String(decoded.id);
        socket.userEmail = decoded.email;
        socket.userRole = decoded.role;
        logger.debug('[Socket.IO] User authenticated', { userId: socket.userId });
        next();
      } catch (error) {
        console.warn(
          '[Socket.IO] Invalid token:',
          error instanceof Error ? error.message : 'Unknown error'
        );
        return next(
          new Error(
            error instanceof InactiveAccountError ? 'Authentication required' : 'Invalid token'
          )
        );
      }
    });
  } else {
    console.warn('[Socket.IO] Authentication disabled (COLLAB_REQUIRE_AUTH=0)');
  }

  collabNamespace.on('connection', (socket: AuthenticatedSocket) => {
    // The account's sessions may have ended while this one was being checked
    const authenticated = parsePositiveInt(socket.userId);
    if (authenticated && sessionsEndedSince(authenticated, (socket.data as any).sessionMark)) {
      socket.conn.close();
      return;
    }

    logger.info(`[Collab] User connected: ${socket.userEmail} (${socket.id})`);

    if (enableNotifications) {
      const authenticatedUserId = parsePositiveInt(socket.userId);
      if (authenticatedUserId) {
        socket.join(`user:${authenticatedUserId}`);
      }
    }

    const rate = createRateLimiter();

    if (enableCollaboration) {
      // Join a document session
      socket.on(
        'join-document',
        async (data: { pageId: number; userId: string; userName: string; teamId?: string }) => {
          const pageId = parsePositiveInt(data.pageId);
          if (!pageId) {
            socket.emit('collab:error', { message: 'Invalid pageId' });
            return;
          }

          // Identity: use only the JWT-authenticated userId from the socket.
          // Client-supplied data.userId is intentionally NOT used as a fallback —
          // accepting it would allow any client to claim an arbitrary identity.
          // When auth is bypassed in explicit local-dev mode, userIdNum is null and
          // socket.id (server-assigned) is used as the anonymous user identifier.
          const authedUserId = parsePositiveInt(socket.userId);
          const userIdNum = authedUserId ?? null;

          // Permission checks reuse storage page permissions.
          const hasPermission = await storage.checkPagePermission(
            userIdNum ?? undefined,
            pageId,
            'viewer'
          );
          if (!hasPermission) {
            socket.emit('collab:error', {
              message: 'Permission denied. You do not have access to this page.',
              code: 'PERMISSION_DENIED',
            });
            return;
          }

          const userPermission = userIdNum
            ? await storage.getUserPagePermission(userIdNum, pageId)
            : null;
          const canEdit = userPermission === 'owner' || userPermission === 'editor';
          const previousPageId = (socket.data as any).pageId as number | undefined;
          if (previousPageId && previousPageId !== pageId) {
            collaborationManager.leaveSession(socket.id);
            const previousRoom = `page:${previousPageId}`;
            socket.leave(previousRoom);
            socket.to(previousRoom).emit('user-left', {
              userId: String(userIdNum ?? socket.id),
              timestamp: Date.now(),
            });
          }

          (socket.data as any).pageId = pageId;
          (socket.data as any).userIdNum = userIdNum;
          (socket.data as any).userPermission = userPermission;
          (socket.data as any).canEdit = canEdit;

          // Max clients per doc guard
          const currentCount = collaborationManager.getUserCount(pageId);
          if (currentCount >= legacyCfg.maxClientsPerDoc) {
            socket.emit('collab:error', {
              message: `Room is full (max ${legacyCfg.maxClientsPerDoc} clients)`,
              code: 'ROOM_FULL',
            });
            return;
          }

          const user: User = {
            id: (userIdNum ? String(userIdNum) : socket.id) as string,
            name: typeof data.userName === 'string' ? data.userName.slice(0, 80) : 'Anonymous',
            teamId: data.teamId,
          };

          try {
            collaborationManager.joinSession(pageId, socket.id, user);
          } catch (e) {
            socket.emit('collab:error', {
              message: e instanceof Error ? e.message : 'Capacity exceeded',
              code: 'CAPACITY_EXCEEDED',
            });
            return;
          }

          // Join the room for this document using page:<id> format
          const roomName = `page:${pageId}`;
          socket.join(roomName);

          // Notify others that user joined
          socket.to(roomName).emit('user-joined', {
            userId: user.id,
            userName: user.name,
            timestamp: Date.now(),
          });

          // Send current users in the session
          const users = collaborationManager.getUsersInSession(pageId);
          socket.emit('session-users', users);

          logger.info(`[Collab] User ${user.name} joined document ${pageId}`);
        }
      );

      // Handle document changes
      socket.on(
        'document-change',
        async (data: {
          pageId: number;
          blockId: string;
          type: 'insert' | 'update' | 'delete';
          data?: any;
          userId: string;
        }) => {
          if (!rate.allow(`${socket.id}:change`, legacyCfg.rateLimitDocChangesPerSec)) {
            return;
          }

          const pageId = parsePositiveInt(data.pageId);
          if (!pageId) return;

          const currentPageId = (socket.data as any).pageId as number | undefined;
          if (!currentPageId || currentPageId !== pageId) {
            socket.emit('collab:error', { message: 'Not joined to this page', code: 'NOT_JOINED' });
            return;
          }

          // Only allow writes by editors/owners
          if (!(socket.data as any).canEdit) {
            socket.emit('collab:error', {
              message: 'You do not have permission to edit this page.',
              code: 'EDIT_PERMISSION_REQUIRED',
            });
            return;
          }

          const change: DocumentChange = {
            ...data,
            pageId,
            timestamp: Date.now(),
            // Use only server-side identity: JWT-resolved userId or socket.id.
            // Client-supplied data.userId is intentionally excluded.
            userId: String((socket.data as any).userIdNum ?? socket.userId ?? socket.id),
          };

          // Store the change
          collaborationManager.addChange(pageId, change);

          // Broadcast to other users in the same document using page:<id> format
          const roomName = `page:${pageId}`;
          socket.to(roomName).emit('document-change', change);
        }
      );

      // Handle cursor position updates
      socket.on(
        'cursor-update',
        (data: {
          pageId: number;
          userId: string;
          userName: string;
          position: { x: number; y: number };
          selection?: { start: number; end: number };
        }) => {
          if (!rate.allow(`${socket.id}:cursor`, legacyCfg.rateLimitCursorPerSec)) {
            return;
          }
          const pageId = parsePositiveInt(data.pageId);
          const currentPageId = (socket.data as any).pageId as number | undefined;
          if (!pageId || !currentPageId || currentPageId !== pageId) return;
          const roomName = `page:${pageId}`;
          socket.to(roomName).emit('cursor-update', {
            ...data,
            timestamp: Date.now(),
          });
        }
      );

      // Handle typing indicators
      socket.on('typing-start', (data: { pageId: number; userId: string; userName: string }) => {
        if (!rate.allow(`${socket.id}:typing`, legacyCfg.rateLimitTypingPerSec)) {
          return;
        }
        const pageId = parsePositiveInt(data.pageId);
        const currentPageId = (socket.data as any).pageId as number | undefined;
        if (!pageId || !currentPageId || currentPageId !== pageId) return;
        const roomName = `page:${pageId}`;
        socket.to(roomName).emit('typing-start', {
          ...data,
          timestamp: Date.now(),
        });
      });

      socket.on('typing-stop', (data: { pageId: number; userId: string }) => {
        if (!rate.allow(`${socket.id}:typing`, legacyCfg.rateLimitTypingPerSec)) {
          return;
        }
        const pageId = parsePositiveInt(data.pageId);
        const currentPageId = (socket.data as any).pageId as number | undefined;
        if (!pageId || !currentPageId || currentPageId !== pageId) return;
        const roomName = `page:${pageId}`;
        socket.to(roomName).emit('typing-stop', {
          ...data,
          timestamp: Date.now(),
        });
      });

      // Handle leaving a document
      socket.on('leave-document', (data: { pageId: number; userId: string }) => {
        const pageId = parsePositiveInt(data.pageId);
        // Use only server-side identity; do not accept client-supplied data.userId.
        const userIdKey = String((socket.data as any).userIdNum ?? socket.userId ?? socket.id);
        collaborationManager.leaveSession(socket.id);
        (socket.data as any).pageId = undefined;
        (socket.data as any).canEdit = false;
        if (pageId) {
          const roomName = `page:${pageId}`;
          socket.leave(roomName);

          socket.to(roomName).emit('user-left', {
            userId: userIdKey,
            timestamp: Date.now(),
          });
        }
      });
    }

    if (enableNotifications) {
      // Handle user presence for member notifications
      socket.on(
        'join-member',
        async (
          data: { memberId: number | string },
          ack?: (resp: { ok: boolean; error?: string }) => void
        ) => {
          const reply = (resp: { ok: boolean; error?: string }) => {
            if (typeof ack === 'function') ack(resp);
          };
          const requestedMemberId = parsePositiveInt(data?.memberId);
          const authenticatedUserId = parsePositiveInt(socket.userId);

          if (!requestedMemberId) return reply({ ok: false, error: 'Invalid memberId' });
          if (!authenticatedUserId) return reply({ ok: false, error: 'Authentication required' });

          // A socket is only ever in its own account's room (`user:<users.id>`, joined on
          // connect). The token's role claim grants nothing here. Notifications are addressed to
          // accounts, so the only id accepted is the account's own: it joins nothing new, and
          // every other id (including a roster id) is refused without consulting any record.
          const allowed = requestedMemberId === authenticatedUserId;
          if (!allowed) {
            logger.warn('Denied unauthorized notification room join', {
              socketId: socket.id,
              authenticatedUserId,
              requestedMemberId,
            });
            return reply({ ok: false, error: 'Forbidden' });
          }

          const ownRoom = `user:${authenticatedUserId}`;
          socket.join(ownRoom);
          logger.info(`[Collab] User ${socket.userEmail} joined member room: ${ownRoom}`);
          reply({ ok: true });
        }
      );
    }

    // Handle disconnection
    socket.on('disconnect', () => {
      logger.info(`[Collab] User disconnected: ${socket.userEmail} (${socket.id})`);

      if (enableCollaboration) {
        // Find which document this user was in
        const userIdKey = String((socket.data as any).userIdNum ?? socket.userId ?? socket.id);
        collaborationManager.leaveSession(userIdKey);
      }
    });
  });

  return io;
}
