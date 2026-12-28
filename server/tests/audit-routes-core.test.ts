/**
 * Core routes audit trail coverage (issue #124 X2).
 *
 * Verifies that every security-relevant action wired in server/routes.ts writes exactly one
 * audit event of the expected type:
 * - auth.register, auth.login.succeeded, auth.login.failed, auth.logout, auth.password.changed
 * - page.created, page.updated, page.deleted (trash + permanent), page.restored, page.moved
 * - page.permission.granted, page.permission.revoked
 * - page.public_link.created, page.public_link.revoked
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';

const configMock = vi.hoisted(() => ({
  config: {
    jwtSecret: 'audit-core-test-secret',
    adminEmails: [] as string[],
    enforceAuthForWrites: true,
    rateLimitEnabled: false,
    rateLimitWindowMs: 60_000,
    rateLimitMax: 1000,
    adminIpWhitelist: [],
    signupMode: 'open' as const,
    port: 5001,
    host: '0.0.0.0',
    isProduction: false,
    isReplit: false,
  },
}));
vi.mock('../config', () => configMock);

vi.mock('../storage', async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  const { mockStorageModuleFrom } = await import('./test-storage-helper');
  return mockStorageModuleFrom(actual);
});

vi.mock('../organizations.js', () => ({
  createUserInDefaultOrganization: vi.fn(async (_db: any, data: any) => ({
    id: 50,
    name: data.name,
    email: data.email,
    isActive: true,
  })),
  defaultOrganizationId: vi.fn(async () => 1),
  lockAddressAndCheckTaken: vi.fn(async () => undefined),
}));

vi.mock('../services/workflow.js', () => ({
  initWorkflowService: vi.fn(),
  triggerWorkflows: vi.fn(async () => undefined),
}));

vi.mock('../services/page-access-events.js', () => ({
  notifyPageAccessChanged: vi.fn(async () => undefined),
  notifyPageRestored: vi.fn(async () => undefined),
  notifySessionsEnded: vi.fn(async () => undefined),
  notifyPublicAccessChanged: vi.fn(async () => undefined),
  onPageAccessChanged: vi.fn(() => () => undefined),
}));

vi.mock('../services/socket.js', () => ({
  setupSocketIO: vi.fn(),
  registerRealtimeAccessInvalidation: vi.fn(),
  registerRealtimeSessionInvalidation: vi.fn(),
}));

import * as storageModule from '../storage.js';
import { registerRoutes } from '../routes.js';

const storage: any = (storageModule as any).storage;

const USER = { id: 10, name: 'Alice', email: 'alice@org1.test', isActive: true };
const tokenFor = (u = USER) =>
  `Bearer ${jwt.sign({ id: u.id, email: u.email }, 'audit-core-test-secret')}`;

let app: express.Express;
let passwordHash: string;

beforeEach(async () => {
  vi.clearAllMocks();
  passwordHash = await bcrypt.hash('CorrectPass!1', 4);

  storage.getUserAccount.mockResolvedValue(USER);
  storage.getOrganizationMembership.mockResolvedValue({
    organizationId: 1,
    role: 'owner',
    aiAllowed: true,
  });
  storage.checkPagePermission.mockResolvedValue(true);
  storage.getUserTeamIds.mockResolvedValue([1]);
  storage.getLiveDescendantIds.mockResolvedValue([]);
  storage.getAllDescendantIds.mockResolvedValue([]);
  storage.getReadableSiblingIds.mockResolvedValue([101]);
  storage.trashPages.mockResolvedValue(1);
  storage.getTrashedTogetherIds.mockResolvedValue([101]);
  storage.restorePages.mockResolvedValue(1);
  storage.createAuditEvent.mockImplementation(async (input: any) => ({
    id: 1,
    ...input,
    createdAt: new Date('2026-12-29T00:00:00Z'),
  }));

  app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.locals.storage = storage;
  await registerRoutes(app, storage);
});

describe('core routes audit trail coverage (issue #124 X2)', () => {
  it('records auth.register, auth.login.failed, auth.login.succeeded, auth.logout, auth.password.changed', async () => {
    // register
    storage.db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(async () => []),
        })),
      })),
    };
    const reg = await request(app)
      .post('/api/auth/register')
      .send({ name: 'New User', email: 'newuser@org1.test', password: 'StrongPass!1' });
    expect(reg.status).toBe(201);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ eventType: 'auth.register', targetType: 'user', targetId: '50' })
    );

    // login failed (wrong password)
    storage.db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(async () => [{ ...USER, hashedPassword: passwordHash }]),
        })),
      })),
    };
    const failLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: USER.email, password: 'WrongPassword!1' });
    expect(failLogin.status).toBe(401);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        eventType: 'auth.login.failed',
        targetType: 'session',
        metadata: { reason: 'invalid_password' },
      })
    );

    // login succeeded
    const okLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: USER.email, password: 'CorrectPass!1' });
    expect(okLogin.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ eventType: 'auth.login.succeeded', targetType: 'session' })
    );

    // logout
    const logout = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', tokenFor());
    expect(logout.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ eventType: 'auth.logout', targetType: 'session' })
    );

    // change-password
    storage.changePassword.mockResolvedValueOnce(new Date('2026-12-29T00:05:00Z'));
    const cp = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', tokenFor())
      .send({ currentPassword: 'CorrectPass!1', newPassword: 'BetterPass!2' });
    expect(cp.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        eventType: 'auth.password.changed',
        targetType: 'user',
        targetId: String(USER.id),
      })
    );

    expect(storage.createAuditEvent).toHaveBeenCalledTimes(5);
  });

  it('records page.created, page.updated, page.moved, page.deleted (trash & permanent), page.restored', async () => {
    const samplePage = {
      id: 101,
      organizationId: 1,
      title: 'Design Spec',
      slug: 'design-spec',
      content: 'hello',
      folder: 'docs',
      tags: [],
      blocks: [],
      metadata: {},
      author: USER.email,
      teamId: null,
      parentId: null,
      deletedAt: null,
      updatedAt: new Date('2026-12-29T00:00:00Z'),
      createdAt: new Date('2026-12-29T00:00:00Z'),
    };

    // page.created
    storage.createWikiPage.mockResolvedValueOnce(samplePage);
    const created = await request(app)
      .post('/api/pages')
      .set('Authorization', tokenFor())
      .send({ title: 'Design Spec', slug: 'design-spec', content: 'hello', folder: 'docs' });
    expect(created.status).toBe(201);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: 'page.created',
        targetType: 'page',
        targetId: '101',
      })
    );

    // page.updated
    storage.getWikiPage.mockResolvedValue(samplePage);
    storage.updateWikiPage.mockResolvedValueOnce({ ...samplePage, title: 'Updated Spec' });
    const updated = await request(app)
      .put('/api/pages/101')
      .set('Authorization', tokenFor())
      .send({ title: 'Updated Spec' });
    expect(updated.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: 'page.updated',
        targetType: 'page',
        targetId: '101',
      })
    );

    // page.moved
    storage.placePageInTree.mockResolvedValueOnce(undefined);
    const moved = await request(app)
      .post('/api/pages/101/move')
      .set('Authorization', tokenFor())
      .send({ parentId: null, afterId: null });
    expect(moved.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: 'page.moved',
        targetType: 'page',
        targetId: '101',
      })
    );

    // page.deleted (trash)
    const trashed = await request(app)
      .delete('/api/pages/101')
      .set('Authorization', tokenFor());
    expect(trashed.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: 'page.deleted',
        targetType: 'page',
        targetId: '101',
        metadata: { mode: 'trash', trashedCount: 1 },
      })
    );

    // page.restored
    const restored = await request(app)
      .post('/api/trash/101/restore')
      .set('Authorization', tokenFor());
    expect(restored.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: 'page.restored',
        targetType: 'page',
        targetId: '101',
      })
    );

    // page.deleted (permanent)
    storage.permanentlyDeleteWikiPage.mockResolvedValueOnce(true);
    const perm = await request(app)
      .delete('/api/trash/101')
      .set('Authorization', tokenFor());
    expect(perm.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        eventType: 'page.deleted',
        targetType: 'page',
        targetId: '101',
        metadata: { mode: 'permanent' },
      })
    );

    expect(storage.createAuditEvent).toHaveBeenCalledTimes(6);
  });

  it('records page.permission.granted, page.permission.revoked, page.public_link.created, page.public_link.revoked', async () => {
    const samplePage = { id: 101, organizationId: 1, title: 'Doc', deletedAt: null };
    storage.getWikiPage.mockResolvedValue(samplePage);
    storage.isGranteeInPageOrganization.mockResolvedValue(true);
    storage.addPagePermission.mockResolvedValueOnce({
      id: 401,
      pageId: 101,
      entityType: 'user',
      entityId: 22,
      permission: 'editor',
    });

    const granted = await request(app)
      .post('/api/pages/101/permissions')
      .set('Authorization', tokenFor())
      .send({ entityType: 'user', entityId: 22, permission: 'editor' });
    expect(granted.status).toBe(201);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        eventType: 'page.permission.granted',
        targetType: 'permission',
        targetId: '401',
      })
    );

    storage.getPagePermissions.mockResolvedValueOnce([
      { id: 401, pageId: 101, entityType: 'user', entityId: 22, permission: 'editor' },
    ]);
    storage.removePagePermission.mockResolvedValueOnce(true);
    const revoked = await request(app)
      .delete('/api/pages/101/permissions/401')
      .set('Authorization', tokenFor());
    expect(revoked.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        eventType: 'page.permission.revoked',
        targetType: 'permission',
        targetId: '401',
      })
    );

    storage.generatePublicLinkToken.mockReturnValueOnce('tok_secret_never_logged');
    storage.createPublicLink.mockResolvedValueOnce({
      id: 501,
      pageId: 101,
      token: 'tok_secret_never_logged',
      permission: 'viewer',
      password: null,
      expiresAt: null,
      createdAt: new Date(),
    });
    const linkCreated = await request(app)
      .post('/api/pages/101/share')
      .set('Authorization', tokenFor())
      .send({ permission: 'viewer' });
    expect(linkCreated.status).toBe(201);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        eventType: 'page.public_link.created',
        targetType: 'public_link',
        targetId: '501',
      })
    );

    storage.deletePublicLinkForPage.mockResolvedValueOnce(true);
    const linkRevoked = await request(app)
      .delete('/api/pages/101/share/tok_secret_never_logged')
      .set('Authorization', tokenFor());
    expect(linkRevoked.status).toBe(200);
    // Raw token must never appear in the audit event targetId or metadata.
    const lastCall = storage.createAuditEvent.mock.calls.at(-1)?.[0];
    expect(lastCall.eventType).toBe('page.public_link.revoked');
    expect(lastCall.targetId).toBe('101');
    expect(JSON.stringify(lastCall)).not.toContain('tok_secret_never_logged');

    expect(storage.createAuditEvent).toHaveBeenCalledTimes(4);
  });
});
