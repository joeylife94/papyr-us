/**
 * Handing the page body between the two ways it can be saved. While a realtime document holds the
 * page only that document saves the body; otherwise the REST autosave does. These helpers carry
 * the person's edits across the change from REST to the document.
 */
import type { Block } from '@shared/schema';
import { changesSince } from '../../../shared/yjs-blocks';
import { normalizeBlockTree } from '../../../shared/block-tree';

/** Whether two block lists show the same body: the same blocks, in the same order. */
export function sameBody(a: Block[], b: Block[]): boolean {
  const left = normalizeBlockTree(a);
  const right = normalizeBlockTree(b);
  return (
    left.length === right.length &&
    left.every((block, at) => block.id === right[at].id) &&
    changesSince(left, right) === null
  );
}

/** Body edits the person made while the REST autosave was saving the body. */
export interface RestBody {
  /** What the body read as before those edits and after each of them, oldest first. */
  seen: Block[][];
  /** The body as the person has it now. */
  mine: Block[];
}

const SEEN_LIMIT = 100;

/** Adds one body edit that goes to REST; the oldest state (before any edit) is always kept. */
export function recordRestBody(held: RestBody | null, before: Block[], next: Block[]): RestBody {
  const seen = held ? [...held.seen, next] : [before, next];
  if (seen.length > SEEN_LIMIT) seen.splice(1, seen.length - SEEN_LIMIT);
  return { seen, mine: next };
}

/** The `beforeunload` answer while a realtime document holds body text the server does not have. */
export function confirmUnload(
  event: Pick<BeforeUnloadEvent, 'preventDefault' | 'returnValue'>,
  body: { owns: () => boolean; unreceived: () => boolean } | null
): void {
  if (!body?.owns() || !body.unreceived()) return;
  event.preventDefault();
  event.returnValue = '';
}

/** Runs `run` now and then at most once per `wait` ms; a call in between runs when it is over. */
export function throttled(run: () => void, wait: number): () => void {
  let waiting = false;
  let again = false;
  const fire = () => {
    run();
    waiting = true;
    setTimeout(() => {
      waiting = false;
      if (!again) return;
      again = false;
      fire();
    }, wait);
  };
  return () => {
    if (waiting) again = true;
    else fire();
  };
}
