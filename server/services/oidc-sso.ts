/**
 * OIDC Single Sign-On and Domain Verification service (issue #124 X3).
 *
 * Security properties:
 * - Client secrets are encrypted at rest with AES-256-GCM (HKDF-derived 256-bit key from
 *   SSO_ENCRYPTION_KEY or, if unset, domain-separated from JWT_SECRET). Ciphertext is versioned
 *   (`v1:<iv>:<tag>:<ciphertext>`) and fails closed on tampering or wrong key.
 * - OIDC login transactions (state, nonce, PKCE code_verifier, organizationId, slug, redirectTo)
 *   are sealed in an AES-256-GCM authenticated httpOnly SameSite=Lax cookie with a 10-minute TTL.
 * - ID tokens are verified with `jose` against the provider's JWKS using asymmetric algorithms
 *   only (never `none` or HMAC), strictly checking `iss`, `aud` (+ `azp` when multi-audience),
 *   `exp`, `nbf`, constant-time `nonce`, `email_verified === true`, and verified email domain.
 * - Fails closed on every discovery, network, signature, or claim validation error.
 */
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { config } from '../config.js';

export const OIDC_TXN_MAX_AGE_MS = 10 * 60 * 1000;
export const DOMAIN_TXT_PREFIX = 'papyrus-verify=';
const ALLOWED_ID_TOKEN_ALGS = [
  'RS256',
  'RS384',
  'RS512',
  'ES256',
  'ES384',
  'ES512',
  'PS256',
  'PS384',
  'PS512',
  'EdDSA',
];
const DISCOVERY_TIMEOUT_MS = 10_000;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type TxtResolver = (domain: string) => Promise<string[][]>;

export interface OidcDiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

export interface OidcTransaction {
  state: string;
  nonce: string;
  codeVerifier: string;
  organizationId: number;
  slug: string;
  redirectTo: string;
  issuedAt: number;
}

export interface VerifiedOidcIdentity {
  sub: string;
  email: string;
  name: string;
  domain: string;
}

export class OidcValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'OidcValidationError';
    this.code = code;
  }
}

function deriveAesKey(purpose: string): Buffer {
  const raw = (process.env.SSO_ENCRYPTION_KEY || config.jwtSecret || '').trim();
  if (!raw) {
    throw new Error('SSO encryption key material is not configured');
  }
  return Buffer.from(crypto.hkdfSync('sha256', raw, 'papyr-us-oidc-sso', purpose, 32));
}

function encryptAesGcm(plaintext: string, purpose: string): string {
  const key = deriveAesKey(purpose);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

function decryptAesGcm(encoded: string, purpose: string): string {
  const parts = encoded.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new OidcValidationError('oidc_crypto', 'Malformed encrypted payload');
  }
  const key = deriveAesKey(purpose);
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ciphertext = Buffer.from(parts[3], 'base64url');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new OidcValidationError('oidc_crypto', 'Invalid encrypted payload parameters');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/** Encrypt an OIDC client secret for storage at rest. */
export function encryptSsoSecret(secret: string): string {
  return encryptAesGcm(secret, 'oidc-client-secret-v1');
}

/** Decrypt an OIDC client secret stored in organization_oidc_configs. */
export function decryptSsoSecret(encoded: string): string {
  return decryptAesGcm(encoded, 'oidc-client-secret-v1');
}

export function oidcTransactionCookie(secure: boolean): { name: string; path: string } {
  return secure
    ? { name: '__Host-oidc_txn', path: '/' }
    : { name: 'oidc_txn', path: '/api/auth' };
}

export function oidcTransactionCookieOptions() {
  return {
    httpOnly: true,
    secure: config.isProduction,
    sameSite: 'lax' as const,
    path: oidcTransactionCookie(config.isProduction).path,
  };
}

/** Seal an OIDC transaction into an authenticated cookie string. */
export function sealOidcTransaction(txn: OidcTransaction): string {
  return encryptAesGcm(JSON.stringify(txn), 'oidc-txn-cookie-v1');
}

/** Open and validate an OIDC transaction cookie; returns null on tamper or expiry. */
export function openOidcTransaction(raw: unknown, nowMs: number = Date.now()): OidcTransaction | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(decryptAesGcm(raw, 'oidc-txn-cookie-v1')) as Partial<OidcTransaction>;
    if (
      typeof parsed.state !== 'string' ||
      typeof parsed.nonce !== 'string' ||
      typeof parsed.codeVerifier !== 'string' ||
      typeof parsed.organizationId !== 'number' ||
      typeof parsed.slug !== 'string' ||
      typeof parsed.redirectTo !== 'string' ||
      typeof parsed.issuedAt !== 'number'
    ) {
      return null;
    }
    if (nowMs - parsed.issuedAt > OIDC_TXN_MAX_AGE_MS || parsed.issuedAt > nowMs + 60_000) {
      return null;
    }
    return parsed as OidcTransaction;
  } catch {
    return null;
  }
}

