/**
 * While a browser holds the shared document, the page's body is saved by the collaboration server
 * only, so that server owns what a save promises: it says when an edit is stored, tries again when
 * a save fails, keeps a document it could not store, does not wait for a pause that never comes,
 * and stores what is open before the process ends. Real Socket.IO, real browser sessions
 * (client/src/lib/yjs-session.ts), an in-memory page.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Server as SocketIOServer } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import jwt from 'jsonwebtoken';
import { YjsSession, type SaveState } from '../../client/src/lib/yjs-session.js';
import { insertBlock, readBlocks, updateBlock } from '../../shared/yjs-blocks.js';
import { socketBufferSize } from '../services/socket.js';
import type { Block } from '../../shared/schema.js';
import type { YjsCollaborationManager } from '../services/yjs-collaboration.js';

const PAGE_ID = 71;
const DOC = `page-${PAGE_ID}`;
const SECRET = 'yjs-single-writer-secret';
const DEBOUNCE_MS = 500;
const MAX_BYTES = 16 * 1024;

const block = (id: string, content: string, order = 0): Block =>
  ({ id, type: 'paragraph', content, properties: {}, order, children: [] }) as unknown as Block;

let page: any;
let failing = false;
let joinFailures = 0;
let mayRead = true;
let mayEdit = true;
let writes = 0;
let states = new Map<number, { state: Buffer; epoch: string }>();
const storage: any = {
  getUserAccount: async (id: number) => ({ id, email: 'e@example.com', isActive: true }),
  getWikiPage: async (id: number) => (id === PAGE_ID ? structuredClone(page) : undefined),
  updateWikiPage: async (_id: number, data: any) => {
    if (failing) throw new Error('database is away');
    writes += 1;
    page = { ...page, ...structuredClone(data), updatedAt: new Date() };
    return page;
  },
  createPageVersion: async () => undefined,
  checkPagePermission: async () => {
    if (joinFailures > 0) {
      joinFailures -= 1;
      throw new Error('database is starting');
    }
    return mayRead;
  },
  canEditPage: async () => mayEdit,
  getPageYjsState: async (id: number) => states.get(id),
  savePageYjsState: async (id: number, state: Buffer, epoch: string) =>
    void states.set(id, { state, epoch }),
  deletePageYjsState: async (id: number) => void states.delete(id),
};

let server: http.Server;
let io: SocketIOServer;
let url: string;
let mod: typeof import('../services/yjs-collaboration.js');
let manager: YjsCollaborationManager;
const open: Array<{ session: YjsSession; socket: Socket }> = [];

const until = (check: () => unknown, timeout = 5000) =>
  vi.waitFor(() => expect(check()).toBeTruthy(), { timeout, interval: 20 });
const stored = () => page.blocks.map((b: Block) => b.content);

function browser(
  early?: () => { from: Block[]; to: Block[]; own?: Block[][]; stored?: Block[][] }
) {
  const token = jwt.sign({ id: 5, email: 'e@example.com' }, SECRET, { expiresIn: '1h' });
  const headers = { Authorization: `Bearer ${token}` };
  const socket = connect(`${url}/yjs`, {
    transports: ['websocket'],
    forceNew: true,
    extraHeaders: headers,
    reconnectionDelay: 50,
  });
  const states: SaveState[] = [];
  const lost: string[] = [];
  const session = new YjsSession(socket, {
    documentId: DOC,
    pageId: PAGE_ID,
    onBlocksChange: () => {},
    onSaveState: (state) => states.push(state),
    onOfflineChanges: (changes) => lost.push(...changes.blocks.map((b) => b.text)),
    earlyEdits: early,
    refreshAuth: async () => {
      (socket.io.opts as any).extraHeaders = headers;
    },
  });
  open.push({ session, socket });
  return { session, socket, states, lost, ready: () => until(() => session.synced) };
}
const type = (session: YjsSession, content: string, id = 'b1') =>
  updateBlock(session.doc!, id, { content });

/** Every browser loses its connection; it comes back by itself. */
const cutConnections = () => {
  for (const connection of Object.values<any>((io as any).engine.clients)) connection.close();
};
/** The process dies: the document is gone with whatever was not saved. */
const crash = () => {
  const doc: any = manager.getDoc(DOC)!;
  clearTimeout(doc.debounceTimer);
  clearInterval(doc.snapshotTimer);
  doc.dirty = false;
  (manager as any).docs.delete(DOC);
  cutConnections();
};

