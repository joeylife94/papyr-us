-- Password reset (WP16a): when an account last changed its password, and the one-time reset links.
--
-- A session token issued before users.password_changed_at is no session. The column is NULL for
-- every account that exists, so nothing changes for an account until its password changes.
-- password_reset_tokens holds only the SHA-256 of a link's token, never the token. Its rows go
-- with their account (ON DELETE CASCADE).
--
-- Column, table, constraint and index carry the names shared/schema.ts declares, so whether this
-- file or `drizzle-kit push` creates them first, the other has nothing left to do.
--
-- Idempotent: what is there is left alone. A database without the users table (a fresh install) is
-- left alone: push creates everything. The NOTICE starts with four digits, so the prepare script
-- prints it.
-- Requires drizzle/0022_add_organizations.sql. Deployments apply this file after 0022 to 0033
-- and before `drizzle-kit push`, and before the application that reads the column starts.

DO $$
BEGIN
  IF to_regclass('users') IS NULL THEN
    RETURN;
  END IF;

  ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at timestamptz;

  IF to_regclass('password_reset_tokens') IS NOT NULL THEN
    RETURN;
  END IF;

  CREATE TABLE password_reset_tokens (
    id serial PRIMARY KEY NOT NULL,
    user_id integer NOT NULL,
    token_hash text NOT NULL,
    created_at timestamptz DEFAULT now() NOT NULL,
    expires_at timestamptz NOT NULL,
    used_at timestamptz,
    CONSTRAINT password_reset_tokens_token_hash_unique UNIQUE (token_hash),
    CONSTRAINT password_reset_tokens_user_id_users_id_fk
      FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  );
  CREATE INDEX password_reset_tokens_user_id_idx ON password_reset_tokens (user_id);
  RAISE NOTICE '0034 password_reset: created the reset link table and users.password_changed_at';
END
$$;
