/**
 * Layer 4 fixture: bring a test schema built in the pre-organization shape to the shape of
 * drizzle/0022_add_organizations.sql (issue #124 X1a), 0024 and 0025 (X1c), 0026 (WP0a), 0027 (WP0b) and 0031 (WP7), so DBStorage runs
 * against it.
 *
 * Most Layer 4 files hand-write their tables as they were before organizations and insert rows
 * by hand. `addOrganizations` applies the real 0022 migration to those tables, which puts every
 * existing account, team and page into the default organization, exactly as a deployment's
 * migration does. Test-only differences, so those files keep describing a single-organization
 * deployment without spelling out organizations in every insert:
 * - wiki_pages_team_org_fk is left out: these fixtures write team ids without teams rows;
 * - pages and teams inserted later default to the default organization;
 * - accounts inserted later join it with AI access (a trigger, as sign-up does through DBStorage);
 * - `teams` and `users` rows can be added for ids a file uses without creating them, because a
 *   new page takes its team's organization, or its creator's.
 *
 * Organization rules themselves are proven by organizations.test.ts, which uses the migration
 * without these conveniences.
 */
import { readFileSync } from 'node:fs';
import type { Pool } from 'pg';

const COMPOSITE_KEY =
  /  IF NOT EXISTS \(SELECT 1 FROM pg_constraint\s+WHERE conname = 'wiki_pages_team_org_fk'[\s\S]*?END IF;\n/;
const FULL_MIGRATION = readFileSync(
  new URL('../../drizzle/0022_add_organizations.sql', import.meta.url),
  'utf8'
);
if (!COMPOSITE_KEY.test(FULL_MIGRATION)) throw new Error('0022 changed: update the fixture');
const MIGRATION = FULL_MIGRATION.replace(COMPOSITE_KEY, '');
// 0024 (#124 X1c) adds the organization AI setting and turns it on for the organizations that
// exist, so every file describes an upgraded deployment: the default organization has AI on.
const AI_SETTING_MIGRATION = readFileSync(
  new URL('../../drizzle/0024_add_organization_ai_setting.sql', import.meta.url),
  'utf8'
);
// 0025 (#124 X1c P5a) adds organization_members.ai_allowed and grants every row that exists, so
// every file describes an upgraded deployment: its members keep AI.
const AI_ACCESS_MIGRATION = readFileSync(
  new URL('../../drizzle/0025_add_organization_member_ai_access.sql', import.meta.url),
  'utf8'
);
// 0026 (WP0a) addresses notifications to accounts. A no-op on files without a notifications
// table; a file with the pre-0026 table (recipient_id) is converted as a deployment is.
const NOTIFICATIONS_TO_ACCOUNTS_MIGRATION = readFileSync(
  new URL('../../drizzle/0026_notifications_to_accounts.sql', import.meta.url),
  'utf8'
);

// 0027 (WP0b) adds wiki_pages.created_by_user_id, so every file describes an upgraded deployment
// whose pages have no recorded creator unless a file sets one.
const PAGE_CREATOR_MIGRATION = readFileSync(
  new URL('../../drizzle/0027_add_page_creator.sql', import.meta.url),
  'utf8'
);

// 0029 (#124 X1d) adds the invitation table; removing or lowering a member revokes that member's
// pending invitations, so every file describes an upgraded deployment that has it.
const INVITATIONS_MIGRATION = readFileSync(
  new URL('../../drizzle/0029_add_organization_invitations.sql', import.meta.url),
  'utf8'
);

// 0031 (WP7) adds teams.members_can_edit, off for the teams that exist; teams a file inserts
// later without the column are off too, so a file's teams keep members as viewers unless it says
// otherwise.
const TEAM_MEMBERS_CAN_EDIT_MIGRATION = readFileSync(
  new URL('../../drizzle/0031_add_team_members_can_edit.sql', import.meta.url),
  'utf8'
);

// 0032 (WP15) adds the nullable thread columns to comments (a no-op without that table), so every
// file's hand-written comments table has the columns the application reads.
const COMMENT_THREADS_MIGRATION = readFileSync(
  new URL('../../drizzle/0032_add_comment_threads.sql', import.meta.url),
  'utf8'
);

// 0033 (WP10) adds page_yjs_states, the stored state of realtime documents, which the
// collaboration server reads and writes.
const PAGE_YJS_STATES_MIGRATION = readFileSync(
  new URL('../../drizzle/0033_add_page_yjs_states.sql', import.meta.url),
  'utf8'
);

// 0034 (WP16a) adds users.password_changed_at, which account reads select, and the reset link
// table.
const PASSWORD_RESET_MIGRATION = readFileSync(
  new URL('../../drizzle/0034_add_password_reset.sql', import.meta.url),
  'utf8'
);

// 0035 (#124 X2) adds organizations.audit_retention_days and the append-only audit_events table.
const AUDIT_EVENTS_MIGRATION = readFileSync(
  new URL('../../drizzle/0035_add_audit_events.sql', import.meta.url),
  'utf8'
);

// 0036 (#124 X3) adds organization_domains and organization_oidc_configs.
const OIDC_SSO_MIGRATION = readFileSync(
  new URL('../../drizzle/0036_add_oidc_sso.sql', import.meta.url),
  'utf8'
);

/**
 * Applies 0022 to a pre-organization test schema and returns the default organization's id.
 * `schema` names the test schema when `pool` does not already use it as its search path.
 * `teams` and `users` add rows (in the default organization) for ids the file refers to.
 */
export async function addOrganizations(
  pool: Pool,
  schema?: string,
  extra: { teams?: number[]; users?: Array<{ id: number; email: string }> } = {}
): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (schema) await client.query(`SET LOCAL search_path TO ${schema}`);
    const { rows: current } = await client.query('SELECT current_schema() AS name');
    const target = String(current[0].name);
    // 0022 needs the base tables. Some files never create users or teams; add them in their
    // pre-organization shape (shared/schema.ts before #124 X1).
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY, name VARCHAR(255) NOT NULL, email VARCHAR(255) NOT NULL UNIQUE,
        hashed_password TEXT, provider VARCHAR(50), provider_id VARCHAR(255),
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(), updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS teams (
        id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
        description TEXT, password TEXT, icon TEXT, color TEXT,
        is_active BOOLEAN NOT NULL DEFAULT TRUE, "order" INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(), updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(MIGRATION);
    await client.query(AI_SETTING_MIGRATION);
    await client.query(AI_ACCESS_MIGRATION);
    await client.query(NOTIFICATIONS_TO_ACCOUNTS_MIGRATION);
    await client.query(PAGE_CREATOR_MIGRATION);
    await client.query(INVITATIONS_MIGRATION);
    await client.query(TEAM_MEMBERS_CAN_EDIT_MIGRATION);
    await client.query(COMMENT_THREADS_MIGRATION);
    await client.query(PAGE_YJS_STATES_MIGRATION);
    await client.query(PASSWORD_RESET_MIGRATION);
    await client.query(AUDIT_EVENTS_MIGRATION);
    await client.query(OIDC_SSO_MIGRATION);
    const { rows } = await client.query(`SELECT id FROM organizations WHERE slug = 'default'`);
    const organizationId = Number(rows[0].id);
    // The trigger names its schema, so inserts through a pool without the search path work too.
    await client.query(`
      ALTER TABLE wiki_pages ALTER COLUMN organization_id SET DEFAULT ${organizationId};
      ALTER TABLE teams ALTER COLUMN organization_id SET DEFAULT ${organizationId};
      CREATE OR REPLACE FUNCTION l4_join_default_organization() RETURNS trigger AS $$
      BEGIN
        INSERT INTO "${target}".organization_members (organization_id, user_id, role, ai_allowed)
        VALUES (${organizationId}, NEW.id, 'member', TRUE)
        ON CONFLICT (user_id) DO NOTHING;
        RETURN NEW;
      END
      $$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS l4_join_default_organization ON users;
      CREATE TRIGGER l4_join_default_organization AFTER INSERT ON users
        FOR EACH ROW EXECUTE FUNCTION l4_join_default_organization();
    `);
    for (const teamId of extra.teams ?? []) {
      await client.query(
        `INSERT INTO teams (id, name, display_name) VALUES ($1, $2, $2) ON CONFLICT (id) DO NOTHING`,
        [teamId, `l4-team-${teamId}`]
      );
    }
    for (const user of extra.users ?? []) {
      await client.query(
        `INSERT INTO users (id, name, email) VALUES ($1, $2, $2) ON CONFLICT (id) DO NOTHING`,
        [user.id, user.email]
      );
    }
    await client.query(
      `SELECT setval(pg_get_serial_sequence('teams', 'id'), GREATEST((SELECT max(id) FROM teams), 1))`
    );
    await client.query(
      `SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST((SELECT max(id) FROM users), 1))`
    );
    await client.query('COMMIT');
    return organizationId;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
