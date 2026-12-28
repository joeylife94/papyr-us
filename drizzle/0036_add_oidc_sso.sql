-- Per-organization OIDC SSO and verified email domains (issue #124 X3).
--
-- organization_domains maps verified email domains to one organization (unique globally so email
-- domain routing is unambiguous). Verification uses a DNS TXT record: papyrus-verify=<token>.
-- organization_oidc_configs holds one OIDC configuration per organization; client_secret_encrypted
-- stores AES-256-GCM ciphertext and never plaintext.
--
-- Table, column, constraint and index names match shared/schema.ts, so whether this file or
-- `drizzle-kit push` creates them first, the other has nothing left to do.
-- Idempotent: existing objects are left alone. Requires drizzle/0022_add_organizations.sql.

DO $$
BEGIN
  IF to_regclass('organizations') IS NULL THEN
    RETURN;
  END IF;

  IF to_regclass('organization_domains') IS NULL THEN
    CREATE TABLE organization_domains (
      id serial PRIMARY KEY NOT NULL,
      organization_id integer NOT NULL,
      domain text NOT NULL,
      verification_token text NOT NULL,
      verified_at timestamptz,
      created_by_user_id integer,
      created_at timestamptz DEFAULT now() NOT NULL,
      CONSTRAINT organization_domains_domain_unique UNIQUE (domain),
      CONSTRAINT organization_domains_organization_id_organizations_id_fk
        FOREIGN KEY (organization_id) REFERENCES organizations (id) ON DELETE CASCADE,
      CONSTRAINT organization_domains_created_by_user_id_users_id_fk
        FOREIGN KEY (created_by_user_id) REFERENCES users (id) ON DELETE SET NULL
    );
    CREATE INDEX organization_domains_org_idx ON organization_domains (organization_id);
  END IF;

  IF to_regclass('organization_oidc_configs') IS NULL THEN
    CREATE TABLE organization_oidc_configs (
      id serial PRIMARY KEY NOT NULL,
      organization_id integer NOT NULL,
      enabled boolean DEFAULT false NOT NULL,
      sso_required boolean DEFAULT false NOT NULL,
      jit_provisioning boolean DEFAULT true NOT NULL,
      issuer_url text NOT NULL,
      client_id text NOT NULL,
      client_secret_encrypted text NOT NULL,
      scopes text DEFAULT 'openid email profile' NOT NULL,
      created_at timestamptz DEFAULT now() NOT NULL,
      updated_at timestamptz DEFAULT now() NOT NULL,
      CONSTRAINT organization_oidc_configs_organization_id_unique UNIQUE (organization_id),
      CONSTRAINT organization_oidc_configs_organization_id_organizations_id_fk
        FOREIGN KEY (organization_id) REFERENCES organizations (id) ON DELETE CASCADE
    );
  END IF;

  RAISE NOTICE '0036 oidc_sso: ensured organization_domains and organization_oidc_configs tables';
END
$$;
