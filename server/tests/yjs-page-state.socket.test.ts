/**
 * A realtime document keeps its identity (content and epoch) when the server rebuilds it, as long
 * as its stored state still reads as the page does (WP10).
 *
 * The real /yjs namespace and the real client session class (lib/yjs-session.ts) over Socket.IO;
 * storage is an in-memory stand-in. A restart is simulated by unloading the document, which leaves
 * only what storage holds. Every test uses its own page.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { withPageBodyGate } from '../services/page-body-gate.js';
import http from 'http';
import type { AddressInfo } from 'net';
import { Server as SocketIOServer } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import * as Y from 'yjs';
import jwt from 'jsonwebtoken';
import { YjsSession, type OfflineChanges } from '../../client/src/lib/yjs-session.js';
import { notifyPageRestored } from '../services/page-access-events.js';
import {
  blockMaps,
  blockOrder,
  createBlockMap,
  insertBlock,
  readBlocks,
  seedBlocks,
  updateBlock,
} from '../../shared/yjs-blocks.js';

const SECRET = 'yjs-page-state-socket-test-secret';
const MAX_BYTES = 16 * 1024;

const block = (id: string, content: string) => ({
  id,
  type: 'paragraph',
  content,
  properties: {},
  order: 0,
});

type Page = { id: number; content: string; blocks: any[]; tags: string[] } & Record<string, any>;
const pages = new Map<number, Page>();
const states = new Map<number, { state: Buffer; epoch: string }>();
let pageReads = 0;
// Held promises that make a storage call slow, until the test releases them
let readGate: Promise<void> | null = null;
let writeGate: Promise<void> | null = null;
let stateStoreFails = false;
const trashed = new Set<number>();
// Pages the signed-in person may read but not edit
const readOnly = new Set<number>();
let editChecks = 0;

const storage: any = {
  getUserAccount: async (id: number) => ({ id, email: 'editor@example.com', isActive: true }),
  checkPagePermission: async () => true,
  canEditPage: async (_userId: number, id: number) => {
    editChecks += 1;
    return !readOnly.has(id);
  },
  getWikiPage: async (id: number) => {
    pageReads += 1;
    const page = trashed.has(id) ? undefined : pages.get(id);
    const read = page ? structuredClone(page) : undefined;
    if (readGate) await readGate;
    return read;
  },
  updateWikiPage: async (id: number, data: Partial<Page>) => {
    if (writeGate) await writeGate;
    if (trashed.has(id)) return undefined;
    const page = { ...pages.get(id)!, ...structuredClone(data) };
    pages.set(id, page);
    return page;
  },
  getPageYjsState: async (id: number) => states.get(id),
  savePageYjsState: async (id: number, state: Buffer, epoch: string) => {
    if (stateStoreFails) throw new Error('state storage is unavailable');
    states.set(id, { state, epoch });
  },
  deletePageYjsState: async (id: number) => {
    states.delete(id);
  },
};

let server: http.Server;
let io: SocketIOServer;
let baseUrl: string;
let manager: NonNullable<typeof import('../services/yjs-collaboration.js').yjsManager>;
let YjsCollaborationManager: typeof import('../services/yjs-collaboration.js').YjsCollaborationManager;
const sockets: Socket[] = [];
const sessions: YjsSession[] = [];

beforeAll(async () => {
  process.env.JWT_SECRET = SECRET;
  process.env.COLLAB_REQUIRE_AUTH = '1';
  process.env.COLLAB_SAVE_DEBOUNCE_MS = '60000';
  process.env.COLLAB_MAX_PAYLOAD_BYTES = String(MAX_BYTES);
  server = http.createServer();
  io = new SocketIOServer(server, { cors: { origin: false } });
  const mod = await import('../services/yjs-collaboration.js');
  mod.setupYjsCollaboration(io, storage);
  manager = mod.yjsManager!;
  YjsCollaborationManager = mod.YjsCollaborationManager;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30000);

afterAll(async () => {
  io.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}, 15000);

afterEach(() => {
  sessions.splice(0).forEach((session) => session.destroy());
  sockets.splice(0).forEach((socket) => socket.disconnect());
  readGate = null;
  writeGate = null;
  stateStoreFails = false;
  readOnly.clear();
});

async function waitFor(accept: () => boolean, ms = 8000) {
  const deadline = Date.now() + ms;
  while (!accept()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function gate() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  return { held, release };
}

const addPage = (id: number, blocks: any[]) =>
  pages.set(id, { id, title: 'Page', content: '', blocks, tags: [] });

const documentOf = (id: number) => `page-${id}`;
const serverDoc = (id: number) => manager.getDoc(documentOf(id))!;
const contents = (doc: Y.Doc) => readBlocks(doc).map((b) => b.content);
const storedContents = (id: number) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, states.get(id)!.state);
  return contents(doc);
};

/** A client session on page `id`; it is returned before it has joined. */
function open(id: number) {
  const token = jwt.sign({ id: 501, email: 'editor@example.com' }, SECRET, { expiresIn: '1h' });
  const socket = connect(`${baseUrl}/yjs`, {
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    extraHeaders: { Authorization: `Bearer ${token}` },
  });
  sockets.push(socket);
  const offline: OfflineChanges[] = [];
  const session = new YjsSession(socket, {
    documentId: documentOf(id),
    pageId: id,
    onBlocksChange: () => {},
    onOfflineChanges: (changes) => offline.push(changes),
  });
  sessions.push(session);
  return { socket, session, offline };
}

