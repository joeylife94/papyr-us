/**
 * Organization OIDC SSO and Verified Domain routes (issue #124 X3).
 *
 * Registered in server/index.ts before the legacy route bundle:
 * - Organization admin routes (/api/organization/sso, /api/organization/domains*) require
 *   authMiddleware + requireOrganizationRole(['owner', 'admin']) and scope strictly to
 *   req.organization.id. Client secrets are encrypted at rest and never returned by any GET/PUT.
 * - Public OIDC login routes (/api/auth/sso/discover, /api/auth/oidc/:slug/start,
 *   /api/auth/oidc/:slug/callback) enforce state, nonce, PKCE, issuer, audience, exp,
 *   email_verified, and verified email domain before issuing session cookies.
 */
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { config } from './config.js';
import { authMiddleware, buildRateLimiter } from './middleware.js';
import { requireOrganizationRole, type OrganizationRequest } from './organization-guards.js';
import { setSessionCookies } from './session-cookies.js';
import { OrganizationBusyError, type DBStorage } from './storage.js';
import { recordAuditEvent, requestAuditContext } from './services/audit-events.js';
import {
  DOMAIN_TXT_PREFIX,
  OidcValidationError,
  createOidcParameters,
  decryptSsoSecret,
  encryptSsoSecret,
  exchangeAuthorizationCode,
  extractEmailDomain,
  fetchOidcDiscovery,
  generateDomainVerificationToken,
  normalizeDomain,
  oidcTransactionCookie,
  oidcTransactionCookieOptions,
  openOidcTransaction,
  sanitizeRedirectPath,
  sealOidcTransaction,
  timingSafeStringEqual,
  validateIssuerUrl,
  verifyDomainTxtRecord,
  verifyOidcIdToken,
  type TxtResolver,
} from './services/oidc-sso.js';
import logger from './services/logger.js';

const MANAGERS = ['owner', 'admin'] as const;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

const upsertOidcSchema = z
  .object({
    enabled: z.boolean(),
    ssoRequired: z.boolean().default(false),
    jitProvisioning: z.boolean().default(true),
    issuerUrl: z.string().trim().min(1).max(512),
    clientId: z.string().trim().min(1).max(256),
    clientSecret: z.string().min(1).max(1024).optional(),
    scopes: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .default('openid email profile')
      .refine((s) => s.split(/\s+/).includes('openid'), 'scopes must include openid'),
  })
  .strict();

const addDomainSchema = z
  .object({
    domain: z.string().trim().min(3).max(253),
  })
  .strict();

const discoverSchema = z
  .object({
    email: z.string().trim().min(3).max(255),
  })
  .strict();

export interface OidcRouteDeps {
  txtResolver?: TxtResolver;
  fetchImpl?: typeof fetch;
}

