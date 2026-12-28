-- Reverts drizzle/0036_add_oidc_sso.sql (issue #124 X3).
--
-- Refuses while any enabled OIDC configuration or verified domain exists, so rollback never
-- silently disables active SSO enforcement or domain ownership verification.

DO $$
DECLARE
  n_enabled integer;
  n_verified integer;
BEGIN
  IF to_regclass('organization_oidc_configs') IS NOT NULL THEN
    SELECT count(*)::int INTO n_enabled
    FROM organization_oidc_configs
    WHERE enabled = TRUE;
    IF n_enabled > 0 THEN
      RAISE EXCEPTION
        '0036 down refused: % enabled OIDC configuration(s) exist; disable them before reverting',
        n_enabled;
    END IF;
    DROP TABLE organization_oidc_configs;
  END IF;

  IF to_regclass('organization_domains') IS NOT NULL THEN
    SELECT count(*)::int INTO n_verified
    FROM organization_domains
    WHERE verified_at IS NOT NULL;
    IF n_verified > 0 THEN
      RAISE EXCEPTION
        '0036 down refused: % verified organization domain(s) exist; remove them before reverting',
        n_verified;
    END IF;
    DROP TABLE organization_domains;
  END IF;
END
$$;
