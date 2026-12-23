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
 *
 * While the session holds a document, that document is how the page body is saved. A refused join
 * ends it: the document is dropped (`onDropped`) and the body is saved over REST again.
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
  readBlocks,
  type OfflineChanges as BlockChanges,
} from '@shared/yjs-blocks';
import { emitTextChange } from './collab-text';
import { sameBody, type RestBody } from './body-handover';
import { writeBlocks } from './yjs-block-ops';

/** Errors that refuse the join itself: no document can be had on this page as things are. */
const JOIN_REFUSALS = new Set([
  'AUTH_REQUIRED',
  'PERMISSION_DENIED',
  'CLIENT_OUTDATED',
  'DOCUMENT_TOO_LARGE',
  'PAGE_NOT_FOUND',
  'PAGE_MISMATCH',
  'INVALID_DOCUMENT_ID',
]);
const SAVE_TIMEOUT_MS = 15_000;
const RESEND_BASE_MS = 1000;
const RESEND_MAX_MS = 30_000;
/** Refusals of an update that sending it again cannot change. */
const FINAL_REFUSALS = new Set(['not-allowed']);

/** Unconfirmed body text left behind: what the document holds, and what the server last had. */
export interface UnsavedBody {
  blocks: Block[];
  confirmed: Block[];
}

/** Edits that were not applied; `cause` when the server's document did not replace a held one. */
export type OfflineChanges = BlockChanges & { cause?: 'changed-meanwhile' | 'too-large' };

