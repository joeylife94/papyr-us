#!/usr/bin/env node
/**
 * Print a one-time password reset link for an account, for a server without outbound mail (WP16a).
 *
 *   DATABASE_URL=... node scripts/issue-password-reset.mjs <email> [--allow-remote]
 *
 * The link is stored like a mailed one (only the SHA-256 of its token, valid for one hour, one
 * use) and invalidates the account's earlier unused links. It starts with APP_BASE_URL, or with
 * http://localhost:PORT when that is not set. Anyone holding the link can set the account's
 * password, so give it to its owner only. Running this needs access to the database, which is
 * already full control of the server's data.
 *
 * Refused for an account that does not exist, is deactivated, or has no password (Google or GitHub
 * sign-in only), for an APP_BASE_URL that is not an http(s) address, and for a non-local database
 * host without --allow-remote. The host is the one the connection is made to, which a `host` in the
 * connection string's query decides.
 */
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';

const label = '[password-reset]';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const LIFETIME_MS = 60 * 60 * 1000;

function fail(message) {
  console.error(`${label} ${message}`);
  process.exit(1);
}

function isWebAddress(value) {
  try {
    return /^https?:\/\/[^\s]+$/i.test(value) && Boolean(new URL(value).host);
  } catch {
    return false;
  }
}

const argv = process.argv.slice(2);
const allowRemote = argv.includes('--allow-remote');
const emails = argv.filter((arg) => !arg.startsWith('--'));
if (emails.length !== 1 || argv.some((arg) => arg.startsWith('--') && arg !== '--allow-remote')) {
  fail('Usage: node scripts/issue-password-reset.mjs <email> [--allow-remote]');
}
const email = emails[0].trim();

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) fail('DATABASE_URL is not set.');
const configured = (process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
if (configured && !isWebAddress(configured)) {
  fail('APP_BASE_URL must be an http:// or https:// address, such as https://wiki.example.com.');
}

let client;
try {
  client = new pg.Client({ connectionString: databaseUrl });
} catch {
  fail('DATABASE_URL is not a valid connection string.');
}
// What pg will connect to; a path is a Unix socket on this machine
if (!allowRemote && !LOCAL_HOSTS.has(client.host) && !client.host.startsWith('/')) {
  fail(`Refusing to modify non-local database host "${client.host}".`);
}
try {
  await client.connect();
  await client.query('BEGIN');
  const { rows: matches } = await client.query(
    'SELECT id, email FROM users WHERE lower(email) = lower($1)',
    [email]
  );
  const match =
    matches.find((row) => row.email === email) ?? (matches.length === 1 ? matches[0] : undefined);
  if (!match) {
    throw new Error(
      matches.length > 1
        ? 'Several accounts match ignoring case; write the address exactly.'
        : 'No account with this address.'
    );
  }
  // The account's row first, its links second: the order the server takes them in
  const {
    rows: [account],
  } = await client.query(
    'SELECT is_active, hashed_password IS NOT NULL AS has_password FROM users WHERE id = $1 FOR NO KEY UPDATE',
    [match.id]
  );
  if (!account?.is_active) throw new Error('This account is deactivated.');
  if (!account.has_password) {
    throw new Error('This account has no password: it signs in with Google or GitHub.');
  }

  const token = randomBytes(32).toString('base64url');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + LIFETIME_MS);
  await client.query(
    'UPDATE password_reset_tokens SET used_at = $2 WHERE user_id = $1 AND used_at IS NULL',
    [match.id, now]
  );
  await client.query(
    'INSERT INTO password_reset_tokens (user_id, token_hash, created_at, expires_at) VALUES ($1, $2, $3, $4)',
    [match.id, createHash('sha256').update(token).digest('hex'), now, expiresAt]
  );
  await client.query('COMMIT');

  const base = configured || `http://localhost:${process.env.PORT || '5001'}`;
  console.error(
    `${label} One-time link for ${match.email}, valid until ${expiresAt.toISOString()}:`
  );
  if (!configured) {
    console.error(
      `${label} APP_BASE_URL is not set; replace the address if the server is elsewhere.`
    );
  }
  // Alone on standard output, so it can be piped
  console.log(`${base}/reset-password#token=${token}`);
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error(`${label} ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