async function join(id: number) {
  const client = open(id);
  await waitFor(() => client.session.synced);
  return client;
}

/** Sends an edit through a joined client and waits until the server holds it. */
async function type(id: number, client: { session: YjsSession }, content: string) {
  updateBlock(client.session.doc!, 'b1', { content });
  await waitFor(() => contents(serverDoc(id).ydoc)[0] === content);
}

async function disconnect(id: number, client: { socket: Socket }) {
  client.socket.disconnect();
  await waitFor(() => serverDoc(id).clients.size === 0);
}

/** What a restart leaves: nothing in memory, only what storage holds. */
async function unload(id: number) {
  await manager.unloadDoc(documentOf(id), 'ttl');
  expect(manager.getDoc(documentOf(id))).toBeUndefined();
}

async function reconnect(client: { socket: Socket; session: YjsSession }) {
  client.socket.connect();
  await waitFor(() => client.session.synced);
}

/** A page with a saved edit, whose editor then went offline, typed, and the document unloaded. */
async function offlineAcrossUnload(id: number) {
  addPage(id, [block('b1', 'start')]);
  const client = await join(id);
  await type(id, client, 'saved');
  expect(await manager.saveDoc(documentOf(id), 'manual')).toBe('saved');
  const epoch = client.session.epoch!;
  await disconnect(id, client);
  await unload(id);
  updateBlock(client.session.doc!, 'b1', { content: 'saved, then typed offline' });
  return { client, epoch };
}

describe('a rebuilt document whose stored state still reads as the page does', () => {
  it('keeps its epoch, and edits made offline across the rebuild merge', async () => {
    const { client, epoch } = await offlineAcrossUnload(1);
    const held = client.session.doc;

    await reconnect(client);
    expect(client.session.epoch).toBe(epoch);
    expect(client.session.doc).toBe(held);
    await waitFor(() => contents(serverDoc(1).ydoc)[0] === 'saved, then typed offline');
    expect(contents(serverDoc(1).ydoc)).toEqual(['saved, then typed offline']);
    expect(client.offline).toEqual([]);
  });

  it('keeps its epoch when the page holds blocks without properties or order', async () => {
    addPage(2, [{ id: 'b1', type: 'paragraph', content: 'bare' }]);
    const client = await join(2);
    await manager.reloadFromDatabase(2);
    await waitFor(() => client.session.epoch === serverDoc(2).epoch);
    const epoch = serverDoc(2).epoch;
    await disconnect(2, client);
    await unload(2);

    await reconnect(client);
    expect(client.session.epoch).toBe(epoch);
  });
});

