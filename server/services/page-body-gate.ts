/**
 * One body write of a page at a time, in this process. A REST write holds the gate while it
 * decides whether a realtime document holds the body, writes, and hands the written body to
 * loaded documents; a realtime save holds it from reading the blocks it stores until they are
 * stored; a reload and a version restore hold it too. So none of them writes what it read before
 * another one's write.
 *
 * It is an in-memory promise chain: take it outside any transaction, and never take it again
 * while holding it.
 */
const tails = new Map<number, Promise<unknown>>();

export function withPageBodyGate<T>(pageId: number, run: () => Promise<T>): Promise<T> {
  const result = (tails.get(pageId) ?? Promise.resolve()).then(run);
  const tail = result
    .catch(() => undefined)
    .then(() => {
      if (tails.get(pageId) === tail) tails.delete(pageId);
    });
  tails.set(pageId, tail);
  return result;
}
