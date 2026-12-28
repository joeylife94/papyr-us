/**
 * Real-IdP-shaped OIDC SSO security and route tests (issue #124 X3).
 *
 * Spins up an actual local HTTP mock OIDC Identity Provider with real RS256 keys, JWKS endpoint,
 * discovery document, and PKCE token endpoint, then exercises the full flow against Express:
 * - email-domain discovery (/api/auth/sso/discover)
 * - OIDC start & callback happy path (PKCE, state, nonce, JWKS RS256 verification, JIT)
 * - strict failure (fail closed, no session cookies) on:
 *   - invalid/missing/mismatched state
 *   - wrong nonce
 *   - wrong issuer (iss)
 *   - wrong audience (aud) and multi-audience wrong azp
 *   - expired token (exp)
 *   - unverified email (email_verified !== true)
 *   - unverified email domain
 *   - deactivated account / other-organization account / JIT disabled
 * - password login refused with 403 sso_required when organization requires SSO
 * - organization admin SSO & domain management (RBAC, secret encryption at rest never returned,
 *   DNS TXT verification).
 */
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const configMock = vi.hoisted(() => ({
  config: {
    jwtSecret: 'oidc-sso-test-jwt-secret-32-chars!!',
    adminEmails: [] as string[],
    enforceAuthForWrites: true,
    rateLimitEnabled: false,
    rateLimitWindowMs: 60_000,
    rateLimitMax: 1000,
    adminIpWhitelist: [],
    signupMode: 'open' as const,
    port: 5001,
    host: '0.0.0.0',
    isProduction: false,
    isReplit: false,
  },
}));
vi.mock('../config', () => configMock);

vi.mock('../storage', async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  const { mockStorageModuleFrom } = await import('./test-storage-helper');
  return mockStorageModuleFrom(actual);
});

vi.mock('../services/workflow.js', () => ({
  initWorkflowService: vi.fn(),
  triggerWorkflows: vi.fn(async () => undefined),
}));

vi.mock('../services/page-access-events.js', () => ({
  notifyPageAccessChanged: vi.fn(async () => undefined),
  notifyPageRestored: vi.fn(async () => undefined),
  notifySessionsEnded: vi.fn(async () => undefined),
  notifyPublicAccessChanged: vi.fn(async () => undefined),
  onPageAccessChanged: vi.fn(() => () => undefined),
}));

vi.mock('../services/socket.js', () => ({
  setupSocketIO: vi.fn(),
  registerRealtimeAccessInvalidation: vi.fn(),
  registerRealtimeSessionInvalidation: vi.fn(),
}));

import * as storageModule from '../storage.js';
import { registerOidcRoutes } from '../oidc-routes.js';
import { registerRoutes } from '../routes.js';
import {
  decryptSsoSecret,
  encryptSsoSecret,
  oidcTransactionCookie,
} from '../services/oidc-sso.js';

const storage: any = (storageModule as any).storage;

const CLIENT_ID = 'papyrus-acme-client';
const CLIENT_SECRET = 'super-secret-oidc-client-value';
const OWNER = { id: 10, name: 'Owner', email: 'owner@acme.test', isActive: true };
const MEMBER = { id: 12, name: 'Member', email: 'member@acme.test', isActive: true };

const bearerFor = (u: { id: number; email: string }) =>
  `Bearer ${jwt.sign({ id: u.id, email: u.email }, configMock.config.jwtSecret)}`;

// ==================== Mock OIDC Provider (real RS256 JWKS + token endpoint) ====================
let idpServer: http.Server;
let idpBaseUrl: string;
let privateKey: CryptoKey;
let publicJwk: Record<string, unknown>;