beforeAll(async () => {
  Object.assign(process.env, {
    JWT_SECRET: SECRET,
    COLLAB_REQUIRE_AUTH: '1',
    COLLAB_SAVE_DEBOUNCE_MS: String(DEBOUNCE_MS),
    COLLAB_SAVE_MAX_WAIT_MS: '1000',
    COLLAB_SAVE_RETRY_MS: '200',
    COLLAB_RATE_LIMIT_SAVES_PER_MIN: '1000',
    COLLAB_MAX_PAYLOAD_BYTES: String(MAX_BYTES),
  });
  server = http.createServer();
  io = new SocketIOServer(server, { maxHttpBufferSize: socketBufferSize(MAX_BYTES) });
  mod = await import('../services/yjs-collaboration.js');
  mod.setupYjsCollaboration(io, storage);
  manager = mod.yjsManager!;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

beforeEach(() => {
  page = {
    id: PAGE_ID,
    title: 'P',
    content: 'one\n\ntwo',
    blocks: [block('b1', 'one'), block('b2', 'two', 1)],
    tags: [],
    deletedAt: null,
  };
  failing = false;
  joinFailures = 0;
  mayRead = true;
  mayEdit = true;
  writes = 0;
  states = new Map();
});

afterEach(async () => {
  failing = false;
  for (const { session, socket } of open.splice(0)) {
    session.destroy();
    socket.disconnect();
  }
  await until(() => !manager.getDoc(DOC)?.clients.size);
  await manager.unloadDoc(DOC, 'ttl');
});

afterAll(async () => {
  io.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('what the person is told about their edits', () => {
  it('says saved only once the page holds the edit', async () => {
    const a = browser();
    await a.ready();
    expect(a.session.saveState).toBe('idle');
    type(a.session, 'one!');
    expect(a.session.saveState).toBe('saving');
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['one!', 'two']);
  });

  it('counts a deletion as an edit to be saved', async () => {
    const a = browser();
    await a.ready();
    type(a.session, '');
    expect(a.session.saveState).toBe('saving');
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['', 'two']);
  });

  it('says not saved while the connection is down with edits made, and saved after they merged', async () => {
    const a = browser();
    await a.ready();
    a.socket.disconnect();
    await until(() => !a.session.synced);
    expect(a.session.saveState).toBe('idle');
    type(a.session, 'offline');
    expect(a.session.saveState).toBe('error');
    a.socket.connect();
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['offline', 'two']);
  });

  it('flush stores everything typed, also by others, before it answers', async () => {
    const a = browser();
    const b = browser();
    await Promise.all([a.ready(), b.ready()]);
    type(a.session, 'from a');
    type(b.session, 'from b', 'b2');
    await until(() => manager.getDoc(DOC)!.edits >= 2);
    expect(await a.session.flushSaved()).toBe(true);
    expect(stored()).toEqual(['from a', 'from b']);
  });

  it('flush answers no while the page cannot be stored', async () => {
    const a = browser();
    await a.ready();
    failing = true;
    type(a.session, 'x');
    expect(await a.session.flushSaved()).toBe(false);
  });
});

describe('an update the server does not take', () => {
  // Over what the server takes, and over what the connection itself lets through
  it.each([MAX_BYTES + 100, 40 * 1024])(
    'is handed back at %i bytes, and editing goes on',
    async (size) => {
      const a = browser();
      await a.ready();
      const huge = 'x'.repeat(size);
      type(a.session, huge);
      await until(() => a.lost.length > 0);
      expect(a.lost).toEqual([huge]);
      expect(readBlocks(a.session.doc!)[0].content).toBe('one');
      type(a.session, 'small');
      await until(() => a.session.saveState === 'saved');
      expect(stored()).toEqual(['small', 'two']);
    }
  );
});

describe('a save the server owes', () => {
  it('is tried again after it failed, without another edit', async () => {
    const a = browser();
    await a.ready();
    failing = true;
    type(a.session, 'kept');
    await until(() => manager.getDoc(DOC)!.metrics.savesFailed > 0);
    expect(a.session.saveState).toBe('saving');
    failing = false;
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['kept', 'two']);
  });

  it('does not wait for a pause when someone types without one', async () => {
    const a = browser();
    await a.ready();
    let n = 0;
    const typing = setInterval(() => type(a.session, `t${(n += 1)}`), 100);
    try {
      await until(() => writes > 0, 3000);
    } finally {
      clearInterval(typing);
    }
  });

  it('is made when the last person leaves, and keeps a document it could not store', async () => {
    const a = browser();
    await a.ready();
    failing = true;
    type(a.session, 'left behind');
    await until(() => manager.getDoc(DOC)!.dirty);
    a.socket.disconnect();
    await until(() => manager.getDoc(DOC)!.metrics.savesFailed > 0);
    await manager.unloadDoc(DOC, 'ttl');
    expect(manager.getDoc(DOC)).toBeDefined();
    failing = false;
    await until(() => stored()[0] === 'left behind');
  });

  it('gives its place to a new document only after those that have nothing to save', async () => {
    const cfg = (manager as any).cfg;
    const maxDocs = cfg.maxDocs;
    const now = Date.now();
    const kept = await manager.getOrCreate(DOC, PAGE_ID);
    const clean = await manager.getOrCreate('page-72', PAGE_ID);
    Object.assign(kept, { dirty: true, lastAccessAt: now - 1000 });
    clean.lastAccessAt = now;
    failing = true;
    try {
      cfg.maxDocs = 2;
      await manager.getOrCreate('page-73', PAGE_ID);
      await until(() => !manager.getDoc('page-72'));
      expect(manager.getDoc(DOC)).toBe(kept);
    } finally {
      cfg.maxDocs = maxDocs;
      failing = false;
      kept.dirty = false;
      await manager.unloadDoc('page-72', 'ttl');
      await manager.unloadDoc('page-73', 'ttl');
    }
  });

  it('refuses another document while none that is open can make room', async () => {
    const cfg = (manager as any).cfg;
    const maxDocs = cfg.maxDocs;
    const kept = await manager.getOrCreate(DOC, PAGE_ID);
    failing = true;
    updateBlock(kept.ydoc, 'b1', { content: 'not stored' });
    expect(kept.dirty).toBe(true);
    try {
      cfg.maxDocs = 1;
      await expect(manager.getOrCreate('page-74', PAGE_ID)).rejects.toThrow(/capacity/);
      expect(manager.getDoc(DOC)).toBe(kept);
      failing = false;
      await manager.getOrCreate('page-74', PAGE_ID);
      expect(manager.getDoc(DOC)).toBeUndefined();
      expect(stored()).toEqual(['not stored', 'two']);
    } finally {
      cfg.maxDocs = maxDocs;
      failing = false;
      await manager.unloadDoc('page-74', 'ttl');
    }
  });

  it('does not unload a document someone joined during its last save', async () => {
    const a = browser();
    await a.ready();
    type(a.session, 'last');
    await until(() => manager.getDoc(DOC)!.dirty);
    const doc = manager.getDoc(DOC)!;
    a.socket.disconnect();
    await until(() => doc.clients.size === 0);
    doc.dirty = true;
    const unloading = manager.unloadDoc(DOC, 'ttl');
    doc.clients.add('someone');
    await unloading;
    expect(manager.getDoc(DOC)).toBe(doc);
    doc.clients.delete('someone');
  });

  it('is made before the process ends', async () => {
    const a = browser();
    await a.ready();
    type(a.session, 'before the end');
    await until(() => manager.getDoc(DOC)!.dirty);
    await mod.closeCollaborativeDocs();
    expect(stored()).toEqual(['before the end', 'two']);
    // The browser lost its connection and comes back to the next server by itself
    type(a.session, 'after the restart');
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['after the restart', 'two']);
  });
});

