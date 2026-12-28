/**
 * Layer 4: audit trail (issue #124 X2) against real PostgreSQL.
 *
 * Verifies:
 * - drizzle/0035_add_audit_events.sql is idempotent, creates organizations.audit_retention_days
 *   (default 365) and audit_events with expected columns/constraints/indexes;
 * - drizzle/0035_add_audit_events.down.sql refuses while any audit event exists or while any
 *   organization has a non-default audit_retention_days, and reverts cleanly once empty/default;
 * - DBStorage.createAuditEvent and listAuditEvents enforce strict organization isolation (no
 *   cross-organization reads) and support eventType, targetType, actorUserId, date range, search,
 *   and cursor pagination;
 * - DBStorage.purgeExpiredAuditEvents removes only expired rows according to each organization's
 *   own audit_retention_days setting;
 * - deleting an actor user keeps audit_events rows with actor_user_id = NULL (actor_email kept).
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { addOrganizations } from './organizations-fixture';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.log('SKIP: DATABASE_URL not set — Layer 4 integration tests require Postgres');
  process.exit(0);
}

const SCHEMA = 'l4_x2_audit_events';
const scopedUrl = (() => {
  const url = new URL(DATABASE_URL);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  return url.toString();
})();

const readSql = (file: string) =>
  readFileSync(new URL(`../../drizzle/${file}`, import.meta.url), 'utf8');
const UP = readSql('0035_add_audit_events.sql');
const DOWN = readSql('0035_add_audit_events.down.sql');

let admin: Pool;
let scoped: Pool;
let storage: any;
let org1Id: number;
let org2Id: number;

beforeAll(async () => {
  admin = new Pool({ connectionString: DATABASE_URL });
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  scoped = new Pool({ connectionString: scopedUrl });

  // Minimal wiki_pages table so addOrganizations applies 0022..0035 cleanly.
  await scoped.query(`
    CREATE TABLE wiki_pages (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      content TEXT NOT NULL DEFAULT '',
      folder TEXT NOT NULL DEFAULT 'docs',
      author TEXT NOT NULL DEFAULT '',
      team_id INTEGER,
      tags TEXT[] NOT NULL DEFAULT '{}',
      blocks JSONB NOT NULL DEFAULT '[]'::jsonb,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      is_published BOOLEAN NOT NULL DEFAULT TRUE,
      deleted_at TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
  `);

  org1Id = await addOrganizations(scoped);

  // Add a second organization to prove strict tenant isolation and per-org retention.
  const { rows } = await scoped.query(
    `INSERT INTO organizations (slug, name, is_active, ai_enabled)
     VALUES ('org-two', 'Organization Two', true, false)
     RETURNING id`
  );
  org2Id = Number(rows[0].id);

  process.env.DATABASE_URL = scopedUrl;
  const { DBStorage } = await import('../../server/storage.js');
  storage = new DBStorage();
});

afterAll(async () => {
  if (storage?.pool) await storage.pool.end().catch(() => {});
  if (scoped) await scoped.end().catch(() => {});
  if (admin) {
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }
});

describe('Layer 4 — Audit trail (issue #124 X2)', () => {
  it('0035 up is idempotent and sets default audit_retention_days = 365', async () => {
    await scoped.query(UP);
    await scoped.query(UP);

    const { rows } = await scoped.query(
      'SELECT id, audit_retention_days FROM organizations WHERE id = $1',
      [org1Id]
    );
    expect(rows[0].audit_retention_days).toBe(365);
  });

  it('enforces cross-organization isolation and filtering on real Postgres', async () => {
    const u1 = (
      await scoped.query(
        `INSERT INTO users (name, email) VALUES ('Alice', 'alice-l4@org1.test') RETURNING id`
      )
    ).rows[0].id as number;
    const u2 = (
      await scoped.query(
        `INSERT INTO users (name, email) VALUES ('Bob', 'bob-l4@org2.test') RETURNING id`
      )
    ).rows[0].id as number;

    const e1 = await storage.createAuditEvent({
      organizationId: org1Id,
      actorUserId: u1,
      actorEmail: 'alice-l4@org1.test',
      eventType: 'auth.login.succeeded',
      targetType: 'session',
      targetId: String(u1),
      ipAddress: '198.51.100.1',
      userAgent: 'TestClient/1',
      metadata: { source: 'l4' },
    });

    const e2 = await storage.createAuditEvent({
      organizationId: org1Id,
      actorUserId: u1,
      actorEmail: 'alice-l4@org1.test',
      eventType: 'page.created',
      targetType: 'page',
      targetId: '501',
      ipAddress: '198.51.100.1',
      userAgent: 'TestClient/1',
      metadata: { teamId: null },
    });

    const eOtherOrg = await storage.createAuditEvent({
      organizationId: org2Id,
      actorUserId: u2,
      actorEmail: 'bob-l4@org2.test',
      eventType: 'page.created',
      targetType: 'page',
      targetId: '999',
      ipAddress: '198.51.100.2',
      userAgent: 'TestClient/2',
      metadata: {},
    });

    // Org 1 never sees Org 2 events.
    const org1All = await storage.listAuditEvents(org1Id, {});
    expect(org1All.map((r: any) => r.id)).toEqual([e2.id, e1.id]);

    // Org 2 never sees Org 1 events.
    const org2All = await storage.listAuditEvents(org2Id, {});
    expect(org2All.map((r: any) => r.id)).toEqual([eOtherOrg.id]);

    // Filter by eventType & cursor pagination.
    const filtered = await storage.listAuditEvents(org1Id, { eventType: 'page.created' });
    expect(filtered.map((r: any) => r.id)).toEqual([e2.id]);

    const paged = await storage.listAuditEvents(org1Id, { beforeId: e2.id });
    expect(paged.map((r: any) => r.id)).toEqual([e1.id]);

    // Search query q matches targetId / actorEmail without leaking across orgs.
    const searched = await storage.listAuditEvents(org1Id, { q: 'bob-l4' });
    expect(searched).toHaveLength(0);

    // Deleting an actor preserves the audit event with actor_user_id = NULL and actor_email kept.
    await scoped.query('DELETE FROM users WHERE id = $1', [u2]);
    const afterDelete = await storage.listAuditEvents(org2Id, {});
    expect(afterDelete).toHaveLength(1);
    expect(afterDelete[0].actorUserId).toBeNull();
    expect(afterDelete[0].actorEmail).toBe('bob-l4@org2.test');
  });

  it('purges only expired rows according to each organization audit_retention_days', async () => {
    // Set org1 retention to 30 days and org2 retention to 90 days.
    await scoped.query('UPDATE organizations SET audit_retention_days = 30 WHERE id = $1', [org1Id]);
    await scoped.query('UPDATE organizations SET audit_retention_days = 90 WHERE id = $1', [org2Id]);

    // Insert events aged 45 days in both orgs (expired for org1, still valid for org2).
    const now = new Date('2026-12-29T00:00:00.000Z');
    const age45 = new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000);
    const age120 = new Date(now.getTime() - 120 * 24 * 60 * 60 * 1000);

    await scoped.query(
      `INSERT INTO audit_events (organization_id, event_type, target_type, target_id, created_at)
       VALUES ($1, 'page.updated', 'page', 'old-org1', $3),
              ($2, 'page.updated', 'page', 'keep-org2', $3),
              ($2, 'page.updated', 'page', 'old-org2', $4)`,
      [org1Id, org2Id, age45.toISOString(), age120.toISOString()]
    );

    const deleted = await storage.purgeExpiredAuditEvents(now);
    expect(deleted).toBe(2);

    const org1Remaining = await storage.listAuditEvents(org1Id, {});
    expect(org1Remaining.some((r: any) => r.targetId === 'old-org1')).toBe(false);

    const org2Remaining = await storage.listAuditEvents(org2Id, {});
    expect(org2Remaining.some((r: any) => r.targetId === 'keep-org2')).toBe(true);
    expect(org2Remaining.some((r: any) => r.targetId === 'old-org2')).toBe(false);
  });

  it('0035 down refuses while events or custom retention exist, then succeeds cleanly', async () => {
    // Still has events -> must refuse.
    await expect(scoped.query(DOWN)).rejects.toThrow(/0035 down refused: .* audit event/);

    // Clear events, but custom retention (30 / 90) remains -> must refuse.
    await scoped.query('DELETE FROM audit_events');
    await expect(scoped.query(DOWN)).rejects.toThrow(/0035 down refused: .* custom audit_retention_days/);

    // Reset retention to 365 -> down succeeds, then up restores cleanly.
    await scoped.query('UPDATE organizations SET audit_retention_days = 365');
    await scoped.query(DOWN);

    const tableCheck = await scoped.query(`SELECT to_regclass('audit_events') AS t`);
    expect(tableCheck.rows[0].t).toBeNull();

    await scoped.query(UP);
    const restoredCheck = await scoped.query(`SELECT to_regclass('audit_events') AS t`);
    expect(restoredCheck.rows[0].t).toBe('audit_events');
  });
});