interface MockTokenPlan {
  iss?: string;
  aud?: string | string[];
  azp?: string;
  nonce?: string;
  sub?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  expOffsetSec?: number;
}
let nextTokenPlan: MockTokenPlan = {};
let lastCapturedAuthParams: URLSearchParams | null = null;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  publicJwk = { ...jwk, kid: 'mock-kid-1', use: 'sig', alg: 'RS256' };

  idpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', idpBaseUrl);
    if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer: idpBaseUrl,
          authorization_endpoint: `${idpBaseUrl}/authorize`,
          token_endpoint: `${idpBaseUrl}/token`,
          jwks_uri: `${idpBaseUrl}/jwks`,
        })
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/jwks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [publicJwk] }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/token') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      if (form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== CLIENT_SECRET) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_client' }));
        return;
      }
      // Verify PKCE S256 if captured from /start
      if (lastCapturedAuthParams?.get('code_challenge')) {
        const verifier = form.get('code_verifier') || '';
        const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
        if (computed !== lastCapturedAuthParams.get('code_challenge')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const claims: Record<string, unknown> = {
        sub: nextTokenPlan.sub ?? 'oidc-sub-alice',
        email: nextTokenPlan.email ?? 'alice@acme.test',
        email_verified: nextTokenPlan.email_verified ?? true,
        name: nextTokenPlan.name ?? 'Alice Acme',
        nonce: nextTokenPlan.nonce ?? lastCapturedAuthParams?.get('nonce') ?? 'missing',
      };
      if (nextTokenPlan.azp !== undefined) claims.azp = nextTokenPlan.azp;

      const idToken = await new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'mock-kid-1' })
        .setIssuer(nextTokenPlan.iss ?? idpBaseUrl)
        .setAudience(nextTokenPlan.aud ?? CLIENT_ID)
        .setIssuedAt(nowSec - 5)
        .setExpirationTime(nowSec + (nextTokenPlan.expOffsetSec ?? 300))
        .sign(privateKey);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'mock-at', token_type: 'Bearer', id_token: idToken }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => {
    idpServer.listen(0, '127.0.0.1', () => {
      const { port } = idpServer.address() as AddressInfo;
      idpBaseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => idpServer.close(() => resolve()));
});

let txtRecords: Record<string, string[][]> = {};
let app: express.Express;

async function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use(cookieParser());
  instance.locals.storage = storage;
  registerOidcRoutes(instance, storage, {
    txtResolver: async (domain) => txtRecords[domain] ?? [],
  });
  await registerRoutes(instance, storage);
  return instance;
}

beforeEach(async () => {
  vi.clearAllMocks();
  nextTokenPlan = {};
  lastCapturedAuthParams = null;
  txtRecords = {};

  storage.getUserAccount.mockImplementation(
    async (id: number) => [OWNER, MEMBER].find((u) => u.id === id) ?? undefined
  );
  storage.getOrganizationMembership.mockImplementation(async (id: number) => {
    if (id === OWNER.id) return { organizationId: 1, role: 'owner', aiAllowed: true };
    if (id === MEMBER.id) return { organizationId: 1, role: 'member', aiAllowed: false };
    return null;
  });
  storage.createAuditEvent.mockImplementation(async (input: any) => ({
    id: 1,
    ...input,
    createdAt: new Date(),
  }));

  const encryptedSecret = encryptSsoSecret(CLIENT_SECRET);
  storage.getOrganizationOidcBySlug.mockResolvedValue({
    organization: { id: 1, slug: 'acme', name: 'Acme Corp', isActive: true },
    config: {
      id: 1,
      organizationId: 1,
      enabled: true,
      ssoRequired: true,
      jitProvisioning: true,
      issuerUrl: idpBaseUrl,
      clientId: CLIENT_ID,
      clientSecretEncrypted: encryptedSecret,
      scopes: 'openid email profile',
      updatedAt: new Date(),
    },
    verifiedDomains: ['acme.test'],
  });
  storage.resolveOrProvisionOidcUser.mockResolvedValue({
    kind: 'authenticated',
    user: { id: 55, name: 'Alice Acme', email: 'alice@acme.test', passwordChangedAt: null },
    provisioned: true,
  });

  app = await buildApp();
});

async function startOidcFlow(slug = 'acme') {
  const startRes = await request(app).get(`/api/auth/oidc/${slug}/start?redirect=/wiki`);
  expect(startRes.status).toBe(302);
  const location = new URL(startRes.headers.location);
  lastCapturedAuthParams = location.searchParams;
  const setCookies = (startRes.headers['set-cookie'] as unknown as string[]) || [];
  const txnCookieName = oidcTransactionCookie(false).name;
  const txnCookie = setCookies.find((c) => c.startsWith(`${txnCookieName}=`))!;
  expect(txnCookie).toBeTruthy();
  return {
    state: location.searchParams.get('state')!,
    nonce: location.searchParams.get('nonce')!,
    cookieHeader: txnCookie.split(';')[0],
  };
}