describe('a rebuilt document whose stored state does not read as the page does', () => {
  it('guard: starts over from the blocks after a write outside the realtime channel', async () => {
    const { client, epoch } = await offlineAcrossUnload(3);
    // A REST save while the document is not loaded
    pages.get(3)!.blocks = [block('b1', 'written over REST')];

    await reconnect(client);
    expect(client.session.epoch).not.toBe(epoch);
    expect(contents(serverDoc(3).ydoc)).toEqual(['written over REST']);
    expect(client.offline).toHaveLength(1);
    expect(client.offline[0].blocks[0].text).toBe('saved, then typed offline');
    expect(states.get(3)!.epoch).toBe(serverDoc(3).epoch);
  });

  it('starts over when the stored bytes are not a document', async () => {
    addPage(4, [block('b1', 'intact')]);
    states.set(4, { state: Buffer.from([9, 9, 9, 9, 9]), epoch: 'stored-epoch' });

    const client = await join(4);
    expect(client.session.epoch).not.toBe('stored-epoch');
    expect(contents(serverDoc(4).ydoc)).toEqual(['intact']);
    expect(states.get(4)!.epoch).toBe(serverDoc(4).epoch);
    expect(storedContents(4)).toEqual(['intact']);
  });

  it('guard: starts over when the state holds a copy of a synced original the page does not', async () => {
    const reference = {
      id: 'b1',
      type: 'synced_block',
      content: '',
      properties: { originalBlockId: 'source' },
      order: 0,
    };
    addPage(5, [reference]);
    const doc = new Y.Doc();
    seedBlocks(doc, [
      { ...reference, properties: { ...reference.properties, syncedContent: ['a copy'] } },
    ]);
    states.set(5, { state: Buffer.from(Y.encodeStateAsUpdate(doc)), epoch: 'stored-epoch' });

    const client = await join(5);
    expect(client.session.epoch).not.toBe('stored-epoch');
    expect(readBlocks(client.session.doc!)[0].properties).toEqual({ originalBlockId: 'source' });
  });
});

describe('a page restored from the trash while its document is not loaded', () => {
  it('starts over, and hands back the edits refused while it was trashed', async () => {
    addPage(13, [block('b1', 'start')]);
    const client = await join(13);
    await type(13, client, 'saved');
    expect(await manager.saveDoc(documentOf(13), 'manual')).toBe('saved');
    const epoch = client.session.epoch;

    trashed.add(13);
    await type(13, client, 'typed while trashed');
    expect(await manager.saveDoc(documentOf(13), 'manual')).toBe('not-editable');
    await waitFor(() => !client.session.canEdit);
    await disconnect(13, client);
    await unload(13);
    trashed.delete(13);
    await notifyPageRestored(13);

    await reconnect(client);
    expect(client.session.epoch).not.toBe(epoch);
    expect(contents(serverDoc(13).ydoc)).toEqual(['saved']);
    expect(contents(client.session.doc!)).toEqual(['saved']);
    expect(client.offline).toHaveLength(1);
    expect(client.offline[0].blocks[0].text).toBe('typed while trashed');
    expect(pages.get(13)!.blocks[0].content).toBe('saved');
  });
});

describe('edits refused while the right to edit was lost', () => {
  /** A page with a saved edit, whose editor then lost the right and typed; the edit is refused. */
  async function refusedEdit(id: number) {
    addPage(id, [block('b1', 'start')]);
    const client = await join(id);
    await type(id, client, 'saved');
    expect(await manager.saveDoc(documentOf(id), 'manual')).toBe('saved');
    const epoch = client.session.epoch;
    readOnly.add(id);
    await manager.revalidatePageAccess(id);
    await waitFor(() => !client.session.canEdit);
    updateBlock(client.session.doc!, 'b1', { content: 'refused edit' });
    // The refusal has arrived once the server has answered it
    await new Promise<void>((resolve) => client.socket.once('yjs:error', () => resolve()));
    await disconnect(id, client);
    return { client, epoch };
  }

  async function expectHandedBack(
    id: number,
    client: Awaited<ReturnType<typeof refusedEdit>>['client']
  ) {
    readOnly.delete(id);
    await reconnect(client);
    expect(contents(client.session.doc!)).toEqual(['saved']);
    expect(client.offline).toHaveLength(1);
    expect(client.offline[0].blocks[0].text).toBe('refused edit');
    expect(contents(serverDoc(id).ydoc)).toEqual(['saved']);
  }

  it('are handed back, not merged, by the document still loaded', async () => {
    const { client, epoch } = await refusedEdit(17);
    await expectHandedBack(17, client);
    expect(client.session.epoch).toBe(epoch);
  });

  it('are handed back, not merged, by the document rebuilt from its stored state', async () => {
    const { client, epoch } = await refusedEdit(18);
    await unload(18);
    await expectHandedBack(18, client);
    expect(client.session.epoch).toBe(epoch);
  });

  it('include edits made offline when the join answers without the right to edit', async () => {
    addPage(19, [block('b1', 'saved')]);
    const client = await join(19);
    await disconnect(19, client);
    await unload(19);
    updateBlock(client.session.doc!, 'b1', { content: 'typed offline' });
    readOnly.add(19);

    await reconnect(client);
    expect(contents(client.session.doc!)).toEqual(['saved']);
    expect(client.offline).toHaveLength(1);
    expect(client.offline[0].blocks[0].text).toBe('typed offline');
  });
});

