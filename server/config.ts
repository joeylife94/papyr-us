/**
 * Returns true when the process is running inside a known deployed or CI environment.
 * Checked against well-known platform and CI environment variables.
 * Any non-empty value for these signals "deployed / shared context".
 */
export function isDeployedEnvironment(): boolean {
  return !!(
    process.env.RENDER ||
    process.env.RAILWAY_ENVIRONMENT ||
    process.env.VERCEL ||
    process.env.FLY_APP_NAME ||
    process.env.HEROKU_APP_NAME ||
    process.env.K_SERVICE || // Google Cloud Run
    process.env.KUBERNETES_SERVICE_HOST || // Kubernetes
    process.env.CI // Generic CI (GitHub Actions, GitLab CI, CircleCI, etc.)
  );
}

/**
 * Values this repository has published as JWT_SECRET examples, templates or fallbacks. A
 * deployment that kept one of them signs tokens with a secret anyone can read, so anyone could
 * mint a session for any account.
 */
const PUBLISHED_JWT_SECRETS = new Set([
  'your-default-secret',
  'your-jwt-secret-change-in-production',
  'your-secret-key-here-change-in-production',
  'dev-only-secret-do-not-use-in-production',
  '__JWT_SECRET__',
]);

/** HS256 wants a key of at least 256 bits (RFC 7518 §3.2); 32 characters is the floor here. */
export const MIN_PRODUCTION_JWT_SECRET_LENGTH = 32;

/** Why a JWT_SECRET must not be used in production, or null when it may. */
export function productionJwtSecretProblem(secret: string | undefined): string | null {
  const value = (secret ?? '').trim();
  const hint = 'Generate one with: openssl rand -hex 32';
  if (value === '') return `JWT_SECRET must be set in production. ${hint}`;
  if (PUBLISHED_JWT_SECRETS.has(value)) {
    return `JWT_SECRET is an example value published in this repository. ${hint}`;
  }
  if (value.length < MIN_PRODUCTION_JWT_SECRET_LENGTH) {
    return `JWT_SECRET must be at least ${MIN_PRODUCTION_JWT_SECRET_LENGTH} characters in production. ${hint}`;
  }
  return null;
}

/**
 * Who may create a new account (issue #124 X1d). `open` is how every deployment behaved before
 * this setting existed and is what an unset SIGNUP_MODE means; the deployment templates this
 * repository ships set `invite_only`.
 */
export const SIGNUP_MODES = ['open', 'invite_only', 'closed'] as const;
export type SignupMode = (typeof SIGNUP_MODES)[number];

/** Reads SIGNUP_MODE: unset or blank is `open` (`explicit` false); an unknown value is invalid. */
export function parseSignupMode(
  raw: string | undefined
): { ok: true; mode: SignupMode; explicit: boolean } | { ok: false } {
  const value = (raw ?? '').trim();
  if (value === '') return { ok: true, mode: 'open', explicit: false };
  return (SIGNUP_MODES as readonly string[]).includes(value)
    ? { ok: true, mode: value as SignupMode, explicit: true }
    : { ok: false };
}

/**
 * TRUST_PROXY: how many proxies (a number), which proxies (names or addresses Express
 * understands, comma separated) or whether all of them (true) to trust for the client address.
 * Unset leaves Express's default, which is what every deployment ran with before the setting
 * existed. Behind a reverse proxy without it, every client shares the proxy's address and the
 * per-address rate limits count them together.
 */
export function parseTrustProxy(
  raw: string | undefined
): { ok: true; value: boolean | number | string | undefined } | { ok: false } {
  const value = (raw ?? '').trim();
  if (value === '') return { ok: true, value: undefined };
  if (value === 'true') return { ok: true, value: true };
  if (value === 'false') return { ok: true, value: false };
  if (/^\d{1,3}$/.test(value)) return { ok: true, value: Number(value) };
  return /^[A-Za-z0-9.:/_, -]+$/.test(value) ? { ok: true, value } : { ok: false };
}