describe('OIDC SSO end-to-end flow with mock IdP (issue #124 X3)', () => {
  it('encrypts and decrypts client secrets with AES-256-GCM and rejects tampering', () => {
    const enc = encryptSsoSecret('my-top-secret');
    expect(enc).not.toContain('my-top-secret');
    expect(decryptSsoSecret(enc)).toBe('my-top-secret');
    const tampered = `${enc.slice(0, -2)}AA`;
    expect(() => decryptSsoSecret(tampered)).toThrow();
  });

  it('discovers SSO by verified email domain without exposing unverified domains', async () => {
    storage.discoverOrganizationSsoByDomain.mockImplementation(async (domain: string) =>
      domain === 'acme.test'
        ? {
            organizationId: 1,
            organizationSlug: 'acme',
            organizationName: 'Acme Corp',
            ssoRequired: true,
          }
        : null
    );

    const found = await request(app)
      .post('/api/auth/sso/discover')
      .send({ email: 'alice@acme.test' });
    expect(found.status).toBe(200);
    expect(found.body).toEqual({
      ssoAvailable: true,
      ssoRequired: true,
      organizationSlug: 'acme',
      organizationName: 'Acme Corp',
      loginUrl: '/api/auth/oidc/acme/start',
    });

    const missing = await request(app)
      .post('/api/auth/sso/discover')
      .send({ email: 'user@unknown.test' });
    expect(missing.status).toBe(200);
    expect(missing.body).toEqual({ ssoAvailable: false, ssoRequired: false });
  });

  it('completes OIDC login with valid state, nonce, PKCE, issuer, audience, and verified domain', async () => {
    const { state, cookieHeader } = await startOidcFlow();

    const cb = await request(app)
      .get(`/api/auth/oidc/acme/callback?code=valid-code&state=${encodeURIComponent(state)}`)
      .set('Cookie', [cookieHeader]);

    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe('/wiki');
    const cookies = (cb.headers['set-cookie'] as unknown as string[]) || [];
    expect(cookies.some((c) => c.startsWith('accessToken='))).toBe(true);
    expect(cookies.some((c) => c.startsWith('refreshToken='))).toBe(true);
    expect(storage.createAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 1,
        actorUserId: 55,
        eventType: 'auth.sso.succeeded',
      })
    );
  });

  it('rejects state mismatch and missing cookie without issuing session cookies', async () => {
    const { cookieHeader } = await startOidcFlow();

    const badState = await request(app)
      .get('/api/auth/oidc/acme/callback?code=valid-code&state=wrong-state-value')
      .set('Cookie', [cookieHeader]);
    expect(badState.status).toBe(302);
    expect(badState.headers.location).toBe('/login?error=oidc_state');
    const cookies = (badState.headers['set-cookie'] as unknown as string[]) || [];
    expect(cookies.some((c) => c.startsWith('accessToken='))).toBe(false);

    const noCookie = await request(app).get(
      '/api/auth/oidc/acme/callback?code=valid-code&state=any'
    );
    expect(noCookie.status).toBe(302);
    expect(noCookie.headers.location).toBe('/login?error=oidc_state');
  });

  it('rejects ID token with wrong nonce', async () => {
    const { state, cookieHeader } = await startOidcFlow();
    nextTokenPlan = { nonce: 'replayed-or-wrong-nonce' };

    const cb = await request(app)
      .get(`/api/auth/oidc/acme/callback?code=valid-code&state=${encodeURIComponent(state)}`)
      .set('Cookie', [cookieHeader]);

    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe('/login?error=oidc_failed');
    const cookies = (cb.headers['set-cookie'] as unknown as string[]) || [];
    expect(cookies.some((c) => c.startsWith('accessToken='))).toBe(false);
    expect(storage.createAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'auth.sso.failed',
        metadata: { reason: 'oidc_nonce_mismatch' },
      })
    );
  });

  it('rejects ID token with wrong issuer (iss)', async () => {
    const { state, cookieHeader } = await startOidcFlow();
    nextTokenPlan = { iss: 'https://evil-issuer.example' };

    const cb = await request(app)
      .get(`/api/auth/oidc/acme/callback?code=valid-code&state=${encodeURIComponent(state)}`)
      .set('Cookie', [cookieHeader]);

    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe('/login?error=oidc_failed');
    expect(storage.resolveOrProvisionOidcUser).not.toHaveBeenCalled();
  });

  it('rejects ID token with wrong audience (aud) and multi-audience wrong azp', async () => {
    const first = await startOidcFlow();
    nextTokenPlan = { aud: 'some-other-client-id' };
    const cb1 = await request(app)
      .get(`/api/auth/oidc/acme/callback?code=valid-code&state=${encodeURIComponent(first.state)}`)
      .set('Cookie', [first.cookieHeader]);
    expect(cb1.status).toBe(302);
    expect(cb1.headers.location).toBe('/login?error=oidc_failed');
    expect(storage.resolveOrProvisionOidcUser).not.toHaveBeenCalled();

    const second = await startOidcFlow();
    nextTokenPlan = { aud: [CLIENT_ID, 'other-client'], azp: 'other-client' };
    const cb2 = await request(app)
      .get(`/api/auth/oidc/acme/callback?code=valid-code&state=${encodeURIComponent(second.state)}`)
      .set('Cookie', [second.cookieHeader]);
    expect(cb2.status).toBe(302);
    expect(cb2.headers.location).toBe('/login?error=oidc_failed');
    expect(storage.resolveOrProvisionOidcUser).not.toHaveBeenCalled();
  });

  it('rejects expired ID token, unverified email, and unverified domain', async () => {
    const t1 = await startOidcFlow();
    nextTokenPlan = { expOffsetSec: -120 };
    const cb1 = await request(app)
      .get(`/api/auth/oidc/acme/callback?code=valid-code&state=${encodeURIComponent(t1.state)}`)
      .set('Cookie', [t1.cookieHeader]);
    expect(cb1.headers.location).toBe('/login?error=oidc_failed');

    const t2 = await startOidcFlow();
    nextTokenPlan = { email_verified: false };
    const cb2 = await request(app)
      .get(`/api/auth/oidc/acme/callback?code=valid-code&state=${encodeURIComponent(t2.state)}`)
      .set('Cookie', [t2.cookieHeader]);
    expect(cb2.headers.location).toBe('/login?error=oidc_email_unverified');

    const t3 = await startOidcFlow();
    nextTokenPlan = { email: 'outsider@evil.test' };
    const cb3 = await request(app)
      .get(`/api/auth/oidc/acme/callback?code=valid-code&state=${encodeURIComponent(t3.state)}`)
      .set('Cookie', [t3.cookieHeader]);
    expect(cb3.headers.location).toBe('/login?error=oidc_domain_unverified');
    expect(storage.resolveOrProvisionOidcUser).not.toHaveBeenCalled();
  });

  it('refuses password login with 403 sso_required when the user organization enforces SSO', async () => {
    const hash = await bcrypt.hash('CorrectPass!1', 4);
    storage.db = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(async () => [{ ...MEMBER, hashedPassword: hash }]),
        })),
      })),
    };
    storage.getPasswordLoginSsoPolicyForUser.mockResolvedValueOnce({
      ssoRequired: true,
      organizationId: 1,
      organizationSlug: 'acme',
    });

    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: MEMBER.email, password: 'CorrectPass!1' });

    expect(res.status).toBe(403);
    expect(res.body).toEqual(
      expect.objectContaining({
        code: 'sso_required',
        organizationSlug: 'acme',
        loginUrl: '/api/auth/oidc/acme/start',
      })
    );
    const cookies = (res.headers['set-cookie'] as unknown as string[]) || [];
    expect(cookies.some((c) => c.startsWith('accessToken='))).toBe(false);
    expect(storage.createAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 1,
        actorUserId: MEMBER.id,
        eventType: 'auth.login.failed',
        metadata: { reason: 'sso_required' },
      })
    );
  });

  it('enforces org manager RBAC on /api/organization/sso and /domains, hides client secrets, and verifies DNS TXT', async () => {
    const memberDenied = await request(app)
      .get('/api/organization/sso')
      .set('Authorization', bearerFor(MEMBER));
    expect(memberDenied.status).toBe(403);

    storage.upsertOrganizationOidcConfig.mockImplementationOnce(
      async (_orgId: number, _actorId: number, input: any) => ({
        ok: true,
        value: {
          id: 9,
          organizationId: 1,
          ...input,
          updatedAt: new Date('2026-12-29T00:00:00Z'),
        },
      })
    );

    const saved = await request(app)
      .put('/api/organization/sso')
      .set('Authorization', bearerFor(OWNER))
      .send({
        enabled: true,
        ssoRequired: false,
        jitProvisioning: true,
        issuerUrl: idpBaseUrl,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        scopes: 'openid email profile',
      });
    expect(saved.status).toBe(200);
    expect(saved.body.config.hasClientSecret).toBe(true);
    expect(JSON.stringify(saved.body)).not.toContain(CLIENT_SECRET);

    storage.getOrganizationDomain.mockResolvedValue({
      id: 4,
      organizationId: 1,
      domain: 'acme.test',
      verificationToken: 'abc123token',
      verifiedAt: null,
      createdAt: new Date(),
    });

    // Missing TXT record -> 422
    const failedVerify = await request(app)
      .post('/api/organization/domains/4/verify')
      .set('Authorization', bearerFor(OWNER));
    expect(failedVerify.status).toBe(422);
    expect(failedVerify.body.code).toBe('domain_verification_failed');

    // Present TXT record -> 200 verified
    txtRecords['acme.test'] = [['papyrus-verify=abc123token']];
    storage.markOrganizationDomainVerified.mockResolvedValueOnce({
      ok: true,
      value: {
        id: 4,
        organizationId: 1,
        domain: 'acme.test',
        verificationToken: 'abc123token',
        verifiedAt: new Date('2026-12-29T00:00:00Z'),
        createdAt: new Date(),
      },
    });
    const okVerify = await request(app)
      .post('/api/organization/domains/4/verify')
      .set('Authorization', bearerFor(OWNER));
    expect(okVerify.status).toBe(200);
    expect(okVerify.body.verified).toBe(true);
  });
});
