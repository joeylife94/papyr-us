-- Reverts drizzle/0034_add_password_reset.sql (WP16a).
--
-- Drops password_reset_tokens and users.password_changed_at. That ends outstanding reset links and
-- forgets when passwords changed: after a rollback, sessions that a password change had ended are
-- valid again until they expire (an access token within an hour, a refresh token within 30 days).
--
-- So it refuses, changing nothing, while any password changed within the last 30 days. It locks
-- users before it counts, so no change can commit between the count and the drop. Does nothing when
-- the column and table are not there.

DO $$
DECLARE
  recent integer;
BEGIN
  IF to_regclass('users') IS NULL THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = to_regclass('users') AND attname = 'password_changed_at' AND NOT attisdropped
  ) THEN
    LOCK TABLE users IN ACCESS EXCLUSIVE MODE;
    EXECUTE 'SELECT count(*) FROM users WHERE password_changed_at > now() - interval ''30 days'''
      INTO recent;
    IF recent > 0 THEN
      RAISE EXCEPTION
        '0034 down refused: % account(s) changed their password in the last 30 days; sessions that the change ended would be valid again',
        recent;
    END IF;
    ALTER TABLE users DROP COLUMN password_changed_at;
  END IF;

  DROP TABLE IF EXISTS password_reset_tokens;
END
$$;
