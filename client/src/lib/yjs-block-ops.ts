import type * as Y from 'yjs';
import type { Block } from '@shared/schema';
import { blockIndent, normalizeBlockTree } from '@shared/block-tree';
import {
  LOCAL_ORIGIN,
  deleteBlock,
  insertBlock,
  moveBlocks,
  readBlocks,
  setBlockIndent,
  updateBlock,
  visibleBlockIds,
} from '@shared/yjs-blocks';
import { movedSubtree, type SubtreeMove } from './block-order';

/**
 * Edits of the shared document (shared/yjs-blocks.ts) that carry nesting (WP11,
 * shared/block-tree.ts). Each is one Yjs transaction, so collaborators apply it as one update and
 * undo takes it back as one step. They only touch the order and the `indent` of the blocks
 * concerned, so text typed into the same blocks meanwhile is kept. A consistent tree is never
 * written back: `parentId` is recomputed wherever the list is shown (the editor) or saved (the
 * server).
 */

/**
 * Applies `change` (an indent or outdent of a block and the blocks under it, same length) to the
 * list as every view shows it, and writes only the levels the change itself moved. A block whose
 * stored level differs from the view only because the view normalises it (for example a child
 * whose parent was deleted) is not written by an edit of another block.
 */
export function editTree(doc: Y.Doc, change: (blocks: Block[]) => Block[]): boolean {
  const view = normalizeBlockTree(readBlocks(doc));
  const next = change(view);
  if (next === view || next.length !== view.length) return false;
  const shifted = next.filter((block, at) => blockIndent(block) !== blockIndent(view[at]));
  if (shifted.length === 0) return false;
  doc.transact(() => {
    for (const block of shifted) setBlockIndent(doc, block.id, blockIndent(block));
  }, LOCAL_ORIGIN);
  return true;
}

/** Moves a block and the blocks nested under it (see `SubtreeMove`), at the level it lands on. */
export function moveBlockRange(doc: Y.Doc, move: SubtreeMove): boolean {
  const { from, count, to } = move;
  const view = normalizeBlockTree(readBlocks(doc));
  if (count < 1 || from === to || from < 0 || from + count > view.length) return false;
  const moved = movedSubtree(view, move);
  doc.transact(() => {
    moveBlocks(
      doc,
      moved.map((block) => block.id),
      to
    );
    for (const block of moved) setBlockIndent(doc, block.id, blockIndent(block));
  }, LOCAL_ORIGIN);
  return true;
}

/**
 * Makes the document read as `next`, block by block in one transaction: blocks that stay keep
 * their identity, so their text is edited rather than replaced.
 */
export function writeBlocks(doc: Y.Doc, next: Block[]): void {
  const wanted = new Set(next.map((block) => block.id));
  doc.transact(() => {
    for (const id of visibleBlockIds(doc)) if (!wanted.has(id)) deleteBlock(doc, id);
    next.forEach((block, at) => {
      const { id, order: _order, indent: _indent, parentId: _parent, ...patch } = block;
      if (!updateBlock(doc, id, patch)) insertBlock(doc, at, block);
      else if (visibleBlockIds(doc)[at] !== id) moveBlocks(doc, [id], at);
      setBlockIndent(doc, id, blockIndent(block));
    });
  }, LOCAL_ORIGIN);
}
