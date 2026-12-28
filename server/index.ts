import dotenv from 'dotenv';
import path from 'path';

// Load environment variables
const envPath = process.env.NODE_ENV === 'test' ? '.env.test' : '.env';
dotenv.config({ path: path.resolve(process.cwd(), envPath) });

// Initialize Sentry BEFORE other imports (captures errors during initialization)
import {
  initSentry,
  sentryRequestHandler,
  sentryTracingHandler,
  sentryErrorHandler,
} from './services/sentry.js';
initSentry();

import express from 'express';
import { registerRoutes } from './routes.js';
import { markShuttingDown, registerOperationalRoutes } from './operational.js';
import { registerTeamMembershipRoutes } from './team-membership-routes.js';
import { registerPageSharingRoutes } from './page-sharing-routes.js';
import { registerOrganizationRoutes } from './organization-routes.js';
import { registerOrganizationAdminRoutes } from './organization-admin-routes.js';
import { registerOrganizationInvitationRoutes } from './organization-invitation-routes.js';
import { registerAuditRoutes } from './audit-routes.js';
import { registerOidcRoutes } from './oidc-routes.js';
import { registerPasswordResetRoutes } from './password-reset-routes.js';
import { startAuditRetentionScheduler } from './services/audit-events.js';
import { featureFlags } from './features.js';
import { serveStaticAssets, serveIndex } from './static.js';
import {
  log,
  setupBasicMiddleware,
  setupLoggingMiddleware,
  setupErrorHandler,
  getServerConfig,
  setupSecurity,
} from './middleware.js';
import { DBStorage } from './storage.js';
import { metricsMiddleware, setupMetrics } from './services/metrics.js';
import logger, { requestContextMiddleware } from './services/logger.js';
import { SIGNUP_MODES, config, parseSignupMode, parseTrustProxy } from './config.js';
import { closeRedisConnections } from './services/redis.js';

const app = express();

// TRUST_PROXY: validated here too, because .env is read after the imports are evaluated.
{
  const trust = parseTrustProxy(process.env.TRUST_PROXY);
  if (!trust.ok) {
    console.error(
      '[FATAL] TRUST_PROXY must be true, false, a number of proxies, or a list of addresses'
    );
    process.exit(1);
  }
  if (trust.value !== undefined) app.set('trust proxy', trust.value);
  else if (config.isProduction && config.rateLimitEnabled) {
    logger.warn(
      'TRUST_PROXY is not set: behind a reverse proxy every client shares the proxy address, ' +
        'so the per-address rate limits count all of them together. Set TRUST_PROXY to the number ' +
        'of proxy hops in front of the server (for example 1). Do not use true: it trusts any ' +
        'client-supplied X-Forwarded-For, which also feeds the rate limits and ADMIN_IP_WHITELIST.'
    );
  }
}

// SIGNUP_MODE (issue #124 X1d). Checked here as well as in config.ts because the .env file is
// read after the imports above are evaluated.
{
  const signup = parseSignupMode(process.env.SIGNUP_MODE);
  if (!signup.ok) {
    console.error(`[FATAL] SIGNUP_MODE must be one of: ${SIGNUP_MODES.join(', ')}`);
    process.exit(1);
  }
  if (!signup.explicit) {
    logger.warn(
      'SIGNUP_MODE is not set: anyone can create an account (open sign-up). ' +
        'Set SIGNUP_MODE=invite_only to let people in by organization invitation only, or closed.'
    );
  }
}

let storage: DBStorage;
try {
  storage = new DBStorage();
} catch (err) {
  const msg = (err as Error).message;
  console.error('[FATAL] Failed to initialise DBStorage:', msg);
  if (msg.includes('DATABASE_URL')) {
    console.error('');
    console.error('  Hint: Copy .env.example to .env and configure DATABASE_URL.');
    console.error('  See docs/development-setup.md or README.md for setup instructions.');
  }
  process.exit(1);
}

// Sentry request handlers MUST come first (before other middleware)
app.use(sentryRequestHandler());
app.use(sentryTracingHandler());

// Request context (request ID) middleware - enables request tracing
app.use(requestContextMiddleware);

