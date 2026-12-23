/**
 * Layer 4: the stored state of realtime documents (WP10), against real Postgres:
 * drizzle/0033_add_page_yjs_states.sql and its down file, the DBStorage methods, and the
 * collaboration manager rebuilding a document over them.
 *
 *   - up creates the table as shared/schema.ts declares it, runs twice, and leaves a table created
 *     first from that declaration (the statements drizzle-kit derives for push) as it is; a
 *     database without wiki_pages is left alone;
 *   - down drops the table and nothing else, and up applies again after it;
 *   - one row per page, replaced by the next save; trashing a page keeps it, deleting the page for
 *     good removes it;
 *   - a rebuilt document takes the stored state while it reads as the page does, and otherwise
 *     starts from the blocks and removes the row.
 *
 * The tables live in their own schema so this file can run next to the other Layer 4 files.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';
import * as Y from 'yjs';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { pageYjsStates } from '../../shared/schema';
import { readBlocks, updateBlock } from '../../shared/yjs-blocks';
import { addOrganizations } from './organizations-fixture';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.log('SKIP: DATABASE_URL not set — Layer 4 integration tests require Postgres');
  process.exit(0);
}

const SCHEMA = 'l4_wp10_states';
const scopedUrl = (() => {
  const url = new URL(DATABASE_URL);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  return url.toString();
})();
const read = (file: string) =>
  readFileSync(new URL(`../../drizzle/${file}`, import.meta.url), 'utf8');
const UP = read('0033_add_page_yjs_states.sql');
const DOWN = read('0033_add_page_yjs_states.down.sql');

let admin: Pool;
let scoped: Pool;
let storage: any;
let collaboration: typeof import('../../server/services/yjs-collaboration.js');
let pageSave: typeof import('../../server/services/page-save.js');

const blocksOf = (content: string) => [
  { id: 'b1', type: 'paragraph', content, properties: {}, order: 0 },
];

async function createPage(slug: string, content: string): Promise<number> {
  const { rows } = await scoped.query(
    `INSERT INTO wiki_pages (title, slug, content, blocks, author)
     VALUES ($1, $1, $2, $3, 'author') RETURNING id`,
    [slug, content, JSON.stringify(blocksOf(content))]
  );
  return rows[0].id;
}

const rowsFor = async (pageId: number) =>
  (await scoped.query('SELECT epoch FROM page_yjs_states WHERE page_id = $1', [pageId])).rows;

const namespace = {
  to: () => ({ emit: () => {}, except: () => ({ emit: () => {} }) }),
  sockets: new Map(),
} as any;

/** A manager as a server process starts with: nothing in memory, only what the database holds. */
const startServer = () =>
  new collaboration.YjsCollaborationManager(namespace, storage, {
    requireAuth: false,
    saveDebounceMs: 60_000,
    snapshotIntervalMs: 60_000,
    docTtlMs: 60_000,
    maxDocs: 10,
    maxClientsPerDoc: 10,
    rateLimitUpdatesPerSec: 50,
    rateLimitAwarenessPerSec: 30,
    rateLimitSavesPerMin: 60,
    maxUpdateBytes: 64 * 1024,
  });

