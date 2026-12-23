/**
 * A REST body write while the page's realtime document has changes still to save, with nobody
 * connected to it: refused like a stale save. The real routes and realtime server, mocked storage.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import express from 'express';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import jwt from 'jsonwebtoken';
import { registerRoutes } from '../routes';
import { resetEditSessions } from '../services/page-save';
import { pageRevision, PageRevisionConflictError } from '../services/page-revision';
import { insertBlock } from '../../shared/yjs-blocks';

const TEST_SECRET = 'page-revision-route-test-secret';

vi.mock('../config', () => ({
  config: {
    jwtSecret: 'page-revision-route-test-secret',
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
  },
}));

vi.mock('../features', () => ({
  featureFlags: {
    PAPYR_MODE: 'team',
    FEATURE_TEAMS: true,
    FEATURE_ADMIN: false,
    FEATURE_CALENDAR: false,
    FEATURE_TEMPLATES: false,
    FEATURE_AUTOMATION: true,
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

type Level = 'viewer' | 'commenter' | 'editor' | 'owner';
const RANK: Record<Level, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };

const EDITOR = { id: 1, email: 'editor@example.com' };
const VIEWER = { id: 2, email: 'viewer@example.com' };
const OUTSIDER = { id: 3, email: 'outsider@example.com' };
const PAGE = 100;
const GRANTS: Record<number, Level> = { [EDITOR.id]: 'editor', [VIEWER.id]: 'viewer' };

const as = (user: { id: number; email: string }) => ({
  Authorization: `Bearer ${jwt.sign({ id: user.id, email: user.email, role: 'user' }, TEST_SECRET)}`,
});

const block = (content: string) => [
  { id: 'b1', type: 'paragraph', content, properties: {}, order: 0, children: [] },
];

let stored: Record<string, any>;
let app: Express;
let server: http.Server;

beforeAll(async () => {
  app = express();
  app.use(express.json());
  ({ httpServer: server } = await registerRoutes(app, storage));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  vi.clearAllMocks();
  resetEditSessions();
  stored = {
    id: PAGE,
    title: 'Plan',
    slug: 'plan',
    content: 'first',
    blocks: block('first'),
    folder: 'docs',
    tags: [],
    author: 'someone@example.com',
    parentId: null,
    teamId: null,
    isPublished: true,
    icon: null,
    metadata: {},
    deletedAt: null,
  };
  storage.checkPagePermission.mockImplementation(
    async (userId: number | undefined, _pageId: number, level: Level) => {
      const held = userId ? GRANTS[userId] : undefined;
      return !!held && RANK[held] >= RANK[level];
    }
  );
  storage.getUserTeamIds.mockResolvedValue([]);
  storage.getWikiPage.mockImplementation(async (id: number) =>
    id === PAGE ? { ...stored } : undefined
  );
  storage.getWikiPageBySlug.mockImplementation(async (slug: string) =>
    slug === stored.slug ? { ...stored } : undefined
  );
  // Like the real storage: with `ifRevision` the stored page must still have that revision.
  storage.updateWikiPage.mockImplementation(
    async (id: number, data: object, options?: { ifRevision?: string }) => {
      if (options?.ifRevision !== undefined && options.ifRevision !== pageRevision(stored as any)) {
        throw new PageRevisionConflictError({ ...stored } as any);
      }
      stored = { ...stored, ...data };
      return { ...stored, id };
    }
  );
});

const autosave = (body: object, user?: { id: number; email: string }) => {
  const call = request(app).put(`/api/pages/${PAGE}/autosave`);
  return (user ? call.set(as(user)) : call).send(body);
};
describe('a body write while the realtime document has unsaved changes', () => {
  it('is refused with nobody connected, and accepted once the document is saved', async () => {
    const realtime = await import('../services/yjs-collaboration.js');
    realtime.setupYjsCollaboration(new SocketIOServer(), storage);
    const manager = realtime.yjsManager!;
    const doc = await manager.getOrCreate(`page-${PAGE}`, PAGE);
    insertBlock(doc.ydoc, 1, { id: 'b2', type: 'paragraph', content: 'not yet saved' });
    expect(doc.clients.size).toBe(0);

    const refused = await autosave({ blocks: block('over it') }, EDITOR);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'page_revision_conflict', realtimeOpen: true });
    expect(storage.updateWikiPage).not.toHaveBeenCalled();

    await expect(manager.saveDoc(`page-${PAGE}`, 'manual')).resolves.toBe('saved');
    expect((await autosave({ blocks: block('after it') }, EDITOR)).status).toBe(200);
    expect(stored.blocks[0].content).toBe('after it');
  });
});