// Prometheus metrics middleware
app.use(metricsMiddleware);

// Setup metrics endpoint (/metrics)
setupMetrics(app);

// Setup basic middleware
setupBasicMiddleware(app);
setupLoggingMiddleware(app);
setupSecurity(app);

(async () => {
  // Register deterministic operational endpoints before the legacy route bundle.
  registerOperationalRoutes(app, storage);
  registerTeamMembershipRoutes(app, storage);
  registerPageSharingRoutes(app, storage);
  registerOrganizationRoutes(app, storage);
  registerAuditRoutes(app, storage);
  registerOidcRoutes(app, storage);
  registerOrganizationInvitationRoutes(app, storage);
  registerPasswordResetRoutes(app, storage);
  if (featureFlags.FEATURE_ADMIN) registerOrganizationAdminRoutes(app, storage);
  const auditRetentionScheduler = startAuditRetentionScheduler(storage);
  serveStaticAssets(app);
  const { httpServer } = await registerRoutes(app, storage);

  // Sentry error handler MUST come after routes and before any other error handler
  app.use(sentryErrorHandler());

  // Setup custom error handler after Sentry error handler
  setupErrorHandler(app);

  const { isProduction } = getServerConfig();
  if (isProduction) {
    serveIndex(app);
  } else {
    try {
      const { setupVite } = await import('./vite.js');
      await setupVite(app, httpServer);
    } catch (error) {
      console.warn('Vite setup failed, falling back to static files:', error);
      serveIndex(app);
    }
  }

  const { port, host } = getServerConfig();

  // Handle common server errors (e.g. EADDRINUSE) with a clear message
  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      log(
        `[FATAL] Port ${port} is already in use. Stop the other process or change PORT.`,
        'error'
      );
    } else {
      log(`[FATAL] Server error: ${err.message}`, 'error');
    }
    process.exit(1);
  });

  httpServer.listen(port, host, () => {
    log(`Server listening on ${host}:${port}`);
  });

  // Graceful shutdown logic
  const shutdown = (signal: string) => {
    log(`[SHUTDOWN] Received ${signal}. Shutting down gracefully...`);
    auditRetentionScheduler.stop();
    markShuttingDown();
    // Force exit after 10 seconds if graceful close hangs (e.g. WebSocket connections)
    const forceTimer = setTimeout(() => {
      log('[SHUTDOWN] Forced exit after timeout.', 'error');
      process.exit(1);
    }, 10_000);
    forceTimer.unref(); // Don't keep process alive just for this timer

    // Open pages are saved by this process only: store them first. Closing their sockets also lets
    // the HTTP server close instead of waiting for the forced exit.
    const documentsSaved = import('./services/yjs-collaboration.js')
      .then(({ closeCollaborativeDocs }) => closeCollaborativeDocs())
      .catch((err) => log(`[SHUTDOWN] Saving open pages: ${(err as Error).message}`, 'error'));

    httpServer.close(async () => {
      log('[SHUTDOWN] HTTP server closed.');
      try {
        await documentsSaved;
        await closeRedisConnections();
        log('[SHUTDOWN] Redis connections closed.');
        await storage.pool.end();
        log('[SHUTDOWN] Database pool closed.');
        process.exit(0);
      } catch (err) {
        log(`[SHUTDOWN] Error closing dependencies: ${(err as Error).message}`, 'error');
        process.exit(1);
      }
    });
  };

  // Allow disabling SIGINT handling in dev/smoke to avoid shared-terminal Ctrl+C side effects
  const ignoreSigint =
    (process.env.IGNORE_SIGINT || '').toLowerCase() === '1' ||
    (process.env.IGNORE_SIGINT || '').toLowerCase() === 'true';
  // In test/dev smokes, prevent CTRL+C or child process exits from taking down the server
  if (!ignoreSigint) {
    process.on('SIGINT', () => shutdown('SIGINT'));
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
})().catch((err) => {
  console.error('[FATAL] Server startup failed:', err);
  process.exit(1);
});

// Global safety nets — prevent the process from crashing on stray errors
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  if (process.env.NODE_ENV === 'production') process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
  if (process.env.NODE_ENV === 'production') process.exit(1);
});
