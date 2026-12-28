-- Audit trail (issue #124 X2): append-only audit_events and per-organization retention setting.
--
-- organizations.audit_retention_days defaults to 365 days (owner decision #5 on issue #124).
-- audit_events stores security-relevant actions scoped to an organization. Applications only
-- append rows; only the retention cleanup job deletes expired rows.
--
-- Table, column, constraint and index names match shared/schema.ts, so whether this file or
-- `drizzle-kit push` creates them first, the other has nothing left to do.
--
-- Idempotent: existing objects are left alone. A fresh database without organizations is left
-- alone so `drizzle-kit push` creates everything.
-- Requires drizzle/0022_add_organizations.sql.

DO $$
BEGIN
  IF to_regclass('organizations') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE organizations
    ADD COLUMN IF NOT EXISTS audit_retention_days integer DEFAULT 365 NOT NULL;

  IF to_regclass('audit_events') IS NOT NULL THEN
    RETURN;
  END IF;

  CREATE TABLE audit_events (
    id serial PRIMARY KEY NOT NULL,
    organization_id integer NOT NULL,
    actor_user_id integer,
    actor_email text,
    event_type text NOT NULL,
    target_type text NOT NULL,
    target_id text,
    ip_address text,
    user_agent text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    CONSTRAINT audit_events_organization_id_organizations_id_fk
      FOREIGN KEY (organization_id) REFERENCES organizations (id) ON DELETE CASCADE,
    CONSTRAINT audit_events_actor_user_id_users_id_fk
      FOREIGN KEY (actor_user_id) REFERENCES users (id) ON DELETE SET NULL
  );

  CREATE INDEX audit_events_org_created_idx
    ON audit_events (organization_id, created_at, id);
  CREATE INDEX audit_events_org_type_created_idx
    ON audit_events (organization_id, event_type, created_at);
  CREATE INDEX audit_events_org_actor_created_idx
    ON audit_events (organization_id, actor_user_id, created_at);

  RAISE NOTICE '0035 audit_events: created audit_events table and organizations.audit_retention_days';
END
$$;
