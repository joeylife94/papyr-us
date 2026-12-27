/**
 * A password change ends the account's other sessions (WP16a).
 *
 * Rules under test, over the real routes and Socket.IO connections with storage mocked, with
 * ENFORCE_AUTH_WRITES on and off:
 * - a session carries the version of the password it was issued under; a token without one is
 *   of the version of an account that never changed its password, which keeps every session;
 * - after a change, an access or refresh token of an earlier version is no session, however close
 *   to the change it was issued: REST routes (platform admin included), the refresh route,
 *   /collab and /yjs refuse it;
 * - open realtime connections of the account are closed so that they have to connect again, those
 *   whose handshake was still being checked included;
 * - the person who changed it gets new cookies that work everywhere, until the password changes
 *   again.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import http from 'http';
import request from 'supertest';
import { AddressInfo } from 'net';
import { fakeAccountStorage, laterThan, PASSWORD, NEW_PASSWORD } from './password-fake-storage';
import {
  connectionOutcome,
  cookieNamed,
  connect,
  openSockets,
  sessionFrom,
  transportClosed,
} from './password-session-helpers';

const SECRET = 'password-change-sessions-secret';

describe.each(['true', 'false'])('with ENFORCE_AUTH_WRITES=%s', (enforce) => {
  let server: http.Server;
  let baseUrl: string;
  let fake: Awaited<ReturnType<typeof fakeAccountStorage>>;

  beforeAll(async () => {
    Object.assign(process.env, {
      JWT_SECRET: SECRET,
      PAPYR_MODE: 'team',
      FEATURE_COLLABORATION: '1',
      FEATURE_NOTIFICATIONS: '1',
      COLLAB_REQUIRE_AUTH: '1',
      ADMIN_EMAILS: 'reader@example.com',
      ENFORCE_AUTH_WRITES: enforce,
    });
  });

  beforeEach(async () => {
    vi.resetModules();
    fake = await fakeAccountStorage(await vi.importActual('../storage'), {});
    const { registerRoutes } = await import('../routes.js');
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.locals.storage = fake.storage;
    ({ httpServer: server } = await registerRoutes(app, fake.storage));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    };
  }, 30000);

  const me = (token: string) =>
    request(server).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
  const refresh = (token: string) =>
    request(server).post('/api/auth/refresh').set('Cookie', `refreshToken=${token}`);
  const changePassword = (token: string) =>
    request(server)
      .post('/api/auth/change-password')
      .set('Cookie', `accessToken=${token}`)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });

  it('keeps the sessions of an account whose password never changed', async () => {
    const old = sessionFrom(SECRET, 100);
    expect((await me(old.access)).status).toBe(200);
    expect((await refresh(old.refresh)).status).toBe(200);
  });

  it('refuses the tokens from before the change on REST and refresh', async () => {
    const other = sessionFrom(SECRET, 100);
    expect((await me(other.access)).status).toBe(200);
    expect((await changePassword(sessionFrom(SECRET, 50).access)).status).toBe(200);

    expect((await me(other.access)).status).toBe(401);
    const refreshed = await refresh(other.refresh);
    expect(refreshed.status).toBe(401);
    expect(refreshed.headers['set-cookie']).toBeUndefined();
    const admin = await request(server)
      .get('/api/admin/directories')
      .set('Authorization', `Bearer ${other.access}`);
    expect(admin.status).toBe(403);
  });

  it('refuses the old tokens on both realtime namespaces', async () => {
    const other = sessionFrom(SECRET, 100);
    expect(await connectionOutcome(baseUrl, '/collab', other.access)).toBe('connected');
    expect(await connectionOutcome(baseUrl, '/yjs', other.access)).toBe('connected');
    await changePassword(sessionFrom(SECRET, 50).access);
    expect(await connectionOutcome(baseUrl, '/collab', other.access)).toBe('refused');
    expect(await connectionOutcome(baseUrl, '/yjs', other.access)).toBe('refused');
  });

  it('closes the open realtime connections of the account', async () => {
    const other = sessionFrom(SECRET, 100);
    const open = await openSockets(baseUrl, other.access);
    try {
      expect((await changePassword(sessionFrom(SECRET, 50).access)).status).toBe(200);
      // The transport closes, so a client connects again with whatever session it now has
      expect(await open.closed).toEqual(['transport close', 'transport close']);
    } finally {
      open.close();
    }
  }, 15000);

  it('gives the person who changed it cookies that work', async () => {
    const changed = await changePassword(sessionFrom(SECRET, 50).access);
    const access = cookieNamed(changed.headers['set-cookie'], 'accessToken')!;
    const renewal = cookieNamed(changed.headers['set-cookie'], 'refreshToken')!;
    expect((await me(access)).status).toBe(200);
    expect((await refresh(renewal)).status).toBe(200);
    expect(await connectionOutcome(baseUrl, '/collab', access)).toBe('connected');
    expect(await connectionOutcome(baseUrl, '/yjs', access)).toBe('connected');
  });

  it('changes nothing when the current password is wrong', async () => {
    const other = sessionFrom(SECRET, 100);
    const answer = await request(server)
      .post('/api/auth/change-password')
      .set('Cookie', `accessToken=${other.access}`)
      .send({ currentPassword: 'Wrong-password9!', newPassword: NEW_PASSWORD });
    expect(answer.status).toBe(401);
    expect((await me(other.access)).status).toBe(200);
  });

  const sessionOf = (answer: request.Response) => ({
    access: cookieNamed(answer.headers['set-cookie'], 'accessToken')!,
    refresh: cookieNamed(answer.headers['set-cookie'], 'refreshToken')!,
  });
  const expectEnded = async (session: { access: string; refresh: string }) => {
    expect((await me(session.access)).status).toBe(401);
    expect((await refresh(session.refresh)).status).toBe(401);
  };

  it('refuses a token without a version once the password has changed, whenever signed', async () => {
    await changePassword(sessionFrom(SECRET, 50).access);
    await expectEnded(sessionFrom(SECRET, -5));
  });

  it('ends a session refreshed just before the change', async () => {
    // Early in a second, so that the refresh and the change both fall within it
    await new Promise((resolve) => setTimeout(resolve, 1000 - (Date.now() % 1000)));
    const refreshed = sessionOf(await refresh(sessionFrom(SECRET, 100).refresh));
    expect((await changePassword(sessionFrom(SECRET, 50).access)).status).toBe(200);
    await expectEnded(refreshed);
  });

  it.each(['login', 'refresh'])(
    'ends a session from a %s that read the account before the change became visible',
    async (path) => {
      const select = fake.storage.db.select;
      fake.storage.db.select = () => ({
        from: () => ({
          where: async () => {
            const rows = await select().from().where();
            // The change is dated before this read and seen only after it
            fake.account.passwordChangedAt = new Date(Date.now() - 2000);
            return rows;
          },
        }),
      });
      const answer =
        path === 'login'
          ? await request(server)
              .post('/api/auth/login')
              .send({ email: fake.account.email, password: PASSWORD })
          : await refresh(sessionFrom(SECRET, 100).refresh);
      expect(answer.status).toBe(200);
      fake.storage.db.select = select;
      await expectEnded(sessionOf(answer));
    }
  );

  it('ends the new cookies too when the password changes again before they are set', async () => {
    const change = fake.storage.changePassword;
    fake.storage.changePassword = async (...args: unknown[]) => {
      const changed = await change(...args);
      // A reset that commits between this change and its answer
      fake.account.passwordChangedAt = laterThan(fake.account.passwordChangedAt);
      return changed;
    };
    const answer = await changePassword(sessionFrom(SECRET, 50).access);
    expect(answer.status).toBe(200);
    await expectEnded(sessionOf(answer));
  });

  it.each(['/collab', '/yjs'])(
    'closes a %s connection whose session was being checked when the password changed',
    async (namespace) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let reading!: () => void;
      const started = new Promise<void>((resolve) => (reading = resolve));
      fake.storage.getUserAccount.mockImplementationOnce(async () => {
        // Read before the change, answered after it
        const before = { ...fake.account };
        reading();
        await gate;
        return before;
      });
      const client = connect(baseUrl, namespace, sessionFrom(SECRET, 100).access);
      try {
        const closed = transportClosed(client);
        await started;
        expect((await changePassword(sessionFrom(SECRET, 50).access)).status).toBe(200);
        await new Promise((resolve) => setTimeout(resolve, 100));
        release();
        expect(await closed).not.toBe('still open');
      } finally {
        client.close();
      }
    },
    15000
  );
});

describe('the record of ended sessions', () => {
  it('keeps a bounded number of accounts and counts a forgotten one as ended', async () => {
    vi.resetModules();
    const events = await import('../services/page-access-events.js');
    const mark = events.sessionEndMark();
    await events.notifySessionsEnded(1);
    expect(events.sessionsEndedSince(1, mark)).toBe(true);
    expect(events.sessionsEndedSince(2, mark)).toBe(false);
    expect(events.sessionsEndedSince(1, events.sessionEndMark())).toBe(false);

    for (let userId = 2; userId <= events.SESSION_END_RECORDS + 1; userId += 1) {
      await events.notifySessionsEnded(userId);
    }
    // Account 1's entry made room: a mark from before its end still counts it as ended
    expect(events.sessionsEndedSince(1, mark)).toBe(true);
    expect(events.sessionsEndedSince(1, events.sessionEndMark())).toBe(false);
  });
});
