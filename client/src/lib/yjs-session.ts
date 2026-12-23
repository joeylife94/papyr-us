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
  moveBlock,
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
 * exist only here and wait for the server, `refused` when the server does not take them, `idle`
 * when it has made none.
 */
export type SaveState = 'idle' | 'saving' | 'saved' | 'error' | 'refused';

/** The blocks as the page was opened, as they are now, and as this editor's autosave sent them. */
export interface EarlyEdits {
  from: Block[];
  to: Block[];
  own?: Block[][];
}

/**
 * The wait before joining again after a dropped update (the join sends what was dropped) or a join
 * that failed. It doubles with each attempt in a row.
 */
const REJOIN_DELAY_MS = 1000;
const REJOIN_MAX_DELAY_MS = 30_000;

const sameBlock = (a: Block, b: Block) => changesSince([a], [b]) === null;

export interface SessionOptions {
  documentId: string;
  pageId: number;
  /** The page's blocks changed; `local` for the person's own edit, else from elsewhere. */
  onBlocksChange: (blocks: Block[], origin: 'local' | 'remote') => void;
  onStatus?: (status: {
    connected: boolean;
    synced: boolean;
    hasDocument: boolean;
    gaveUp: boolean;
    userCount?: number;
  }) => void;
  onOfflineChanges?: (changes: OfflineChanges) => void;
  onSaveState?: (state: SaveState) => void;
  /**
   * What was typed before the first document arrived. It is merged into the document, or handed
   * back where someone else changed the same block.
   */
  earlyEdits?: () => EarlyEdits | null;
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
  /** The largest update the server takes, in bytes. */
  maxUpdateBytes?: number;
}

export class YjsSession {
  doc: Y.Doc | null = null;
  undoManager: Y.UndoManager | null = null;
  /** False while the server takes no edits from this person (`yjs:rights` brings it back). */
  canEdit = true;
  synced = false;
  epoch: string | null = null;

  private detachDoc: (() => void) | null = null;
  // The blocks when the page last held everything done here: what differs from them when the
  // server comes back with another document may exist nowhere else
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
  // An update was dropped: the server cannot apply the ones after it until the next join
  private hole = false;
  // The updates sent when the last join was asked for: its answer covers them
  private sentAtJoin = 0;
  private maxUpdateBytes = Infinity;
  private rejoinTimer: ReturnType<typeof setTimeout> | undefined;
  private rejoins = 0;
  private onLeft: (() => void) | null = null;
  /** The document can no longer be shared (it grew too large): the page editor saves the body. */
  gaveUp = false;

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

  /** Whether edits made here have not reached the server. */
  get hasUnsent(): boolean {
    return (
      this.doc !== null &&
      (this.refused !== null || this.unsent || this.hole || this.answered < this.sent)
    );
  }

  /**
   * The person left the page: goes on without it until the server has every edit, then calls
   * `onDone`. What the server refused, or refuses meanwhile, is handed back.
   */
  leave({
    onHandBack,
    onDone,
  }: {
    onHandBack: (changes: OfflineChanges) => void;
    onDone: () => void;
  }): void {
    this.flushHeld();
    const { documentId, pageId } = this.options;
    this.options = { documentId, pageId, onBlocksChange: () => {}, onOfflineChanges: onHandBack };
    this.onLeft = onDone;
    this.checkLeft();
  }

  private checkLeft(): void {
    if (!this.onLeft) return;
    if (this.refused) {
      const lost = changesSince(this.baseline ?? [], this.refused);
      if (lost) this.options.onOfflineChanges?.(lost);
    } else if (this.hasUnsent) return;
    const done = this.onLeft;
    this.onLeft = null;
    done();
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
    if (this.refused) next = 'refused';
    else if (this.unsent) next = 'error';
    else if (this.hole || this.answered < this.sent || this.needed > this.stored) next = 'saving';
    // Without the server nothing changes about what is stored, and what is on its way may be lost
    if (!this.synced && next === 'saving') next = 'error';
    if (next !== this.saveState) {
      this.saveState = next;
      if (this.synced && this.settled) this.baseline = readBlocks(this.doc!);
      this.options.onSaveState?.(next);
    }
    this.checkLeft();
  }

