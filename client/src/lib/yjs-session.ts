/**
 * One browser's session on a page's shared document (the `/yjs` namespace), without any UI
 * framework so that it can be exercised against a real server in tests.
 *
 * Joining: every (re)connect sends `yjs:join`; the server answers with the document's state and its
 * epoch (the incarnation of the document). The session keeps the document it holds only while the
 * epoch is the one it joined before: then the server's state is merged into it and what the server
 * lacks is sent back, so edits made while disconnected merge. With another epoch (the server
 * rebuilt the document from the database) the held document is not a replica of the server's, so a
 * fresh one replaces it, and the edits made offline are reported through `onOfflineChanges`
 * instead of being merged (which would duplicate content) or silently dropped.
 *
 * Edits the server refused are never merged, whatever the epoch: a session that holds them (or
 * whose edits made offline meet an answer without the right to edit) starts over from the
 * server's document and hands their text back the same way.
 */
import * as Y from 'yjs';
import type { Socket } from 'socket.io-client';
import type { Block } from '@shared/schema';
import {
  YJS_SCHEMA_VERSION,
  LOCAL_ORIGIN,
  blockMaps,
  changesSince,
  createUndoManager,
  deleteBlock,
  insertBlock,
  readBlocks,
  setBlockIndent,
  updateBlock,
  type OfflineChanges,
} from '@shared/yjs-blocks';
import { blockIndent } from '@shared/block-tree';
import { emitTextChange } from './collab-text';

export type { OfflineChanges };

/**
 * Where this browser's edits are: `saving` until the page itself holds them, `error` while they
 * exist only here (no connection, or refused), `idle` when it has made none.
 */
export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

/** How long after a dropped update the session joins again (the join sends what was dropped). */
const REJOIN_DELAY_MS = 1000;

export interface SessionOptions {
  documentId: string;
  pageId: number;
  /** The page's blocks changed; `local` for the person's own edit, else from elsewhere. */
  onBlocksChange: (blocks: Block[], origin: 'local' | 'remote') => void;
  onStatus?: (status: {
    connected: boolean;
    synced: boolean;
    hasDocument: boolean;
    userCount?: number;
  }) => void;
  onOfflineChanges?: (changes: OfflineChanges) => void;
  onSaveState?: (state: SaveState) => void;
  /**
   * What was typed before the first document arrived: the blocks as the page was opened and as
   * they are now. It is merged into the document, or handed back where someone else changed the
   * same block.
   */
  earlyEdits?: () => { from: Block[]; to: Block[] } | null;
  onError?: (message: string, code?: string) => void;
  onLog?: (message: string, detail?: unknown) => void;
  /** IME composition: server updates are held back while this says true, until `release()`. */
  composition?: { isComposing: () => boolean };
}

// The server exchanges Yjs updates as base64. Node's Buffer does not exist in the browser
// (Vite does not polyfill it), so decode/encode with atob/btoa.
export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

interface InitPayload {
  stateVector: string;
  serverStateVector?: string;
  epoch?: string;
  schema?: number;
  userCount: number;
  canEdit?: boolean;
  /** The document's edit count, and up to which of them the page is stored. */
  edits?: number;
  stored?: number;
}

export class YjsSession {
  doc: Y.Doc | null = null;
  undoManager: Y.UndoManager | null = null;
  /** False while the server takes no edits from this person (`yjs:rights` brings it back). */
  canEdit = true;
  synced = false;
  epoch: string | null = null;

  private detachDoc: (() => void) | null = null;
  // The blocks as they were when a synced connection last dropped (to find offline edits)
  private baseline: Block[] | null = null;
  // The blocks as this person last saw them, kept from the moment the server refused an edit or a
  // save: they may hold text nobody else has, and the page's next contents can arrive before the
  // right to edit does
  private refused: Block[] | null = null;
  // Server updates held back while a person is composing text
  private held: Uint8Array[] = [];

