import type { Block, PageCover, WikiPage } from '@shared/schema';
import { jsonEqual } from '@shared/json-equal';
import { sameBody } from './body-handover';
import { initialBlocksFor } from './page-content';

/**
 * The autosave state machine of one open page (issue #103 E2, WP1), kept apart from React so it
 * can be tested with a mocked `fetch` and fake timers; `usePageAutosave` wraps it.
 *
 * Edits are merged into one pending patch and sent about a second after typing stops, or at
 * least every five seconds while it continues. Every save names the revision the editor last knew
 * (`baseRevision`). When the server refuses a save because the stored page moved on (409), the
 * answer carries the page as it is now, and the controller compares it, field by field, with what
 * this editor last knew of the stored page:
 *
 * - No field the person is writing changed on the server: nobody touched what they write. The
 *   other fields are adopted (the view shows them first), the new revision becomes the base and
 *   the same patch is sent again, without a notice. This happens once per patch: a second refusal
 *   in a row becomes a conflict, never a loop.
 * - A field being written also changed on the server: a conflict. Autosaving stops and `conflict`
 *   says which fields collide. Edits made meanwhile are only collected. The person then chooses
 *   `keepMine()` (adopt what else changed, then save over the collided fields on the new
 *   revision) or `loadLatest()` (drop the edits and show the current page). Whichever is chosen,
 *   the title and body typed so far were sent once more on the old base, which the server refuses
 *   and records as a version, so they can be recovered; leaving the page does the same.
 *
 * The server refuses every stale write exactly as before; nothing is merged there.
 */

/** Fields the autosave endpoint accepts (see PUT /api/pages/:id/autosave). */
export interface AutosavePatch {
  title?: string;
  blocks?: Block[];
  tags?: string[];
  folder?: string;
  /** One emoji, or null to remove the icon (issue #103 E4). */
  icon?: string | null;
  /** A preset or uploaded image cover, or null to remove it (issue #134). */
  cover?: PageCover | null;
}

export type PageField = keyof AutosavePatch;

const PAGE_FIELDS: PageField[] = ['title', 'blocks', 'tags', 'folder', 'icon', 'cover'];

/** Per field, a short token of its stored value (the server computes them, see page-revision.ts). */
export type FieldRevisions = Partial<Record<PageField, string>>;

/** A page as the server answers reads: the stored fields plus the revisions saves are based on. */
export type PageWithRevision = WikiPage & {
  revision?: string;
  fieldRevisions?: FieldRevisions;
};

export type AutosaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error' | 'conflict';

/** The server refused a save because the page changed after the revision it was based on. */
export interface SaveConflict {
  /** The page as it is stored now. */
  page: PageWithRevision;
  currentRevision: string;
  /** The fields this editor is writing (or has focus in) that also changed in the stored page. */
  fields: PageField[];
  /**
   * Of `fields`, those the person actually changed (their edit is waiting to be saved). A field
   * that collides only because their focus is in it has nothing of theirs to keep: "keep mine"
   * takes it from the stored page, and the notice shows it as changed elsewhere only.
   */
  mine: PageField[];
  /** Refused because the page's realtime document holds the body, not because it changed. */
  realtimeOpen?: boolean;
}

export interface AutosaveSnapshot {
  status: AutosaveStatus;
  savedAt: Date | null;
  conflict: SaveConflict | null;
}

export interface AutosaveHandlers {
  /** Called with the server's answer after each successful save. */
  onSaved?: (result: { id: number; slug: string; title: string }) => void;
  /**
   * The stored page differs from what the editor shows in `fields`, which the person is not
   * writing: show these values of `page` now (before anything is saved on top of them).
   */
  adopt?: (page: PageWithRevision, fields: PageField[]) => void;
  /**
   * Fields the person is writing right now without having emitted them yet (their focus is inside
   * the body editor, which may hold input it has not reported). They count as written when a
   * refusal is decided, so such a field is never silently replaced.
   */
  writing?: () => PageField[];
  /**
   * The server refused a body because people are in the page's realtime document, and kept it in
   * the page's history.
   */
  onBodyKept?: () => void;
}

