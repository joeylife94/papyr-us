/**
 * Password verification routes (POST /api/teams/verify, POST /api/directory/verify).
 *
 * In both ENFORCE_AUTH_WRITES modes, with real tokens and a mocked storage:
 * - both need a session; without a valid access token they answer 401 and check nothing;
 * - each route allows 10 checks a minute per account, then answers 429. The allowance belongs to
 *   the account of the verified token, not to one token or to the client address.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import { registerRoutes } from '../routes';

const SECRET = 'password-verify-secret';
const mockConfig = vi.hoisted(() => ({
  jwtSecret: 'password-verify-secret',
  adminEmails: [] as string[],
  enforceAuthForWrites: false,
  rateLimitEnabled: true,
  rateLimitWindowMs: 60_000,
  rateLimitMax: 1000,
  adminIpWhitelist: [] as string[],
}));
vi.mock('../config', () => ({ config: mockConfig }));
vi.mock('../features', () => ({
  featureFlags: { PAPYR_MODE: 'team', FEATURE_TEAMS: true, FEATURE_ADMIN: true },
  isFeatureEnabled: () => true,
}));
vi.mock('../storage', async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  const { mockStorageModuleFrom } = await import('./test-storage-helper');
  return mockStorageModuleFrom(actual);
});

import { storage } from '../storage.js';
const s: any = storage;

const ROUTES = [
  {
    path: '/api/teams/verify',
    body: { teamName: 'core', password: 'right' },
    method: 'verifyTeamPassword',
    answer: (ok: boolean) => ({ isValid: ok }),
  },
  {
    path: '/api/directory/verify',
    body: { directoryName: 'docs', password: 'right' },
    method: 'verifyDirectoryPassword',
    answer: (ok: boolean) => ({ success: ok }),
  },
];

const sign = (claims: object, secret = SECRET) => jwt.sign(claims, secret);
const accessToken = (id: number, extra: object = {}) =>
  sign({ id, email: `user-${id}@example.com`, ...extra });

let app: Express;
let server: http.Server;
let nextAccount = 100;

const post = (path: string, body: object, token?: string) => {
  const req = request(app).post(path);
  return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
};

beforeAll(async () => {
  app = express();
  app.use(express.json());
  ({ httpServer: server } = await registerRoutes(app, storage));
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  vi.clearAllMocks();
  const check = async (_name: string, password: string) => password === 'right';
  s.verifyTeamPassword.mockImplementation(check);
  s.verifyDirectoryPassword.mockImplementation(check);
});

describe.each([false, true])('with ENFORCE_AUTH_WRITES=%s', (enforce) => {
  beforeEach(() => {
    mockConfig.enforceAuthForWrites = enforce;
  });

  describe.each(ROUTES)('POST $path', ({ path, body, method, answer }) => {
    it.each([
      ['no token', undefined],
      ['a token with another signature', sign({ id: 5 }, 'another-secret')],
      ['a refresh token', sign({ id: 5, type: 'refresh' })],
      ['a token that names no account', sign({ email: 'nobody@example.com' })],
    ])('answers 401 for %s and checks nothing', async (_label, token) => {
      const res = await post(path, body, token);
      expect(res.status).toBe(401);
      expect(s[method]).not.toHaveBeenCalled();
    });

    it('keeps its answer for a signed-in account', async () => {
      const token = accessToken(nextAccount++);
      const right = await post(path, body, token);
      const wrong = await post(path, { ...body, password: 'wrong' }, token);
      expect([right.status, right.body]).toEqual([200, answer(true)]);
      expect([wrong.status, wrong.body]).toEqual([200, answer(false)]);
    });

    it('answers 429 after 10 checks by one account, across its tokens', async () => {
      const account = nextAccount++;
      for (let i = 0; i < 10; i++) {
        const token = accessToken(account, { email: `address-${i}@example.com` });
        expect((await post(path, body, token)).status).toBe(200);
      }
      expect((await post(path, body, accessToken(account))).status).toBe(429);
      expect(s[method]).toHaveBeenCalledTimes(10);
    });

    it('counts each account and each route separately', async () => {
      const account = nextAccount++;
      for (let i = 0; i < 11; i++) await post(path, body, accessToken(account));
      expect((await post(path, body, accessToken(nextAccount++))).status).toBe(200);
      const other = ROUTES.find((route) => route.path !== path)!;
      expect((await post(other.path, other.body, accessToken(account))).status).toBe(200);
    });

    it('does not count a refused token against the account it names', async () => {
      const account = nextAccount++;
      for (let i = 0; i < 11; i++) {
        const res = await post(path, body, sign({ id: account }, 'another-secret'));
        expect(res.status).toBe(401);
      }
      expect((await post(path, body, accessToken(account))).status).toBe(200);
    });
  });
});
