/**
 * Layer 4: OIDC SSO and verified domains (issue #124 X3) against real PostgreSQL.
 *
 * Verifies:
 * - drizzle/0036_add_oidc_sso.sql is idempotent;
 * - drizzle/0036_add_oidc_sso.down.sql refuses while an enabled OIDC config or verified domain
 *   exists, and succeeds once disabled/removed;
 * - domain uniqueness across organizations (409 domain_taken) and cross-org isolation;
 * - ssoRequired=true is refused without a verified domain (400 verified_domain_required) and
 *   removing the last verified domain while ssoRequired=true is refused (409);
 * - discoverOrganizationSsoByDomain and getPasswordLoginSsoPolicyForUser enforce verified domain
 *   + enabled + ssoRequired invariants;
 * - resolveOrProvisionOidcUser JIT-provisions new users, reuses existing org members, and blocks
 *   cross-org users, deactivated accounts, and new users when JIT is off.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import { addOrganizations } from './organizations-fixture';
import { encryptSsoSecret } from '../../server/services/oidc-sso.js';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.log('SKIP: DATABASE_URL not set — Layer 4 integration tests require Postgres');
  process.exit(0);
}

const SCHEMA = 'l4_x3_oidc_sso';
const scopedUrl = (() => {
  const url = new URL(DATABASE_URL);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  return url.toString();
})();

const readSql = (file: string) =>
  readFileSync(new URL(`../../drizzle/${file}`, import.meta.url), 'utf8');
const UP = readSql('0036_add_oidc_sso.sql');
const DOWN = readSql('0036_add_oidc_sso.down.sql');

let admin: Pool;
let scoped: Pool;
let storage: any;
let org1Id: number;
let org2Id: number;
let org1OwnerId: number;
let org2OwnerId: number;

beforeAll(async () => {
  admin = new Pool({ connectionString: DATABASE_URL });
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  scoped = new Pool({ connectionString: scopedUrl });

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
  const { rows: org2Rows } = await scoped.query(
    `INSERT INTO organizations (slug, name, is_active, ai_enabled)
     VALUES ('beta-org', 'Beta Corp', true, false)
     RETURNING id`
  );
  org2Id = Number(org2Rows[0].id);

  // Drop the auto-join-default trigger so org2 owner and JIT users do not auto-join org1.
  await scoped.query(`DROP TRIGGER IF EXISTS l4_join_default_organization ON users`);

  org1OwnerId = Number(
    (
      await scoped.query(
        `INSERT INTO users (name, email, is_active) VALUES ('Org1 Owner', 'owner@acme.test', true) RETURNING id`
      )
    ).rows[0].id
  );
  await scoped.query(
    `INSERT INTO organization_members (organization_id, user_id, role, ai_allowed)
     VALUES ($1, $2, 'owner', true)`,
    [org1Id, org1OwnerId]
  );

  org2OwnerId = Number(
    (
      await scoped.query(
        `INSERT INTO users (name, email, is_active) VALUES ('Org2 Owner', 'owner@beta.test', true) RETURNING id`
      )
    ).rows[0].id
  );
  await scoped.query(
    `INSERT INTO organization_members (organization_id, user_id, role, ai_allowed)
     VALUES ($1, $2, 'owner', true)`,
    [org2Id, org2OwnerId]
  );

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

describe('Layer 4 — OIDC SSO & Verified Domains (issue #124 X3)', () => {
  it('enforces domain uniqueness, SSO-required preconditions, discovery, and password-login policy', async () => {
    await scoped.query(UP);
    await scoped.query(UP);

    // 1. Cannot require SSO before a domain is verified.
    const noDomain = await storage.upsertOrganizationOidcConfig(org1Id, org1OwnerId, {
      enabled: true,
      ssoRequired: true,
      jitProvisioning: true,
      issuerUrl: 'https://idp.acme.test',
      clientId: 'client-1',
      clientSecretEncrypted: encryptSsoSecret('secret-1'),
      scopes: 'openid email profile',
    });
    expect(noDomain.ok).toBe(false);
    expect(noDomain.status).toBe(400);
    expect(noDomain.body.code).toBe('verified_domain_required');

    // 2. Add domain to org1; org2 cannot claim the same domain.
    const added = await storage.addOrganizationDomain(org1Id, org1OwnerId, 'acme.test', 'tok-1');
    expect(added.ok).toBe(true);
    const domainId = added.value.id;

    const dup = await storage.addOrganizationDomain(org2Id, org2OwnerId, 'acme.test', 'tok-2');
    expect(dup.ok).toBe(false);
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('domain_taken');

    // 3. Unverified domain is NOT discoverable.
    expect(await storage.discoverOrganizationSsoByDomain('acme.test')).toBeNull();

    // 4. Verify domain on org1 (org2 cannot verify org1's domain).
    const crossVerify = await storage.markOrganizationDomainVerified(org2Id, org2OwnerId, domainId);
    expect(crossVerify.ok).toBe(false);
    expect(crossVerify.status).toBe(404);

    const verified = await storage.markOrganizationDomainVerified(org1Id, org1OwnerId, domainId);
    expect(verified.ok).toBe(true);
    expect(verified.value.verifiedAt).not.toBeNull();

    // 5. Now enabling OIDC with ssoRequired=true succeeds.
    const saved = await storage.upsertOrganizationOidcConfig(org1Id, org1OwnerId, {
      enabled: true,
      ssoRequired: true,
      jitProvisioning: true,
      issuerUrl: 'https://idp.acme.test',
      clientId: 'client-1',
      clientSecretEncrypted: encryptSsoSecret('secret-1'),
      scopes: 'openid email profile',
    });
    expect(saved.ok).toBe(true);

    // 6. Discovery and password-login SSO policy now report org1.
    const discovered = await storage.discoverOrganizationSsoByDomain('acme.test');
    expect(discovered).toEqual(
      expect.objectContaining({
        organizationId: org1Id,
        organizationSlug: 'default',
        ssoRequired: true,
      })
    );

    const policy = await storage.getPasswordLoginSsoPolicyForUser(org1OwnerId);
    expect(policy).toEqual({
      ssoRequired: true,
      organizationId: org1Id,
      organizationSlug: 'default',
    });
    expect(await storage.getPasswordLoginSsoPolicyForUser(org2OwnerId)).toBeNull();

    // 7. Cannot remove last verified domain while ssoRequired=true.
    const blockedDel = await storage.deleteOrganizationDomain(org1Id, org1OwnerId, domainId);
    expect(blockedDel.ok).toBe(false);
    expect(blockedDel.status).toBe(409);
    expect(blockedDel.body.code).toBe('last_verified_domain_sso_required');
  });

  it('JIT-provisions org users and blocks cross-org, inactive, and JIT-disabled sign-ins', async () => {
    // JIT off blocks unknown user
    const noJit = await storage.resolveOrProvisionOidcUser({
      organizationId: org1Id,
      jitProvisioning: false,
      sub: 'sub-new',
      email: 'newbie@acme.test',
      name: 'Newbie',
    });
    expect(noJit).toEqual({ kind: 'jit_disabled' });

    // JIT on creates user + member row in org1
    const created = await storage.resolveOrProvisionOidcUser({
      organizationId: org1Id,
      jitProvisioning: true,
      sub: 'sub-new',
      email: 'newbie@acme.test',
      name: 'Newbie',
    });
    expect(created.kind).toBe('authenticated');
    expect(created.provisioned).toBe(true);

    // Second sign-in reuses existing account without re-provisioning
    const reused = await storage.resolveOrProvisionOidcUser({
      organizationId: org1Id,
      jitProvisioning: false,
      sub: 'sub-new',
      email: 'newbie@acme.test',
      name: 'Newbie',
    });
    expect(reused.kind).toBe('authenticated');
    expect(reused.provisioned).toBe(false);
    expect(reused.user.id).toBe(created.user.id);

    // Cross-org user (org2Owner) is refused on org1
    const crossOrg = await storage.resolveOrProvisionOidcUser({
      organizationId: org1Id,
      jitProvisioning: true,
      sub: 'sub-org2',
      email: 'owner@beta.test',
      name: 'Org2 Owner',
    });
    expect(crossOrg).toEqual({ kind: 'other_organization' });

    // Deactivated user is refused
    await scoped.query('UPDATE users SET is_active = false WHERE id = $1', [created.user.id]);
    const inactive = await storage.resolveOrProvisionOidcUser({
      organizationId: org1Id,
      jitProvisioning: true,
      sub: 'sub-new',
      email: 'newbie@acme.test',
      name: 'Newbie',
    });
    expect(inactive).toEqual({ kind: 'account_inactive' });
  });

  it('0036 down refuses while enabled OIDC or verified domain exists, then succeeds cleanly', async () => {
    await expect(scoped.query(DOWN)).rejects.toThrow(/0036 down refused: .* enabled OIDC/);

    await scoped.query('UPDATE organization_oidc_configs SET enabled = false, sso_required = false');
    await expect(scoped.query(DOWN)).rejects.toThrow(/0036 down refused: .* verified organization domain/);

    await scoped.query('DELETE FROM organization_domains');
    await scoped.query(DOWN);
    const check = await scoped.query(`SELECT to_regclass('organization_oidc_configs') AS t`);
    expect(check.rows[0].t).toBeNull();

    await scoped.query(UP);
    const restored = await scoped.query(`SELECT to_regclass('organization_oidc_configs') AS t`);
    expect(restored.rows[0].t).toBe('organization_oidc_configs');
  });
});