export interface AutosaveOptions {
  pageId: number;
  /** The page as the editor loaded it (from a fresh read). */
  page?: Pick<PageWithRevision, 'revision' | 'fieldRevisions'>;
  /**
   * Whether every save names its base revision. Off while realtime collaboration is on: the
   * collaboration server saves the body, so only a save that carries the body names one.
   */
  guarded?: boolean;
  fetchImpl?: typeof fetch;
}

export const IDLE_DELAY_MS = 1000;
export const MAX_WAIT_MS = 5000;
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 30000;

/** Fields of `page` that differ from what the editor last knew; unknown counts as different. */
export function changedSince(
  known: FieldRevisions | undefined,
  page: PageWithRevision
): PageField[] {
  return PAGE_FIELDS.filter((field) => {
    const before = known?.[field];
    const now = page.fieldRevisions?.[field];
    return before === undefined || now === undefined || before !== now;
  });
}

/** Whether the stored `page` already holds `value` for `field` (the same comparison as the echo guard). */
function storedEquals(field: PageField, value: unknown, page: PageWithRevision): boolean {
  const metadata = page.metadata as { cover?: unknown } | null | undefined;
  switch (field) {
    case 'icon':
      return (value ?? null) === (page.icon ?? null);
    case 'cover':
      return jsonEqual(value ?? null, metadata?.cover ?? null);
    default:
      return jsonEqual(value, (page as Record<string, unknown>)[field]);
  }
}

export type RefusalDecision =
  | {
      kind: 'rebase';
      /** Changed in the stored page, not written here: show these before resending. */
      adopt: PageField[];
      /** Written here and already stored with the same value: nothing to resend for them. */
      settled: PageField[];
    }
  | { kind: 'conflict'; fields: PageField[] };

/**
 * What to do with a save the server refused because the stored page moved on, given what the
 * editor last knew of it (`known`), the page in the refusal and the patch that was refused. Pure,
 * so the editor and the new-page screen decide alike.
 *
 * - A field that is written (in the patch, or being typed: `writing`) and changed in the stored
 *   page collides, unless the stored value already equals the written one (an earlier save whose
 *   answer was lost): that field is settled and not resent.
 * - Nothing collides and `canRebase`: adopt the other changed fields and send the rest again.
 * - Otherwise a conflict; when nothing collides (a second refusal in a row) it lists what changed.
 */
export function decideRefusal(input: {
  known: FieldRevisions | undefined;
  page: PageWithRevision;
  patch: AutosavePatch;
  writing?: PageField[];
  canRebase: boolean;
}): RefusalDecision {
  const { known, page, patch, canRebase } = input;
  const writing = input.writing ?? [];
  const changed = changedSince(known, page);
  const inPatch = Object.keys(patch) as PageField[];
  const written = [...new Set([...inPatch, ...writing])];
  const settled = changed.filter(
    (field) =>
      inPatch.includes(field) && !writing.includes(field) && storedEquals(field, patch[field], page)
  );
  const colliding = changed.filter((field) => written.includes(field) && !settled.includes(field));
  if (colliding.length === 0 && (canRebase || settled.length > 0)) {
    // Settling alone is no retry: only a resend of the rest uses up the one automatic re-base.
    return {
      kind: 'rebase',
      adopt: changed.filter((field) => !written.includes(field)),
      settled,
    };
  }
  return { kind: 'conflict', fields: colliding.length > 0 ? colliding : changed };
}