function parsePositiveId(raw: string): number | null {
  if (!/^[0-9]+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function callbackBaseUrl(req: Request): string {
  const configured = (process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return `${req.protocol}://${req.get('host')}`;
}

function sanitizeOidcConfigResponse(row: {
  enabled: boolean;
  ssoRequired: boolean;
  jitProvisioning: boolean;
  issuerUrl: string;
  clientId: string;
  scopes: string;
  updatedAt: Date;
}) {
  return {
    enabled: row.enabled,
    ssoRequired: row.ssoRequired,
    jitProvisioning: row.jitProvisioning,
    issuerUrl: row.issuerUrl,
    clientId: row.clientId,
    hasClientSecret: true,
    scopes: row.scopes,
    updatedAt: row.updatedAt,
  };
}

function serializeDomain(row: {
  id: number;
  domain: string;
  verificationToken: string;
  verifiedAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: row.id,
    domain: row.domain,
    txtRecord: `${DOMAIN_TXT_PREFIX}${row.verificationToken}`,
    verified: row.verifiedAt !== null,
    verifiedAt: row.verifiedAt,
    createdAt: row.createdAt,
  };
}

function handleFailure(res: Response, message: string, error: unknown) {
  if (error instanceof OrganizationBusyError) {
    return res.status(503).json({ message: 'Organization is busy, try again' });
  }
  logger.error(message, { error: error instanceof Error ? error.message : String(error) });
  return res.status(500).json({ message });
}

export function registerOidcRoutes(app: Express, storage: DBStorage, deps: OidcRouteDeps = {}) {
  const rlAdmin = buildRateLimiter({ windowMs: 60_000, max: 30 });
  const rlAuth = buildRateLimiter({ windowMs: 60_000, max: 30 });

  // ==================== Organization Admin: SSO & Verified Domains ====================

  app.get(
    '/api/organization/sso',
    authMiddleware,
    requireOrganizationRole([...MANAGERS]),
    rlAdmin,
    async (req: OrganizationRequest, res: Response) => {
      res.set('Cache-Control', 'no-store');
      try {
        const organizationId = req.organization!.id;
        const [oidc, domains] = await Promise.all([
          storage.getOrganizationOidcConfig(organizationId),
          storage.listOrganizationDomains(organizationId),
        ]);
        return res.json({
          config: oidc ? sanitizeOidcConfigResponse(oidc) : null,
          domains: domains.map(serializeDomain),
        });
      } catch (error) {
        return handleFailure(res, 'Failed to load SSO settings', error);
      }
    }
  );

  app.put(
    '/api/organization/sso',
    authMiddleware,
    requireOrganizationRole([...MANAGERS]),
    rlAdmin,
    async (req: OrganizationRequest, res: Response) => {
      res.set('Cache-Control', 'no-store');
      const parsed = upsertOidcSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: 'Invalid OIDC SSO configuration' });
      }
      const normalizedIssuer = validateIssuerUrl(parsed.data.issuerUrl, !config.isProduction);
      if (!normalizedIssuer) {
        return res.status(400).json({
          code: 'invalid_issuer_url',
          message: 'Issuer URL must be a valid HTTPS URL',
        });
      }
      try {
        const clientSecretEncrypted = parsed.data.clientSecret
          ? encryptSsoSecret(parsed.data.clientSecret)
          : undefined;
        const result = await storage.upsertOrganizationOidcConfig(
          req.organization!.id,
          Number(req.user!.id),
          {
            enabled: parsed.data.enabled,
            ssoRequired: parsed.data.ssoRequired,
            jitProvisioning: parsed.data.jitProvisioning,
            issuerUrl: normalizedIssuer,
            clientId: parsed.data.clientId,
            clientSecretEncrypted,
            scopes: parsed.data.scopes,
          }
        );
        if (!result.ok) return res.status(result.status).json(result.body);

        await recordAuditEvent(storage, {
          organizationId: req.organization!.id,
          actorUserId: Number(req.user!.id),
          actorEmail: req.user?.email ?? null,
          eventType: 'organization.sso.updated',
          targetType: 'sso_config',
          targetId: result.value.id,
          ...requestAuditContext(req),
          metadata: {
            enabled: result.value.enabled,
            ssoRequired: result.value.ssoRequired,
            jitProvisioning: result.value.jitProvisioning,
            issuerUrl: result.value.issuerUrl,
          },
        });

        return res.json({ config: sanitizeOidcConfigResponse(result.value) });
      } catch (error) {
        return handleFailure(res, 'Failed to save SSO settings', error);
      }
    }
  );

  app.delete(
    '/api/organization/sso',
    authMiddleware,
    requireOrganizationRole([...MANAGERS]),
    rlAdmin,
    async (req: OrganizationRequest, res: Response) => {
      res.set('Cache-Control', 'no-store');
      try {
        const result = await storage.deleteOrganizationOidcConfig(
          req.organization!.id,
          Number(req.user!.id)
        );
        if (!result.ok) return res.status(result.status).json(result.body);

        await recordAuditEvent(storage, {
          organizationId: req.organization!.id,
          actorUserId: Number(req.user!.id),
          actorEmail: req.user?.email ?? null,
          eventType: 'organization.sso.updated',
          targetType: 'sso_config',
          targetId: req.organization!.id,
          ...requestAuditContext(req),
          metadata: { deleted: result.value.deleted },
        });
        return res.json(result.value);
      } catch (error) {
        return handleFailure(res, 'Failed to delete SSO settings', error);
      }
    }
  );

  app.post(
    '/api/organization/domains',
    authMiddleware,
    requireOrganizationRole([...MANAGERS]),
    rlAdmin,
    async (req: OrganizationRequest, res: Response) => {
      res.set('Cache-Control', 'no-store');
      const parsed = addDomainSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: 'Invalid domain name' });
      }
      const domain = normalizeDomain(parsed.data.domain);
      if (!domain) {
        return res.status(400).json({ message: 'Invalid domain name' });
      }
      try {
        const result = await storage.addOrganizationDomain(
          req.organization!.id,
          Number(req.user!.id),
          domain,
          generateDomainVerificationToken()
        );
        if (!result.ok) return res.status(result.status).json(result.body);

        await recordAuditEvent(storage, {
          organizationId: req.organization!.id,
          actorUserId: Number(req.user!.id),
          actorEmail: req.user?.email ?? null,
          eventType: 'organization.domain.added',
          targetType: 'domain',
          targetId: result.value.id,
          ...requestAuditContext(req),
          metadata: { domain: result.value.domain },
        });

        return res.status(201).json(serializeDomain(result.value));
      } catch (error) {
        return handleFailure(res, 'Failed to add organization domain', error);
      }
    }
  );

  app.post(
    '/api/organization/domains/:id/verify',
    authMiddleware,
    requireOrganizationRole([...MANAGERS]),
    rlAdmin,
    async (req: OrganizationRequest, res: Response) => {
      res.set('Cache-Control', 'no-store');
      const domainId = parsePositiveId(req.params.id);
      if (domainId === null) return res.status(404).json({ message: 'Domain not found' });

      try {
        const domainRow = await storage.getOrganizationDomain(req.organization!.id, domainId);
        if (!domainRow) return res.status(404).json({ message: 'Domain not found' });

        if (domainRow.verifiedAt !== null) {
          return res.json(serializeDomain(domainRow));
        }

        const matched = await verifyDomainTxtRecord(
          domainRow.domain,
          domainRow.verificationToken,
          deps.txtResolver
        );
        if (!matched) {
          return res.status(422).json({
            code: 'domain_verification_failed',
            message: `DNS TXT record "${DOMAIN_TXT_PREFIX}${domainRow.verificationToken}" was not found for ${domainRow.domain}`,
          });
        }

        const result = await storage.markOrganizationDomainVerified(
          req.organization!.id,
          Number(req.user!.id),
          domainId
        );
        if (!result.ok) return res.status(result.status).json(result.body);

        await recordAuditEvent(storage, {
          organizationId: req.organization!.id,
          actorUserId: Number(req.user!.id),
          actorEmail: req.user?.email ?? null,
          eventType: 'organization.domain.verified',
          targetType: 'domain',
          targetId: result.value.id,
          ...requestAuditContext(req),
          metadata: { domain: result.value.domain },
        });

        return res.json(serializeDomain(result.value));
      } catch (error) {
        return handleFailure(res, 'Failed to verify organization domain', error);
      }
    }
  );

  app.delete(
    '/api/organization/domains/:id',
    authMiddleware,
    requireOrganizationRole([...MANAGERS]),
    rlAdmin,
    async (req: OrganizationRequest, res: Response) => {
      res.set('Cache-Control', 'no-store');
      const domainId = parsePositiveId(req.params.id);
      if (domainId === null) return res.status(404).json({ message: 'Domain not found' });

      try {
        const result = await storage.deleteOrganizationDomain(
          req.organization!.id,
          Number(req.user!.id),
          domainId
        );
        if (!result.ok) return res.status(result.status).json(result.body);

        await recordAuditEvent(storage, {
          organizationId: req.organization!.id,
          actorUserId: Number(req.user!.id),
          actorEmail: req.user?.email ?? null,
          eventType: 'organization.domain.removed',
          targetType: 'domain',
          targetId: result.value.id,
          ...requestAuditContext(req),
          metadata: { domain: result.value.domain },
        });

        return res.json({ deleted: true, ...result.value });
      } catch (error) {
        return handleFailure(res, 'Failed to delete organization domain', error);
      }
    }
  );

  // ==================== Public OIDC Login & Email Domain Routing ====================

  app.post('/api/auth/sso/discover', rlAuth, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const parsed = discoverSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: 'Valid email address is required' });
    }
    const domain = extractEmailDomain(parsed.data.email);
    if (!domain) {
      return res.json({ ssoAvailable: false, ssoRequired: false });
    }
    try {
      const match = await storage.discoverOrganizationSsoByDomain(domain);
      if (!match) {
        return res.json({ ssoAvailable: false, ssoRequired: false });
      }
      return res.json({
        ssoAvailable: true,
        ssoRequired: match.ssoRequired,
        organizationSlug: match.organizationSlug,
        organizationName: match.organizationName,
        loginUrl: `/api/auth/oidc/${encodeURIComponent(match.organizationSlug)}/start`,
      });
    } catch (error) {
      return handleFailure(res, 'SSO discovery failed', error);
    }
  });

  app.get('/api/auth/oidc/:slug/start', rlAuth, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const slug = (req.params.slug || '').trim().toLowerCase();
    if (!SLUG_RE.test(slug)) {
      return res.redirect('/login?error=oidc_unavailable');
    }
    const redirectTo = sanitizeRedirectPath(req.query.redirect);

    try {
      const target = await storage.getOrganizationOidcBySlug(slug);
      if (!target || target.verifiedDomains.length === 0) {
        return res.redirect('/login?error=oidc_unavailable');
      }

      const discovery = await fetchOidcDiscovery(target.config.issuerUrl, deps.fetchImpl);
      const { state, nonce, codeVerifier, codeChallenge } = createOidcParameters();
      const sealed = sealOidcTransaction({
        state,
        nonce,
        codeVerifier,
        organizationId: target.organization.id,
        slug: target.organization.slug,
        redirectTo,
        issuedAt: Date.now(),
      });

      const cookieInfo = oidcTransactionCookie(config.isProduction);
      res.cookie(cookieInfo.name, sealed, {
        ...oidcTransactionCookieOptions(),
        maxAge: 10 * 60 * 1000,
      });

      const redirectUri = `${callbackBaseUrl(req)}/api/auth/oidc/${encodeURIComponent(target.organization.slug)}/callback`;
      const authUrl = new URL(discovery.authorization_endpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', target.config.clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('scope', target.config.scopes);
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('nonce', nonce);
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      if (typeof req.query.login_hint === 'string' && req.query.login_hint.trim().length > 0) {
        authUrl.searchParams.set('login_hint', req.query.login_hint.trim().slice(0, 255));
      }

      return res.redirect(authUrl.toString());
    } catch (error) {
      logger.error('OIDC login start failed', {
        slug,
        code: error instanceof OidcValidationError ? error.code : 'unknown',
      });
      return res.redirect('/login?error=oidc_failed');
    }
  });

  app.get('/api/auth/oidc/:slug/callback', rlAuth, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const cookieInfo = oidcTransactionCookie(config.isProduction);
    const rawCookie = (req as any).cookies?.[cookieInfo.name];
    // Always clear the one-time transaction cookie immediately (prevents replay).
    res.clearCookie(cookieInfo.name, oidcTransactionCookieOptions());

    const slug = (req.params.slug || '').trim().toLowerCase();
    const txn = openOidcTransaction(rawCookie);
    const providedState = typeof req.query.state === 'string' ? req.query.state : '';
    const providedCode = typeof req.query.code === 'string' ? req.query.code : '';
    const providerError = typeof req.query.error === 'string' ? req.query.error : '';

    if (!txn || txn.slug !== slug || !timingSafeStringEqual(txn.state, providedState)) {
      if (txn) {
        await recordAuditEvent(storage, {
          organizationId: txn.organizationId,
          eventType: 'auth.sso.failed',
          targetType: 'session',
          ...requestAuditContext(req),
          metadata: { reason: 'oidc_state' },
        });
      }
      return res.redirect('/login?error=oidc_state');
    }

    if (providerError || !providedCode) {
      await recordAuditEvent(storage, {
        organizationId: txn.organizationId,
        eventType: 'auth.sso.failed',
        targetType: 'session',
        ...requestAuditContext(req),
        metadata: { reason: providerError || 'missing_code' },
      });
      return res.redirect('/login?error=oidc_failed');
    }

    try {
      const target = await storage.getOrganizationOidcBySlug(slug);
      if (
        !target ||
        target.organization.id !== txn.organizationId ||
        target.verifiedDomains.length === 0
      ) {
        return res.redirect('/login?error=oidc_unavailable');
      }

      const discovery = await fetchOidcDiscovery(target.config.issuerUrl, deps.fetchImpl);
      const clientSecret = decryptSsoSecret(target.config.clientSecretEncrypted);
      const redirectUri = `${callbackBaseUrl(req)}/api/auth/oidc/${encodeURIComponent(target.organization.slug)}/callback`;

      const { idToken } = await exchangeAuthorizationCode(
        {
          tokenEndpoint: discovery.token_endpoint,
          clientId: target.config.clientId,
          clientSecret,
          code: providedCode,
          redirectUri,
          codeVerifier: txn.codeVerifier,
        },
        deps.fetchImpl
      );

      const identity = await verifyOidcIdToken({
        idToken,
        jwksUri: discovery.jwks_uri,
        expectedIssuer: discovery.issuer,
        expectedAudience: target.config.clientId,
        expectedNonce: txn.nonce,
        verifiedDomains: target.verifiedDomains,
      });

      const resolved = await storage.resolveOrProvisionOidcUser({
        organizationId: target.organization.id,
        jitProvisioning: target.config.jitProvisioning,
        sub: identity.sub,
        email: identity.email,
        name: identity.name,
      });

      if (resolved.kind === 'account_inactive') {
        await recordAuditEvent(storage, {
          organizationId: target.organization.id,
          actorEmail: identity.email,
          eventType: 'auth.sso.failed',
          targetType: 'session',
          ...requestAuditContext(req),
          metadata: { reason: 'account_deactivated' },
        });
        return res.redirect('/login?error=account_deactivated');
      }

      if (resolved.kind === 'other_organization') {
        await recordAuditEvent(storage, {
          organizationId: target.organization.id,
          actorEmail: identity.email,
          eventType: 'auth.sso.failed',
          targetType: 'session',
          ...requestAuditContext(req),
          metadata: { reason: 'oidc_other_org' },
        });
        return res.redirect('/login?error=oidc_other_org');
      }

      if (resolved.kind === 'jit_disabled') {
        await recordAuditEvent(storage, {
          organizationId: target.organization.id,
          actorEmail: identity.email,
          eventType: 'auth.sso.failed',
          targetType: 'session',
          ...requestAuditContext(req),
          metadata: { reason: 'oidc_jit_disabled' },
        });
        return res.redirect('/login?error=oidc_jit_disabled');
      }

      setSessionCookies(res, resolved.user);
      await recordAuditEvent(storage, {
        organizationId: target.organization.id,
        actorUserId: resolved.user.id,
        actorEmail: resolved.user.email,
        eventType: 'auth.sso.succeeded',
        targetType: 'session',
        targetId: resolved.user.id,
        ...requestAuditContext(req),
        metadata: { provisioned: resolved.provisioned, domain: identity.domain },
      });

      return res.redirect(txn.redirectTo);
    } catch (error) {
      const code = error instanceof OidcValidationError ? error.code : 'oidc_failed';
      await recordAuditEvent(storage, {
        organizationId: txn.organizationId,
        eventType: 'auth.sso.failed',
        targetType: 'session',
        ...requestAuditContext(req),
        metadata: { reason: code },
      });
      logger.warn('OIDC callback rejected', { slug, code });
      const redirectError =
        code === 'oidc_domain_unverified' || code === 'oidc_email_unverified'
          ? code
          : 'oidc_failed';
      return res.redirect(`/login?error=${encodeURIComponent(redirectError)}`);
    }
  });
}
