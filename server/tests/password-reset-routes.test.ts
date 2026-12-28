/**
 * Password reset routes (WP16a), with storage and the mailer mocked. The SQL, the locks and single
 * use are proven on real Postgres by tests/integration-layer4/password-reset.test.ts.
 *
 * Rules under test, with ENFORCE_AUTH_WRITES on and off:
 * - a reset request is same-origin JSON and gets one answer whatever the address is, before the
 *   account is read or any mail is sent; no answer of either route may be stored;
 * - a failing database write leaves no hash, address or token in the log;
 * - the mail carries a one-hour link with the token in the fragment; an account without a password
 *   gets a mail without one; no link is built from a Host header other than a loopback address;
 * - the token is in the mail and nowhere in the logs;
 * - a reset is same-origin JSON, follows the sign-up password rule, answers one 400 for every
 *   token that cannot be used, signs nobody in and ends the account's sessions;
 * - limits: per client address, and per address asked for without saying so.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import http from 'http';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import { fakeAccountStorage, NEW_PASSWORD, PASSWORD } from './password-fake-storage';
import { connectionOutcome, openSockets, sessionFrom } from './password-session-helpers';

const SECRET = 'password-reset-routes-secret';

const mail = vi.hoisted(() => ({
  isEmailConfigured: vi.fn(() => true),
  sendEmail: vi.fn(async (_message: { to: string; subject: string; text: string }) => ({
    sent: true,
  })),
}));
vi.mock('../services/email.js', () => mail);

const log = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('../services/logger.js', () => {
  // Everything an argument holds, hidden fields of an error included
  const write = (...args: unknown[]) =>
    log.lines.push(inspect(args, { depth: 8, showHidden: true }));
  return { default: { info: write, warn: write, error: write, debug: write } };
});

const ORIGIN = { Origin: 'http://localhost', Host: 'localhost' };
const LINK = /(https?:\/\/[^\s]+)\/reset-password#token=([A-Za-z0-9_-]{43})\n/;

describe.each(['true', 'false'])('with ENFORCE_AUTH_WRITES=%s', (enforce) => {
  let server: http.Server;
  let baseUrl: string;
  let fake: Awaited<ReturnType<typeof fakeAccountStorage>>;

  beforeAll(() => {
    Object.assign(process.env, {
      JWT_SECRET: SECRET,
      PAPYR_MODE: 'team',
      FEATURE_COLLABORATION: '1',
      COLLAB_REQUIRE_AUTH: '1',
      ENFORCE_AUTH_WRITES: enforce,
    });
  });

  beforeEach(async () => {
    delete process.env.APP_BASE_URL;
    delete process.env.RATE_LIMIT_ENABLED;
    vi.clearAllMocks();
    mail.isEmailConfigured.mockReturnValue(true);
    log.lines.length = 0;
    vi.resetModules();
    fake = await fakeAccountStorage(await vi.importActual('../storage'), {});
    const { registerRoutes } = await import('../routes.js');
    const { registerPasswordResetRoutes } = await import('../password-reset-routes.js');
    const { setupLoggingMiddleware } = await import('../middleware.js');
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));
    app.use(cookieParser());
    setupLoggingMiddleware(app);
    app.locals.storage = fake.storage;
    registerPasswordResetRoutes(app, fake.storage);
    ({ httpServer: server } = await registerRoutes(app, fake.storage));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 30000);

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const forgot = (email: unknown, headers: Record<string, string> = ORIGIN) =>
    request(server).post('/api/auth/forgot-password').set(headers).send({ email });
  const reset = (body: object, headers: Record<string, string> = ORIGIN) =>
    request(server).post('/api/auth/reset-password').set(headers).send(body);
  /** Lets the work that follows an answer finish. */
  const settled = () => new Promise((resolve) => setTimeout(resolve, 100));
  const mails = () => mail.sendEmail.mock.calls.map(([message]) => message);

  /** Asks for a link and returns its token, read from the mail. */
  async function issuedToken(): Promise<string> {
    await forgot(fake.account.email);
    await settled();
    return LINK.exec(mails().at(-1)!.text)![2];
  }

  const answerOf = (res: request.Response) => ({
    status: res.status,
    body: res.body,
    headers: Object.keys(res.headers)
      .filter((name) => !['date', 'etag'].includes(name))
      .sort(),
  });

  it('answers every address alike', async () => {
    const answers = [answerOf(await forgot(fake.account.email))];
    for (const email of ['nobody@example.com', 'not an address', undefined, 42]) {
      answers.push(answerOf(await forgot(email)));
    }
    fake.account.isActive = false;
    answers.push(answerOf(await forgot(fake.account.email)));
    fake.account.isActive = true;
    fake.account.hashedPassword = null;
    answers.push(answerOf(await forgot(fake.account.email)));
    mail.isEmailConfigured.mockReturnValue(false);
    answers.push(answerOf(await forgot(fake.account.email)));

    expect(answers[0].status).toBe(200);
    for (const answer of answers) expect(answer).toEqual(answers[0]);
  });

  it('answers without waiting for the account to be read or the mail to be sent', async () => {
    fake.storage.findAccountForPasswordReset.mockReturnValueOnce(new Promise(() => {}));
    expect((await forgot(fake.account.email)).status).toBe(200);
    mail.sendEmail.mockReturnValueOnce(new Promise(() => {}));
    expect((await forgot(fake.account.email)).status).toBe(200);
    await settled();
    expect(mail.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('mails a one-hour link with the token in the fragment and stores only its hash', async () => {
    process.env.APP_BASE_URL = 'https://wiki.example.com/';
    await forgot(' READER@example.com ', { Origin: 'https://wiki.example.com' });
    await settled();

    expect(mails()).toHaveLength(1);
    expect(mails()[0].to).toBe(fake.account.email);
    const [, base, token] = LINK.exec(mails()[0].text)!;
    expect(base).toBe('https://wiki.example.com');
    expect([...fake.links.keys()]).toEqual([createHash('sha256').update(token).digest('hex')]);
    expect(fake.storage.issuePasswordResetToken.mock.calls[0][2]).toBe(60 * 60 * 1000);
  });

  it('builds a link from the request only when it was made to a loopback address', async () => {
    await forgot(fake.account.email, { 'Sec-Fetch-Site': 'same-origin' });
    await settled();
    expect(LINK.exec(mails()[0].text)![1]).toBe(baseUrl);

    mail.sendEmail.mockClear();
    fake.storage.issuePasswordResetToken.mockClear();
    for (const host of ['elsewhere.example.net', 'localhost.example.net', 'x@example.net']) {
      const headers = { 'Sec-Fetch-Site': 'same-origin', Host: host };
      expect((await forgot(fake.account.email, headers)).status).toBe(200);
    }
    await settled();
    expect(mail.sendEmail).not.toHaveBeenCalled();
    expect(fake.storage.issuePasswordResetToken).not.toHaveBeenCalled();
  });

  it('tells an account without a password to use its provider, with no link', async () => {
    fake.account.hashedPassword = null;
    await forgot(fake.account.email);
    await settled();
    expect(mails()).toHaveLength(1);
    expect(mails()[0].text).toContain('Google');
    expect(mails()[0].text).not.toMatch(/token|reset-password/);
    expect(fake.storage.issuePasswordResetToken).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown', () => 'nobody@example.com'],
    [
      'deactivated',
      () => {
        fake.account.isActive = false;
        return fake.account.email;
      },
    ],
  ])('sends nothing and stores nothing for an %s account', async (_label, address) => {
    await forgot(address());
    await settled();
    expect(mail.sendEmail).not.toHaveBeenCalled();
    expect(fake.storage.issuePasswordResetToken).not.toHaveBeenCalled();
  });

  it('stores no link when mail is not configured, so an earlier one stays usable', async () => {
    mail.isEmailConfigured.mockReturnValue(false);
    await forgot(fake.account.email);
    await settled();
    expect(fake.storage.issuePasswordResetToken).not.toHaveBeenCalled();
  });

  it('never writes the token to the log', async () => {
    const output: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation((...args) => {
        output.push(args.map(String).join(' '));
      })
    );
    try {
      const token = await issuedToken();
      expect((await reset({ token, password: NEW_PASSWORD })).status).toBe(200);
      expect((await reset({ token, password: NEW_PASSWORD })).status).toBe(400);
      await settled();
      expect(output.join('\n')).toContain('/api/auth/reset-password');
      expect([...output, ...log.lines].join('\n')).not.toContain(token);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it('refuses a reset request that the application did not make, for any address alike', async () => {
    const answers: request.Response[] = [];
    for (const email of [fake.account.email, 'nobody@example.com']) {
      answers.push(await forgot(email, {}));
      answers.push(await forgot(email, { ...ORIGIN, 'Sec-Fetch-Site': 'cross-site' }));
      answers.push(
        await request(server)
          .post('/api/auth/forgot-password')
          .set(ORIGIN)
          .type('form')
          .send({ email })
      );
    }
    for (const answer of answers) {
      expect([answer.status, answer.body]).toEqual([403, answers[0].body]);
    }
    await settled();
    expect(fake.storage.findAccountForPasswordReset).not.toHaveBeenCalled();
    expect(mail.sendEmail).not.toHaveBeenCalled();
  });

  it('lets no answer of either route be stored', async () => {
    const token = await issuedToken();
    const answers = [
      await forgot('nobody@example.com'),
      await reset({ token: 'malformed', password: NEW_PASSWORD }),
      await reset({ token, password: 'short' }),
      await reset({ token, password: NEW_PASSWORD }),
    ];
    expect(answers.map((answer) => answer.headers['cache-control'])).toEqual(
      Array(4).fill('no-store')
    );
  });

  /** A query failure as drizzle reports it: the statement's parameters are in the error. */
  const failedQuery = (params: unknown[]) =>
    new DrizzleQueryError(
      'update "users" set "hashed_password" = $1',
      params,
      Object.assign(new Error(`Failing row contains (${params.join(', ')})`), { code: '23514' })
    );

  it('keeps the hash, address and token of a failing write out of the log', async () => {
    const secrets: string[] = [];
    const fail = async (...params: unknown[]) => {
      secrets.push(...params.filter((param): param is string => typeof param === 'string'));
      throw failedQuery(params);
    };
    const output: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation((...args) => {
        output.push(inspect(args, { depth: 8 }));
      })
    );
    try {
      const token = await issuedToken();
      fake.storage.resetPasswordWithToken.mockImplementationOnce(fail);
      expect((await reset({ token, password: NEW_PASSWORD })).status).toBe(500);

      fake.storage.findAccountForPasswordReset.mockImplementationOnce(fail);
      await forgot(fake.account.email);
      await settled();
      fake.storage.issuePasswordResetToken.mockImplementationOnce(async (_id, hash) =>
        fail(fake.account.email, hash)
      );
      await forgot(fake.account.email);
      await settled();

      fake.storage.changePassword.mockImplementationOnce(fail);
      const changed = await request(server)
        .post('/api/auth/change-password')
        .set('Cookie', `accessToken=${sessionFrom(SECRET, 100).access}`)
        .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
      expect(changed.status).toBe(500);

      const written = [...output, ...log.lines].join('\n');
      expect(written).toContain('23514');
      expect(secrets.length).toBeGreaterThanOrEqual(6);
      for (const secret of [...secrets, token, fake.account.email]) {
        expect(written).not.toContain(secret);
      }
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it('keeps the hash and address of a failing registration out of the log', async () => {
    const secrets = ['$2b$12$hashOfTheNewPassword', 'newcomer@example.com'];
    const db = fake.storage.db;
    fake.storage.db = {
      ...db,
      select: () => ({ from: () => ({ where: async () => [] }) }),
      insert: () => {
        throw failedQuery(secrets);
      },
    };
    try {
      const registered = await request(server)
        .post('/api/auth/register')
        .send({ name: 'Newcomer', email: secrets[1], password: NEW_PASSWORD });
      expect(registered.status).toBe(500);
      const written = log.lines.join('\n');
      for (const secret of secrets) expect(written).not.toContain(secret);
      expect(written).toContain('23514');
    } finally {
      fake.storage.db = db;
    }
  });

  it('refuses a request that the application did not make', async () => {
    const token = await issuedToken();
    const body = { token, password: NEW_PASSWORD };
    for (const headers of [
      {},
      { Origin: 'http://elsewhere.example.net', Host: 'localhost' },
      { ...ORIGIN, 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      expect((await reset(body, headers)).status).toBe(403);
    }
    const form = await request(server)
      .post('/api/auth/reset-password')
      .set(ORIGIN)
      .type('form')
      .send(body);
    expect(form.status).toBe(403);
    expect(fake.storage.resetPasswordWithToken).not.toHaveBeenCalled();
  });

  it('holds the new password to the sign-up rule and keeps the link usable', async () => {
    const token = await issuedToken();
    for (const password of ['Short1!', 'no-digits!', 'n0symbols99', `Aa1!${'x'.repeat(125)}`]) {
      const answer = await reset({ token, password });
      expect(answer.status).toBe(400);
      expect(answer.body.code).toBe('password_policy');
    }
    expect((await reset({ token, password: NEW_PASSWORD })).status).toBe(200);
  });

  it('gives one 400 for every token that cannot be used', async () => {
    const earlier = await issuedToken();
    const expired = await issuedToken();
    fake.links.get(createHash('sha256').update(expired).digest('hex'))!.expiresAt = Date.now() - 1;
    const answers = [];
    for (const body of [
      { token: expired, password: NEW_PASSWORD },
      { token: 'A'.repeat(43), password: NEW_PASSWORD },
      { token: 'malformed', password: NEW_PASSWORD },
      { token: 'x'.repeat(600), password: NEW_PASSWORD },
      { password: NEW_PASSWORD },
    ]) {
      answers.push(await reset(body));
    }
    const used = await issuedToken();
    expect((await reset({ token: used, password: NEW_PASSWORD })).status).toBe(200);
    // The used link, and one the account got before it
    answers.push(await reset({ token: used, password: NEW_PASSWORD }));
    answers.push(await reset({ token: earlier, password: NEW_PASSWORD }));
    const inactive = await issuedToken();
    fake.account.isActive = false;
    answers.push(await reset({ token: inactive, password: NEW_PASSWORD }));

    for (const answer of answers) {
      expect([answer.status, answer.body]).toEqual([400, answers[0].body]);
    }
    expect(answers[0].body.code).toBe('reset_link_invalid');
  });

  it('signs nobody in and clears the cookies', async () => {
    const answer = await reset({ token: await issuedToken(), password: NEW_PASSWORD });
    const cookies = ([] as string[]).concat(answer.headers['set-cookie'] ?? []);
    expect(cookies).toHaveLength(2);
    for (const cookie of cookies) expect(cookie).toMatch(/^(accessToken|refreshToken)=;/);
  });

  it('ends the sessions from before: REST, refresh and both realtime namespaces', async () => {
    const old = sessionFrom(SECRET, 100);
    const me = () =>
      request(server).get('/api/auth/me').set('Authorization', `Bearer ${old.access}`);
    expect((await me()).status).toBe(200);
    const open = await openSockets(baseUrl, old.access);
    try {
      await reset({ token: await issuedToken(), password: NEW_PASSWORD });

      expect(await open.closed).toEqual(['transport close', 'transport close']);
      expect((await me()).status).toBe(401);
      const refreshed = await request(server)
        .post('/api/auth/refresh')
        .set('Cookie', `refreshToken=${old.refresh}`);
      expect(refreshed.status).toBe(401);
      expect(await connectionOutcome(baseUrl, '/collab', old.access)).toBe('refused');
      expect(await connectionOutcome(baseUrl, '/yjs', old.access)).toBe('refused');
    } finally {
      open.close();
    }
    const login = (password: string) =>
      request(server).post('/api/auth/login').send({ email: fake.account.email, password });
    expect((await login(PASSWORD)).status).toBe(401);
    expect((await login(NEW_PASSWORD)).status).toBe(200);
  }, 15000);

  it('stops mailing an address after three requests without saying so', async () => {
    process.env.RATE_LIMIT_ENABLED = '1';
    const first = answerOf(await forgot(fake.account.email));
    const answers = [first];
    for (const email of [fake.account.email, 'Reader@Example.com', fake.account.email]) {
      answers.push(answerOf(await forgot(email)));
    }
    await settled();
    expect(mail.sendEmail).toHaveBeenCalledTimes(3);
    for (const answer of answers) expect(answer).toEqual(first);
    // Another address has its own count
    fake.storage.findAccountForPasswordReset.mockClear();
    await forgot('someone@example.com');
    await settled();
    expect(fake.storage.findAccountForPasswordReset).toHaveBeenCalledTimes(1);
  });

  it('limits requests and resets per client address', async () => {
    process.env.RATE_LIMIT_ENABLED = '1';
    const requests: number[] = [];
    const resets: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      requests.push((await forgot(`person${i}@example.com`)).status);
      resets.push((await reset({ token: 'malformed', password: NEW_PASSWORD })).status);
    }
    expect(requests).toEqual([...Array(10).fill(200), 429]);
    expect(resets).toEqual([...Array(10).fill(400), 429]);
  });

  it('accepts a session of the password the reset set', async () => {
    await reset({ token: await issuedToken(), password: NEW_PASSWORD });
    const current = jwt.sign(
      { id: fake.account.id, pwd: fake.account.passwordChangedAt!.getTime() },
      SECRET
    );
    const answer = await request(server)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${current}`);
    expect(answer.status).toBe(200);
  });
});