  // Saving (see SaveState). Updates are numbered; the server answers each with the document's edit
  // count and says up to which count the page is stored.
  saveState: SaveState = 'idle';
  private sent = 0;
  private answered = 0;
  private needed = 0;
  private stored = 0;
  private edited = false;
  // Edits made here that no connection has carried yet
  private unsent = false;
  private rejoinTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private socket: Socket,
    private options: SessionOptions
  ) {
    socket.on('connect', this.onConnect);
    socket.on('disconnect', this.onDisconnect);
    socket.on('yjs:init', this.onInit);
    socket.on('yjs:epoch', this.onEpoch);
    socket.on('yjs:rights', this.onRights);
    socket.on('yjs:update', this.onServerUpdate);
    socket.on('yjs:error', this.onServerError);
    socket.on('yjs:ack', this.onAck);
    socket.on('yjs:stored', this.onStored);
    // Already connected when the session starts: the event has passed
    if (socket.connected) this.onConnect();
  }

  get hasDocument(): boolean {
    return this.doc !== null;
  }

  destroy(): void {
    const s = this.socket;
    s.off('connect', this.onConnect);
    s.off('disconnect', this.onDisconnect);
    s.off('yjs:init', this.onInit);
    s.off('yjs:epoch', this.onEpoch);
    s.off('yjs:rights', this.onRights);
    s.off('yjs:update', this.onServerUpdate);
    s.off('yjs:error', this.onServerError);
    s.off('yjs:ack', this.onAck);
    s.off('yjs:stored', this.onStored);
    if (this.rejoinTimer) clearTimeout(this.rejoinTimer);
    this.detachDoc?.();
    this.doc?.destroy();
    this.doc = null;
    this.synced = false;
  }

  /** Whether undo and redo of the person's own edits are available (a document they may edit). */
  get canStep(): boolean {
    return this.undoManager !== null && this.canEdit;
  }

  /**
   * Undoes or redoes the person's last own edit. Never throws: an internal failure of the undo
   * stack is logged and the stack is dropped, so it cannot fail again, and the page goes on with
   * what it shows. Returns whether there was an undo stack to run.
   */
  step(kind: 'undo' | 'redo'): boolean {
    const undo = this.undoManager;
    if (!undo || !this.canEdit) return false;
    try {
      if (kind === 'undo') undo.undo();
      else undo.redo();
    } catch (error) {
      console.error('[Yjs] Undo failed; the undo history was dropped:', error);
      try {
        undo.clear();
      } catch {
        // nothing more can be done with a broken stack
      }
    }
    return true;
  }

  /** Applies the updates held back during a composition (when it is over). */
  releaseHeld(): void {
    if (this.options.composition?.isComposing()) return;
    this.flushHeld();
  }

  /** Applies what was held, in the order it arrived. */
  private flushHeld(): void {
    if (this.held.length === 0) return;
    const pending = this.held;
    this.held = [];
    for (const bytes of pending) this.applyFromServer(bytes);
  }

  private updateSaveState() {
    let next: SaveState = this.edited ? 'saved' : 'idle';
    if (this.refused || this.unsent) next = 'error';
    else if (this.answered < this.sent || this.needed > this.stored) next = 'saving';
    // Without the server nothing changes about what is stored, and what is on its way may be lost
    if (!this.synced && next === 'saving') next = 'error';
    if (next === this.saveState) return;
    this.saveState = next;
    this.options.onSaveState?.(next);
  }

  private send(update: Uint8Array) {
    this.sent += 1;
    this.socket.emit('yjs:update', {
      documentId: this.options.documentId,
      update: bytesToBase64(update),
      seq: this.sent,
    });
  }

  private onAck = (data: {
    seq: number;
    taken: boolean;
    tooLarge?: boolean;
    edits?: number;
    stored?: number;
  }) => {
    if (!data.taken) {
      // The server dropped it. Joining again sends what it lacks; an edit it can never take is
      // refused like any other: the session starts over and hands it back.
      if (data.tooLarge && this.doc) this.refused ??= readBlocks(this.doc);
      this.updateSaveState();
      if (this.rejoinTimer) return;
      this.rejoinTimer = setTimeout(() => {
        this.rejoinTimer = undefined;
        if (this.socket.connected) this.join();
      }, REJOIN_DELAY_MS);
      return;
    }
    this.answered = Math.max(this.answered, data.seq);
    this.needed = Math.max(this.needed, data.edits ?? 0);
    this.stored = Math.max(this.stored, data.stored ?? 0);
    this.updateSaveState();
  };

  private onStored = (data: { stored: number }) => {
    this.stored = Math.max(this.stored, data.stored);
    this.updateSaveState();
  };

  /**
   * Stores the page now, with everything typed so far (also by others), and says whether the page
   * holds it.
   */
  flushSaved(timeoutMs = 10_000): Promise<boolean> {
    if (!this.doc || !this.synced || !this.canEdit)
      return Promise.resolve(this.saveState !== 'error');
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        this.socket.off('yjs:saved', onSaved);
        this.socket.off('disconnect', onLost);
        resolve(ok && this.saveState !== 'error' && this.saveState !== 'saving');
      };
      const onSaved = (data: { success: boolean }) => done(data.success);
      const onLost = () => done(false);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.socket.on('yjs:saved', onSaved);
      this.socket.on('disconnect', onLost);
      // Updates and this request arrive in order, so the save has everything sent before it
      this.socket.emit('yjs:save', {
        documentId: this.options.documentId,
        pageId: this.options.pageId,
      });
    });
  }

  /** Merges what was typed before the document arrived (see `earlyEdits`). */
  private mergeEarly({ from, to }: { from: Block[]; to: Block[] }): OfflineChanges | null {
    const doc = this.doc!;
    if (!changesSince(from, to)) return null;
    const before = new Map(from.map((block) => [block.id, block]));
    const kept = new Set(to.map((block) => block.id));
    const now = () => new Map(readBlocks(doc).map((block) => [block.id, block]));
    const lost: Block[] = [];
    const same = (a: Block, b: Block) => changesSince([a], [b]) === null;
    doc.transact(() => {
      to.forEach((block, index) => {
        const old = before.get(block.id);
        const current = now().get(block.id);
        if (current ? same(current, block) : old && same(old, block)) return;
        if (current && old && same(current, old)) {
          updateBlock(doc, block.id, {
            type: block.type,
            content: block.content,
            properties: block.properties,
          });
          setBlockIndent(doc, block.id, blockIndent(block));
        } else if (!current && !old) {
          const ids = Array.from(now().keys());
          const above = index > 0 ? ids.indexOf(to[index - 1].id) : -1;
          insertBlock(doc, index > 0 && above < 0 ? ids.length : above + 1, block);
        } else if (!old || !same(old, block)) lost.push(block);
      });
      for (const block of from) {
        const current = now().get(block.id);
        if (!kept.has(block.id) && current && same(current, block)) deleteBlock(doc, block.id);
      }
    }, LOCAL_ORIGIN);
    return lost.length > 0 ? changesSince(from, lost) : null;
  }

  private status(extra: { userCount?: number } = {}) {
    this.options.onStatus?.({
      connected: this.socket.connected,
      synced: this.synced,
      hasDocument: this.doc !== null,
      ...extra,
    });
  }

  private applyFromServer(bytes: Uint8Array) {
    if (this.doc) Y.applyUpdate(this.doc, bytes, 'server');
  }

  private onConnect = () => {
    this.options.onLog?.('Connected to collaboration server');
    this.synced = false;
    this.status();
    this.join();
  };

  private join() {
    this.socket.emit('yjs:join', {
      documentId: this.options.documentId,
      pageId: this.options.pageId,
      schema: YJS_SCHEMA_VERSION,
    });
  }

  private onDisconnect = () => {
    this.options.onLog?.('Disconnected from collaboration server');
    // Offline editing starts where the server and this browser last agreed. A drop before the
    // server's state arrived again is the same offline stretch: its starting point stands, or the
    // edits made so far would count as the server's and never be handed over.
    if (this.doc && this.synced) this.baseline = readBlocks(this.doc);
    this.synced = false;
    this.held = [];
    this.updateSaveState();
    this.status();
  };

  private onInit = (data: InitPayload) => {
    try {
      if (data.schema !== YJS_SCHEMA_VERSION || typeof data.epoch !== 'string') {
        this.options.onError?.('The server speaks another collaboration version');
        return;
      }
      this.held = [];
      const bytes = base64ToBytes(data.stateVector);
      this.canEdit = data.canEdit !== false;

      // What was on its way before this join is in the document or in `missing` below. The server's
      // count may be a new one; edits it holds and has not stored yet count as ours to wait for.
      this.answered = this.sent;
      this.stored = data.stored ?? 0;
      this.needed = this.edited ? (data.edits ?? 0) : 0;

      const early = this.doc === null ? (this.options.earlyEdits?.() ?? null) : null;
      const sameDocument = this.doc !== null && this.epoch === data.epoch;
      // Refused by the server earlier, or made offline and refused by this answer
      const holdsRefused =
        sameDocument &&
        (this.refused !== null ||
          (!this.canEdit &&
            this.baseline !== null &&
            changesSince(this.baseline, readBlocks(this.doc!)) !== null));
      if (this.doc && sameDocument && !holdsRefused) {
        // Same document: merge the server's state, then send what the server lacks (edits made
        // while disconnected).
        this.applyFromServer(bytes);
        const missing = Y.encodeStateAsUpdate(
          this.doc,
          data.serverStateVector ? base64ToBytes(data.serverStateVector) : undefined
        );
        // An update with nothing in it is two bytes long
        if (missing.byteLength > 2 && this.canEdit) this.send(missing);
      } else {
        // First join, a rebuilt document, or refused edits: start from a fresh one.
        let lost: OfflineChanges | null = null;
        const refused = this.refused;
        if (this.doc) {
          if (this.baseline && !refused) lost = changesSince(this.baseline, readBlocks(this.doc));
          this.detachDoc?.();
          this.doc.destroy();
        }
        this.doc = new Y.Doc();
        this.detachDoc = this.attach(this.doc);
        this.applyFromServer(bytes);
        if (refused) {
          // The server took none of the last edits here, and which ones is not known (one it had
          // applied may have failed to save), so what the page does not hold now is handed back.
          const missing = changesSince(readBlocks(this.doc), refused);
          if (missing && missing.blocks.length > 0) lost = { ...missing, removed: 0 };
        }
        if (lost) this.options.onOfflineChanges?.(lost);
      }
      this.epoch = data.epoch;
      this.refused = null;
      this.unsent = false;
      this.synced = true;
      if (early && this.canEdit) {
        const lost = this.mergeEarly(early);
        if (lost) this.options.onOfflineChanges?.({ ...lost, removed: 0 });
      }
      this.baseline = readBlocks(this.doc!);
      this.updateSaveState();
      this.status({ userCount: data.userCount });
      this.options.onLog?.('Document initialized', {
        documentId: this.options.documentId,
        userCount: data.userCount,
      });
    } catch (error) {
      console.error('[Yjs] Failed to initialize document:', error);
      this.options.onError?.('Failed to initialize document');
    }
  };

  // The server replaced the document's contents (a version restore): same document, new epoch
  private onEpoch = (data: { epoch?: string }) => {
    // Without the right to edit, this document may hold edits the server refused, so it is no
    // replica of the new one: the old epoch is kept, and the join in `onRights` starts afresh.
    if (!this.canEdit) return;
    if (this.synced && typeof data?.epoch === 'string') this.epoch = data.epoch;
  };

  // The server decided this person's right to edit again (access changed, or the page came back
  // from the trash).
  private onRights = (data: { canEdit?: boolean }) => {
    if (data?.canEdit === false) this.canEdit = false;
    // Edits the server refused may be in this document, and what follows them would not apply
    // there: joining again brings the two into step, or starts from the server's new document.
    else if (data?.canEdit === true && !this.canEdit && this.socket.connected) this.join();
  };

  private onServerUpdate = (data: { update: string }) => {
    // Until the server's state has arrived, that state includes this update
    if (!this.doc || !this.synced) return;
    try {
      const update = base64ToBytes(data.update);
      if (this.options.composition?.isComposing()) {
        this.held.push(update);
        return;
      }
      // No composition is open: whatever was held comes first, or this update (which may build on
      // it) would wait for it in the document for ever. This is also the way out when the
      // composition ended without the release path being told (a removed or unfocused field).
      this.flushHeld();
      this.applyFromServer(update);
      this.options.onLog?.('Applied remote update');
    } catch (error) {
      console.error('[Yjs] Failed to apply update:', error);
    }
  };

  private onServerError = (data: { message: string; code?: string }) => {
    if (
      data.code === 'EDIT_PERMISSION_REQUIRED' ||
      data.code === 'ACCESS_REVOKED' ||
      data.code === 'PAGE_NOT_EDITABLE'
    ) {
      this.canEdit = false;
      if (this.doc && this.edited) this.refused ??= readBlocks(this.doc);
      this.updateSaveState();
    }
    this.options.onError?.(data.message, data.code);
  };

  private attach(doc: Y.Doc): () => void {
    const maps = blockMaps(doc);
    const undo = createUndoManager(doc);
    this.undoManager = undo;

    const onUpdate = (update: Uint8Array, origin: unknown) => {
      // What came from the server is not sent back. What is made while not in step with the
      // server is sent in one piece when the next `yjs:init` arrives.
      if (origin === 'server') return;
      this.edited = true;
      if (this.synced && this.socket.connected) this.send(update);
      else this.unsent = true;
      this.updateSaveState();
    };

    // The text changes of a block reach its input before the page is rendered again (the input
    // still shows the old text then), so the caret can be carried through them.
    const onDeep = (events: Array<Y.YEvent<any>>, transaction: Y.Transaction) => {
      if (transaction.origin === LOCAL_ORIGIN) return;
      for (const event of events) {
        if (!(event.target instanceof Y.Text)) continue;
        const block = event.target.parent;
        if (!(block instanceof Y.Map)) continue;
        const id = block.get('id');
        if (typeof id !== 'string') continue;
        emitTextChange({
          blockId: id,
          delta: event.delta as any,
          text: event.target.toString(),
          origin: transaction.origin,
        });
      }
    };

    const onAfter = (transaction: Y.Transaction) => {
      if (transaction.changed.size === 0) return;
      const local = transaction.origin === LOCAL_ORIGIN;
      const blocks = readBlocks(doc);
      if (local && this.refused) this.refused = blocks;
      this.options.onBlocksChange(blocks, local ? 'local' : 'remote');
    };

    doc.on('update', onUpdate);
    maps.observeDeep(onDeep);
    doc.on('afterTransaction', onAfter);
    return () => {
      doc.off('update', onUpdate);
      maps.unobserveDeep(onDeep);
      doc.off('afterTransaction', onAfter);
      undo.destroy();
      if (this.undoManager === undo) this.undoManager = null;
    };
  }
}
