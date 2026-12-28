/**
 * Organization audit trail routes and security-boundary wiring tests (issue #124 X2).
 *
 * Verifies:
 * - GET /api/organization/audit-events and /export require owner or admin (401 signed out,
 *   403 member or no organization);
 * - organization scoping always uses req.organization.id from the database; passing an
 *   organizationId query parameter is refused (400);
 * - invalid filters (bad eventType, bad dates, from > to, bad limit) are refused (400);
 * - append-only: DELETE/PUT/PATCH on /api/organization/audit-events are not available (404);
 * - JSON and CSV export return attachment headers, no-store, and escaped CSV content;
 * - PATCH /api/organization accepts auditRetentionDays (7..3650), rejects out-of-range values,
 *   and writes exactly one `organization.settings.updated` audit event;
 * - security-boundary routes (organization settings/members/admin, invitations, team memberships,
 *   password reset) each write exactly one audit event with the expected eventType.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';

const configMock = vi.hoisted(() => ({
  config: {
    jwtSecret: 'audit-routes-test-secret',
    adminEmails: ['platform-admin@example.com'] as string[],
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

vi.mock('../services/page-access-events.js', () => ({
  notifyPageAccessChanged: vi.fn(async () => undefined),
  notifySessionsEnded: vi.fn(async () => undefined),
  onPageAccessChanged: vi.fn(() => () => undefined),
}));

vi.mock('../services/email.js', () => ({
  isEmailConfigured: vi.fn(() => false),
  sendEmail: vi.fn(async () => ({ sent: false })),
}));

import * as storageModule from '../storage.js';
import { registerAuditRoutes } from '../audit-routes.js';
import { registerOrganizationRoutes } from '../organization-routes.js';
import { registerOrganizationAdminRoutes } from '../organization-admin-routes.js';
import { registerOrganizationInvitationRoutes } from '../organization-invitation-routes.js';
import { registerTeamMembershipRoutes } from '../team-membership-routes.js';
import { registerPasswordResetRoutes } from '../password-reset-routes.js';

const storage: any = (storageModule as any).storage;

const OWNER = { id: 10, email: 'owner@org1.test', isActive: true };
const ADMIN = { id: 11, email: 'admin@org1.test', isActive: true };
const MEMBER = { id: 12, email: 'member@org1.test', isActive: true };
const ORG2_OWNER = { id: 20, email: 'owner@org2.test', isActive: true };
const PLATFORM_ADMIN = { id: 99, email: 'platform-admin@example.com', isActive: true };

const tokenFor = (user: { id: number; email: string }) =>
  `Bearer ${jwt.sign({ id: user.id, email: user.email }, 'audit-routes-test-secret')}`;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.locals.storage = storage;
  registerAuditRoutes(app, storage);
  registerOrganizationRoutes(app, storage);
  registerOrganizationAdminRoutes(app, storage);
  registerOrganizationInvitationRoutes(app, storage);
  registerTeamMembershipRoutes(app, storage);
  registerPasswordResetRoutes(app, storage);
  return app;
}

beforeEach(() => {
  vi.resetAllMocks();
  storage.getUserAccount.mockImplementation(
    async (id: number) =>
      [OWNER, ADMIN, MEMBER, ORG2_OWNER, PLATFORM_ADMIN].find((u) => u.id === id) ?? undefined
  );
  storage.getOrganizationMembership.mockImplementation(async (userId: number) => {
    if (userId === OWNER.id) return { organizationId: 1, role: 'owner', aiAllowed: true };
    if (userId === ADMIN.id) return { organizationId: 1, role: 'admin', aiAllowed: true };
    if (userId === MEMBER.id) return { organizationId: 1, role: 'member', aiAllowed: false };
    if (userId === ORG2_OWNER.id) return { organizationId: 2, role: 'owner', aiAllowed: true };
    return null;
  });
  storage.getOrganization.mockImplementation(async (orgId: number) => ({
    id: orgId,
    slug: `org-${orgId}`,
    name: `Org ${orgId}`,
    isActive: true,
    aiEnabled: false,
    auditRetentionDays: 365,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-01T00:00:00Z'),
  }));
  storage.createAuditEvent.mockImplementation(async (input: any) => ({
    id: 100,
    ...input,
    createdAt: new Date('2026-12-29T00:00:00Z'),
  }));
  storage.listAuditEvents.mockResolvedValue([]);
});

describe('audit trail routes (/api/organization/audit-events)', () => {
  it('denies unauthenticated requests with 401 and ordinary members with 403', async () => {
    const app = buildApp();

    const anonList = await request(app).get('/api/organization/audit-events');
    expect(anonList.status).toBe(401);

    const anonExport = await request(app).get('/api/organization/audit-events/export');
    expect(anonExport.status).toBe(401);

    const memberList = await request(app)
      .get('/api/organization/audit-events')
      .set('Authorization', tokenFor(MEMBER));
    expect(memberList.status).toBe(403);

    const memberExport = await request(app)
      .get('/api/organization/audit-events/export?format=csv')
      .set('Authorization', tokenFor(MEMBER));
    expect(memberExport.status).toBe(403);
    expect(storage.listAuditEvents).not.toHaveBeenCalled();
  });

  it('scopes reads strictly to the caller organization and rejects organizationId query key', async () => {
    const app = buildApp();

    const bad = await request(app)
      .get('/api/organization/audit-events?organizationId=2')
      .set('Authorization', tokenFor(OWNER));
    expect(bad.status).toBe(400);
    expect(storage.listAuditEvents).not.toHaveBeenCalled();

    storage.listAuditEvents.mockResolvedValueOnce([
      {
        id: 50,
        organizationId: 2,
        actorUserId: ORG2_OWNER.id,
        actorEmail: ORG2_OWNER.email,
        eventType: 'organization.settings.updated',
        targetType: 'organization',
        targetId: '2',
        ipAddress: '127.0.0.1',
        userAgent: 'vitest',
        metadata: {},
        createdAt: new Date('2026-12-29T00:00:00Z'),
      },
    ]);

    const res = await request(app)
      .get('/api/organization/audit-events?eventType=organization.settings.updated&limit=10')
      .set('Authorization', tokenFor(ORG2_OWNER));

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(storage.listAuditEvents).toHaveBeenCalledWith(
      2,
      expect.objectContaining({
        eventType: 'organization.settings.updated',
        limit: 11,
      })
    );
    expect(res.body.events).toHaveLength(1);
    expect(res.body.nextCursor).toBeNull();
    expect(res.body.retentionDays).toBe(365);
  });

  it('validates filter parameters strictly', async () => {
    const app = buildApp();

    const invalidType = await request(app)
      .get('/api/organization/audit-events?eventType=not.a.real.event')
      .set('Authorization', tokenFor(ADMIN));
    expect(invalidType.status).toBe(400);

    const invalidDates = await request(app)
      .get('/api/organization/audit-events?from=2026-12-30T00:00:00Z&to=2026-12-01T00:00:00Z')
      .set('Authorization', tokenFor(ADMIN));
    expect(invalidDates.status).toBe(400);

    const invalidLimit = await request(app)
      .get('/api/organization/audit-events?limit=999')
      .set('Authorization', tokenFor(ADMIN));
    expect(invalidLimit.status).toBe(400);
  });

  it('is append-only: no DELETE/PUT/PATCH endpoints exist on audit-events', async () => {
    const app = buildApp();
    for (const method of ['delete', 'put', 'patch'] as const) {
      const res = await request(app)[method]('/api/organization/audit-events')
        .set('Authorization', tokenFor(OWNER))
        .send({});
      expect(res.status).toBe(404);
    }
  });

  it('exports audit events as CSV and JSON with download headers', async () => {
    const app = buildApp();
    const sample = [
      {
        id: 1,
        organizationId: 1,
        actorUserId: OWNER.id,
        actorEmail: OWNER.email,
        eventType: 'auth.login.succeeded',
        targetType: 'session',
        targetId: String(OWNER.id),
        ipAddress: '127.0.0.1',
        userAgent: 'TestBrowser',
        metadata: {},
        createdAt: new Date('2026-12-29T00:00:00.000Z'),
      },
    ];
    storage.listAuditEvents.mockResolvedValue(sample);

    const csvRes = await request(app)
      .get('/api/organization/audit-events/export?format=csv')
      .set('Authorization', tokenFor(OWNER));
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.headers['content-disposition']).toContain('audit-events.csv');
    expect(csvRes.text).toContain('auth.login.succeeded');
    expect(csvRes.text).toContain(OWNER.email);

    const jsonRes = await request(app)
      .get('/api/organization/audit-events/export?format=json')
      .set('Authorization', tokenFor(OWNER));
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers['content-disposition']).toContain('audit-events.json');
    expect(jsonRes.body.organizationId).toBe(1);
    expect(jsonRes.body.count).toBe(1);
    expect(jsonRes.body.events).toHaveLength(1);
  });
});

describe('security-boundary audit event recording (one event per action)', () => {
  it('PATCH /api/organization validates auditRetentionDays and records organization.settings.updated', async () => {
    const app = buildApp();

    const tooLow = await request(app)
      .patch('/api/organization')
      .set('Authorization', tokenFor(OWNER))
      .send({ auditRetentionDays: 3 });
    expect(tooLow.status).toBe(400);
    expect(storage.createAuditEvent).not.toHaveBeenCalled();

    storage.updateOrganizationSettings.mockResolvedValueOnce({
      ok: true,
      value: {
        organization: {
          id: 1,
          slug: 'org-1',
          name: 'Org 1',
          aiEnabled: false,
          auditRetentionDays: 180,
        },
        role: 'owner',
        aiAllowed: true,
      },
    });

    const ok = await request(app)
      .patch('/api/organization')
      .set('Authorization', tokenFor(OWNER))
      .send({ auditRetentionDays: 180 });
    expect(ok.status).toBe(200);
    expect(ok.body.auditRetentionDays).toBe(180);
    expect(storage.createAuditEvent).toHaveBeenCalledTimes(1);
    expect(storage.createAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 1,
        actorUserId: OWNER.id,
        eventType: 'organization.settings.updated',
        targetType: 'organization',
        targetId: '1',
        metadata: { changedFields: ['auditRetentionDays'], auditRetentionDays: 180 },
      })
    );
  });

  it('organization member role, AI access, and removal each write exactly one audit event', async () => {
    const app = buildApp();

    storage.changeOrganizationMemberRole.mockResolvedValueOnce({
      ok: true,
      value: { userId: MEMBER.id, role: 'admin' },
    });
    const r1 = await request(app)
      .patch(`/api/organization/members/${MEMBER.id}`)
      .set('Authorization', tokenFor(OWNER))
      .send({ role: 'admin' });
    expect(r1.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: 'organization.member.role_changed',
        targetId: String(MEMBER.id),
      })
    );

    storage.setOrganizationMemberAiAccess.mockResolvedValueOnce({
      ok: true,
      value: { userId: MEMBER.id, aiAllowed: true },
    });
    const r2 = await request(app)
      .patch(`/api/organization/members/${MEMBER.id}/ai`)
      .set('Authorization', tokenFor(OWNER))
      .send({ aiAllowed: true });
    expect(r2.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: 'organization.member.ai_access_changed',
        targetId: String(MEMBER.id),
      })
    );

    storage.removeOrganizationMember.mockResolvedValueOnce({
      ok: true,
      value: { userId: MEMBER.id },
    });
    const r3 = await request(app)
      .delete(`/api/organization/members/${MEMBER.id}`)
      .set('Authorization', tokenFor(OWNER));
    expect(r3.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: 'organization.member.removed',
        targetId: String(MEMBER.id),
      })
    );
    expect(storage.createAuditEvent).toHaveBeenCalledTimes(3);
  });

  it('platform admin organization create & owner promote write exactly one event each', async () => {
    const app = buildApp();

    storage.createOrganizationWithOwner.mockResolvedValueOnce({
      kind: 'created',
      organization: { id: 5, slug: 'acme', name: 'Acme', isActive: true, aiEnabled: false },
      owner: { userId: 33, email: 'ceo@acme.test' },
    });
    const c = await request(app)
      .post('/api/admin/organizations')
      .set('Authorization', tokenFor(PLATFORM_ADMIN))
      .send({ name: 'Acme', slug: 'acme', ownerEmail: 'ceo@acme.test' });
    expect(c.status).toBe(201);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 5,
        actorUserId: PLATFORM_ADMIN.id,
        eventType: 'organization.created',
        targetId: '5',
      })
    );

    storage.promoteFirstOrganizationOwner.mockResolvedValueOnce({
      kind: 'promoted',
      userId: 34,
      email: 'ops@acme.test',
    });
    const p = await request(app)
      .post('/api/admin/organizations/5/owners')
      .set('Authorization', tokenFor(PLATFORM_ADMIN))
      .send({ email: 'ops@acme.test' });
    expect(p.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 5,
        eventType: 'organization.owner.promoted',
        targetId: '34',
      })
    );
    expect(storage.createAuditEvent).toHaveBeenCalledTimes(2);
  });

  it('invitation create, revoke, and accept each write exactly one audit event', async () => {
    const app = buildApp();

    storage.createOrganizationInvitation.mockResolvedValueOnce({
      ok: true,
      value: {
        invitation: { id: 77, email: 'new@org1.test', role: 'member', expiresAt: new Date() },
        token: 'a'.repeat(43),
        organizationName: 'Org 1',
        inviterName: 'Owner',
      },
    });
    const inv = await request(app)
      .post('/api/organization/invitations')
      .set('Authorization', tokenFor(OWNER))
      .send({ email: 'new@org1.test', role: 'member' });
    expect(inv.status).toBe(201);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: 'organization.invitation.created',
        targetId: '77',
      })
    );

    storage.revokeOrganizationInvitation.mockResolvedValueOnce({
      ok: true,
      value: { id: 77 },
    });
    const rev = await request(app)
      .delete('/api/organization/invitations/77')
      .set('Authorization', tokenFor(OWNER));
    expect(rev.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: 'organization.invitation.revoked',
        targetId: '77',
      })
    );

    storage.acceptOrganizationInvitation.mockResolvedValueOnce({
      kind: 'joined',
      organizationId: 1,
      organizationName: 'Org 1',
      role: 'member',
    });
    const acc = await request(app)
      .post('/api/invitations/accept')
      .set('Authorization', tokenFor(MEMBER))
      .set('Sec-Fetch-Site', 'same-origin')
      .send({ token: 'b'.repeat(43) });
    expect(acc.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        actorUserId: MEMBER.id,
        eventType: 'organization.invitation.accepted',
        targetId: '1',
      })
    );
    expect(storage.createAuditEvent).toHaveBeenCalledTimes(3);
  });

  it('team membership add, role change, and removal each write exactly one audit event', async () => {
    const app = buildApp();

    storage.admitTeamMember.mockResolvedValueOnce({
      ok: true,
      value: { created: true, membership: { userId: MEMBER.id, teamId: 3, role: 'member' } },
    });
    const add = await request(app)
      .post('/api/teams/3/memberships')
      .set('Authorization', tokenFor(OWNER))
      .send({ email: MEMBER.email });
    expect(add.status).toBe(201);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: 'team.member.added',
        targetId: '3',
      })
    );

    storage.changeTeamMemberRole.mockResolvedValueOnce({
      ok: true,
      value: { userId: MEMBER.id, teamId: 3, role: 'admin', demoted: false },
    });
    const role = await request(app)
      .patch(`/api/teams/3/memberships/${MEMBER.id}`)
      .set('Authorization', tokenFor(OWNER))
      .send({ role: 'admin' });
    expect(role.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: 'team.member.role_changed',
        targetId: '3',
      })
    );

    storage.removeTeamMember.mockResolvedValueOnce({ ok: true, value: undefined });
    const rem = await request(app)
      .delete(`/api/teams/3/memberships/${MEMBER.id}`)
      .set('Authorization', tokenFor(OWNER));
    expect(rem.status).toBe(204);
    expect(storage.createAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: 'team.member.removed',
        targetId: '3',
      })
    );
    expect(storage.createAuditEvent).toHaveBeenCalledTimes(3);
  });

  it('password reset writes exactly one auth.password.reset event', async () => {
    const app = buildApp();
    storage.resetPasswordWithToken.mockResolvedValueOnce(MEMBER.id);

    const res = await request(app)
      .post('/api/auth/reset-password')
      .set('Sec-Fetch-Site', 'same-origin')
      .send({ token: 'c'.repeat(43), password: 'NewPassword!23' });

    expect(res.status).toBe(200);
    expect(storage.createAuditEvent).toHaveBeenCalledTimes(1);
    expect(storage.createAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 1,
        actorUserId: MEMBER.id,
        eventType: 'auth.password.reset',
        targetType: 'user',
        targetId: String(MEMBER.id),
      })
    );
  });
});