export function timingSafeStringEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/** Generate PKCE verifier/challenge (S256), state, and nonce. */
export function createOidcParameters(): {
  state: string;
  nonce: string;
  codeVerifier: string;
  codeChallenge: string;
} {
  const state = crypto.randomBytes(32).toString('base64url');
  const nonce = crypto.randomBytes(32).toString('base64url');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { state, nonce, codeVerifier, codeChallenge };
}

/** Generate a 128-bit domain DNS TXT verification token. */
export function generateDomainVerificationToken(): string {
  return crypto.randomBytes(16).toString('hex');
}

/** Normalize and validate an email domain (lowercase ASCII hostname with >=2 labels). */
export function normalizeDomain(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const domain = raw.trim().toLowerCase().replace(/\.$/, '');
  if (domain.length < 3 || domain.length > 253) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(domain) || domain.includes(':')) return null;
  const labels = domain.split('.');
  if (labels.length < 2) return null;
  const tld = labels[labels.length - 1];
  if (tld.length < 2 || /^\d+$/.test(tld)) return null;
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return null;
  }
  return domain;
}

/** Extract normalized domain from an email address, or null if malformed. */
export function extractEmailDomain(email: string): string | null {
  if (typeof email !== 'string') return null;
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at !== trimmed.indexOf('@')) return null;
  return normalizeDomain(trimmed.slice(at + 1));
}

/** Check whether a domain's DNS TXT records contain `papyrus-verify=<token>`. */
export async function verifyDomainTxtRecord(
  domain: string,
  verificationToken: string,
  resolver: TxtResolver = (d) => dns.resolveTxt(d)
): Promise<boolean> {
  const expected = `${DOMAIN_TXT_PREFIX}${verificationToken}`;
  try {
    const records = await resolver(domain);
    return records.some((chunks) => chunks.join('').trim() === expected);
  } catch {
    return false;
  }
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

/**
 * Validate an OIDC issuer URL. Requires HTTPS in production; allows loopback HTTP only in
 * non-production environments (for local/CI mock OIDC providers).
 */
export function validateIssuerUrl(raw: string, allowLoopbackHttp: boolean = !config.isProduction): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.protocol === 'https:') return trimmed;
  if (parsed.protocol === 'http:' && allowLoopbackHttp && isLoopbackHost(parsed.hostname)) {
    return trimmed;
  }
  return null;
}

/** Validate an endpoint URL from discovery (HTTPS, or loopback HTTP when allowed). */
function validateEndpointUrl(raw: unknown, allowLoopbackHttp: boolean): string | null {
  if (typeof raw !== 'string') return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol === 'https:') return parsed.toString();
  if (parsed.protocol === 'http:' && allowLoopbackHttp && isLoopbackHost(parsed.hostname)) {
    return parsed.toString();
  }
  return null;
}

/** Fetch and strictly validate `${issuerUrl}/.well-known/openid-configuration`. */
export async function fetchOidcDiscovery(
  issuerUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<OidcDiscoveryDocument> {
  const allowLoopbackHttp = !config.isProduction;
  const normalizedIssuer = validateIssuerUrl(issuerUrl, allowLoopbackHttp);
  if (!normalizedIssuer) {
    throw new OidcValidationError('oidc_invalid_issuer', 'Invalid OIDC issuer URL');
  }

  const discoveryUrl = `${normalizedIssuer}/.well-known/openid-configuration`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    const res = await fetchImpl(discoveryUrl, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new OidcValidationError('oidc_discovery_failed', `Discovery returned ${res.status}`);
    }
    const doc = (await res.json()) as Record<string, unknown>;
    const docIssuer = typeof doc.issuer === 'string' ? doc.issuer.replace(/\/+$/, '') : '';
    if (docIssuer !== normalizedIssuer) {
      throw new OidcValidationError(
        'oidc_issuer_mismatch',
        'Discovery issuer does not match configured issuer URL'
      );
    }
    const authorizationEndpoint = validateEndpointUrl(
      doc.authorization_endpoint,
      allowLoopbackHttp
    );
    const tokenEndpoint = validateEndpointUrl(doc.token_endpoint, allowLoopbackHttp);
    const jwksUri = validateEndpointUrl(doc.jwks_uri, allowLoopbackHttp);
    if (!authorizationEndpoint || !tokenEndpoint || !jwksUri) {
      throw new OidcValidationError(
        'oidc_discovery_invalid',
        'Discovery document missing valid OIDC endpoints'
      );
    }
    return {
      issuer: doc.issuer as string,
      authorization_endpoint: authorizationEndpoint,
      token_endpoint: tokenEndpoint,
      jwks_uri: jwksUri,
    };
  } catch (error) {
    if (error instanceof OidcValidationError) throw error;
    throw new OidcValidationError('oidc_discovery_failed', 'Failed to fetch OIDC discovery');
  } finally {
    clearTimeout(timeout);
  }
}