const columns = async () =>
  (
    await scoped.query(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'page_yjs_states' ORDER BY ordinal_position`,
      [SCHEMA]
    )
  ).rows.map((c) => `${c.column_name}:${c.data_type}:${c.is_nullable}`);
const constraints = async () =>
  (
    await scoped.query(
      `SELECT conname FROM pg_constraint WHERE conrelid = to_regclass('page_yjs_states') ORDER BY 1`
    )
  ).rows.map((c) => c.conname);
const tables = async () =>
  (
    await scoped.query(`SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY 1`, [SCHEMA])
  ).rows.map((t) => t.tablename);

beforeAll(async () => {
  admin = new Pool({ connectionString: DATABASE_URL });
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  scoped = new Pool({ connectionString: scopedUrl });
  await scoped.query(`
    CREATE TABLE wiki_pages (
      id SERIAL PRIMARY KEY, title TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, content TEXT NOT NULL,
      blocks JSONB DEFAULT '[]', folder TEXT NOT NULL DEFAULT 'docs', tags TEXT[] NOT NULL DEFAULT '{}',
      author TEXT NOT NULL, parent_id INTEGER, position INTEGER, team_id INTEGER,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(), updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      is_published BOOLEAN NOT NULL DEFAULT TRUE, deleted_at TIMESTAMP,
      metadata JSONB DEFAULT '{}', icon TEXT
    );
    CREATE TABLE page_versions (
      id SERIAL PRIMARY KEY,
      page_id INTEGER NOT NULL REFERENCES wiki_pages(id) ON DELETE CASCADE,
      title TEXT NOT NULL, content TEXT NOT NULL, blocks JSONB DEFAULT '[]', author TEXT NOT NULL,
      version_number INTEGER NOT NULL, change_description TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE TABLE page_links (
      id SERIAL PRIMARY KEY,
      source_page_id INTEGER NOT NULL REFERENCES wiki_pages(id) ON DELETE CASCADE,
      target_title TEXT NOT NULL, created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
  `);
  process.env.DATABASE_URL = scopedUrl;
  await addOrganizations(admin, SCHEMA);
  const { DBStorage } = await import('../../server/storage.js');
  storage = new DBStorage();
  collaboration = await import('../../server/services/yjs-collaboration.js');
  pageSave = await import('../../server/services/page-save.js');
});

afterAll(async () => {
  pageSave?.resetEditSessions();
  await storage?.pool.end();
  await scoped.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.end();
  process.env.DATABASE_URL = DATABASE_URL;
});

describe('migration 0033', () => {
  it('creates the table the schema declares, and a second run changes nothing', async () => {
    const declared = getTableConfig(pageYjsStates);
    const expected = declared.columns.map(
      (c) => `${c.name}:${c.getSQLType()}:${c.notNull ? 'NO' : 'YES'}`
    );
    await scoped.query(UP);
    await scoped.query(UP);
    expect(await columns()).toEqual(expected);
    // The names `drizzle-kit push` uses, so it has nothing to add or rename
    expect(await constraints()).toEqual([
      'page_yjs_states_page_id_wiki_pages_id_fk',
      'page_yjs_states_pkey',
    ]);
  });

  it('down drops only the table, runs twice, and up applies again', async () => {
    const before = await tables();
    await scoped.query(DOWN);
    await scoped.query(DOWN);
    expect(await tables()).toEqual(before.filter((t) => t !== 'page_yjs_states'));
    await scoped.query(UP);
    expect(await tables()).toEqual(before);
  });

  it('leaves a table created from the schema declaration, as push creates it, as it is', async () => {
    // The package's ESM build cannot load itself here; its CommonJS build can
    const api: typeof import('drizzle-kit/api') = createRequire(import.meta.url)('drizzle-kit/api');
    const schema = await import('../../shared/schema');
    const { pageYjsStates: _declared, ...others } = schema;
    const statements = await api.generateMigration(
      api.generateDrizzleJson(others),
      api.generateDrizzleJson(schema)
    );
    const fromMigration = { columns: await columns(), constraints: await constraints() };

    await scoped.query(DOWN);
    for (const statement of statements) {
      await scoped.query(statement.replace(/"public"\./g, ''));
    }
    const fromSchema = { columns: await columns(), constraints: await constraints() };
    expect(fromSchema).toEqual(fromMigration);
    const oid = async () =>
      (await scoped.query(`SELECT to_regclass('page_yjs_states')::oid AS oid`)).rows[0].oid;
    const created = await oid();
    await scoped.query(UP);

    expect(await oid()).toBe(created);
    expect({ columns: await columns(), constraints: await constraints() }).toEqual(fromSchema);
  });

  it('leaves a database without wiki_pages alone', async () => {
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query(`CREATE SCHEMA ${SCHEMA}_fresh`);
      await client.query(`SET LOCAL search_path TO ${SCHEMA}_fresh`);
      await client.query(UP);
      const { rows } = await client.query(`SELECT to_regclass('page_yjs_states') AS t`);
      expect(rows[0].t).toBeNull();
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('the stored state in DBStorage', () => {
  it('keeps one row per page, replaced by the next save, and deletes it', async () => {
    const pageId = await createPage('upsert', 'x');
    expect(await storage.getPageYjsState(pageId)).toBeUndefined();

    await storage.savePageYjsState(pageId, Buffer.from([0, 1, 255]), 'first');
    await storage.savePageYjsState(pageId, Buffer.from([2, 3]), 'second');
    const row = await storage.getPageYjsState(pageId);
    expect([...row.state]).toEqual([2, 3]);
    expect(row.epoch).toBe('second');
    expect(await rowsFor(pageId)).toHaveLength(1);

    await storage.deletePageYjsState(pageId);
    expect(await rowsFor(pageId)).toHaveLength(0);
  });

  it('stays while the page is in the trash and goes when the page is deleted for good', async () => {
    const pageId = await createPage('cascade', 'x');
    await storage.savePageYjsState(pageId, Buffer.from([1]), 'kept');

    expect(await storage.deleteWikiPage(pageId)).toBe(true);
    expect(await rowsFor(pageId)).toHaveLength(1);
    expect(await storage.permanentlyDeleteWikiPage(pageId)).toBe(true);
    expect(await rowsFor(pageId)).toHaveLength(0);
  });
});

describe('restoring a page', () => {
  it('from the trash removes the stored state of the restored pages only', async () => {
    const restored = await createPage('restored', 'x');
    const other = await createPage('other', 'x');
    await storage.savePageYjsState(restored, Buffer.from([1]), 'before');
    await storage.savePageYjsState(other, Buffer.from([1]), 'kept');
    await storage.trashPages([restored]);

    expect(await storage.restorePages([restored])).toBe(1);
    expect(await rowsFor(restored)).toHaveLength(0);
    expect(await rowsFor(other)).toEqual([{ epoch: 'kept' }]);

    await storage.savePageYjsState(restored, Buffer.from([1]), 'again');
    await storage.restoreWikiPage(restored);
    expect(await rowsFor(restored)).toHaveLength(0);
  });

  it('to an earlier version removes the stored state, also when the text is the same', async () => {
    const pageId = await createPage('version', 'same');
    const { rows } = await scoped.query(
      `INSERT INTO page_versions (page_id, title, content, blocks, author, version_number)
       SELECT id, title, content, blocks, author, 1 FROM wiki_pages WHERE id = $1 RETURNING id`,
      [pageId]
    );
    await storage.savePageYjsState(pageId, Buffer.from([1]), 'before');

    expect(await storage.restorePageVersion(pageId, rows[0].id)).toHaveProperty('page');
    expect(await rowsFor(pageId)).toHaveLength(0);
  });
});

describe('a server that restarts', () => {
  /** A saved document of a new page, and the epoch and content it had. */
  async function savedDocument(slug: string) {
    const pageId = await createPage(slug, 'start');
    const manager = startServer();
    const doc = await manager.getOrCreate(`page-${pageId}`, pageId);
    updateBlock(doc.ydoc, 'b1', { content: 'edited in realtime' });
    expect(await manager.saveDoc(`page-${pageId}`, 'manual')).toBe('saved');
    return { pageId, epoch: doc.epoch, vector: [...Y.encodeStateVector(doc.ydoc)] };
  }

  it('rebuilds the same document with the same epoch while the page is unchanged', async () => {
    const { pageId, epoch, vector } = await savedDocument('unchanged');
    expect(await rowsFor(pageId)).toEqual([{ epoch }]);

    const doc = await startServer().getOrCreate(`page-${pageId}`, pageId);
    expect(doc.epoch).toBe(epoch);
    expect([...Y.encodeStateVector(doc.ydoc)]).toEqual(vector);
    expect(readBlocks(doc.ydoc)[0].content).toBe('edited in realtime');
  });

  it('starts from the blocks and removes the row when the page was written elsewhere', async () => {
    const { pageId, epoch } = await savedDocument('written-elsewhere');
    await storage.updateWikiPage(pageId, {
      blocks: blocksOf('written over REST'),
      content: 'written over REST',
    });

    const doc = await startServer().getOrCreate(`page-${pageId}`, pageId);
    expect(doc.epoch).not.toBe(epoch);
    expect(readBlocks(doc.ydoc)[0].content).toBe('written over REST');
    expect(await rowsFor(pageId)).toEqual([{ epoch: doc.epoch }]);
  });
});