export class AutosaveController {
  handlers: AutosaveHandlers = {};
  guarded: boolean;
  private readonly pageId: number;
  private readonly fetchImpl: typeof fetch;
  private snapshot: AutosaveSnapshot = { status: 'idle', savedAt: null, conflict: null };
  private listeners = new Set<() => void>();
  private base: string | undefined;
  private known: FieldRevisions | undefined;
  private pending: AutosavePatch = {};
  private hasPending = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private maxTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private autoRebases = 0;
  /** Set by a silent re-base until its resend has gone out (or been stopped). */
  private rebased: {
    page: PageWithRevision;
    revision: string;
    adopted: PageField[];
    carried: PageField[];
  } | null = null;
  private mounted = true;
  // A realtime document saves the body: a body save that fails here is not sent again
  private bodyElsewhere = false;
  private inFlight: Promise<void> | null = null;

  constructor(options: AutosaveOptions) {
    this.pageId = options.pageId;
    this.guarded = options.guarded ?? true;
    this.base = options.page?.revision;
    this.known = options.page?.fieldRevisions;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  get hasPendingEdits() {
    return this.hasPending;
  }

  setMounted(mounted: boolean) {
    this.mounted = mounted;
  }

  private set(next: Partial<AutosaveSnapshot>) {
    this.snapshot = { ...this.snapshot, ...next };
    this.listeners.forEach((listener) => listener());
  }

  private clearTimers() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.maxTimer) clearTimeout(this.maxTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.idleTimer = this.maxTimer = this.retryTimer = undefined;
  }

