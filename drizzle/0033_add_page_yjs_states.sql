-- Stored realtime document state per page (WP10): the encoded Yjs state of a page's shared
-- document and the epoch it belongs to, so a document rebuilt after a restart or an unload keeps
-- its identity.
--
-- The table is a cache. `wiki_pages.blocks` and `content` stay what every reader uses; a row is
-- taken only while it reads as the blocks the page holds, and it never decides access. It goes
-- with its page (ON DELETE CASCADE).
--
-- The table is the same as shared/schema.ts declares, so whether this file or `drizzle-kit push`
-- creates it first, the other has nothing left to do.
--
-- Idempotent: a table that is there is left alone. A database without the wiki_pages table (a
-- fresh install) is left alone: push creates the table. The NOTICE starts with four digits, so
-- the prepare script prints it.
-- Requires drizzle/0022_add_organizations.sql. Deployments apply this file after 0022 to 0032
-- and before `drizzle-kit push`.

DO $$
BEGIN
  IF to_regclass('wiki_pages') IS NULL OR to_regclass('page_yjs_states') IS NOT NULL THEN
    RETURN;
  END IF;

  CREATE TABLE page_yjs_states (
    page_id integer PRIMARY KEY NOT NULL,
    state bytea NOT NULL,
    epoch text NOT NULL,
    updated_at timestamptz DEFAULT now() NOT NULL,
    CONSTRAINT page_yjs_states_page_id_wiki_pages_id_fk
      FOREIGN KEY (page_id) REFERENCES wiki_pages (id) ON DELETE CASCADE
  );
  RAISE NOTICE '0033 page_yjs_states: created the table for stored realtime document state';
END
$$;