describe('a stored state that holds more than the blocks every view reads', () => {
  const stored = [block('b1', 'as stored')];

  /** A state of a page's blocks, changed by `alter`, offered to the page's next document. */
  async function offered(id: number, alter: (doc: Y.Doc) => void) {
    addPage(id, stored);
    const doc = new Y.Doc();
    seedBlocks(doc, stored);
    alter(doc);
    states.set(id, { state: Buffer.from(Y.encodeStateAsUpdate(doc)), epoch: 'stored-epoch' });
    const created = await manager.getOrCreate(documentOf(id), id);
    const result = { epoch: created.epoch, shown: contents(created.ydoc) };
    await unload(id);
    return result;
  }

  const blockMap = (doc: Y.Doc, id: string) => blockMaps(doc).get(id)!;
  const cases: Array<[string, (doc: Y.Doc) => void]> = [
    ['another root type', (doc) => doc.getText('other').insert(0, 'unseen')],
    [
      'an update still waiting for what it depends on',
      (doc) => {
        const peer = new Y.Doc();
        const text = peer.getText('t');
        const updates: Uint8Array[] = [];
        peer.on('update', (update: Uint8Array) => updates.push(update));
        text.insert(0, 'a');
        text.insert(1, 'b');
        Y.applyUpdate(doc, updates[1]);
      },
    ],
    [
      'a block that is not in the order',
      (doc) => blockMaps(doc).set('loose', createBlockMap(block('loose', 'unseen'))),
    ],
    ['an id that is too long', (doc) => blockOrder(doc).push(['x'.repeat(201)])],
    ['an entry that is not an id', (doc) => blockOrder(doc).push([{ note: 'unseen' } as any])],
    [
      'an embedded object in a text',
      (doc) => (blockMap(doc, 'b1').get('content') as Y.Text).insertEmbed(0, { note: 'unseen' }),
    ],
    ['a block field no view reads', (doc) => blockMap(doc, 'b1').set('order', 'unseen')],
    [
      'a named entry on the order',
      (doc) => {
        const peer = new Y.Doc();
        peer.getMap('blockOrder').set('note', 'unseen');
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
      },
    ],
  ];

  it.each(cases.map(([name, alter], index) => ({ name, alter, id: 30 + index })))(
    'is not taken: $name',
    async ({ alter, id }) => {
      const result = await offered(id, alter);
      expect(result.epoch).not.toBe('stored-epoch');
      expect(result.shown).toEqual(['as stored']);
    }
  );

  it('guard: takes a state with only the blocks, also with the id of a block that is gone', async () => {
    expect((await offered(40, () => {})).epoch).toBe('stored-epoch');
    expect((await offered(41, (doc) => blockOrder(doc).push(['gone']))).epoch).toBe('stored-epoch');
  });
});

/** A state that reads as `blocks` but has grown past `bytes` with the leftovers of past edits. */
function grownState(blocks: any[], bytes: number): Buffer {
  const doc = new Y.Doc();
  seedBlocks(doc, blocks);
  const text = blockMaps(doc).get('b1')!.get('content') as Y.Text;
  let state = Y.encodeStateAsUpdate(doc);
  for (let writer = 1; state.byteLength <= bytes; writer += 1) {
    for (let n = 0; n < 50; n += 1) {
      doc.clientID = writer * 100 + n;
      text.insert(1, 'x');
      text.delete(1, 1);
    }
    state = Y.encodeStateAsUpdate(doc);
  }
  return Buffer.from(state);
}

describe('a stored state that has grown', () => {
  it('is replaced when it is over half the realtime limit, though it reads as the page', async () => {
    const blocks = [block('b1', 'small page')];
    for (const [id, size] of [
      [50, MAX_BYTES / 2],
      // Over the whole limit, as after the limit was lowered
      [51, MAX_BYTES],
    ]) {
      addPage(id, blocks);
      states.set(id, { state: grownState(blocks, size), epoch: 'stored-epoch' });
      const doc = await manager.getOrCreate(documentOf(id), id);
      expect(doc.epoch).not.toBe('stored-epoch');
      expect(states.get(id)!.state.byteLength).toBeLessThan(1024);
      await unload(id);
    }
  });

  it('is replaced when it is far larger than a fresh build of the same blocks', async () => {
    const blocks = [block('b1', 'small page')];
    const roomy = new YjsCollaborationManager(
      { to: () => ({ emit: () => {} }), sockets: new Map() } as any,
      storage,
      { maxDocs: 10, maxUpdateBytes: 4 * 1024 * 1024 } as any
    );
    addPage(52, blocks);
    // Well under half the limit, and over eight fresh builds plus 64 KiB
    states.set(52, { state: grownState(blocks, 70 * 1024), epoch: 'stored-epoch' });
    expect((await roomy.getOrCreate(documentOf(52), 52)).epoch).not.toBe('stored-epoch');

    addPage(53, blocks);
    states.set(53, { state: grownState(blocks, 32 * 1024), epoch: 'stored-epoch' });
    expect((await roomy.getOrCreate(documentOf(53), 53)).epoch).toBe('stored-epoch');
  });
});