// Security validation for production environment
function validateProductionConfig() {
  const isProduction = process.env.NODE_ENV === 'production';
  const errors: string[] = [];

  if (isProduction) {
    const jwtSecretProblem = productionJwtSecretProblem(process.env.JWT_SECRET);
    if (jwtSecretProblem) {
      errors.push(jwtSecretProblem);
    }
    if (!process.env.DATABASE_URL) {
      errors.push('DATABASE_URL must be set in production');
    }
    // LOCAL_DEV_UNSAFE_CORS must never reach production
    if (process.env.LOCAL_DEV_UNSAFE_CORS === 'true') {
      errors.push(
        'LOCAL_DEV_UNSAFE_CORS=true is forbidden in production. ' +
          'Remove it from your production environment immediately.'
      );
    }
    // COLLAB_REQUIRE_AUTH must never be disabled in production
    if (process.env.COLLAB_REQUIRE_AUTH === '0') {
      errors.push(
        'COLLAB_REQUIRE_AUTH=0 is forbidden in production. ' +
          'Remove it from your production environment immediately.'
      );
    }
  } else if (isDeployedEnvironment()) {
    // Deployed non-production (staging, preview, CI): reject unsafe local-dev escapes
    if (process.env.LOCAL_DEV_UNSAFE_CORS === 'true') {
      errors.push(
        'LOCAL_DEV_UNSAFE_CORS=true is not allowed in deployed environments. ' +
          'This flag is exclusively for local developer machines. ' +
          'Remove LOCAL_DEV_UNSAFE_CORS from your staging/preview/CI environment.'
      );
    }
    if (process.env.COLLAB_REQUIRE_AUTH === '0') {
      errors.push(
        'COLLAB_REQUIRE_AUTH=0 is not allowed in deployed environments. ' +
          'Collaboration auth bypass is exclusively for local developer machines. ' +
          'Remove COLLAB_REQUIRE_AUTH=0 from your staging/preview/CI environment.'
      );
    }
  }

  // An unknown SIGNUP_MODE stops the process: guessing a looser mode than the operator meant
  // would let people in.
  if (!parseSignupMode(process.env.SIGNUP_MODE).ok) {
    errors.push(`SIGNUP_MODE must be one of: ${SIGNUP_MODES.join(', ')}`);
  }

  if (!parseTrustProxy(process.env.TRUST_PROXY).ok) {
    errors.push('TRUST_PROXY must be true, false, a number of proxies, or a list of addresses');
  }

  // The shared admin password was removed (issue #124 X0). Say so instead of silently ignoring it.
  if (process.env.ADMIN_PASSWORD || process.env.ALLOW_ADMIN_PASSWORD) {
    console.warn(
      'ADMIN_PASSWORD and ALLOW_ADMIN_PASSWORD are no longer used. ' +
        'Admins sign in with their own account listed in ADMIN_EMAILS.'
    );
  }

  if (errors.length > 0) {
    console.error('\n\ud83d\udea8 CRITICAL CONFIGURATION ERRORS:');
    errors.forEach((err) => console.error(`   \u274c ${err}`));
    console.error('\nServer cannot start with insecure configuration.\n');
    process.exit(1);
  }
}

// Run validation on module load
validateProductionConfig();

