import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { Block } from '../../shared/schema';
import { normalizeBlockTree, shiftSubtree } from '../../shared/block-tree';
import {
  changesSince,
  createUndoManager,
  deleteBlock,
  insertBlock,
  readBlocks,
  seedBlocks,
  updateBlock,
} from '../../shared/yjs-blocks';
import { subtreeStep } from '../../client/src/lib/block-order';
import { editTree, moveBlockRange } from '../../client/src/lib/yjs-block-ops';

// WP11 on the shared document of shared/yjs-blocks.ts: `indent` is a field of the block's map, so
// two editors see the same structure, and nesting, moving and typing at the same time all survive,
// also in the same block.

const block = (id: string, indent = 0, content = id): Block =>
  ({
    id,
    type: id.startsWith('t') ? 'toggle' : 'paragraph',
    content,
    properties: {},
    order: 0,
    children: [],
    ...(indent ? { indent } : {}),
  }) as Block;

function pair(initial: Block[]) {
  const a = new Y.Doc();
  const b = new Y.Doc();
  seedBlocks(a, normalizeBlockTree(initial));
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  const sync = () => {
    const toB = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
    const toA = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
    Y.applyUpdate(b, toB);
    Y.applyUpdate(a, toA);
    expect(readBlocks(a)).toEqual(readBlocks(b));
  };
  return { a, b, sync };
}

/** What an editor shows: the tree as the view derives it (`parentId` is never written back). */
const shape = (doc: Y.Doc) =>
  normalizeBlockTree(readBlocks(doc)).map(
    (b) => `${b.id}:${b.indent ?? 0}${b.parentId ? `>${b.parentId}` : ''}:${b.content}`
  );

const shift = (doc: Y.Doc, id: string, delta: 1 | -1) =>
  editTree(doc, (blocks) =>
    shiftSubtree(
      blocks,
      blocks.findIndex((b) => b.id === id),
      delta
    )
  );

const updatesOf = (doc: Y.Doc) => {
  let count = 0;
  doc.on('update', () => (count += 1));
  return () => count;
};

describe('nesting in the shared block list', () => {
  const start = [block('t1'), block('a', 1), block('b', 1), block('c'), block('d')];

  it('carries indent to the other editor, whose view derives the parent', () => {
    const { a, b, sync } = pair(start);
    shift(a, 'c', 1);
    sync();
    expect(shape(b)).toEqual(['t1:0:t1', 'a:1>t1:a', 'b:1>t1:b', 'c:1>t1:c', 'd:0:d']);
  });

  it('outdents back to the top level, leaving no indent behind', () => {
    const { a, b, sync } = pair(start);
    shift(a, 'b', -1);
    sync();
    expect(shape(b).slice(0, 3)).toEqual(['t1:0:t1', 'a:1>t1:a', 'b:0:b']);
    expect(readBlocks(b)[2]).not.toHaveProperty('indent');
  });

  it('keeps the text typed into a block while another editor nests that same block', () => {
    const { a, b, sync } = pair(start);
    shift(a, 'd', 1);
    updateBlock(b, 'd', { content: 'd typed meanwhile' });
    sync();
    expect(shape(a)[4]).toBe('d:1>c:d typed meanwhile');
  });

  it('keeps both when two editors nest different blocks at the same time', () => {
    const { a, b, sync } = pair([block('x'), block('y'), block('z'), block('w')]);
    shift(a, 'y', 1);
    shift(b, 'w', 1);
    sync();
    expect(shape(a)).toEqual(['x:0:x', 'y:1>x:y', 'z:0:z', 'w:1>z:w']);
  });

  it('moves a block with the blocks nested under it in one update, keeping text typed in them', () => {
    const { a, b, sync } = pair(start);
    const updates = updatesOf(a);
    const move = subtreeStep(readBlocks(a), 0, 1)!;
    expect(move).toEqual({ from: 0, count: 3, to: 1 });
    moveBlockRange(a, move);
    expect(updates()).toBe(1);
    updateBlock(b, 'a', { content: 'a typed meanwhile' });
    sync();
    expect(shape(a)).toEqual([
      'c:0:c',
      't1:0:t1',
      'a:1>t1:a typed meanwhile',
      'b:1>t1:b',
      'd:0:d',
    ]);
  });

  it('gives a block dropped between a parent and its first child the level of the child', () => {
    const { a, b, sync } = pair(start);
    moveBlockRange(a, { from: 4, count: 1, to: 1 });
    sync();
    expect(shape(b).slice(0, 4)).toEqual(['t1:0:t1', 'd:1>t1:d', 'a:1>t1:a', 'b:1>t1:b']);
  });

  it('ignores a move that is out of range or goes nowhere', () => {
    const { a } = pair(start);
    const updates = updatesOf(a);
    for (const move of [
      { from: 0, count: 0, to: 2 },
      { from: 1, count: 1, to: 1 },
      { from: -1, count: 1, to: 1 },
      { from: 4, count: 2, to: 0 },
    ]) {
      moveBlockRange(a, move);
    }
    expect(updates()).toBe(0);
  });

  it('shows every block once when a parent is deleted while another editor nests under it', () => {
    const { a, b, sync } = pair([block('p'), block('q'), block('r'), block('s')]);
    deleteBlock(a, 'p');
    insertBlock(b, 1, block('n', 1));
    sync();
    updateBlock(a, 'r', { content: 'r by A' });
    updateBlock(b, 's', { content: 's by B' });
    sync();
    expect(shape(a)).toEqual(['n:0:n', 'q:0:q', 'r:0:r by A', 's:0:s by B']);
  });

  it('never rewrites a block whose stored indent only differs from the view when another is indented', () => {
    const { a } = pair([block('p'), block('c', 1), block('x'), block('y')]);
    deleteBlock(a, 'p');
    shift(a, 'y', 1);
    expect(readBlocks(a).find((b) => b.id === 'c')?.indent).toBe(1);
    expect(shape(a)).toEqual(['c:0:c', 'x:0:x', 'y:1>x:y']);
  });

  it('moves a block at the level it is shown at, not at a stale stored one', () => {
    const { a } = pair([block('p'), block('c', 1), block('x'), block('y')]);
    deleteBlock(a, 'p');
    moveBlockRange(a, { from: 0, count: 1, to: 2 });
    expect(shape(a)).toEqual(['x:0:x', 'y:0:y', 'c:0:c']);
  });

  it('writes nothing for an indent that is not allowed', () => {
    const { a } = pair(start);
    const updates = updatesOf(a);
    shift(a, 't1', 1);
    expect(updates()).toBe(0);
  });

  it('undoes an indent and a move as this person’s own edits', () => {
    const { a } = pair(start);
    const before = shape(a);
    const undo = createUndoManager(a);
    shift(a, 'd', 1);
    undo.stopCapturing();
    moveBlockRange(a, { from: 0, count: 3, to: 2 });
    undo.undo();
    undo.undo();
    expect(shape(a)).toEqual(before);
  });

  it('hands back a block whose level was changed offline', () => {
    const { a } = pair(start);
    const baseline = readBlocks(a);
    shift(a, 'd', 1);
    expect(changesSince(baseline, readBlocks(a))?.blocks.map((b) => b.id)).toEqual(['d']);
  });
});