/** Exchange an authorization code + PKCE verifier at the provider's token endpoint. */
export async function exchangeAuthorizationCode(
  params: {
    tokenEndpoint: string;
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
  },
  fetchImpl: typeof fetch = fetch
): Promise<{ idToken: string }> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    client_id: params.clientId,
    client_secret: params.clientSecret,
    code_verifier: params.codeVerifier,
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    const res = await fetchImpl(params.tokenEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new OidcValidationError('oidc_token_exchange_failed', `Token endpoint returned ${res.status}`);
    }
    const json = (await res.json()) as Record<string, unknown>;
    if (typeof json.id_token !== 'string' || json.id_token.length === 0) {
      throw new OidcValidationError('oidc_missing_id_token', 'Token response missing id_token');
    }
    return { idToken: json.id_token };
  } catch (error) {
    if (error instanceof OidcValidationError) throw error;
    throw new OidcValidationError('oidc_token_exchange_failed', 'OIDC token exchange failed');
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Strictly verify an OIDC ID token using `jose` against the provider's JWKS.
 * Enforces asymmetric algorithms only, `iss`, `aud` (+ `azp` for multi-audience tokens),
 * `exp`, `nbf`, constant-time `nonce`, `email_verified === true`, and verified domain membership.
 */
export async function verifyOidcIdToken(params: {
  idToken: string;
  jwksUri: string;
  expectedIssuer: string;
  expectedAudience: string;
  expectedNonce: string;
  verifiedDomains: string[];
}): Promise<VerifiedOidcIdentity> {
  const jwks = createRemoteJWKSet(new URL(params.jwksUri));
  let payload: Record<string, unknown>;
  try {
    const verified = await jwtVerify(params.idToken, jwks, {
      issuer: params.expectedIssuer,
      audience: params.expectedAudience,
      algorithms: ALLOWED_ID_TOKEN_ALGS,
      clockTolerance: 30,
    });
    payload = verified.payload as Record<string, unknown>;
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'ID token verification failed';
    if (/iss/i.test(msg)) throw new OidcValidationError('oidc_invalid_issuer', msg);
    if (/aud/i.test(msg)) throw new OidcValidationError('oidc_invalid_audience', msg);
    if (/exp/i.test(msg)) throw new OidcValidationError('oidc_token_expired', msg);
    throw new OidcValidationError('oidc_invalid_token', msg);
  }

  // OIDC Core 3.1.3.7: if `aud` contains multiple values, `azp` must be present and equal clientId.
  if (Array.isArray(payload.aud) && payload.aud.length > 1) {
    if (payload.azp !== params.expectedAudience) {
      throw new OidcValidationError(
        'oidc_invalid_audience',
        'Multi-audience ID token azp does not match client_id'
      );
    }
  }

  if (!timingSafeStringEqual(payload.nonce, params.expectedNonce)) {
    throw new OidcValidationError('oidc_nonce_mismatch', 'ID token nonce mismatch');
  }

  const sub = typeof payload.sub === 'string' && payload.sub.trim().length > 0 ? payload.sub.trim() : null;
  if (!sub) {
    throw new OidcValidationError('oidc_invalid_token', 'ID token missing sub claim');
  }

  const email =
    typeof payload.email === 'string' && payload.email.trim().length > 0
      ? payload.email.trim().toLowerCase()
      : null;
  if (!email) {
    throw new OidcValidationError('oidc_email_missing', 'ID token missing email claim');
  }

  if (payload.email_verified !== true) {
    throw new OidcValidationError('oidc_email_unverified', 'ID token email is not verified');
  }

  const domain = extractEmailDomain(email);
  if (!domain || !params.verifiedDomains.includes(domain)) {
    throw new OidcValidationError(
      'oidc_domain_unverified',
      'Email domain is not verified for this organization'
    );
  }

  const name =
    typeof payload.name === 'string' && payload.name.trim().length > 0
      ? payload.name.trim().slice(0, 255)
      : email.split('@')[0];

  return { sub, email, name, domain };
}

/** Ensure a post-login redirect path is strictly a safe relative in-app path. */
export function sanitizeRedirectPath(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  return raw;
}
