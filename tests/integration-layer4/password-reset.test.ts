/**
 * Layer 4: password reset (WP16a) against real Postgres: drizzle/0034_add_password_reset.sql and
 * its down file, the DBStorage methods and scripts/issue-password-reset.mjs.
 *
 *   - up adds the column and table as shared/schema.ts declares them, runs twice, and leaves
 *     tables created first from that declaration (the statements drizzle-kit derives for push) as
 *     they are; a database without users is left alone;
 *   - down refuses while a password changed in the last 30 days, and otherwise drops both;
 *   - a link is used once, also by uses that overlap; an expired one is refused; a mailed request
 *     keeps the earlier links, also when its mail fails; a use and a password change end them all;
 *     links go with their account;
 *   - every password change stores a later time than the one before;
 *   - the operator script stores a link like any other, ends the earlier ones, and refuses accounts
 *     that may not have one, remote hosts and a malformed APP_BASE_URL.
 *
 * The tables live in their own schema so this file can run next to the other Layer 4 files.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { Pool } from 'pg';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { passwordResetTokens, users } from '../../shared/schema';
import { addOrganizations } from './organizations-fixture';

const mail = vi.hoisted(() => ({
  isEmailConfigured: vi.fn(() => true),
  sendEmail: vi.fn(async (_message: { to: string; text: string }) => ({ sent: true })),
}));
vi.mock('../../server/services/email.js', () => mail);

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.log('SKIP: DATABASE_URL not set — Layer 4 integration tests require Postgres');
  process.exit(0);
}

const SCHEMA = 'l4_wp16a';
const scopedUrl = (() => {
  const url = new URL(DATABASE_URL);
  url.searchParams.set('options', `-c search_path=${SCHEMA}`);
  return url.toString();
})();
const read = (file: string) =>
  readFileSync(new URL(`../../drizzle/${file}`, import.meta.url), 'utf8');
const UP = read('0034_add_password_reset.sql');
const DOWN = read('0034_add_password_reset.down.sql');
const SCRIPT = fileURLToPath(new URL('../../scripts/issue-password-reset.mjs', import.meta.url));
const HOUR = 60 * 60 * 1000;

let admin: Pool;
let scoped: Pool;
let storage: any;

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const newHash = () => hash(randomBytes(32).toString('base64url'));

async function createAccount(email: string, hashedPassword: string | null = 'old-hash') {
  const { rows } = await scoped.query(
    'INSERT INTO users (name, email, hashed_password) VALUES ($1, $1, $2) RETURNING id',
    [email, hashedPassword]
  );
  return rows[0].id as number;
}
const account = async (id: number) =>
  (await scoped.query('SELECT * FROM users WHERE id = $1', [id])).rows[0];
const unused = async (id: number): Promise<string[]> =>
  (
    await scoped.query(
      'SELECT token_hash FROM password_reset_tokens WHERE user_id = $1 AND used_at IS NULL',
      [id]
    )
  ).rows.map((row) => row.token_hash);

const shape = async (schema = SCHEMA) =>
  (
    await admin.query(
      `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = $1
          AND (table_name = 'password_reset_tokens'
               OR (table_name = 'users' AND column_name = 'password_changed_at'))
        ORDER BY table_name, column_name`,
      [schema]
    )
  ).rows.map((c) => `${c.table_name}.${c.column_name}:${c.data_type}:${c.is_nullable}`);
const names = async (schema = SCHEMA) =>
  (
    await admin.query(
      `SELECT conname AS name FROM pg_constraint
        WHERE conrelid = to_regclass($1 || '.password_reset_tokens')
       UNION SELECT indexname FROM pg_indexes
        WHERE schemaname = $1 AND tablename = 'password_reset_tokens' ORDER BY 1`,
      [schema]
    )
  ).rows.map((row) => row.name);

const declared = () => {
  const column = (table: string, c: { name: string; getSQLType(): string; notNull: boolean }) =>
    `${table}.${c.name}:${c.getSQLType() === 'serial' ? 'integer' : c.getSQLType()}:${c.notNull ? 'NO' : 'YES'}`;
  return [
    ...getTableConfig(passwordResetTokens).columns.map((c) => column('password_reset_tokens', c)),
    ...getTableConfig(users)
      .columns.filter((c) => c.name === 'password_changed_at')
      .map((c) => column('users', c)),
  ].sort();
};

beforeAll(async () => {
  admin = new Pool({ connectionString: DATABASE_URL });
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  scoped = new Pool({ connectionString: scopedUrl });
  await scoped.query(`
    CREATE TABLE wiki_pages (
      id SERIAL PRIMARY KEY, title TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, content TEXT NOT NULL,
      author TEXT NOT NULL, team_id INTEGER
    );
  `);
  process.env.DATABASE_URL = scopedUrl;
  await addOrganizations(admin, SCHEMA);
  const { DBStorage } = await import('../../server/storage.js');
  storage = new DBStorage();
});

afterAll(async () => {
  await storage?.pool.end();
  await scoped.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.end();
  process.env.DATABASE_URL = DATABASE_URL;
});

describe('migration 0034', () => {
  it('creates what the schema declares, and a second run changes nothing', async () => {
    await scoped.query(UP);
    await scoped.query(UP);
    expect(await shape()).toEqual(declared());
    // The names `drizzle-kit push` uses, so it has nothing to add or rename
    expect(await names()).toEqual([
      'password_reset_tokens_pkey',
      'password_reset_tokens_token_hash_unique',
      'password_reset_tokens_user_id_idx',
      'password_reset_tokens_user_id_users_id_fk',
    ]);
  });

  it('leaves tables created from the schema declaration, as push creates them, as they are', async () => {
    const api: typeof import('drizzle-kit/api') = createRequire(import.meta.url)('drizzle-kit/api');
    const statements = await api.generateMigration(
      api.generateDrizzleJson({}),
      api.generateDrizzleJson({ users, passwordResetTokens })
    );
    const pushed = `${SCHEMA}_pushed`;
    const client = await admin.connect();
    try {
      await client.query(`DROP SCHEMA IF EXISTS ${pushed} CASCADE`);
      await client.query(`CREATE SCHEMA ${pushed}`);
      await client.query(`SET search_path TO ${pushed}`);
      for (const statement of statements) {
        await client.query(statement.replace(/"public"\./g, ''));
      }
      const before = { shape: await shape(pushed), names: await names(pushed) };
      expect(before).toEqual({ shape: await shape(), names: await names() });
      await client.query(UP);
      expect({ shape: await shape(pushed), names: await names(pushed) }).toEqual(before);
    } finally {
      await client.query('RESET search_path');
      await client.query(`DROP SCHEMA IF EXISTS ${pushed} CASCADE`);
      client.release();
    }
  });

  it('down counts only once no change can commit behind the count', async () => {
    await scoped.query('UPDATE users SET password_changed_at = NULL');
    const id = await createAccount('locked@example.com');
    const change = await scoped.connect();
    const down = await scoped.connect();
    try {
      await change.query('BEGIN');
      await change.query('UPDATE users SET password_changed_at = now() WHERE id = $1', [id]);
      const outcome = down.query(DOWN).then(
        () => 'dropped',
        (error) => String(error.message)
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      await change.query('COMMIT');
      expect(await outcome).toMatch(/0034 down refused/);
    } finally {
      change.release();
      down.release();
      await scoped.query(UP);
      await scoped.query('UPDATE users SET password_changed_at = NULL');
    }
  });

  it('down refuses while a password changed in the last 30 days, then drops both', async () => {
    const id = await createAccount('down@example.com');
    await storage.issuePasswordResetToken(id, newHash(), HOUR);
    await scoped.query(
      `UPDATE users SET password_changed_at = now() - interval '29 days' WHERE id = $1`,
      [id]
    );
    await expect(scoped.query(DOWN)).rejects.toThrow(/0034 down refused: 1 account/);
    expect(await shape()).toEqual(declared());
    expect(await unused(id)).toHaveLength(1);

    await scoped.query(
      `UPDATE users SET password_changed_at = now() - interval '31 days' WHERE id = $1`,
      [id]
    );
    await scoped.query(DOWN);
    await scoped.query(DOWN);
    expect(await shape()).toEqual([]);
    expect((await account(id)).hashed_password).toBe('old-hash');
    await scoped.query(UP);
    expect(await shape()).toEqual(declared());
    expect((await account(id)).password_changed_at).toBeNull();
  });

  it('leaves a database without users alone', async () => {
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query(`CREATE SCHEMA ${SCHEMA}_fresh`);
      await client.query(`SET LOCAL search_path TO ${SCHEMA}_fresh`);
      await client.query(UP);
      await client.query(DOWN);
      const { rows } = await client.query(`SELECT to_regclass('password_reset_tokens') AS t`);
      expect(rows[0].t).toBeNull();
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('reset links in DBStorage', () => {
  it('sets the password and the time of the change, once', async () => {
    const id = await createAccount('once@example.com');
    const link = newHash();
    expect(await storage.issuePasswordResetToken(id, link, HOUR)).toBe(true);
    const before = Date.now();

    expect(await storage.resetPasswordWithToken(link, 'new-hash')).toBe(id);
    const row = await account(id);
    expect(row.hashed_password).toBe('new-hash');
    expect(row.password_changed_at.getTime()).toBeGreaterThanOrEqual(before);
    expect((await storage.getUserAccount(id)).passwordChangedAt).toEqual(row.password_changed_at);

    expect(await storage.resetPasswordWithToken(link, 'again')).toBeNull();
    expect((await account(id)).hashed_password).toBe('new-hash');
  });

  it('lets exactly one of two overlapping uses succeed', async () => {
    const id = await createAccount('race@example.com');
    const link = newHash();
    await storage.issuePasswordResetToken(id, link, HOUR);
    // Both uses wait on the account's row, held here, before either can finish
    const holder = await scoped.connect();
    let results: Array<number | null>;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [id]);
      const uses = [
        storage.resetPasswordWithToken(link, 'first'),
        storage.resetPasswordWithToken(link, 'second'),
      ];
      await new Promise((resolve) => setTimeout(resolve, 300));
      await holder.query('COMMIT');
      results = await Promise.all(uses);
    } finally {
      holder.release();
    }
    expect(results.filter((result) => result === id)).toHaveLength(1);
    expect(results.filter((result) => result === null)).toHaveLength(1);
    expect((await account(id)).hashed_password).toBe(results[0] === id ? 'first' : 'second');
  });

  it('refuses an expired link and a link of an account that is not active', async () => {
    const id = await createAccount('expired@example.com');
    const link = newHash();
    await storage.issuePasswordResetToken(id, link, -1000);
    expect(await storage.resetPasswordWithToken(link, 'new-hash')).toBeNull();

    const other = newHash();
    await storage.issuePasswordResetToken(id, other, HOUR);
    await scoped.query('UPDATE users SET is_active = false WHERE id = $1', [id]);
    expect(await storage.resetPasswordWithToken(other, 'new-hash')).toBeNull();
    expect(await storage.resetPasswordWithToken(newHash(), 'new-hash')).toBeNull();
    const row = await account(id);
    expect([row.hashed_password, row.password_changed_at]).toEqual(['old-hash', null]);
  });

  it('keeps the earlier links when a new one is issued, and ends them all at a use', async () => {
    const id = await createAccount('several@example.com');
    const [first, second, third] = [newHash(), newHash(), newHash()];
    for (const link of [first, second, third]) {
      await storage.issuePasswordResetToken(id, link, HOUR);
    }
    expect((await unused(id)).sort()).toEqual([first, second, third].sort());
    expect(await storage.resetPasswordWithToken(first, 'new-hash')).toBe(id);
    expect(await unused(id)).toEqual([]);
    for (const link of [second, third]) {
      expect(await storage.resetPasswordWithToken(link, 'again')).toBeNull();
    }
  });

  it('leaves the first mailed link working when the mail of the next request fails', async () => {
    const id = await createAccount('mailed@example.com');
    const { registerPasswordResetRoutes } = await import('../../server/password-reset-routes.js');
    const app = express();
    app.use(express.json());
    registerPasswordResetRoutes(app, storage);
    const ask = () =>
      request(app)
        .post('/api/auth/forgot-password')
        .set('Sec-Fetch-Site', 'same-origin')
        .set('Host', 'localhost')
        .send({ email: 'mailed@example.com' });

    await ask();
    await vi.waitFor(() => expect(mail.sendEmail).toHaveBeenCalledTimes(1));
    mail.sendEmail.mockResolvedValueOnce({ sent: false });
    await ask();
    await vi.waitFor(() => expect(mail.sendEmail).toHaveBeenCalledTimes(2));

    const token = /#token=([A-Za-z0-9_-]{43})/.exec(mail.sendEmail.mock.calls[0][0].text)![1];
    expect(await storage.resetPasswordWithToken(hash(token), 'new-hash')).toBe(id);
  });

  it('stores a later time at every change, within a millisecond and with the clock behind', async () => {
    const id = await createAccount('versions@example.com');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const times: number[] = [];
    const change = async (from: string, to: string) => {
      const changed = await storage.changePassword(id, from, to);
      expect(changed).toEqual((await account(id)).password_changed_at);
      times.push(changed.getTime());
    };
    try {
      await change('old-hash', 'one');
      await change('one', 'two');
      clock.mockReturnValue(1_700_000_000_000);
      await change('two', 'three');
      const link = newHash();
      await storage.issuePasswordResetToken(id, link, HOUR);
      expect(await storage.resetPasswordWithToken(link, 'four')).toBe(id);
      times.push((await account(id)).password_changed_at.getTime());
    } finally {
      clock.mockRestore();
    }
    expect(times).toEqual([0, 1, 2, 3].map((step) => 1_800_000_000_000 + step));
  });

  it('gives no link to a deactivated account or one without a password', async () => {
    const provider = await createAccount('provider@example.com', null);
    const off = await createAccount('off@example.com');
    await scoped.query('UPDATE users SET is_active = false WHERE id = $1', [off]);
    for (const id of [provider, off, 999999]) {
      expect(await storage.issuePasswordResetToken(id, newHash(), HOUR)).toBe(false);
      expect(await unused(id)).toEqual([]);
    }
  });

  it('changes a password only from the one that was checked, and ends the links', async () => {
    const id = await createAccount('change@example.com');
    const link = newHash();
    await storage.issuePasswordResetToken(id, link, HOUR);
    expect(await storage.changePassword(id, 'some-other-hash', 'new-hash')).toBeNull();
    expect((await account(id)).password_changed_at).toBeNull();
    expect(await unused(id)).toEqual([link]);

    expect(await storage.changePassword(id, 'old-hash', 'new-hash')).toBeInstanceOf(Date);
    expect((await account(id)).password_changed_at).toBeInstanceOf(Date);
    expect(await storage.resetPasswordWithToken(link, 'from-link')).toBeNull();
    expect((await account(id)).hashed_password).toBe('new-hash');
  });

  it('finds the account as written, else the only one matching ignoring case', async () => {
    const lower = await createAccount('case@example.com');
    expect((await storage.findAccountForPasswordReset('CASE@example.com')).id).toBe(lower);
    const upper = await createAccount('Case@example.com', null);
    expect(await storage.findAccountForPasswordReset('Case@example.com')).toEqual({
      id: upper,
      email: 'Case@example.com',
      isActive: true,
      hasPassword: false,
    });
    expect(await storage.findAccountForPasswordReset('CASE@example.com')).toBeUndefined();
  });

  it('removes the links with their account', async () => {
    const id = await createAccount('gone@example.com');
    await storage.issuePasswordResetToken(id, newHash(), HOUR);
    await scoped.query('DELETE FROM users WHERE id = $1', [id]);
    expect(await unused(id)).toEqual([]);
  });
});

describe('scripts/issue-password-reset.mjs', () => {
  const env = () => ({ ...process.env, DATABASE_URL: scopedUrl, APP_BASE_URL: '' });
  const refused = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      env: { ...env(), ...extra },
      encoding: 'utf8',
    });

  it('prints a one-hour link that the server accepts once', async () => {
    const id = await createAccount('script@example.com');
    const earlier = newHash();
    await storage.issuePasswordResetToken(id, earlier, HOUR);
    const output = execFileSync(process.execPath, [SCRIPT, 'SCRIPT@example.com'], {
      env: { ...env(), APP_BASE_URL: 'https://wiki.example.com/' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const match = /^https:\/\/wiki\.example\.com\/reset-password#token=([A-Za-z0-9_-]{43})$/.exec(
      output
    );
    expect(match).not.toBeNull();
    expect(await unused(id)).toEqual([hash(match![1])]);
    const { rows } = await scoped.query(
      `SELECT extract(epoch FROM expires_at - created_at)::int AS seconds
         FROM password_reset_tokens WHERE token_hash = $1`,
      [hash(match![1])]
    );
    expect(rows[0].seconds).toBe(3600);
    expect(await storage.resetPasswordWithToken(hash(match![1]), 'new-hash')).toBe(id);
  });

  it('ends the earlier links of the account', async () => {
    const id = await createAccount('script-again@example.com');
    const earlier = newHash();
    await storage.issuePasswordResetToken(id, earlier, HOUR);
    expect(refused(['script-again@example.com']).status).toBe(0);
    expect(await unused(id)).toHaveLength(1);
    expect(await unused(id)).not.toContain(earlier);
  });

  it.each(['wiki.example.com', 'ftp://wiki.example.com', 'https://'])(
    'stops with an error, storing nothing, when APP_BASE_URL is %s',
    async (base) => {
      const id = await createAccount(`script-base-${base.length}@example.com`);
      const run = refused([`script-base-${base.length}@example.com`], { APP_BASE_URL: base });
      expect(run.status).toBe(1);
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain('APP_BASE_URL');
      expect(run.stderr).not.toContain('is not set');
      expect(await unused(id)).toEqual([]);
    }
  );

  it('refuses a connection string whose query names a remote host', async () => {
    const url = new URL(scopedUrl);
    url.searchParams.set('host', 'db.example.invalid');
    const run = refused(['script@example.com'], { DATABASE_URL: url.toString() });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('Refusing to modify non-local database host "db.example.invalid"');
  });

  it('refuses unknown, deactivated and provider-only accounts, and remote hosts', async () => {
    await createAccount('script-provider@example.com', null);
    const off = await createAccount('script-off@example.com');
    await scoped.query('UPDATE users SET is_active = false WHERE id = $1', [off]);
    const runs = [
      refused(['nobody@example.com']),
      refused(['script-provider@example.com']),
      refused(['script-off@example.com']),
      refused(['script-off@example.com'], {
        DATABASE_URL: 'postgresql://u:p@db.example.invalid:5432/x',
      }),
      refused([]),
    ];
    for (const run of runs) {
      expect(run.status).toBe(1);
      expect(run.stdout).toBe('');
    }
    expect(runs[3].stderr).toContain('Refusing to modify non-local database host');
  });
});