  /** Merge an edit into the pending patch and schedule a save. */
  queue(patch: AutosavePatch) {
    if (patch.blocks !== undefined) this.bodyElsewhere = false;
    this.pending = { ...this.pending, ...patch };
    this.hasPending = true;
    const open = this.snapshot.conflict;
    if (open) {
      // While a conflict waits for a decision, edits are only collected; what collides may grow.
      const next = this.conflictOf(
        open.page,
        open.currentRevision,
        this.collidingFields(open.page)
      );
      if (next.fields.join() !== open.fields.join() || next.mine.join() !== open.mine.join()) {
        this.set({ conflict: { ...next, realtimeOpen: open.realtimeOpen } });
      }
      return;
    }
    this.set({ status: 'pending' });
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.send(false), IDLE_DELAY_MS);
    if (!this.maxTimer) this.maxTimer = setTimeout(() => void this.send(false), MAX_WAIT_MS);
  }

  flush() {
    return this.send(false);
  }

  /**
   * A realtime document now saves the body: what is pending of it is not sent, because the
   * document takes it or hands it back. A body save already under way is not sent again.
   */
  releaseBody() {
    this.bodyElsewhere = true;
    this.discardBody();
    const open = this.snapshot.conflict;
    if (!open) return;
    const fields = open.fields.filter((field) => field !== 'blocks');
    if (fields.length > 0) {
      const mine = open.mine.filter((field) => field !== 'blocks');
      this.set({ conflict: { ...open, fields, mine } });
      return;
    }
    this.set({ conflict: null, status: this.hasPending ? 'pending' : 'idle' });
    if (this.hasPending) void this.send(false);
  }

  /** Drop the unsent body: something else decides what the stored body becomes. */
  discardBody() {
    delete this.pending.blocks;
    this.hasPending = Object.keys(this.pending).length > 0;
    if (!this.hasPending) {
      this.clearTimers();
      if (this.snapshot.status === 'pending') this.set({ status: 'idle' });
    }
  }

  /**
   * The stored page was read again after a realtime document was dropped: show the fields that
   * changed (none that wait to be saved, nor `keep`) and base the next saves on it.
   */
  adoptStored(page: PageWithRevision, keep: PageField[] = []) {
    const skip = new Set<string>([...Object.keys(this.pending), ...keep]);
    this.handlers.adopt?.(
      page,
      changedSince(this.known, page).filter((field) => !skip.has(field))
    );
    this.base = page.revision;
    this.known = page.fieldRevisions;
  }

  /**
   * Keep a body the realtime server does not have. The page is read again: if it still holds what
   * the server last had from this editor, nobody changed it since and the body is written on that
   * revision. Otherwise the save names a base that is refused, and the server keeps the text as a
   * version ('kept'); 'held' when it is kept because the page's realtime document holds the body.
   */
  async keepBody(
    blocks: Block[],
    confirmed: Block[]
  ): Promise<'stored' | 'written' | 'kept' | 'held' | 'failed'> {
    try {
      const read = await this.fetchImpl(`/api/pages/${this.pageId}`, { credentials: 'include' });
      if (!read.ok) return 'failed';
      const page: PageWithRevision = await read.json();
      const stored = initialBlocksFor(page);
      if (sameBody(stored, blocks)) return 'stored';
      const unchanged = sameBody(stored, confirmed) && page.revision;
      const res = await this.fetchImpl(`/api/pages/${this.pageId}/autosave`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ blocks, baseRevision: unchanged || 'unconfirmed' }),
        credentials: 'include',
      });
      if (res.status === 409) {
        const refused = await res.json().catch(() => null);
        return refused?.realtimeOpen ? 'held' : 'kept';
      }
      return res.ok ? 'written' : 'failed';
    } catch {
      return 'failed';
    }
  }

  /**
   * Saves what is pending now and says whether everything typed so far is stored (false: the save
   * failed, was refused, or more was typed meanwhile).
   */
  async flushSaved(): Promise<boolean> {
    if (this.inFlight) await this.inFlight;
    await this.send(false);
    // A silent re-base scheduled its resend: follow it through instead of reporting it unsaved.
    if (this.rebased) await this.send(false);
    return !this.hasPending && !this.snapshot.conflict;
  }

  async send(keepalive = false): Promise<void> {
    if (this.snapshot.conflict || !this.hasPending) return;
    // Serialize saves so an older patch can never land after a newer one.
    if (this.inFlight) await this.inFlight;
    if (this.snapshot.conflict || !this.hasPending) return;
    // The resend after a silent re-base carries only the fields that were refused. If the patch
    // has gained a field that was just taken over from the stored page, what it holds was
    // computed from the body before that: no silent resend, the person decides.
    const rebased = this.rebased;
    this.rebased = null;
    if (rebased) {
      const gained = rebased.adopted.filter(
        (field) => field in this.pending && !rebased.carried.includes(field)
      );
      if (gained.length > 0) {
        this.clearTimers();
        this.set({
          status: 'conflict',
          conflict: this.conflictOf(rebased.page, rebased.revision, gained),
        });
        return;
      }
    }
    const body = this.pending;
    this.pending = {};
    this.hasPending = false;
    this.clearTimers();
    this.set({ status: 'saving' });
    const run = this.attempt(body, keepalive);
    this.inFlight = run;
    await run;
    this.inFlight = null;
  }

  /** Whether a save of `body` names its base revision. */
  private names(body: AutosavePatch) {
    return this.guarded || body.blocks !== undefined;
  }

  private request(body: AutosavePatch, keepalive: boolean) {
    const base = this.names(body) ? this.base : undefined;
    return this.fetchImpl(`/api/pages/${this.pageId}/autosave`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(base ? { ...body, baseRevision: base } : body),
      credentials: 'include',
      keepalive,
    });
  }

  private async attempt(body: AutosavePatch, keepalive: boolean) {
    try {
      const res = await this.request(body, keepalive);
      if (res.status === 409) {
        const refused = await res.json().catch(() => null);
        if (refused?.code === 'page_revision_conflict' && refused.page) {
          const revision = String(refused.currentRevision);
          if (refused.realtimeOpen && !this.bodyElsewhere) {
            this.heldByDocument(body, refused.page, revision);
          } else this.refused(body, refused.page, revision);
          return;
        }
      }
      if (!res.ok) throw new Error(`autosave ${res.status}`);
      const result = await res.json();
      if (this.names(body)) {
        if (typeof result.revision === 'string') this.base = result.revision;
        if (result.fieldRevisions) this.known = result.fieldRevisions;
      } else if (result.fieldRevisions) {
        // Saved without a base: the answer also covers changes this editor has not seen, so only
        // what was written here becomes known
        const written = Object.keys(body) as PageField[];
        const answered = result.fieldRevisions as FieldRevisions;
        // Nothing else changed since this editor last knew the page: the new revision is safe
        if (
          typeof result.revision === 'string' &&
          PAGE_FIELDS.every((f) => written.includes(f) || answered[f] === this.known?.[f])
        ) {
          this.base = result.revision;
        }
        this.known = { ...this.known };
        for (const field of written) this.known[field] = result.fieldRevisions[field];
      }
      this.failures = 0;
      this.autoRebases = 0;
      this.set({ savedAt: new Date(), status: this.hasPending ? 'pending' : 'saved' });
      this.handlers.onSaved?.(result);
    } catch {
      // Put the failed edits back under any newer ones so a retry sends both.
      this.pending = { ...body, ...this.pending };
      if (this.bodyElsewhere) delete this.pending.blocks;
      this.hasPending = Object.keys(this.pending).length > 0;
      if (!this.hasPending) {
        this.set({ status: 'idle' });
        return;
      }
      this.set({ status: 'error' });
      // Retry on its own, so the last edits are saved even if the user stops typing.
      if (this.mounted) {
        this.failures += 1;
        const delay = Math.min(RETRY_BASE_MS * 2 ** (this.failures - 1), RETRY_MAX_MS);
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => void this.send(false), delay);
      }
    }
  }

  /** The fields being written that also changed in `page`; if none, whatever changed. */
  private collidingFields(page: PageWithRevision): PageField[] {
    const changed = changedSince(this.known, page);
    const written = [
      ...new Set([...(Object.keys(this.pending) as PageField[]), ...this.writingNow()]),
    ];
    const colliding = changed.filter((field) => written.includes(field));
    return colliding.length > 0 ? colliding : changed;
  }

  private conflictOf(
    page: PageWithRevision,
    currentRevision: string,
    fields: PageField[]
  ): SaveConflict {
    return {
      page,
      currentRevision,
      fields,
      mine: fields.filter((field) => field in this.pending),
    };
  }

  private writingNow(): PageField[] {
    return this.handlers.writing?.() ?? [];
  }

  /**
   * Sending it again would be refused again, so this waits for the person like any conflict:
   * edits are collected, and "keep mine" succeeds once nobody else is in the document.
   */
  private heldByDocument(body: AutosavePatch, page: PageWithRevision, currentRevision: string) {
    this.pending = { ...body, ...this.pending };
    this.hasPending = true;
    this.failures = 0;
    this.clearTimers();
    this.set({
      status: 'conflict',
      conflict: { ...this.conflictOf(page, currentRevision, ['blocks']), realtimeOpen: true },
    });
    this.handlers.onBodyKept?.();
  }

  private refused(body: AutosavePatch, page: PageWithRevision, currentRevision: string) {
    const merged: AutosavePatch = { ...body, ...this.pending };
    this.failures = 0;
    this.clearTimers();
    if (this.bodyElsewhere) {
      delete merged.blocks;
      if (Object.keys(merged).length === 0) {
        this.pending = {};
        this.hasPending = false;
        this.set({ status: 'idle' });
        return;
      }
    }
    const decision = decideRefusal({
      known: this.known,
      page,
      patch: merged,
      writing: this.writingNow().filter((field) => !(this.bodyElsewhere && field === 'blocks')),
      canRebase: this.autoRebases < 1,
    });
    if (decision.kind === 'rebase') {
      // Nobody touched what is being written: take over the rest and send what is left again.
      for (const field of decision.settled) delete merged[field];
      const carried = Object.keys(merged) as PageField[];
      this.pending = merged;
      this.hasPending = carried.length > 0;
      this.handlers.adopt?.(page, decision.adopt);
      this.base = currentRevision;
      this.known = page.fieldRevisions;
      if (!this.hasPending) {
        this.set({ status: 'saved' });
        return;
      }
      this.autoRebases += 1;
      this.rebased = { page, revision: currentRevision, adopted: decision.adopt, carried };
      this.set({ status: 'pending' });
      this.idleTimer = setTimeout(() => void this.send(false), 0);
      return;
    }
    this.pending = merged;
    this.hasPending = true;
    this.set({
      status: 'conflict',
      conflict: this.conflictOf(page, currentRevision, decision.fields),
    });
  }

  /**
   * Save the unsent edits on top of the current page. What else changed in the stored page is
   * shown first, so that after this the screen and the stored page agree in every field.
   */
  keepMine() {
    const open = this.snapshot.conflict;
    if (!open) return;
    // Only what the person changed (their edit is pending) is written. Everything else that
    // changed in the stored page, a field they merely had focus in included, is taken from it,
    // exactly as "load latest" would, so the screen and the stored page agree afterwards.
    const written = new Set(Object.keys(this.pending) as PageField[]);
    this.handlers.adopt?.(
      open.page,
      changedSince(this.known, open.page).filter((field) => !written.has(field))
    );
    this.base = open.currentRevision;
    this.known = open.page.fieldRevisions;
    this.autoRebases = 0;
    this.hasPending = Object.keys(this.pending).length > 0;
    this.set({ conflict: null, status: 'pending' });
    void this.send(false);
  }

  /**
   * Send the title and body typed so far once more on the old base. The server refuses it and
   * records the refused text as a version; nothing is written. Best effort.
   */
  private async preserveRefused(keepalive: boolean) {
    if (!this.snapshot.conflict || !this.hasPending) return;
    if (this.pending.title === undefined && this.pending.blocks === undefined) return;
    try {
      await this.request(this.pending, keepalive);
    } catch {
      // The text is still on screen; nothing more can be done from here.
    }
  }

  /** Drop the unsent edits and return the page as it is stored now, to show in their place. */
  async loadLatest(): Promise<PageWithRevision | null> {
    const open = this.snapshot.conflict;
    if (!open) return null;
    await this.preserveRefused(false);
    let latest = open.page;
    try {
      const res = await this.fetchImpl(`/api/pages/${this.pageId}`, { credentials: 'include' });
      if (res.ok) latest = await res.json();
    } catch {
      // Show the page as of the refusal rather than nothing.
    }
    this.reset(latest);
    return latest;
  }

  /** Drop unsent edits and take `page` as what the editor shows (after a restore or a reload). */
  reset(page?: Pick<PageWithRevision, 'revision' | 'fieldRevisions'>) {
    this.pending = {};
    this.hasPending = false;
    this.failures = 0;
    this.autoRebases = 0;
    this.rebased = null;
    this.clearTimers();
    if (page) {
      this.base = page.revision;
      this.known = page.fieldRevisions;
    }
    this.set({ status: 'idle', conflict: null });
  }

  /**
   * Leaving the page: whatever was typed and is not stored ends up stored or, when it collides
   * with a change made elsewhere, in a "Not saved" version, whichever order the answers come in.
   * A save that is still in flight is waited for first, because its answer (a refusal) decides
   * which of the two the newer text needs.
   */
  leave() {
    const done = (async () => {
      if (this.inFlight) await this.inFlight;
      if (!this.snapshot.conflict) await this.send(true);
      // The save just sent (or the one awaited) may have been refused on a colliding field.
      if (this.snapshot.conflict) await this.preserveRefused(true);
    })();
    return done.finally(() => {
      void this.fetchImpl(`/api/pages/${this.pageId}/checkpoint`, {
        method: 'POST',
        credentials: 'include',
        keepalive: true,
      }).catch(() => undefined);
    });
  }

  /** The page view is gone; the final flush is the last attempt, with no retries after it. */
  dispose() {
    this.mounted = false;
    return this.leave();
  }
}
