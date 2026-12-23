/**
 * Block anchors and resolved state of comment threads (WP15).
 *
 * - A thread is anchored to a block id of the page's stored blocks; the short excerpt of the
 *   block's text is taken here from the stored block, never from the request.
 * - A reply belongs to its thread: it is listed with the anchor and the resolved state of the
 *   top-level comment it answers.
 * - Whether the anchored block still exists is computed from the page's current blocks.
 */

import { blocksForPage } from '../../shared/block-markdown.js';

export const BLOCK_EXCERPT_MAX = 200;
export const BLOCK_ID_MAX = 200;

interface StoredBlock {
  id?: unknown;
  content?: unknown;
}

/**
 * The blocks a page shows (stored blocks, or the ones seeded from its content): the ids a thread
 * may be anchored to. A page that cannot be read (in the trash) has none.
 */
export function blocksOfPage(
  page: { id: number; blocks?: unknown; content?: string | null } | undefined
): unknown[] {
  return page ? blocksForPage(page) : [];
}

/** A comment as it is answered to a caller: the resolver's account id is not part of it. */
export function publicComment<T extends { resolvedByUserId?: unknown }>(
  comment: T
): Omit<T, 'resolvedByUserId'> {
  const { resolvedByUserId: _resolvedBy, ...rest } = comment;
  return rest;
}

/** The blocks of a page as an array; anything else is no blocks. */
export function pageBlocks(blocks: unknown): StoredBlock[] {
  return Array.isArray(blocks)
    ? blocks.filter((block): block is StoredBlock => !!block && typeof block === 'object')
    : [];
}

/** The stored block with this id, or undefined. */
export function findBlock(blocks: unknown, blockId: string): StoredBlock | undefined {
  return pageBlocks(blocks).find((block) => block.id === blockId);
}

/** At most 200 characters of the block's text, whitespace collapsed; null when it has none. */
export function blockExcerptOf(block: StoredBlock): string | null {
  const text = typeof block.content === 'string' ? block.content.replace(/\s+/g, ' ').trim() : '';
  if (text === '') return null;
  return Array.from(text).slice(0, BLOCK_EXCERPT_MAX).join('');
}

/** An id given to a block of a page that has no stored blocks (shared/block-markdown blocksForPage). */
const SEEDED_BLOCK_ID = /^block_seed_\d+_\d+$/;

/**
 * Whether a thread's anchor still points at its block. An id of a stored block keeps naming its
 * block, whatever its text becomes. While the page has no stored blocks, an id names a position in
 * the page's content, so it holds only while the block at that position has the same excerpt it
 * had when the thread was made; when the content has shifted, the thread's block is gone and the
 * thread is not attached to the block that took its place.
 */
function anchorStillHolds(
  block: StoredBlock | undefined,
  storedExcerpt: string | null,
  stored: boolean
): boolean {
  if (!block) return false;
  return stored || blockExcerptOf(block) === storedExcerpt;
}

interface PageBody {
  id: number;
  blocks?: unknown;
  content?: string | null;
}

/** Whether the page's blocks are stored, and not only seeded from its content. */
export function hasStoredBlocks(page: { blocks?: unknown } | undefined): boolean {
  return Array.isArray(page?.blocks) && page.blocks.length > 0;
}

/**
 * The threads whose seeded anchor does not hold on `page`, a page about to get its first stored
 * blocks. From then on an id is taken at its word, so these must stop naming one: the block now at
 * their position is not the one they were made on.
 */
export function threadsOffTheirBlock<
  T extends { blockId: string | null; blockExcerpt: string | null },
>(threads: T[], page: PageBody): T[] {
  const byId = new Map(pageBlocks(blocksOfPage(page)).map((block) => [block.id, block]));
  return threads.filter(
    ({ blockId, blockExcerpt }) =>
      blockId !== null &&
      SEEDED_BLOCK_ID.test(blockId) &&
      !anchorStillHolds(byId.get(blockId), blockExcerpt, false)
  );
}

export interface ThreadRow {
  id: number;
  parentId: number | null;
  blockId: string | null;
  blockExcerpt: string | null;
  resolvedAt: Date | null;
  resolvedByUserId?: number | null;
  /** Current name of the account that resolved the thread; null when none or not shown. */
  resolvedByName?: string | null;
}

/**
 * Adds the thread fields to a comment row: the anchor and resolved state of its thread (a reply
 * takes its parent's), the resolver by name only, and whether the anchored block still exists.
 */
export function withThreadFields<T extends ThreadRow>(
  rows: T[],
  page: PageBody | undefined
): Array<
  Omit<T, 'resolvedByUserId' | 'resolvedByName'> & {
    resolvedBy: string | null;
    blockExists: boolean;
  }
> {
  const roots = new Map<number, T>();
  for (const row of rows) if (row.parentId == null) roots.set(row.id, row);
  const byId = new Map(pageBlocks(blocksOfPage(page)).map((block) => [block.id, block]));
  const stored = hasStoredBlocks(page);
  return rows.map((row) => {
    const thread = row.parentId == null ? row : (roots.get(row.parentId) ?? null);
    const { resolvedByUserId: _id, resolvedByName: _name, ...rest } = row;
    const blockId = thread?.blockId ?? null;
    const resolvedAt = thread?.resolvedAt ?? null;
    return {
      ...rest,
      blockId,
      blockExcerpt: thread?.blockExcerpt ?? null,
      resolvedAt,
      resolvedBy: resolvedAt ? (thread?.resolvedByName ?? 'Unknown User') : null,
      blockExists:
        blockId !== null &&
        anchorStillHolds(byId.get(blockId), thread?.blockExcerpt ?? null, stored),
    };
  });
}
