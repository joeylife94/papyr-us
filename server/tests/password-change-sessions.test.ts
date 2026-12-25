/**
 * A password change ends the account's other sessions (WP16a).
 *
 * Rules under test, over the real routes and Socket.IO connections with storage mocked, with
 * ENFORCE_AUTH_WRITES on and off:
 * - an account whose password never changed keeps every session;
 * - after a change, an access or refresh token issued before it is no session: REST routes
 *   (platform admin included), the refresh route, /collab and /yjs refuse it;
 * - open realtime connections of the account are closed so that they have to connect again;
 * - the person who changed it gets new cookies that work everywhere;
 * - sign-in and refresh date a session from before they read the account.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import http from 'http';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import { fakeAccountStorage, PASSWORD, NEW_PASSWORD } from './password-fake-storage';
import {
  connectionOutcome,
  cookieNamed,
  openSockets,
  sessionFrom,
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

  it.each(['login', 'refresh'])(
    'dates a session from %s from before the account was read',
    async (path) => {
      // A change that commits while the account is being read
      const select = fake.storage.db.select;
      fake.storage.db.select = () => ({
        from: () => ({
          where: async () => {
            const rows = await select().from().where();
            await new Promise((resolve) => setTimeout(resolve, 1100));
            fake.account.passwordChangedAt = new Date();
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
      const access = cookieNamed(answer.headers['set-cookie'], 'accessToken')!;
      expect(jwt.decode(access)).toMatchObject({ id: fake.account.id });
      expect((await me(access)).status).toBe(401);
    }
  );
});