describe('a reload while a save is being written', () => {
  it('waits for the save, and its page and stored state are what stays', async () => {
    addPage(54, [block('b1', 'start')]);
    const client = await join(54);
    await type(54, client, 'being saved');
    const before = serverDoc(54).epoch;

    const write = gate();
    writeGate = write.held;
    const saving = manager.saveDoc(documentOf(54), 'manual');
    // As a restore does it: the page is replaced and reloaded behind the page's body gate
    const restoring = withPageBodyGate(54, async () => {
      pages.get(54)!.blocks = [block('b1', 'restored')];
      await manager.reloadFromDatabase(54, { gateHeld: true });
    });
    const asked = manager.reloadFromDatabase(54);
    await new Promise((resolve) => setImmediate(resolve));
    expect(serverDoc(54).epoch).toBe(before);
    write.release();
    expect(await saving).toBe('saved');
    await restoring;
    await asked;

    expect(states.get(54)!.epoch).toBe(serverDoc(54).epoch);
    expect(serverDoc(54).epoch).not.toBe(before);
    expect(storedContents(54)).toEqual(['restored']);
  });
});

describe('an edit that arrives while a save is being written', () => {
  it('is saved by the next save', async () => {
    addPage(14, [block('b1', 'start')]);
    const client = await join(14);
    await type(14, client, 'in the save');

    const write = gate();
    writeGate = write.held;
    const saving = manager.saveDoc(documentOf(14), 'manual');
    await type(14, client, 'typed during the save');
    write.release();
    expect(await saving).toBe('saved');
    expect(serverDoc(14).dirty).toBe(true);

    // A periodic save writes only a document that has something to save
    expect(await manager.saveDoc(documentOf(14), 'interval')).toBe('saved');
    expect(pages.get(14)!.blocks[0].content).toBe('typed during the save');
    expect(serverDoc(14).dirty).toBe(false);
  });
});

describe('a document nobody has edited', () => {
  it('keeps its epoch across a rebuild, and edits made offline merge', async () => {
    addPage(15, [block('b1', 'as stored')]);
    const client = await join(15);
    const epoch = client.session.epoch;
    expect(states.get(15)!.epoch).toBe(epoch);
    await disconnect(15, client);
    await unload(15);
    updateBlock(client.session.doc!, 'b1', { content: 'as stored, then typed offline' });

    await reconnect(client);
    expect(client.session.epoch).toBe(epoch);
    await waitFor(() => contents(serverDoc(15).ydoc)[0] === 'as stored, then typed offline');
    expect(client.offline).toEqual([]);
  });

  it('guard: is not stored when its state exceeds the realtime limit', async () => {
    addPage(16, [block('b1', 'x'.repeat(MAX_BYTES))]);
    states.set(16, { state: Buffer.from([0, 0]), epoch: 'stored-epoch' });
    await manager.getOrCreate(documentOf(16), 16);
    expect(states.has(16)).toBe(false);
    await unload(16);
  });
});

