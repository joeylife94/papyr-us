/**
 * A social sign-in's session carries the password version of the account that signed in (WP16a),
 * so it works for an account whose password has changed. The callback routes run with a stand-in
 * strategy that reports the account.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import http from 'http';
import passport from 'passport';
import { Strategy as PassportStrategy } from 'passport-strategy';
import { cookieNamed } from './password-session-helpers';

vi.mock('../config', async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  const config = Object.create(actual.config, {
    googleClientId: { value: 'google-id' },
    googleClientSecret: { value: 'google-secret' },
    githubClientId: { value: 'github-id' },
    githubClientSecret: { value: 'github-secret' },
  });
  return { ...actual, config };
});

vi.mock('../storage', async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  const { mockStorageModuleFrom } = await import('./test-storage-helper');
  return mockStorageModuleFrom(actual);
});

import { registerRoutes } from '../routes';
import { storage } from '../storage';

const account = {
  id: 7,
  name: 'Reader',
  email: 'reader@example.com',
  isActive: true,
  passwordChangedAt: new Date('2026-01-02T03:04:05.678Z'),
};

class StandIn extends (PassportStrategy as any) {
  constructor(public name: string) {
    super();
  }
  authenticate(this: any) {
    return this.success(account);
  }
}

let server: http.Server;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  const store: any = storage;
  store.getUserAccount.mockResolvedValue(account);
  store.db = { select: () => ({ from: () => ({ where: async () => [account] }) }) };
  app.locals.storage = store;
  ({ httpServer: server } = await registerRoutes(app, store));
  passport.use(new (StandIn as any)('google'));
  passport.use(new (StandIn as any)('github'));
});
afterAll((done) => {
  server.close(done);
});

describe.each(['google', 'github'])('a %s sign-in', (provider) => {
  it('gives a session that works after the password has changed before', async () => {
    const callback = await request(server).get(`/api/auth/${provider}/callback`);
    expect(callback.status).toBe(302);
    const access = cookieNamed(callback.headers['set-cookie'], 'accessToken')!;
    const refresh = cookieNamed(callback.headers['set-cookie'], 'refreshToken')!;
    const me = await request(server).get('/api/auth/me').set('Authorization', `Bearer ${access}`);
    expect(me.status).toBe(200);
    const renewed = await request(server)
      .post('/api/auth/refresh')
      .set('Cookie', `refreshToken=${refresh}`);
    expect(renewed.status).toBe(200);
  });
});
