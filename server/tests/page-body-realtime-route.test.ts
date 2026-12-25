/**
 * A REST write of a page's body while its realtime document holds it, at the route level with the
 * real realtime server over Socket.IO, real browser sessions and an in-memory page.
 *
 * - While someone is connected, or the document has edits the page does not have (a save waiting
 *   to be tried again, or being written), a write that carries blocks or content is refused whole with the
 *   stale-save 409 plus `realtimeOpen`, and the sent text is kept as a version.
 * - Without a body, with no open document, or with the flag off, the write is what it was.
 * - A loaded document takes up the body a REST write stored.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerRoutes } from '../routes';
import { featureFlags } from '../features';
import { resetEditSessions } from '../services/page-save';
import { YjsSession } from '../../client/src/lib/yjs-session.js';
import { readBlocks, updateBlock } from '../../shared/yjs-blocks.js';

const PAGE = 100;
const DOC = `page-${PAGE}`;
const SECRET = 'body-realtime-route-secret';
const LABEL = 'Not saved: page open in realtime editing';

vi.mock('../config', () => ({
  config: {
    jwtSecret: 'body-realtime-route-secret',
    adminPassword: 'test-admin',
    adminEmails: [],
    enforceAuthForWrites: true,
    allowAdminPassword: false,
    rateLimitEnabled: false,
    rateLimitWindowMs: 60_000,
    rateLimitMax: 1000,
    adminIpWhitelist: [],
    port: 5001,
    host: '0.0.0.0',
    isProduction: false,
    isReplit: false,
    corsAllowedOrigins: [],
    corsAllowCredentials: false,
  },
}));

vi.mock('../features', () => ({
  featureFlags: {
    PAPYR_MODE: 'team',
    FEATURE_TEAMS: true,
    FEATURE_ADMIN: false,
    FEATURE_CALENDAR: false,
    FEATURE_TEMPLATES: false,
    FEATURE_AUTOMATION: false,
    FEATURE_NOTIFICATIONS: false,
    FEATURE_AI_SEARCH: false,
    FEATURE_COLLABORATION: true,
  },
  isFeatureEnabled: () => true,
}));

vi.mock('../services/workflow', async () => ({
  triggerWorkflows: vi.fn().mockResolvedValue(undefined),
  initWorkflowService: vi.fn(),
}));

vi.mock('../storage', async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  const { mockStorageModuleFrom } = await import('./test-storage-helper');
  return mockStorageModuleFrom(actual);
});

import * as storageModule from '../storage.js';
const storage: any = (storageModule as any).storage;

const EDITOR = 1;
const VIEWER = 2;
const token = (id: number) =>
  jwt.sign({ id, email: `user-${id}@example.com`, role: 'user' }, SECRET);
const as = (id: number) => ({ Authorization: `Bearer ${token(id)}` });
const blocks = (content: string) =>
  [{ id: 'b1', type: 'paragraph', content, properties: {}, order: 0, children: [] }] as any;

let page: any;
let versions: any[];
/** What the next page write waits for, or throws. */
let nextWrites: Array<() => Promise<void>>;
/** Lets every held write go, also when a test failed before doing so itself. */
let held: Array<() => void> = [];
const hold = () => new Promise<void>((resolve) => held.push(resolve));
const release = () => held.splice(0).forEach((resolve) => resolve());
const releaseFirst = () => held.shift()!();
let app: express.Express;
let server: http.Server;
let url: string;
let mod: typeof import('../services/yjs-collaboration.js');
const open: Array<{ session: YjsSession; socket: Socket }> = [];

const until = (check: () => unknown) =>
  vi.waitFor(() => expect(check()).toBeTruthy(), { timeout: 5000, interval: 20 });
const doc = () => mod.yjsManager!.getDoc(DOC);
const texts = () => page.blocks.map((b: any) => b.content);
const kept = () => versions.filter((v) => v.changeDescription === LABEL).map((v) => v.content);

async function editor() {
  const socket = connect(`${url}/yjs`, {
    transports: ['websocket'],
    forceNew: true,
    extraHeaders: as(EDITOR),
  });
  const session = new YjsSession(socket, {
    documentId: DOC,
    pageId: PAGE,
    onBlocksChange: () => {},
  });
  open.push({ session, socket });
  await until(() => session.synced);
  return { session, socket };
}
const type = async (session: YjsSession, content: string) => {
  updateBlock(session.doc!, 'b1', { content });
  await until(() => readBlocks(doc()!.ydoc)[0].content === content);
};
const leave = async () => {
  for (const { session, socket } of open.splice(0)) {
    session.destroy();
    socket.disconnect();
  }
  await until(() => !doc()?.clients.size);
};

const autosave = (body: object, user = EDITOR) =>
  request(app).put(`/api/pages/${PAGE}/autosave`).set(as(user)).send(body);
const put = (body: object) => request(app).put(`/api/pages/${PAGE}`).set(as(EDITOR)).send(body);