describe('edits made before the shared document arrived', () => {
  const from = [block('b1', 'one'), block('b2', 'two', 1)];

  it('are merged into it: text, a new block and a removed one', async () => {
    const to = [block('b1', 'one, early'), block('n1', 'new', 1)];
    const a = browser(() => ({ from, to }));
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['one, early', 'new']);
    expect(a.lost).toEqual([]);
  });

  it('are not made twice when the page already holds them', async () => {
    page.blocks = [block('b1', 'one, early'), block('n1', 'new', 1), block('b2', 'two', 2)];
    const a = browser(() => ({
      from,
      to: [block('b1', 'one, early'), block('n1', 'new', 1), block('b2', 'two', 2)],
    }));
    await a.ready();
    expect(a.session.saveState).toBe('idle');
    expect(a.lost).toEqual([]);
  });

  it('are handed back where someone else changed the same block meanwhile', async () => {
    const other = browser();
    await other.ready();
    type(other.session, 'theirs');
    insertBlock(other.session.doc!, 2, block('t1', 'also theirs', 2));
    await until(() => manager.getDoc(DOC)!.edits >= 2);
    const a = browser(() => ({ from, to: [block('b1', 'mine'), block('b2', 'two, mine', 1)] }));
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['theirs', 'two, mine', 'also theirs']);
    expect(a.lost).toEqual(['mine']);
  });

  it('are ours to go on from where our own autosave had stored part of them', async () => {
    const partly = [block('b1', 'one hel'), block('b2', 'two', 1)];
    page.blocks = partly;
    const to = [block('b1', 'one hello'), block('b2', 'two', 1)];
    const a = browser(() => ({ from, to, own: [partly], stored: [partly] }));
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['one hello', 'two']);
    expect(a.lost).toEqual([]);
  });

  it('take back what our own autosave had stored when the person undid it', async () => {
    const partly = [block('b1', 'one, no'), block('b2', 'two', 1)];
    page.blocks = partly;
    const a = browser(() => ({ from, to: from, own: [partly] }));
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['one', 'two']);
  });

  it('are merged when our own autosave had sent them and the page never got them', async () => {
    const to = [...from, block('n1', 'new', 2)];
    const a = browser(() => ({ from, to, own: [to], stored: [] }));
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['one', 'two', 'new']);
    expect(a.lost).toEqual([]);
  });

  it('move around the blocks others added, which stay in their place', async () => {
    page.blocks = [block('b1', 'one'), block('t1', 'theirs', 1), block('b2', 'two', 2)];
    page.blocks.push(block('b3', 'three', 3));
    const opened = [...from, block('b3', 'three', 2)];
    const a = browser(() => ({ from: opened, to: [opened[0], opened[2], opened[1]] }));
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['one', 'theirs', 'three', 'two']);
  });

  it('are merged when they are only a new order', async () => {
    const a = browser(() => ({ from, to: [block('b2', 'two'), block('b1', 'one', 1)] }));
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['two', 'one']);
  });

  it('are handed back when the person may no longer edit', async () => {
    mayEdit = false;
    const a = browser(() => ({ from, to: [block('b1', 'one early'), block('b2', 'two', 1)] }));
    await a.ready();
    expect(a.lost).toEqual(['one early']);
  });
});