  /** The page holds everything done here. */
  private get settled(): boolean {
    return this.saveState === 'idle' || this.saveState === 'saved';
  }

  private send(update: Uint8Array) {
    this.sent += 1;
    const seq = this.sent;
    if (update.byteLength > this.maxUpdateBytes) {
      // The connection would be closed before the server could say so
      queueMicrotask(() => this.onAck({ seq, taken: false, tooLarge: true }));
      return;
    }
    this.socket.emit('yjs:update', {
      documentId: this.options.documentId,
      update: bytesToBase64(update),
      seq,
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
      this.hole = true;
      if (data.tooLarge && this.doc) this.refused ??= readBlocks(this.doc);
      this.rejoinLater();
      this.updateSaveState();
      return;
    }
    this.answered = Math.max(this.answered, data.seq);
    this.needed = Math.max(this.needed, data.edits ?? 0);
    this.stored = Math.max(this.stored, data.stored ?? 0);
    if (!this.hole) this.rejoins = 0;
    this.updateSaveState();
  };

  private rejoinLater(): void {
    if (this.rejoinTimer || this.gaveUp) return;
    const delay = Math.min(REJOIN_DELAY_MS * 2 ** this.rejoins, REJOIN_MAX_DELAY_MS);
    this.rejoins += 1;
    this.rejoinTimer = setTimeout(() => {
      this.rejoinTimer = undefined;
      // Without a connection the next one joins by itself
      if (this.socket.connected) this.join();
    }, delay);
  }

  /** No document can be shared any more: the page editor goes on with the blocks as they are. */
  private giveUp(): void {
    if (this.gaveUp || !this.doc) return;
    if (this.onLeft) {
      this.refused ??= readBlocks(this.doc);
      this.checkLeft();
      return;
    }
    this.gaveUp = true;
    this.detachDoc?.();
    this.detachDoc = null;
    this.doc.destroy();
    this.doc = null;
    this.synced = false;
    this.status();
  }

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

  /**
   * Merges what was typed before the document arrived (see `earlyEdits`). A block is the person's
   * own to change while it reads as it did when the page was opened, or as this editor's own
   * autosave had stored it.
   */
  private mergeEarly({ from, to, own = [] }: EarlyEdits): OfflineChanges | null {
    const doc = this.doc!;
    const order = (blocks: Block[], among: Set<string>) =>
      blocks
        .map((block) => block.id)
        .filter((id) => among.has(id))
        .join('\n');
    const ids = (blocks: Block[]) => new Set(blocks.map((block) => block.id));
    const moved = order(to, ids(from)) !== order(from, ids(to));
    if (!changesSince(from, to) && !moved && own.length === 0) return null;

    const versions = [from, ...own];
    const known = (id: string) =>
      versions.flatMap((blocks) => blocks.filter((block) => block.id === id));
    const now = () => new Map(readBlocks(doc).map((block) => [block.id, block]));
    const start = readBlocks(doc);
    const mayMove =
      moved && versions.some((blocks) => order(blocks, ids(start)) === order(start, ids(blocks)));
    const lost: Block[] = [];
    doc.transact(() => {
      to.forEach((block, index) => {
        const old = from.find((b) => b.id === block.id);
        const current = now().get(block.id);
        const mine = known(block.id);
        if (current && sameBlock(current, block)) return;
        const stored = own
          .flat()
          .some((b) => b.id === block.id && current && sameBlock(b, current));
        if (old && sameBlock(old, block) && !stored) return;
        if (current && mine.some((version) => sameBlock(version, current))) {
          updateBlock(doc, block.id, {
            type: block.type,
            content: block.content,
            properties: block.properties,
          });
          setBlockIndent(doc, block.id, blockIndent(block));
        } else if (!current && mine.length === 0) {
          const shown = Array.from(now().keys());
          const above = index > 0 ? shown.indexOf(to[index - 1].id) : -1;
          insertBlock(doc, index > 0 && above < 0 ? shown.length : above + 1, block);
        } else lost.push(block);
      });
      const kept = ids(to);
      for (const [id, current] of Array.from(now())) {
        if (kept.has(id)) continue;
        if (known(id).some((version) => sameBlock(version, current))) deleteBlock(doc, id);
      }
      if (mayMove) {
        const shown = now();
        to.filter((block) => shown.has(block.id)).forEach((block, at) => {
          moveBlock(doc, block.id, at);
        });
      }
    }, LOCAL_ORIGIN);
    return lost.length > 0 ? changesSince(from, lost) : null;
  }

  /** Changes from `baseline` to `mine` that the document as it is now does not hold. */
  private notHeld(baseline: Block[], mine: Block[]): OfflineChanges | null {
    const changes = changesSince(baseline, mine);
    if (!changes) return null;
    const held = new Map(readBlocks(this.doc!).map((block) => [block.id, block]));
    const mineById = new Map(mine.map((block) => [block.id, block]));
    const blocks = changes.blocks.filter(({ id }) => {
      const current = held.get(id);
      return !current || !sameBlock(current, mineById.get(id)!);
    });
    const removed = baseline.filter((b) => !mineById.has(b.id) && held.has(b.id)).length;
    return blocks.length === 0 && removed === 0 ? null : { blocks, removed };
  }

  private status(extra: { userCount?: number } = {}) {
    this.options.onStatus?.({
      connected: this.socket.connected,
      synced: this.synced,
      hasDocument: this.doc !== null,
      gaveUp: this.gaveUp,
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
    if (this.gaveUp) return;
    this.sentAtJoin = this.sent;
    this.socket.emit('yjs:join', {
      documentId: this.options.documentId,
      pageId: this.options.pageId,
      schema: YJS_SCHEMA_VERSION,
    });
  }

  private onDisconnect = () => {
    this.options.onLog?.('Disconnected from collaboration server');
    this.synced = false;
    this.held = [];
    this.updateSaveState();
    this.status();
  };

  private onInit = (data: InitPayload) => {
    try {
      if (data.schema !== YJS_SCHEMA_VERSION || typeof data.epoch !== 'string') {
        this.options.onError?.('The server speaks another collaboration version');
        this.giveUp();
        return;
      }
      if (this.gaveUp) return;
      this.held = [];
      this.maxUpdateBytes = data.maxUpdateBytes ?? Infinity;
      const bytes = base64ToBytes(data.stateVector);
      this.canEdit = data.canEdit !== false;

      // What was on its way before this join is in the document or in `missing` below. The server's
      // count may be a new one; edits it holds and has not stored yet count as ours to wait for.
      this.answered = Math.max(this.answered, this.sentAtJoin);
      this.hole = false;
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
        let mine: Block[] | null = null;
        const refused = this.refused;
        if (this.doc) {
          if (this.baseline && !refused) mine = readBlocks(this.doc);
          this.detachDoc?.();
          this.doc.destroy();
        }
        this.doc = new Y.Doc();
        this.detachDoc = this.attach(this.doc);
        this.applyFromServer(bytes);
        if (mine) lost = this.notHeld(this.baseline!, mine);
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
      if (early) {
        const lost = this.canEdit ? this.mergeEarly(early) : this.notHeld(early.from, early.to);
        if (lost) this.options.onOfflineChanges?.({ ...lost, removed: 0 });
      }
      this.updateSaveState();
      if (this.settled) this.baseline = readBlocks(this.doc!);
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
    } else if (data.code === 'DOCUMENT_TOO_LARGE' || data.code === 'CLIENT_OUTDATED') {
      this.giveUp();
    } else if (!this.synced) {
      // The join failed, perhaps only for now, and nothing else would bring this session back
      this.rejoinLater();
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
      if (transaction.origin === 'server' && this.synced && this.settled) this.baseline = blocks;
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