export interface SessionOptions {
  documentId: string;
  pageId: number;
  /** The page's blocks changed; `local` for the person's own edit, else from elsewhere. */
  onBlocksChange: (blocks: Block[], origin: 'local' | 'remote') => void;
  onStatus?: (status: {
    connected: boolean;
    synced: boolean;
    hasDocument: boolean;
    canEdit: boolean;
    /** The server refused text as too large to take; it was handed back. */
    tooLarge: boolean;
    userCount?: number;
  }) => void;
  /**
   * The session is about to get a document while holding none: the body edits the person made
   * over REST, if any, to be carried into it.
   */
  takeOver?: () => RestBody | null;
  /**
   * The document was dropped for good (the join was refused). `unsaved` is what was changed in it
   * since it was last in step with the server.
   */
  onDropped?: (unsaved: OfflineChanges | null) => void;
  onOfflineChanges?: (changes: OfflineChanges) => void;
  /** The server stored the document (a save it made itself, or one asked for here). */
  onStored?: () => void;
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
  // A join has been sent and not answered
  private joining = false;
  // Whether the person changed the document at all
  private edited = false;
  // Updates sent and the latest of them the server has said it received (it handles them in
  // order), and whether something was changed that has not been sent
  private sent = 0;
  private received = 0;
  private offline = false;
  // An update the server answered it did not apply, and the resend that is due for it
  private lost = false;
  private resendTimer: ReturnType<typeof setTimeout> | undefined;
  private resends = 0;
  // The body as this browser and the server last agreed on it
  private confirmed: Block[] = [];
  private saveSequence = 0;
  private tooLarge = false;
  // An update was refused in a way that sending it again cannot change
  private refusedForGood = false;
  // Re-checked when something a waiting save depends on changes
  private waiters = new Set<() => void>();
  // Saves run one at a time: the server's answer does not say which request it is for
  private saving: Promise<void> = Promise.resolve();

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
    socket.on('yjs:stored', this.onServerStored);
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
    s.off('yjs:stored', this.onServerStored);
    this.stopResend();
    this.detachDoc?.();
    this.doc?.destroy();
    this.doc = null;
    this.synced = false;
    this.notify();
  }

  private notify() {
    for (const check of Array.from(this.waiters)) check();
  }

  /** Resolves once `ready` holds; rejects without a connection, or at `deadline`. */
  private until(ready: () => boolean, deadline: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = (error?: string) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        if (error) reject(new Error(error));
        else resolve();
      };
      const check = () => {
        if (!this.doc || !this.socket.connected) done('Not connected');
        else if (ready()) done();
      };
      const timer = setTimeout(() => done('Save timed out'), Math.max(0, deadline - Date.now()));
      this.waiters.add(check);
      check();
    });
  }

  /** Whether closing now would lose something: a change the server has not said it received. */
  get hasUnreceived(): boolean {
    return this.doc !== null && (this.offline || this.lost || this.received < this.sent);
  }

  /** Remembers the body while nothing of this browser's is missing from the server. */
  private confirm() {
    if (this.doc && !this.hasUnreceived) this.confirmed = readBlocks(this.doc);
  }

  /**
   * The server takes no update this large: start over from its document and hand the text back,
   * as with any refused edit.
   */
  private handBackTooLarge() {
    if (!this.doc || this.refused) return;
    this.refused = readBlocks(this.doc);
    this.tooLarge = true;
    this.status();
    this.join();
  }

  private stopResend() {
    clearTimeout(this.resendTimer);
    this.resendTimer = undefined;
  }

  /**
   * The server did not apply an update. Joining again sends what the server lacks, after a pause
   * that grows while it keeps refusing.
   */
  private resendLater(reason: string | undefined) {
    this.lost = true;
    if (reason === 'too-large') return this.handBackTooLarge();
    if (reason && FINAL_REFUSALS.has(reason)) {
      this.refusedForGood = true;
      return;
    }
    if (this.resendTimer !== undefined) return;
    const delay = Math.min(RESEND_BASE_MS * 2 ** this.resends, RESEND_MAX_MS);
    this.resends += 1;
    this.resendTimer = setTimeout(() => {
      this.resendTimer = undefined;
      // Without a connection the next one joins anyway
      if (this.socket.connected) this.join();
    }, delay);
  }

  private sendUpdate(update: Uint8Array) {
    const sequence = ++this.sent;
    this.socket.emit(
      'yjs:update',
      { documentId: this.options.documentId, update: bytesToBase64(update) },
      (answer?: { ok?: boolean; reason?: string }) => {
        this.received = Math.max(this.received, sequence);
        if (answer?.ok === false) {
          this.resendLater(answer.reason);
        } else {
          if (!this.lost) this.resends = 0;
          if (this.tooLarge) {
            this.tooLarge = false;
            this.status();
          }
          this.confirm();
        }
        this.notify();
      }
    );
  }

  private onServerStored = () => {
    this.options.onStored?.();
  };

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

  private status(extra: { userCount?: number } = {}) {
    this.options.onStatus?.({
      connected: this.socket.connected,
      synced: this.synced,
      hasDocument: this.doc !== null,
      canEdit: this.canEdit,
      tooLarge: this.tooLarge,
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

  /**
   * Asks the server to store the document now; resolves once it answers that it has, with every
   * update sent before the request in it.
   */
  save(timeoutMs = SAVE_TIMEOUT_MS): Promise<void> {
    const run = this.saving.catch(() => undefined).then(() => this.saveAll(timeoutMs));
    this.saving = run;
    return run;
  }

  private async saveAll(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.lost) await this.sendLost(deadline);
      // The server handles messages in order: it has answered these before it answers the save
      const upTo = this.sent;
      await this.requestSave(deadline - Date.now());
      if (!this.lost && this.received >= upTo) return;
      if (Date.now() >= deadline) throw new Error('Save timed out');
    }
  }

  /** Joins again to send what the server did not apply, until it has applied all of it. */
  private async sendLost(deadline: number): Promise<void> {
    while (this.lost) {
      if (this.refusedForGood) throw new Error('The server refused an edit');
      this.stopResend();
      this.join();
      await this.until(() => !this.joining && this.received >= this.sent, deadline);
      if (this.lost) {
        const pause = Math.min(RESEND_BASE_MS, Math.max(0, deadline - Date.now()));
        await new Promise((resolve) => setTimeout(resolve, pause));
        if (Date.now() >= deadline) throw new Error('Save timed out');
      }
    }
  }

  private requestSave(timeoutMs: number): Promise<void> {
    // What was changed while out of step with the server has not been sent: nothing to store yet
    if (!this.doc || !this.synced || !this.socket.connected || !this.canEdit) {
      return Promise.reject(new Error('Not connected'));
    }
    const requestId = `save-${(this.saveSequence += 1)}-${Date.now().toString(36)}`;
    return new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => {
        clearTimeout(timeout);
        this.socket.off('yjs:saved', onSaved);
        if (error) reject(error);
        else resolve();
      };
      const onSaved = (data: { success: boolean; error?: string; requestId?: string }) => {
        // The late answer to an earlier request
        if (data.requestId !== undefined && data.requestId !== requestId) return;
        if (data.success) this.options.onStored?.();
        done(data.success ? undefined : new Error(data.error || 'Save failed'));
      };
      const timeout = setTimeout(() => done(new Error('Save timed out')), timeoutMs);
      this.socket.on('yjs:saved', onSaved);
      this.socket.emit('yjs:save', {
        documentId: this.options.documentId,
        pageId: this.options.pageId,
        requestId,
      });
    });
  }

  /**
   * The page is being left: one save of what the person changed. Resolves with the body when the
   * server does not have it (no connection, or updates it has not received), so that it can be
   * kept another way, else with null: what the server received is the server's to save.
   */
  async leave(timeoutMs = 5000): Promise<UnsavedBody | null> {
    if (!this.doc || !this.edited) return null;
    const blocks = readBlocks(this.doc);
    try {
      await this.save(timeoutMs);
      return null;
    } catch {
      if (this.socket.connected && !this.hasUnreceived) return null;
      return { blocks, confirmed: this.confirmed };
    }
  }

  private join() {
    this.joining = true;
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
    this.joining = false;
    this.held = [];
    this.stopResend();
    this.status();
    this.notify();
  };

  private onInit = (data: InitPayload) => {
    try {
      if (data.schema !== YJS_SCHEMA_VERSION || typeof data.epoch !== 'string') {
        this.options.onError?.('The server speaks another collaboration version');
        return;
      }
      this.held = [];
      this.joining = false;
      // Taken before the server's state shows on the page in place of what the person has
      const restBody = this.doc ? null : (this.options.takeOver?.() ?? null);
      const bytes = base64ToBytes(data.stateVector);
      this.canEdit = data.canEdit !== false;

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
        // What was sent before is either in the server's state or part of what it lacks
        this.received = this.sent;
        this.offline = false;
        this.lost = false;
        this.refusedForGood = false;
        // An update with nothing in it is two bytes long
        if (missing.byteLength > 2 && this.canEdit) this.sendUpdate(missing);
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
        this.received = this.sent;
        this.offline = false;
        this.lost = false;
        this.refusedForGood = false;
        this.confirmed = readBlocks(this.doc);
        if (lost && refused && this.tooLarge) lost = { ...lost, cause: 'too-large' };
        if (lost) this.options.onOfflineChanges?.(lost);
      }
      this.epoch = data.epoch;
      this.refused = null;
      this.synced = true;
      if (restBody) this.carryOver(restBody);
      this.baseline = readBlocks(this.doc!);
      this.confirm();
      this.status({ userCount: data.userCount });
      this.notify();
      this.options.onLog?.('Document initialized', {
        documentId: this.options.documentId,
        userCount: data.userCount,
      });
    } catch (error) {
      console.error('[Yjs] Failed to initialize document:', error);
      this.options.onError?.('Failed to initialize document');
    }
  };

  /**
   * The person typed before there was a document. If the server's document reads as the page did
   * at some point of that typing, nobody else changed it and it takes what the person has now.
   * Otherwise both changed: nothing is overwritten and the person's text is handed back.
   */
  private carryOver({ seen, mine }: RestBody) {
    const theirs = readBlocks(this.doc!);
    if (sameBody(theirs, mine)) return;
    if (this.canEdit && (theirs.length === 0 || seen.some((body) => sameBody(theirs, body)))) {
      writeBlocks(this.doc!, mine);
      return;
    }
    const changes = changesSince(seen[0], mine);
    if (changes) this.options.onOfflineChanges?.({ ...changes, cause: 'changed-meanwhile' });
    // The stored page may hold what the person saved before joining: the document is stored again
    void this.save().catch(() => undefined);
  }

  private dropDocument() {
    if (!this.doc) return;
    const current = this.refused ?? readBlocks(this.doc);
    const unsaved = this.baseline ? changesSince(this.baseline, current) : null;
    this.detachDoc?.();
    this.detachDoc = null;
    this.doc.destroy();
    this.doc = null;
    this.synced = false;
    this.epoch = null;
    this.baseline = null;
    this.refused = null;
    this.edited = false;
    this.offline = false;
    this.lost = false;
    this.received = this.sent;
    this.confirmed = [];
    this.refusedForGood = false;
    this.tooLarge = false;
    this.stopResend();
    this.held = [];
    this.status();
    this.notify();
    this.options.onDropped?.(unsaved);
  }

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
    if (data?.canEdit === false) {
      this.canEdit = false;
      this.status();
    }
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
      this.confirm();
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
      if (this.doc) this.refused ??= readBlocks(this.doc);
      this.status();
    }
    this.options.onError?.(data.message, data.code);
    // An error without a code answers a join that failed; the session does not try again until
    // the next connection.
    if (data.code ? JOIN_REFUSALS.has(data.code) : this.joining) {
      this.joining = false;
      this.dropDocument();
    }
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
      if (!this.synced || !this.socket.connected) {
        this.offline = true;
        return;
      }
      this.sendUpdate(update);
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