describe('edits the page never got', () => {
  it('are handed back when the server comes back with another document', async () => {
    const a = browser();
    await a.ready();
    type(a.session, 'taken, not stored');
    await until(() => manager.getDoc(DOC)!.edits === 1);
    crash();
    states.clear(); // nothing to continue the document from: a new epoch
    await until(() => !a.session.synced);
    await a.ready();
    expect(a.lost).toEqual(['taken, not stored']);
  });

  it('are not handed back when the page has them after all', async () => {
    const a = browser();
    await a.ready();
    type(a.session, 'stored in time');
    await until(() => manager.getDoc(DOC)!.edits === 1);
    cutConnections();
    await until(() => !a.session.synced);
    await until(() => stored()[0] === 'stored in time');
    await manager.unloadDoc(DOC, 'ttl');
    states.clear();
    await a.ready();
    expect(a.lost).toEqual([]);
  });

  it('do not read as saved while one before them was dropped', async () => {
    const a = browser();
    await a.ready();
    const cfg = (manager as any).cfg;
    const limit = cfg.rateLimitUpdatesPerSec;
    cfg.rateLimitUpdatesPerSec = 1;
    type(a.session, 'taken');
    type(a.session, 'dropped');
    await new Promise((resolve) => setTimeout(resolve, 100));
    cfg.rateLimitUpdatesPerSec = limit;
    type(a.session, 'dropped, more');
    expect(await a.session.flushSaved()).toBe(false);
    expect(a.session.saveState).toBe('saving');
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['dropped, more', 'two']);
  });

  it('are saved after a join that failed once', async () => {
    const a = browser();
    await a.ready();
    joinFailures = 1;
    cutConnections();
    await until(() => !a.session.synced);
    type(a.session, 'typed meanwhile');
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['typed meanwhile', 'two']);
  });

  it('reach the page after the person left it', async () => {
    const a = browser();
    await a.ready();
    joinFailures = 1;
    cutConnections();
    await until(() => !a.session.synced);
    type(a.session, 'left while offline');
    let done = false;
    a.session.leave({ onHandBack: () => {}, onDone: () => (done = true) });
    expect(done).toBe(false);
    await until(() => done);
    a.socket.disconnect();
    await until(() => stored()[0] === 'left while offline');
  });

  it('are handed back at once when the person leaves with edits that were refused', async () => {
    const a = browser();
    await a.ready();
    (a.session as any).onServerError({ message: 'no', code: 'EDIT_PERMISSION_REQUIRED' });
    type(a.session, 'refused');
    (a.session as any).onServerError({ message: 'no', code: 'EDIT_PERMISSION_REQUIRED' });
    expect(a.session.saveState).toBe('refused');
    const back: string[] = [];
    let done = false;
    a.session.leave({
      onHandBack: (changes) => back.push(...changes.blocks.map((b) => b.text)),
      onDone: () => (done = true),
    });
    expect(done).toBe(true);
    expect(back).toEqual(['refused']);
  });

  it('are saved by someone who comes back to a document that has grown large', async () => {
    const a = browser();
    await a.ready();
    for (const id of ['g1', 'g2', 'g3'])
      insertBlock(a.session.doc!, 9, block(id, 'y'.repeat(6000)));
    await until(() => a.session.saveState === 'saved');
    cutConnections();
    await until(() => !a.session.synced);
    type(a.session, 'after');
    await until(() => a.session.saveState === 'saved');
    expect(stored()[0]).toBe('after');
  });

  it('are saved after the sign-in had run out and was renewed', async () => {
    const a = browser();
    await a.ready();
    (a.socket.io.opts as any).extraHeaders = { Authorization: 'Bearer expired' };
    cutConnections();
    await until(() => !a.session.synced);
    type(a.session, 'typed after a break');
    await until(() => a.session.saveState === 'saved');
    expect(stored()).toEqual(['typed after a break', 'two']);
  });

  it('are not reported as stored while the server refuses them', async () => {
    const a = browser();
    await a.ready();
    type(a.session, 'x'.repeat(40 * 1024));
    await until(() => a.session.saveState === 'refused');
    expect(await a.session.flushSaved()).toBe(false);
  });

  it('are handed back after the person left when they may no longer open the page', async () => {
    const a = browser();
    await a.ready();
    mayRead = false;
    cutConnections();
    await until(() => !a.session.synced);
    type(a.session, 'no way in');
    const back: string[] = [];
    let done = false;
    a.session.leave({
      onHandBack: (changes) => back.push(...changes.blocks.map((b) => b.text)),
      onDone: () => (done = true),
    });
    await until(() => done);
    expect(back).toEqual(['no way in']);
  });

  it('do not read as refused when the page holds everything and the right to edit goes', async () => {
    const a = browser();
    await a.ready();
    type(a.session, 'stored');
    await until(() => a.session.saveState === 'saved');
    (a.session as any).onServerError({ message: 'no', code: 'ACCESS_REVOKED' });
    expect(a.session.saveState).toBe('saved');
    expect(a.session.hasUnsent).toBe(false);
  });

  it('are handed back to the one who made them only', async () => {
    const a = browser();
    const b = browser();
    await Promise.all([a.ready(), b.ready()]);
    type(a.session, 'mine');
    type(b.session, 'theirs', 'b2');
    await until(() => readBlocks(a.session.doc!)[1].content === 'theirs');
    await until(() => readBlocks(b.session.doc!)[0].content === 'mine');
    crash();
    states.clear();
    await until(() => !a.session.synced && !b.session.synced);
    await Promise.all([a.ready(), b.ready()]);
    expect(a.lost).toEqual(['mine']);
    expect(b.lost).toEqual(['theirs']);
  });

  it('are handed back when a restore replaced them', async () => {
    const a = browser();
    await a.ready();
    type(a.session, 'during the restore');
    await until(() => manager.getDoc(DOC)!.edits === 1);
    await mod.reloadCollaborativeDocs(PAGE_ID);
    await until(() => a.lost.length > 0);
    expect(a.lost).toEqual(['during the restore']);
    expect(readBlocks(a.session.doc!)[0].content).toBe('one');
  });

  it('are stored before a version is restored over them', async () => {
    const a = browser();
    await a.ready();
    type(a.session, 'before the restore');
    await until(() => manager.getDoc(DOC)!.edits === 1);
    await mod.saveCollaborativeDocs(PAGE_ID);
    expect(stored()).toEqual(['before the restore', 'two']);
  });
});