beforeAll(async () => {
  Object.assign(process.env, {
    JWT_SECRET: SECRET,
    COLLAB_REQUIRE_AUTH: '1',
    // Nothing is saved on a timer during a test unless the test asks
    COLLAB_SAVE_DEBOUNCE_MS: '60000',
    COLLAB_SAVE_MAX_WAIT_MS: '60000',
    COLLAB_SAVE_RETRY_MS: '60000',
    COLLAB_RATE_LIMIT_SAVES_PER_MIN: '60',
  });
  app = express();
  app.use(express.json());
  ({ httpServer: server } = await registerRoutes(app, storage));
  mod = await import('../services/yjs-collaboration.js');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

beforeEach(() => {
  vi.clearAllMocks();
  resetEditSessions();
  (featureFlags as { FEATURE_COLLABORATION: boolean }).FEATURE_COLLABORATION = true;
  page = {
    id: PAGE,
    title: 'Plan',
    slug: 'plan',
    content: 'first',
    blocks: blocks('first'),
    folder: 'docs',
    tags: [],
    author: 'someone@example.com',
    parentId: null,
    teamId: null,
    organizationId: null,
    isPublished: true,
    icon: null,
    metadata: {},
    deletedAt: null,
  };
  versions = [];
  nextWrites = [];
  storage.db = {
    select: (columns: object) => ({
      from: () => ({
        where: async (condition: SQL) => {
          if ('maxVersion' in columns) return [{ maxVersion: versions.length }];
          // The lookup for a version that already holds this title and body
          const [, title, content] = new PgDialect().sqlToQuery(condition).params;
          return versions.filter((v) => v.title === title && v.content === content);
        },
      }),
    }),
    insert: () => ({ values: async (row: any) => void versions.push(row) }),
  };
  storage.checkPagePermission.mockImplementation(
    async (userId: number, _page: number, level: string) =>
      userId === EDITOR || (userId === VIEWER && level === 'viewer')
  );
  storage.canEditPage.mockImplementation(async (userId: number) => userId === EDITOR);
  storage.getUserTeamIds.mockResolvedValue([]);
  storage.getWikiPage.mockImplementation(async () => structuredClone(page));
  storage.updateWikiPage.mockImplementation(async (_id: number, data: object) => {
    await nextWrites.shift()?.();
    page = { ...page, ...structuredClone(data) };
    return structuredClone(page);
  });
  storage.getPageYjsState.mockResolvedValue(undefined);
  storage.savePageYjsState.mockResolvedValue(undefined);
  storage.deletePageYjsState.mockResolvedValue(undefined);
});

afterEach(async () => {
  nextWrites = [];
  release();
  await leave();
  await mod.yjsManager!.unloadDoc(DOC, 'ttl');
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('a body write while the realtime document holds the body', () => {
  for (const [route, send] of [
    ['autosave', autosave],
    ['PUT', put],
  ] as const) {
    it(`${route} is refused whole while someone is connected, and the text is kept`, async () => {
      await editor();
      const res = await send({ title: 'Renamed', blocks: blocks('by rest') });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'page_revision_conflict', realtimeOpen: true });
      expect(res.body.page.content).toBe('first');
      expect(storage.updateWikiPage).not.toHaveBeenCalled();
      expect(page.title).toBe('Plan');
      expect(kept()).toEqual(['by rest']);
    });
  }

  it('is refused with nobody connected while a save waits to be tried again', async () => {
    const a = await editor();
    await type(a.session, 'typed');
    nextWrites = [
      async () => {
        throw new Error('database is away');
      },
    ];
    await leave();
    await until(() => doc()!.metrics.savesFailed === 1);
    const res = await autosave({ blocks: blocks('by rest') });
    expect(res.status).toBe(409);
    expect(res.body.realtimeOpen).toBe(true);
    expect(texts()).toEqual(['first']);
    expect(kept()).toEqual(['by rest']);
  });

  it('is refused with nobody connected while a save is being written', async () => {
    const a = await editor();
    await type(a.session, 'typed');
    nextWrites = [hold];
    await leave();
    await until(() => storage.updateWikiPage.mock.calls.length === 1);
    const arrived = vi.spyOn(mod.yjsManager!, 'holdsBody');
    const writing = autosave({ blocks: blocks('by rest') }).then((res) => res);
    await until(() => arrived.mock.calls.length > 0);
    release();
    expect((await writing).status).toBe(409);
    arrived.mockRestore();
    expect(texts()).toEqual(['typed']);
    expect(kept()).toEqual(['by rest']);
  });

  for (const [route, send] of [
    ['autosave', autosave],
    ['PUT', put],
  ] as const) {
    it(`${route} with content and no blocks is refused the same way`, async () => {
      await editor();
      const res = await send({ title: 'Renamed', content: 'content by rest' });
      expect(res.status).toBe(409);
      expect(res.body.realtimeOpen).toBe(true);
      expect(storage.updateWikiPage).not.toHaveBeenCalled();
      expect(page).toMatchObject({ title: 'Plan', content: 'first' });
      expect(kept()).toEqual(['content by rest']);
    });
  }

  it('is refused while a save that the page already holds is still finishing', async () => {
    const a = await editor();
    await type(a.session, 'typed');
    storage.savePageYjsState.mockImplementationOnce(hold);
    await leave();
    await until(() => held.length === 1);
    expect(doc()!.dirty).toBe(false);
    const arrived = vi.spyOn(mod.yjsManager!, 'holdsBody');
    const writing = autosave({ blocks: blocks('by rest') }).then((res) => res);
    await until(() => arrived.mock.calls.length > 0);
    release();
    expect((await writing).status).toBe(409);
    arrived.mockRestore();
    expect(texts()).toEqual(['typed']);
    expect(kept()).toEqual(['by rest']);
  });

  it('keeps sent content with the blocks it reads as', async () => {
    await editor();
    expect((await put({ content: 'content by rest' })).status).toBe(409);
    const version = versions.find((v) => v.changeDescription === LABEL);
    expect(version.blocks.map((b: any) => b.content)).toEqual(['content by rest']);
  });

  it('a write without a body is saved while someone is connected', async () => {
    await editor();
    expect((await autosave({ title: 'Renamed' })).status).toBe(200);
    expect((await put({ tags: ['a'] })).status).toBe(200);
    expect(page).toMatchObject({ title: 'Renamed', tags: ['a'] });
    expect(versions.filter((v) => v.changeDescription === LABEL)).toEqual([]);
  });

  it('permission is decided first', async () => {
    await editor();
    expect((await autosave({ blocks: blocks('x') }, VIEWER)).status).toBe(403);
    expect(versions).toEqual([]);
  });

  it('a body write is saved when no document of the page is loaded', async () => {
    const res = await autosave({ blocks: blocks('by rest') });
    expect(res.status).toBe(200);
    expect(texts()).toEqual(['by rest']);
  });

  it('with the flag off a body write is saved as before', async () => {
    await editor();
    (featureFlags as { FEATURE_COLLABORATION: boolean }).FEATURE_COLLABORATION = false;
    const res = await autosave({ blocks: blocks('flag off') });
    expect(res.status).toBe(200);
    expect(res.body.realtimeOpen).toBeUndefined();
    expect(texts()).toEqual(['flag off']);
  });
});

describe('a loaded document and a body written through REST', () => {
  it('a document everyone left takes up the written blocks, and keeps them on its next save', async () => {
    await editor();
    await leave();
    expect((await autosave({ blocks: blocks('by rest') })).status).toBe(200);

    const b = await editor();
    expect(readBlocks(b.session.doc!)[0].content).toBe('by rest');
    await type(b.session, 'by rest, then typed');
    await mod.saveCollaborativeDocs(PAGE);
    expect(texts()).toEqual(['by rest, then typed']);
  });

  it('a page stored as content only is taken up too', async () => {
    page.blocks = [];
    await editor();
    await leave();
    expect((await put({ content: 'content by rest' })).status).toBe(200);

    const b = await editor();
    expect(readBlocks(b.session.doc!).map((x) => x.content)).toEqual(['content by rest']);
  });

  it('a document joined while the write was under way takes up the written blocks', async () => {
    nextWrites = [hold];
    const writing = autosave({ blocks: blocks('by rest') }).then((res) => res);
    await until(() => storage.updateWikiPage.mock.calls.length === 1);
    const a = await editor();
    release();
    expect((await writing).status).toBe(200);
    await until(() => readBlocks(a.session.doc!)[0]?.content === 'by rest');
  });
});

describe('a REST write or restore and a realtime save at the same time', () => {
  it('a write under way and an edit made meanwhile are both left in the history or the page', async () => {
    nextWrites = [hold, hold];
    const writing = autosave({ blocks: blocks('by rest') }).then((res) => res);
    await until(() => held.length === 1);
    const a = await editor();
    await type(a.session, 'typed');
    const saving = mod.saveCollaborativeDocs(PAGE);
    releaseFirst();
    expect((await writing).status).toBe(200);
    release();
    await saving;
    expect(texts()).toEqual(['by rest']);
    expect(readBlocks(doc()!.ydoc)[0].content).toBe('by rest');
    expect(versions.map((v) => v.content)).toContain('typed');
  });

  it('a save asked for while a version is being restored does not write over it', async () => {
    const a = await editor();
    storage.getPageVersion.mockResolvedValue({ id: 5, pageId: PAGE });
    storage.restorePageVersion.mockImplementation(async () => {
      await hold();
      page = { ...page, content: 'restored', blocks: blocks('restored') };
      return { page };
    });
    const restoring = request(app)
      .post(`/api/pages/${PAGE}/versions/5/restore`)
      .set(as(EDITOR))
      .then((res) => res);
    await until(() => held.length === 1);
    await type(a.session, 'typed');
    nextWrites = [hold];
    const saving = mod.saveCollaborativeDocs(PAGE);
    releaseFirst();
    expect((await restoring).status).toBe(200);
    release();
    await saving;
    expect(texts()).toEqual(['restored']);
    expect(readBlocks(doc()!.ydoc)[0].content).toBe('restored');
  });
});