export const config = {
  // Server configuration
  port: parseInt(process.env.PORT || '5001'),
  nodeEnv: process.env.NODE_ENV || 'development',

  // Database configuration
  databaseUrl: process.env.DATABASE_URL,

  // JWT Secret - REQUIRED in production, fallback only for development
  get jwtSecret(): string {
    const secret = process.env.JWT_SECRET;
    if (!secret && this.isProduction) {
      throw new Error('JWT_SECRET is required in production');
    }
    return secret || 'dev-only-secret-do-not-use-in-production';
  },

  // OAuth Configuration
  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  githubClientId: process.env.GITHUB_CLIENT_ID || '',
  githubClientSecret: process.env.GITHUB_CLIENT_SECRET || '',

  // Platform admins: comma-separated emails of user accounts that may use the admin APIs
  // (isPlatformAdmin in middleware.ts). There is no shared admin password.
  adminEmails: (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),

  // Who may create an account (SIGNUP_MODE). Read when used, so a value is always the one the
  // process was validated with at startup; falls back to `open` only when unset.
  get signupMode(): SignupMode {
    const parsed = parseSignupMode(process.env.SIGNUP_MODE);
    return parsed.ok ? parsed.mode : 'closed';
  },

  // AI configuration
  openaiApiKey: process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY_ENV_VAR,

  // RBAC/Authorization toggles
  get enforceAuthForWrites() {
    const v = (process.env.ENFORCE_AUTH_WRITES || '').toLowerCase();
    if (v === '1' || v === 'true' || v === 'yes') return true;
    if (v === '0' || v === 'false' || v === 'no') return false;
    // default: enabled in production, disabled otherwise
    return this.isProduction;
  },

  // Rate limiting (basic, in-memory)
  get rateLimitEnabled() {
    const v = (process.env.RATE_LIMIT_ENABLED || '').toLowerCase();
    if (v === '1' || v === 'true' || v === 'yes') return true;
    if (v === '0' || v === 'false' || v === 'no') return false;
    // default: enabled in production, disabled otherwise
    return this.isProduction;
  },
  get rateLimitWindowMs() {
    const n = Number(process.env.RATE_LIMIT_WINDOW_MS || '60000');
    return Number.isFinite(n) && n > 0 ? n : 60000; // 1 minute
  },
  get rateLimitMax() {
    const n = Number(process.env.RATE_LIMIT_MAX || '60');
    return Number.isFinite(n) && n > 0 ? n : 60; // 60 reqs per window
  },

  // Environment checks
  get isProduction() {
    return this.nodeEnv === 'production';
  },

  get isDevelopment() {
    return this.nodeEnv === 'development';
  },

  /**
   * True ONLY when running on a genuine local developer machine:
   *   - not production (NODE_ENV !== 'production')
   *   - no deployed / CI environment signals detected
   *
   * ONLY this mode may use narrowly scoped unsafe escapes
   * (LOCAL_DEV_UNSAFE_CORS, COLLAB_REQUIRE_AUTH=0).
   * Staging, preview, and CI environments are NOT local dev even when
   * NODE_ENV is set to 'development'.
   */
  get isLocalDev() {
    return !this.isProduction && !isDeployedEnvironment();
  },

  get isReplit() {
    return process.env.REPL_ID !== undefined;
  },

  // Server host determination
  get host() {
    // Allow explicit override for tricky environments (IPv6/localhost resolution issues)
    // but only when ALLOW_HOST_OVERRIDE is explicitly enabled to avoid surprising defaults in tests
    const explicit = process.env.HOST?.trim();
    const allowOverride = (() => {
      const v = (process.env.ALLOW_HOST_OVERRIDE || '').toLowerCase();
      return v === '1' || v === 'true' || v === 'yes';
    })();

    if (allowOverride && explicit) return explicit;
    return this.isProduction || this.isReplit ? '0.0.0.0' : 'localhost';
  },

  // CORS & Security
  get corsAllowedOrigins() {
    // Comma-separated list of allowed origins; empty means allow same-origin only
    const raw = process.env.CORS_ALLOWED_ORIGINS || '';
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  },
  get corsAllowCredentials() {
    const v = (process.env.CORS_ALLOW_CREDENTIALS || '').toLowerCase();
    if (v === '1' || v === 'true' || v === 'yes') return true;
    if (v === '0' || v === 'false' || v === 'no') return false;
    // default safe: false
    return false;
  },
  get adminIpWhitelist() {
    const raw = process.env.ADMIN_IP_WHITELIST || '';
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  },

  // ===== Monitoring & Observability =====
  // Sentry DSN for error tracking (optional - disabled if not set)
  sentryDsn: process.env.SENTRY_DSN || '',
  // Sentry environment (auto-detected from NODE_ENV if not set)
  sentryEnvironment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'development',
  // Sentry sample rate for performance monitoring (0.0 to 1.0)
  get sentryTracesSampleRate() {
    const rate = parseFloat(process.env.SENTRY_TRACES_SAMPLE_RATE || '0.1');
    return Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : 0.1;
  },
  // Enable Prometheus metrics endpoint (/metrics)
  get metricsEnabled() {
    const v = (process.env.METRICS_ENABLED || '').toLowerCase();
    if (v === '1' || v === 'true' || v === 'yes') return true;
    if (v === '0' || v === 'false' || v === 'no') return false;
    // default: enabled
    return true;
  },
};
