import logger from './logger.js';

/**
 * In-process notice that a user's page access may have shrunk, for example because they left a
 * team. Long-lived connections that checked page permissions once (the realtime collaboration
 * sockets) subscribe and check again, so the change applies to open sessions immediately rather
 * than at the next reconnect. Only sockets connected to this process are reached.
 */
type PageAccessListener = (userId: number) => Promise<void>;

const listeners = new Set<PageAccessListener>();

export function onPageAccessChanged(listener: PageAccessListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Resolves once every subscriber has re-checked; a failing subscriber is logged, not thrown. */
export async function notifyPageAccessChanged(userId: number): Promise<void> {
  const results = await Promise.allSettled([...listeners].map((listener) => listener(userId)));
  for (const result of results) {
    if (result.status === 'rejected') {
      logger.error('Failed to re-check page access after an access change', {
        userId,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  }
}

/**
 * In-process notice that who may read or edit one page changed for people who are not named by
 * an account (the page's public access was lowered or removed). Open realtime sessions on that
 * page, of any account or none, check their access again.
 */
type PageGrantsListener = (pageId: number) => Promise<void>;

const pageListeners = new Set<PageGrantsListener>();

export function onPageGrantsChanged(listener: PageGrantsListener): () => void {
  pageListeners.add(listener);
  return () => {
    pageListeners.delete(listener);
  };
}

/** Resolves once every subscriber has re-checked; a failing subscriber is logged, not thrown. */
export async function notifyPageGrantsChanged(pageId: number): Promise<void> {
  const results = await Promise.allSettled([...pageListeners].map((listener) => listener(pageId)));
  for (const result of results) {
    if (result.status === 'rejected') {
      logger.error('Failed to re-check page access after a page grant change', {
        pageId,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  }
}

/**
 * In-process notice that a page came back from the trash. Open realtime documents of that page
 * re-read it from the database (so a document that stopped saving while the page was trashed
 * neither keeps nor writes back what it held) and their editors get their edit right back.
 */
const restoredListeners = new Set<PageGrantsListener>();

export function onPageRestored(listener: PageGrantsListener): () => void {
  restoredListeners.add(listener);
  return () => {
    restoredListeners.delete(listener);
  };
}

/** Resolves once every subscriber has finished; a failing subscriber is logged, not thrown. */
export async function notifyPageRestored(pageId: number): Promise<void> {
  const results = await Promise.allSettled(
    [...restoredListeners].map((listener) => listener(pageId))
  );
  for (const result of results) {
    if (result.status === 'rejected') {
      logger.error('Failed to reopen realtime documents after a page restore', {
        pageId,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  }
}

/**
 * In-process notice that a user's sessions from before now have ended (their password changed).
 * Long-lived connections verified their session once, so they close and have to connect again,
 * with a session that is checked anew. Only connections to this process are reached.
 */
const sessionListeners = new Set<PageAccessListener>();

/**
 * A connection is not among the open ones while its session is still being checked, so the notice
 * cannot reach it. Its handshake takes a mark first and asks afterwards whether the account's
 * sessions ended since. The last end per account is kept, for a bounded number of accounts: a
 * mark older than a dropped entry counts as ended, and the client connects again.
 */
export const SESSION_END_RECORDS = 1000;
let sessionEnds = 0;
let droppedEnds = 0;
const lastSessionEnd = new Map<number, number>();

export const sessionEndMark = (): number => sessionEnds;

export function sessionsEndedSince(userId: number, mark: number): boolean {
  return mark < droppedEnds || (lastSessionEnd.get(userId) ?? 0) > mark;
}

export function onSessionsEnded(listener: PageAccessListener): () => void {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

/** Resolves once every subscriber has finished; a failing subscriber is logged, not thrown. */
export async function notifySessionsEnded(userId: number): Promise<void> {
  // Recorded before anything is awaited. Re-inserted, so the oldest entry is the first.
  lastSessionEnd.delete(userId);
  lastSessionEnd.set(userId, ++sessionEnds);
  if (lastSessionEnd.size > SESSION_END_RECORDS) {
    const [oldest, end] = lastSessionEnd.entries().next().value!;
    lastSessionEnd.delete(oldest);
    droppedEnds = end;
  }
  const results = await Promise.allSettled(
    [...sessionListeners].map((listener) => listener(userId))
  );
  for (const result of results) {
    if (result.status === 'rejected') {
      logger.error('Failed to close realtime connections after sessions ended', {
        userId,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  }
}
