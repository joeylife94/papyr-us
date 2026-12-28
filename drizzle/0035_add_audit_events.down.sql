-- Reverts drizzle/0035_add_audit_events.sql (issue #124 X2).
--
-- Refuses while any audit event exists or while any organization customized audit_retention_days
-- away from the 365-day default, so rollback never silently discards recorded audit evidence or
-- retention policy configuration.

DO $$
DECLARE
  n_events integer;
  n_custom_retention integer;
BEGIN
  IF to_regclass('audit_events') IS NOT NULL THEN
    SELECT count(*)::int INTO n_events FROM audit_events;
    IF n_events > 0 THEN
      RAISE EXCEPTION
        '0035 down refused: % audit event(s) exist; export or clear them before reverting',
        n_events;
    END IF;
    DROP TABLE audit_events;
  END IF;

  IF to_regclass('organizations') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = 'organizations'
         AND column_name = 'audit_retention_days'
     ) THEN
    SELECT count(*)::int INTO n_custom_retention
    FROM organizations
    WHERE audit_retention_days <> 365;
    IF n_custom_retention > 0 THEN
      RAISE EXCEPTION
        '0035 down refused: % organization(s) have custom audit_retention_days',
        n_custom_retention;
    END IF;
    ALTER TABLE organizations DROP COLUMN audit_retention_days;
  END IF;
END
$$;
