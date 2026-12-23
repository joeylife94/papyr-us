-- Reverts drizzle/0033_add_page_yjs_states.sql (WP10).
--
-- Drops the table. It only holds a cache of documents built from the pages' blocks, so nothing is
-- lost that the pages do not keep, and there is nothing to refuse. Does nothing when the table is
-- not there.

DROP TABLE IF EXISTS page_yjs_states;