describe('what is stored', () => {
  it('is the state the saved blocks were read from, also when an edit arrives mid-save', async () => {
    addPage(6, [block('b1', 'start')]);
    const client = await join(6);
    await type(6, client, 'in the save');

    const write = gate();
    writeGate = write.held;
    const saving = manager.saveDoc(documentOf(6), 'manual');
    await type(6, client, 'typed during the save');
    write.release();

    expect(await saving).toBe('saved');
    expect(pages.get(6)!.blocks[0].content).toBe('in the save');
    expect(storedContents(6)).toEqual(['in the save']);
    expect(states.get(6)!.epoch).toBe(serverDoc(6).epoch);
  });

  it('is nothing, and no earlier row, when the state exceeds the realtime limit', async () => {
    addPage(7, [block('b1', 'small')]);
    const client = await join(7);
    expect(await manager.saveDoc(documentOf(7), 'manual')).toBe('saved');
    expect(states.has(7)).toBe(true);

    // Two updates, each within the limit, that together exceed it
    insertBlock(client.session.doc!, 1, block('b2', 'x'.repeat(10_000)));
    insertBlock(client.session.doc!, 2, block('b3', 'y'.repeat(10_000)));
    await waitFor(() => readBlocks(serverDoc(7).ydoc).length === 3);

    expect(await manager.saveDoc(documentOf(7), 'manual')).toBe('saved');
    expect(pages.get(7)!.blocks).toHaveLength(3);
    expect(states.has(7)).toBe(false);
  });

  it('does not fail the page save when storing it fails, and leaves no earlier row', async () => {
    addPage(8, [block('b1', 'start')]);
    const client = await join(8);
    expect(await manager.saveDoc(documentOf(8), 'manual')).toBe('saved');
    expect(states.has(8)).toBe(true);
    await type(8, client, 'saved without its state');
    stateStoreFails = true;

    expect(await manager.saveDoc(documentOf(8), 'manual')).toBe('saved');
    expect(pages.get(8)!.blocks[0].content).toBe('saved without its state');
    expect(serverDoc(8).dirty).toBe(false);
    expect(states.has(8)).toBe(false);
  });

  it('is rewritten with the new epoch on a restore, and holds after a restart', async () => {
    addPage(9, [block('b1', 'start')]);
    const client = await join(9);
    await type(9, client, 'before the restore');
    await manager.saveDoc(documentOf(9), 'manual');
    const before = states.get(9)!.epoch;

    pages.get(9)!.blocks = [block('b1', 'restored')];
    await manager.reloadFromDatabase(9);
    const restored = serverDoc(9).epoch;
    expect(restored).not.toBe(before);
    expect(states.get(9)!.epoch).toBe(restored);
    expect(storedContents(9)).toEqual(['restored']);

    await waitFor(() => client.session.epoch === restored);
    await disconnect(9, client);
    await unload(9);
    await reconnect(client);
    expect(client.session.epoch).toBe(restored);
    expect(client.offline).toEqual([]);
  });
});

describe('two first joins at once', () => {
  it('share one document', async () => {
    addPage(10, [block('b1', 'one document')]);
    const read = gate();
    readGate = read.held;
    pageReads = 0;
    editChecks = 0;
    const a = open(10);
    const b = open(10);
    // Both joins are inside the server: each asks for the document right after its edit check, so
    // one turn of the event loop after the second check both have asked
    await vi.waitFor(() => expect(editChecks).toBeGreaterThanOrEqual(2));
    await vi.waitFor(() => expect(pageReads).toBeGreaterThanOrEqual(1));
    await new Promise((resolve) => setImmediate(resolve));
    read.release();
    await waitFor(() => a.session.synced && b.session.synced);

    expect(pageReads).toBe(1);
    expect(a.session.epoch).toBe(b.session.epoch);
    expect(serverDoc(10).clients.size).toBe(2);
    updateBlock(a.session.doc!, 'b1', { content: 'seen by both' });
    await waitFor(() => contents(b.session.doc!)[0] === 'seen by both');
  });

  it('guard: after a creation both waited for failed, a later one creates the document', async () => {
    const attempts = await Promise.allSettled([
      manager.getOrCreate(documentOf(11), 11),
      manager.getOrCreate(documentOf(11), 11),
    ]);
    expect(attempts.map((attempt) => attempt.status)).toEqual(['rejected', 'rejected']);
    addPage(11, [block('b1', 'now there')]);

    expect(contents((await manager.getOrCreate(documentOf(11), 11)).ydoc)).toEqual(['now there']);
    await unload(11);
  });

  it('a restore that arrives during a creation reaches the document being created', async () => {
    addPage(12, [block('b1', 'before')]);
    const read = gate();
    readGate = read.held;
    pageReads = 0;
    const creating = manager.getOrCreate(documentOf(12), 12);
    await waitFor(() => pageReads === 1);
    pages.get(12)!.blocks = [block('b1', 'restored')];
    readGate = null;
    const reloading = manager.reloadFromDatabase(12);
    read.release();
    await creating;

    expect(await reloading).toBe(1);
    expect(contents(serverDoc(12).ydoc)).toEqual(['restored']);
    await unload(12);
  });
});
