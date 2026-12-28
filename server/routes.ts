import type { Express, NextFunction, RequestHandler, Response } from 'express';
import { createServer, type Server as HttpServer } from 'http';
import { Server as SocketIoServer } from 'socket.io';
import {
  authMiddleware,
  requireAdmin,
  writeAuthGate,
  buildRateLimiter,
  buildAccountRateLimiter,
  parseTeamReference,
  requireAuthIfEnabled,
  requirePagePermission,
  requireTeamMembership,
  requireTeamRole,
  optionalAuth,
  type AuthRequest,
} from './middleware.js';
import { config } from './config.js';
import { recordAuditEvent, requestAuditContext } from './services/audit-events.js';
import {
  createPageRequestSchema,
  updateWikiPageSchema,
  type WikiPage,
  searchSchema,
  insertCalendarEventSchema,
  updateCalendarEventSchema,
  insertDirectorySchema,
  updateDirectorySchema,
  insertCommentSchema,
  updateCommentSchema,
  insertMemberSchema,
  updateMemberSchema,
  insertTaskSchema,
  updateTaskSchema,
  createNotificationRequestSchema,
  updateNotificationRequestSchema,
  insertTemplateCategorySchema,
  updateTemplateCategorySchema,
  insertTemplateSchema,
  updateTemplateSchema,
  insertTeamSchema,
  updateTeamSchema,
  insertSavedViewSchema,
  updateSavedViewSchema,
  pageFavorites,
  wikiPages,
  pageVersions,
  users,
  pageIconSchema,
  pageCoverSchema,
  sanitizePageMetadata,
  type CalendarEvent,
  type Task,
  type Notification,
  type PagePermission,
  type Team,
} from '../shared/schema.js';
import {
  upload,
  processUploadedFile,
  deleteUploadedFile,
  listUploadedFiles,
  getFileInfo,
  getFileMeta,
  checkUploadAccess,
  isSafeUploadFilename,
} from './services/upload.js';
import {
  smartSearch,
  generateSearchSuggestions,
  inlineAIAction,
  isAIAvailable,
} from './services/ai.js';
import {
  normalizeSearchRequest,
  normalizeRetrievalQuery,
  retrieveDocuments,
  applyAiReranking,
  RetrievalValidationError,
  MAX_AI_RERANK_CANDIDATES,
} from './services/retrieval.js';
import * as aiService from './services/ai.js';
import { aiAssistant } from './services/ai-assistant.js';
import { z } from 'zod';
import {
  triggerWorkflows,
  initWorkflowService,
  executeWorkflow,
  workflowUsesAi,
} from './services/workflow.js';
import {
  savePage,
  checkpointPage,
  closeSessionForRestore,
  setSessionClosedHandler,
  storagePageSaveStore,
} from './services/page-save.js';
import { jsonEqual } from '../shared/json-equal.js';
import { withPageBodyGate } from './services/page-body-gate.js';
import { bulkTagChange } from './services/bulk-tags.js';
import {
  PageRevisionConflictError,
  pageFieldRevisions,
  pageRevision,
} from './services/page-revision.js';
import {
  buildPageTree,
  checkNewPage,
  checkParent,
  orderWithMove,
  subtreeForTrash,
  type NewPageStore,
} from './services/page-tree.js';
import logger from './services/logger.js';
import { ExternalIntegrationError } from './services/resilience.js';
import path from 'path';
import { existsSync, appendFileSync } from 'fs';
import type { Request } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import passport from 'passport';
import { oauthStateCookie, oauthStateCookieOptions } from './oauth-state.js';
import { eq, and, isNull, sql } from 'drizzle-orm';
import {
  ANONYMOUS_PAGE_VIEWER,
  DBStorage,
  OrganizationRequiredError,
  PageCreatorUnavailableError,
  TeamBusyError,
} from './storage.js';
import {
  notifyPageAccessChanged,
  notifyPageRestored,
  notifySessionsEnded,
} from './services/page-access-events.js';
import { passwordProblem } from '../shared/password-policy.js';
import { isOfCurrentPassword } from './auth-tokens.js';
import { setSessionCookies } from './session-cookies.js';
import { createUserInDefaultOrganization } from './organizations.js';
import {
  buildAddressRateLimiter,
  invitationIntentCookieOptions,
  requireSameOriginJson,
} from './organization-invitation-routes.js';
import {
  invitationIntentCookie,
  INVITATION_INVALID_BODY,
  SIGNUP_REFUSAL_MESSAGES,
  decideSignup,
  isPlausibleInvitationToken,
} from './organization-invitations.js';
import { generateTeamUrlName } from './team-names.js';
import { TEAM_DISPLAY_NAME_MAX_LENGTH } from '../shared/team-members.js';
import { registerKnowledgeRoutes } from './routes/knowledge.js';
import { buildKnowledgeGraph, suggestAiLinks } from './services/knowledge-graph.js';
import { aiRefusalFor, aiUsableBy, requireOrganizationAi } from './organization-guards.js';
import { isReservedDailyNoteSlug } from '../shared/daily-notes.js';
import { isPageId } from '../shared/page-links.js';
import { draftPageExcerpt, excerptLinkIds, renderPageExcerpt } from '../shared/page-excerpt.js';
import { registerDailyNoteRoutes } from './routes/daily-notes.js';
import { registerVaultRoutes } from './routes/vault.js';
import { registerTagRoutes } from './routes/tags.js';
import { contentWithLinkTitles, singlePageMarkdown } from './services/vault-export.js';
import { pageLinkTokenIds } from './services/vault-format.js';
import { featureFlags } from './features.js';
import {
  MENTION_SEARCH_MAX_LENGTH,
  extractMentionIds,
  stripUnlistedMentions,
} from '../shared/comment-mentions.js';
import {
  failClosedPlan,
  planCommentNotifications,
  planEditNotifications,
} from './services/comment-notify.js';
import {
  BLOCK_ID_MAX,
  blockExcerptOf,
  blocksOfPage,
  findBlock,
  publicComment,
  withThreadFields,
} from './services/comment-threads.js';
import { postgresErrorOf } from './db-errors.js';
import { registerDatabaseRoutes } from './routes/database.js';
import { registerSyncedBlockRoutes } from './routes/synced-blocks.js';
import { readableLinkTarget, registerPageEmbedRoutes } from './routes/page-embeds.js';
import {
  notifyGrantChanged,
  notifyPublicAccessChanged,
  pageOwnerGate,
  parsePermissionGrant,
  toShareLink,
} from './page-sharing-routes.js';
import { PUBLIC_GRANT_LEVELS, effectivePublicLevel } from '../shared/page-sharing.js';
import { checkedPageId, parsePageIdParam } from './page-ids.js';
import { parseTeamIdParam, readTeamIdQuery } from './team-ids.js';

interface MulterRequest extends Request {
  files?: any[];
}

// JSON cannot carry a Date, so the task form sends `dueDate` as a date string, or ''
// when the field is left empty. Map '' to "no due date" and parse strings so the
// timestamp schema sees a Date; unparseable strings still fail schema validation.
function normalizeTaskDueDate(body: Record<string, unknown>): Record<string, unknown> {
  if (!body || typeof body.dueDate !== 'string') return body;
  return { ...body, dueDate: body.dueDate === '' ? null : new Date(body.dueDate) };
}

/**
 * `Content-Disposition: attachment` for any file name: an ASCII fallback plus the UTF-8 name
 * (RFC 5987). A raw non-Latin-1 name, such as a Korean slug, is an invalid header value.
 */
export function attachmentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

// Response body for a failed request. Validation failures keep their Zod issues, which only
// describe the client's own input. Anything else (e.g. a database driver error carrying the
// SQL text and parameters) is logged here and never sent to the client.
function failureBody(message: string, error: unknown): Record<string, unknown> {
  if (error instanceof Error && error.name === 'ZodError') {
    return { message, error: { name: error.name, issues: (error as any).issues } };
  }
  logger.error(message, { error: error instanceof Error ? error.message : String(error) });
  return { message };
}

// A page was to be created with no organization to put it in (issue #124 X1): signed out, or an
// account that belongs to no organization.
function organizationRequired(req: AuthRequest, res: Response) {
  return req.user?.id
    ? res.status(403).json({ message: 'Your account does not belong to an organization' })
    : res.status(401).json({ message: 'Authentication required' });
}

// ---- WP0b: page creation always has an account behind it ----

/**
 * A page records the account that created it, taken from the session. Whatever
 * ENFORCE_AUTH_WRITES says, a request without a session creates no page. Runs before the other
 * checks of a creating route, so a signed-out caller gets the same 401 whatever else is wrong.
 */
const requireSessionToCreatePage: RequestHandler = (req: AuthRequest, res, next) => {
  if (!req.user?.id) return res.status(401).json({ message: 'Authentication required' });
  next();
};

/** The one answer to an unknown or inactive account that tries to create a page. */
function pageCreatorUnavailable(res: Response) {
  return res.status(403).json({ message: 'This account cannot create pages' });
}

// ---- end WP0b ----

// A team to create: the display name is required and bounded; the URL name is optional (the
// server makes one when it is missing or held). The organization is never taken from the request.
/**
 * A team as answered to a caller: never with its password hash, and with `hasPassword` saying
 * whether one is set (the sidebar asks for the team's password from it).
 */
function teamAnswer<T extends { password?: unknown }>(
  team: T
): Omit<T, 'password'> & { hasPassword: boolean } {
  const { password, ...rest } = team;
  return { ...rest, hasPassword: typeof password === 'string' && password !== '' };
}

/** A directory as answered to an admin: never with its password hash, and with `hasPassword`. */
function directoryAnswer<T extends { password?: unknown }>(
  directory: T
): Omit<T, 'password'> & { hasPassword: boolean } {
  return teamAnswer(directory);
}

const createTeamSchema = insertTeamSchema.omit({ membersCanEdit: true }).extend({
  // A name that team-scoped routes would not read as a name (it starts with a number, such as
  // `5` or `2024-plans`) is refused. Teams that already have such a name are left alone.
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine((value) => {
      const reference = parseTeamReference(value);
      return reference !== null && reference !== 'invalid' && 'name' in reference;
    })
    .optional(),
  displayName: z.string().trim().min(1).max(TEAM_DISPLAY_NAME_MAX_LENGTH),
});

export async function registerRoutes(
  app: Express,
  storage: DBStorage
): Promise<{ httpServer: HttpServer; io?: SocketIoServer }> {
  const httpServer = createServer(app);
  let io: SocketIoServer | undefined;

  // Expose storage to middleware via app.locals
  app.locals.storage = storage;

  // One save pipeline for REST and Yjs page writes (issue #103 E1). Workflows for an autosaved
  // editing session fire once, when the session closes, instead of on every autosave.
  const pageSaveStore = storagePageSaveStore(storage as any);

  // After a page gate: a page in the trash is not written, so a write route answers 404 for it
  // before anything is read from the body or recorded. (getWikiPage finds live pages only.)
  const requireLivePage: RequestHandler = async (_req, res, next) => {
    try {
      if (!(await storage.getWikiPage(checkedPageId(res)))) {
        return res.status(404).json({ message: 'Page not found' });
      }
    } catch {
      return res.status(500).json({ message: 'Failed to read page' });
    }
    return next();
  };
  // Page tree rules (issue #103 E5) read pages and permissions through the same storage.
  const pageTreeStore: NewPageStore = {
    getPage: (id) => storage.getWikiPage(id),
    canEdit: (userId, id) => storage.checkPagePermission(userId, id, 'editor'),
    canRead: (userId, id) => storage.checkPagePermission(userId, id, 'viewer'),
    canOwn: (userId, id) => storage.checkPagePermission(userId, id, 'owner'),
    getLiveDescendantIds: (id) => storage.getLiveDescendantIds(id),
    getAllDescendantIds: (id) => storage.getAllDescendantIds(id),
    getUserTeamIds: (userId) => storage.getUserTeamIds(userId),
  };
  // Who may create a page in a team and under a parent: POST /api/pages, and the copy that
  // POST /api/pages/:id/duplicate creates, so the two cannot drift apart.
  const checkPagePlace = (
    userId: number | undefined,
    page: { teamId: number | null; parentId: number | null }
  ) => checkNewPage(pageTreeStore, userId, page, { authEnforced: config.enforceAuthForWrites });
  setSessionClosedHandler(({ page, tagsAtStart }) => {
    triggerWorkflows('page_updated', {
      id: page.id,
      title: page.title,
      slug: page.slug,
      content: page.content,
      folder: page.folder,
      tags: page.tags,
      author: page.author,
      teamId: page.teamId,
      oldTags: tagsAtStart,
      newTags: page.tags,
    }).catch((error) => {
      console.error('Failed to trigger workflows for page_updated:', error);
    });
    const addedTags = page.tags.filter((tag) => !tagsAtStart.includes(tag));
    if (addedTags.length > 0) {
      triggerWorkflows('tag_added', {
        id: page.id,
        title: page.title,
        tags: addedTags,
        teamId: page.teamId,
      }).catch((error) => {
        console.error('Failed to trigger workflows for tag_added:', error);
      });
    }
  });

  // Initialize Passport for OAuth strategies
  app.use(passport.initialize());
  const { initPassportStrategies } = await import('./services/passport.js');
  initPassportStrategies(storage.db, storage);

  // Setup Socket.IO / Yjs collaboration (feature-gated)
  // In personal mode, collaboration is disabled by default and should not:
  // - initialize Socket.IO namespaces
  // - register socket listeners
  // - start Yjs persistence intervals
  // - write to DB via realtime handlers
  const enableRealtimeSockets =
    featureFlags.FEATURE_COLLABORATION || featureFlags.FEATURE_NOTIFICATIONS;
  if (enableRealtimeSockets) {
    try {
      const { setupSocketIO } = await import('./services/socket.js');
      io = await setupSocketIO(httpServer, storage, {
        enableCollaboration: featureFlags.FEATURE_COLLABORATION,
        enableNotifications: featureFlags.FEATURE_NOTIFICATIONS,
      });

      // Setup Yjs CRDT collaboration for conflict-free concurrent editing
      if (featureFlags.FEATURE_COLLABORATION) {
        const { setupYjsCollaboration } = await import('./services/yjs-collaboration.js');
        setupYjsCollaboration(io, storage);
        logger.info('Yjs CRDT collaboration system initialized');
      }
    } catch (error) {
      logger.warn('Socket.IO/Yjs setup failed:', { error });
    }
  } else {
    logger.info('Realtime sockets disabled by feature flags', {
      FEATURE_COLLABORATION: featureFlags.FEATURE_COLLABORATION,
      FEATURE_NOTIFICATIONS: featureFlags.FEATURE_NOTIFICATIONS,
    });
  }

  // Initialize shared storage for workflow service
  initWorkflowService(storage);

  // --- Authentication Routes ---

  // Optional global write guard (no-op unless ENFORCE_AUTH_WRITES=true)
  app.use(writeAuthGate);

  // /health and /ready are served by registerOperationalRoutes (operational.ts).

  // --- Feature Flags (client runtime config) ---
  // Source of truth is server env; client reads flags from this endpoint.
  app.get('/api/features', (req, res) => {
    res.json(featureFlags);
  });

  // Rate limiters (enabled by config)
  const rlAuth = buildRateLimiter({ windowMs: 60_000, max: 20 }); // tighter for auth endpoints
  const rlAdmin = buildRateLimiter({ windowMs: 60_000, max: 30 });
  const rlUpload = buildRateLimiter({ windowMs: 60_000, max: 30 });
  const rlAI = buildRateLimiter({ windowMs: 60_000, max: 15 }); // AI endpoints are expensive
  // Rate limit, then the caller's AI access (the organization's switch and the member's own grant):
  // content reaches a provider only when both hold
  const aiGate: RequestHandler = (req, res, next) =>
    rlAI(req, res, (err?: unknown) =>
      err ? next(err) : requireOrganizationAi(req as AuthRequest, res, next)
    );
  // Rate limit, then the session (read whatever ENFORCE_AUTH_WRITES says): the AI search degrades
  // by the caller's AI access instead of refusing
  const aiSession: RequestHandler = (req, res, next) =>
    rlAI(req, res, (err?: unknown) => (err ? next(err) : optionalAuth(req, res, next)));
  const rlAnalytics = buildRateLimiter({ windowMs: 60_000, max: 60 }); // analytics view recording

  // A sign-up that brings an invitation token is an acceptance without a session: limited per
  // client address (the shared limiters key on the account only for a verified access token,
  // otherwise on the address).
  const rlInvitationSignup = buildAddressRateLimiter({ windowMs: 60_000, max: 10 });
  const limitInvitationSignup: RequestHandler = (req, res, next) => {
    const token = req.body?.invitationToken;
    if (token === undefined || token === null || token === '') return next();
    // Same-origin JSON only, then the per-address limit.
    return requireSameOriginJson(req, res, (err?: unknown) =>
      err ? next(err) : rlInvitationSignup(req, res, next)
    );
  };

  // User Registration
  app.post('/api/auth/register', rlAuth, limitInvitationSignup, async (req, res) => {
    try {
      if (process.env.E2E_DEBUG_AUTH === '1') {
        logger.debug('[E2E DEBUG] /api/auth/register body', {
          name: req.body?.name,
          email: req.body?.email,
        });
      }
      const { name, email, password } = req.body;
      if (!name || !email || !password) {
        return res.status(400).json({ message: 'Name, email, and password are required' });
      }

      // Validate name length
      if (typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 100) {
        return res.status(400).json({ message: 'Name must be between 1 and 100 characters' });
      }

      // Validate email format and length
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (typeof email !== 'string' || email.length > 255 || !emailRegex.test(email)) {
        return res.status(400).json({ message: 'Invalid email format' });
      }

      // Validate password strength (min 8 chars, at least one letter and one number)
      const problem = passwordProblem(password);
      if (problem === 'length') {
        return res.status(400).json({ message: 'Password must be between 8 and 128 characters' });
      }
      if (problem === 'classes') {
        return res.status(400).json({
          message:
            'Password must contain at least one letter, one number, and one special character',
        });
      }

      // Who may create an account (SIGNUP_MODE, issue #124 X1d). Decided before anything about
      // existing accounts is said, so a refused sign-up learns nothing about them.
      const rawInvitationToken = req.body?.invitationToken;
      const signup = decideSignup({
        mode: config.signupMode,
        hasInvitationToken:
          rawInvitationToken !== undefined &&
          rawInvitationToken !== null &&
          rawInvitationToken !== '',
        isBootstrapAdmin: config.adminEmails.includes(email.toLowerCase()),
      });
      if (signup.kind === 'refused') {
        return res
          .status(signup.status)
          .json({ code: signup.code, message: SIGNUP_REFUSAL_MESSAGES[signup.code] });
      }

      if (signup.kind === 'default_organization') {
        // Taken ignoring case: BOOT@x.com is the address boot@x.com already has.
        const existingUser = await storage.db
          .select()
          .from(users)
          .where(sql`lower(${users.email}) = ${email.toLowerCase()}`);
        if (existingUser.length > 0) {
          return res.status(409).json({ message: 'User with this email already exists' });
        }
      }

      const hashedPassword = await bcrypt.hash(password, 12);

      let newUser: typeof users.$inferSelect;
      if (signup.kind === 'invitation') {
        // The account, its membership (without AI access) and the use of the invitation commit
        // together; one answer for every token that cannot be used.
        const joined = await storage.registerWithOrganizationInvitation(rawInvitationToken, {
          name,
          email,
          hashedPassword,
          provider: 'local',
        });
        if (joined.kind === 'invalid') return res.status(404).json(INVITATION_INVALID_BODY);
        if (joined.kind === 'email_mismatch') {
          return res.status(403).json({
            code: 'invitation_email_mismatch',
            message: 'This invitation was made for a different email address',
          });
        }
        if (joined.kind === 'email_taken') {
          return res.status(409).json({ message: 'User with this email already exists' });
        }
        newUser = joined.user;
      } else {
        // The account joins the default organization in the same transaction (issue #124 X1)
        newUser = await createUserInDefaultOrganization(storage.db, {
          name,
          email,
          hashedPassword,
          provider: 'local',
        });
      }
      if (process.env.E2E_DEBUG_AUTH === '1') {
        logger.debug('[E2E DEBUG] /api/auth/register response user', {
          id: newUser.id,
          email: newUser.email,
        });
      }

      const { role } = setSessionCookies(res, newUser);
      await recordAuditEvent(storage, {
        actorUserId: newUser.id,
        actorEmail: newUser.email,
        eventType: 'auth.register',
        targetType: 'user',
        targetId: newUser.id,
        ...requestAuditContext(req),
      });
      res.status(201).json({
        message: 'User registered successfully',
        user: { id: newUser.id, name: newUser.name, email: newUser.email, role },
      });
    } catch (error: any) {
      // Not the message or stack: a failed query carries its parameters, the new hash among them
      logger.error('Registration critical error:', {
        name: error instanceof Error ? error.name : 'unknown',
        code: postgresErrorOf(error)?.code ?? 'none',
      });
      if (error?.name === 'EmailTakenError') {
        return res.status(409).json({ message: 'User with this email already exists' });
      }
      if (error?.name === 'OrganizationBusyError') {
        return res.status(503).json({ message: 'Organization is busy, try again' });
      }
      // Handle unique constraint violation for PostgreSQL (code 23505)
      if (postgresErrorOf(error)?.code === '23505') {
        return res.status(409).json({ message: 'User with this email already exists' });
      }
      res.status(500).json({ message: 'Server error during registration' });
    }
  });

  // User Login
  app.post('/api/auth/login', rlAuth, async (req, res) => {
    try {
      if (process.env.E2E_DEBUG_AUTH === '1') {
        logger.debug('[E2E DEBUG] POST /api/auth/login body', { email: req.body?.email });
      }
      const { email, password } = req.body;
      if (!email || !password) {
        return res.status(400).json({ message: 'Email and password are required' });
      }

      const userResult = await storage.db.select().from(users).where(eq(users.email, email));
      if (userResult.length === 0) {
        return res.status(401).json({ message: 'Invalid credentials' });
      }

      const user = userResult[0];
      // Enforce "SSO required" before password verification so password login is refused cleanly
      // whenever the account's active organization enforces OIDC SSO.
      if (typeof storage.getPasswordLoginSsoPolicyForUser === 'function') {
        const ssoPolicy = await storage.getPasswordLoginSsoPolicyForUser(user.id);
        if (ssoPolicy?.ssoRequired) {
          await recordAuditEvent(storage, {
            organizationId: ssoPolicy.organizationId,
            actorUserId: user.id,
            actorEmail: user.email,
            eventType: 'auth.login.failed',
            targetType: 'session',
            targetId: user.id,
            ...requestAuditContext(req),
            metadata: { reason: 'sso_required' },
          });
          return res.status(403).json({
            code: 'sso_required',
            message: 'Your organization requires Single Sign-On (SSO). Sign in with your SSO provider.',
            organizationSlug: ssoPolicy.organizationSlug,
            loginUrl: `/api/auth/oidc/${encodeURIComponent(ssoPolicy.organizationSlug)}/start`,
          });
        }
      }

      if (!user.hashedPassword) {
        return res.status(401).json({ message: 'Invalid credentials' });
      }
      const isPasswordValid = await bcrypt.compare(password, user.hashedPassword);
      if (!isPasswordValid) {
        await recordAuditEvent(storage, {
          actorUserId: user.id,
          actorEmail: user.email,
          eventType: 'auth.login.failed',
          targetType: 'session',
          targetId: user.id,
          ...requestAuditContext(req),
          metadata: { reason: 'invalid_password' },
        });
        return res.status(401).json({ message: 'Invalid credentials' });
      }
      // Said only to someone who knows the password: a deactivated account gets no session.
      if (!user.isActive) {
        await recordAuditEvent(storage, {
          actorUserId: user.id,
          actorEmail: user.email,
          eventType: 'auth.login.failed',
          targetType: 'session',
          targetId: user.id,
          ...requestAuditContext(req),
          metadata: { reason: 'account_deactivated' },
        });
        return res.status(403).json({ message: 'Account is deactivated' });
      }

      const { role } = setSessionCookies(res, user);
      await recordAuditEvent(storage, {
        actorUserId: user.id,
        actorEmail: user.email,
        eventType: 'auth.login.succeeded',
        targetType: 'session',
        targetId: user.id,
        ...requestAuditContext(req),
      });

      if (process.env.E2E_DEBUG_AUTH === '1' || process.env.NODE_ENV !== 'production') {
        logger.debug('[E2E DEBUG] login success:', { id: user.id, email: user.email, role });
      }

      res.json({
        user: { id: user.id, name: user.name, email: user.email, role },
      });
    } catch (error) {
      res.status(500).json({ message: 'Server error during login' });
    }
  });

  // Refresh access token using refresh token (reads from httpOnly cookie)
  app.post('/api/auth/refresh', rlAuth, async (req, res) => {
    try {
      // Cookie-based refresh token only ? no body fallback
      const refreshToken = (req as any).cookies?.refreshToken;

      if (!refreshToken) {
        return res.status(401).json({ message: 'Refresh token required' });
      }

      // Verify refresh token
      const payload = jwt.verify(refreshToken, config.jwtSecret) as { id: number; type: string };

      if (payload.type !== 'refresh') {
        return res.status(401).json({ message: 'Invalid refresh token' });
      }

      // Get user info
      const userResult = await storage.db.select().from(users).where(eq(users.id, payload.id));

      if (userResult.length === 0) {
        return res.status(404).json({ message: 'User not found' });
      }

      const user = userResult[0];
      // A deactivated account cannot extend its session, and neither can a token from before the
      // last password change
      if (
        !user.isActive ||
        !isOfCurrentPassword((payload as { pwd?: unknown }).pwd, user.passwordChangedAt)
      ) {
        return res.status(401).json({ message: 'Invalid refresh token' });
      }

      // Issue new access and refresh tokens (rotation)
      const { role } = setSessionCookies(res, user);
      res.json({
        user: { id: user.id, name: user.name, email: user.email, role },
      });
    } catch (error) {
      logger.error('Token refresh failed:', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      res.status(401).json({ message: 'Invalid or expired refresh token' });
    }
  });

  // Get current user info (Protected Route)
  app.get('/api/auth/me', authMiddleware, async (req: any, res) => {
    try {
      if (process.env.E2E_DEBUG_AUTH === '1') {
        logger.debug('[E2E DEBUG] GET /api/auth/me', {
          hasAuthHeader: !!req.headers.authorization,
          userId: (req.user as any)?.id,
        });
      }
      const userResult = await storage.db
        .select({ id: users.id, name: users.name, email: users.email })
        .from(users)
        .where(eq(users.id, req.user.id));
      if (userResult.length === 0) {
        return res.status(404).json({ message: 'User not found' });
      }
      // Backward-compat: return only base user info here; role is available from JWT if needed
      res.json(userResult[0]);
    } catch (error) {
      res.status(500).json({ message: 'Server error' });
    }
  });

  // Logout ? clear auth cookies
  app.post('/api/auth/logout', optionalAuth, async (req: AuthRequest, res) => {
    if (req.user?.id) {
      await recordAuditEvent(storage, {
        actorUserId: Number(req.user.id),
        actorEmail: req.user.email ?? null,
        eventType: 'auth.logout',
        targetType: 'session',
        targetId: req.user.id,
        ...requestAuditContext(req),
      });
    }
    res
      .clearCookie('accessToken', {
        httpOnly: true,
        secure: config.isProduction,
        sameSite: 'lax',
      })
      .clearCookie('refreshToken', {
        httpOnly: true,
        secure: config.isProduction,
        sameSite: 'lax',
      })
      .json({ message: 'Logged out successfully' });
  });

  // Each sign-in start sets a random `state` in a short-lived cookie (see oauth-state.ts) that the
  // callback must see returned by the provider. SameSite=Lax is required for cross-site top-level redirects.
  // --- Social Auth Routes ---

  // The social sign-in callbacks: a person turned away by the sign-up policy (SIGNUP_MODE, issue
  // #124 X1d) goes back to the login page with the reason; every other failure behaves as it did
  // (failure redirect without a reason, errors to the error handler). The invitation token that
  // travelled in the cookie is cleared on every return.
  const socialCallback =
    (provider: 'google' | 'github'): RequestHandler =>
    (req, res, next) => {
      passport.authenticate(provider, { session: false }, (err: unknown, user: any, info: any) => {
        res.clearCookie(
          invitationIntentCookie(config.isProduction).name,
          invitationIntentCookieOptions()
        );
        // The sign-in's state is single-use: cleared on every return, accepted or refused
        res.clearCookie(oauthStateCookie(config.isProduction).name, oauthStateCookieOptions());
        if (err) return next(err);
        if (!user) {
          const code = typeof info?.code === 'string' ? info.code : null;
          return res.redirect(code && /^[a-z_]+$/.test(code) ? `/login?error=${code}` : '/login');
        }
        (req as any).user = user;
        return next();
      })(req, res, next);
    };
  // Where a social sign-in lands: home, or the join page when the account that signed in carried
  // an invitation (the token is handed to the page in the URL fragment, which the browser does
  // not send to any server).
  const socialSuccessLocation = (req: any): string =>
    typeof req.invitationCarry === 'string' && isPlausibleInvitationToken(req.invitationCarry)
      ? `/join#token=${req.invitationCarry}`
      : '/';

  // Google Auth
  if (config.googleClientId && config.googleClientSecret) {
    app.get('/api/auth/google', passport.authenticate('google', { scope: ['profile', 'email'] }));
    app.get('/api/auth/google/callback', socialCallback('google'), (req: any, res) => {
      // A deactivated account gets no session through social sign-in either
      if (req.user?.isActive === false) {
        return res.redirect('/login?error=account_deactivated');
      }
      setSessionCookies(res, req.user); // Lax: the callback is a cross-site redirect back
      res.redirect(socialSuccessLocation(req));
    });
  }

  // GitHub Auth
  if (config.githubClientId && config.githubClientSecret) {
    app.get('/api/auth/github', passport.authenticate('github', { scope: ['user:email'] }));
    app.get('/api/auth/github/callback', socialCallback('github'), (req: any, res) => {
      // A deactivated account gets no session through social sign-in either
      if (req.user?.isActive === false) {
        return res.redirect('/login?error=account_deactivated');
      }
      setSessionCookies(res, req.user); // Lax: the callback is a cross-site redirect back
      res.redirect(socialSuccessLocation(req));
    });
  }

  // Wiki Pages API
  // Knowledge routes (#111). They are registered before /api/pages/:id so their fixed path
  // segments are never read as a page id.
  registerKnowledgeRoutes(app, storage);
  registerDailyNoteRoutes(app, storage);
  registerVaultRoutes(app, storage);

  app.get('/api/pages', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const teamIdParam = req.query.teamId;
      const cursor = req.query.cursor as string | undefined;

      // A strict team id is an id; any other string is a team name (never a number read from its
      // first digits). A name that names no team leaves the listing to the caller's own teams.
      let resolvedTeamId: number | undefined;
      if (teamIdParam) {
        const asId = parseTeamIdParam(teamIdParam);
        if (asId !== null) {
          resolvedTeamId = asId;
        } else if (typeof teamIdParam === 'string') {
          // A name is looked up in the caller's organization only: a team of another
          // organization, and any name when there is no caller organization, answers as a name
          // that names no team.
          const organizationId = req.user?.id
            ? await storage.getUserOrganizationId(req.user.id)
            : null;
          const team =
            organizationId === null || organizationId === undefined
              ? undefined
              : await storage.getTeamByName(teamIdParam);
          if (team && Number(team.organizationId) === organizationId) {
            resolvedTeamId = team.id;
          }
        }
      }

      // If teamId is specified and user is authenticated, verify team membership
      if (resolvedTeamId && req.user?.id) {
        const userTeamIds = await storage.getUserTeamIds(req.user.id);
        if (!userTeamIds.includes(resolvedTeamId)) {
          return res.status(403).json({ message: 'You are not a member of this team' });
        }
      } else if (resolvedTeamId && config.enforceAuthForWrites) {
        return res.status(401).json({ message: 'Authentication required' });
      }

      // If no teamId specified, scope to user's teams + global pages
      if (!resolvedTeamId && req.user?.id) {
        const userTeamIds = await storage.getUserTeamIds(req.user.id);
        const viewer = await storage.getPageViewer(req.user.id);
        // Search pages across all user's teams and unassigned (global) pages
        const allResults = await Promise.all([
          ...userTeamIds.map((tid) => {
            const params = searchSchema.parse({
              query: req.query.q as string,
              folder: req.query.folder as string,
              sort: req.query.sort as string as any,
              tags: req.query.tags ? (req.query.tags as string).split(',') : undefined,
              limit: req.query.limit ? parseInt(req.query.limit as string) : undefined,
              offset: req.query.offset ? parseInt(req.query.offset as string) : undefined,
              teamId: String(tid),
            });
            return storage.searchWikiPages(params);
          }),
          // Also include pages with no team (personal/shared pages) the caller can read
          storage.searchWikiPages(
            searchSchema.parse({
              query: req.query.q as string,
              folder: req.query.folder as string,
              sort: req.query.sort as string as any,
              tags: req.query.tags ? (req.query.tags as string).split(',') : undefined,
              limit: req.query.limit ? parseInt(req.query.limit as string) : undefined,
              offset: req.query.offset ? parseInt(req.query.offset as string) : undefined,
              teamId: 'null',
            }),
            { readableBy: viewer }
          ),
        ]);

        // Merge and deduplicate by page id
        const seenIds = new Set<number>();
        const mergedPages = allResults
          .flatMap((r) => r.pages)
          .filter((p) => {
            if (seenIds.has(p.id)) return false;
            seenIds.add(p.id);
            return true;
          });

        const limit = req.query.limit ? parseInt(req.query.limit as string) : 20;
        const paginatedPages = mergedPages.slice(0, limit);
        const hasMore = mergedPages.length > limit;
        const nextCursor = hasMore ? paginatedPages[paginatedPages.length - 1]?.id : null;

        return res.json({
          pages: paginatedPages,
          total: mergedPages.length,
          pagination: { hasMore, nextCursor, count: paginatedPages.length },
        });
      } else if (!resolvedTeamId && !req.user?.id) {
        // Unauthenticated: in prod reject, in dev return only global pages
        if (config.enforceAuthForWrites) {
          return res.status(401).json({ message: 'Authentication required' });
        }
        // Dev mode unauthenticated ? only global (teamId IS NULL) pages
        const searchParams = searchSchema.parse({
          query: req.query.q as string,
          folder: req.query.folder as string,
          sort: req.query.sort as string as any,
          tags: req.query.tags ? (req.query.tags as string).split(',') : undefined,
          limit: req.query.limit ? parseInt(req.query.limit as string) : undefined,
          offset: req.query.offset ? parseInt(req.query.offset as string) : undefined,
          teamId: 'null',
        });
        const result = await storage.searchWikiPages(searchParams, {
          readableBy: ANONYMOUS_PAGE_VIEWER,
        });
        const hasMore = result.pages.length === (searchParams.limit || 20);
        const nextCursor = hasMore ? result.pages[result.pages.length - 1]?.id : null;
        return res.json({
          ...result,
          pagination: { hasMore, nextCursor, count: result.pages.length },
        });
      }

      // resolvedTeamId is specified ? already membership-checked above
      const searchParams = searchSchema.parse({
        query: req.query.q as string,
        folder: req.query.folder as string,
        sort: req.query.sort as string as any,
        tags: req.query.tags ? (req.query.tags as string).split(',') : undefined,
        limit: req.query.limit ? parseInt(req.query.limit as string) : undefined,
        offset: req.query.offset ? parseInt(req.query.offset as string) : undefined,
        teamId: String(resolvedTeamId),
      });

      const result = await storage.searchWikiPages(searchParams);

      // Add cursor-based pagination metadata
      const hasMore = result.pages.length === (searchParams.limit || 20);
      const nextCursor = hasMore ? result.pages[result.pages.length - 1]?.id : null;

      res.json({
        ...result,
        pagination: {
          hasMore,
          nextCursor,
          count: result.pages.length,
        },
      });
    } catch (error) {
      res.status(400).json({ message: 'Invalid search parameters' });
    }
  });

  // Base revision of a page write (WP1): optional; when sent it must be the token a read or an
  // earlier save answered with. Returns undefined when absent and null when malformed.
  const baseRevisionSchema = z.string().min(1).max(128);
  const parseBaseRevision = (body: unknown): string | undefined | null => {
    const value = (body as { baseRevision?: unknown } | undefined)?.baseRevision;
    if (value === undefined) return undefined;
    const parsed = baseRevisionSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  };
  // A document still loaded after everyone left (or joined while the write was under way) takes
  // up the body a REST write stored, so that its next save does not replace it
  const refreshDocuments = async (saved: { before?: WikiPage; after: WikiPage }) => {
    const { before, after } = saved;
    // A page stored without blocks opens as the blocks its content describes
    const fromContent = !(after.blocks as unknown[] | null)?.length;
    if (
      jsonEqual(before?.blocks, after.blocks) &&
      !(fromContent && before?.content !== after.content)
    )
      return;
    const { reloadCollaborativeDocs } = await import('./services/yjs-collaboration.js');
    await reloadCollaborativeDocs(saved.after.id, { gateHeld: true, keepUnsaved: true });
  };
  // A save from REST. With realtime on, one that carries the body holds the page's body gate from
  // the check to the reload of loaded documents. It is refused when the realtime document holds
  // the body on arrival (which includes a save being written) or once the gate is free.
  const saveFromRest = async (
    pageId: number,
    update: Parameters<typeof savePage>[2],
    mode: Parameters<typeof savePage>[3],
    baseRevision: string | undefined
  ) => {
    const carriesBody = update.blocks !== undefined || update.content !== undefined;
    if (!featureFlags.FEATURE_COLLABORATION || !carriesBody) {
      return savePage(pageSaveStore, pageId, update, mode, { baseRevision });
    }
    const { hasOpenDocument } = await import('./services/yjs-collaboration.js');
    const heldOnArrival = hasOpenDocument(pageId);
    return withPageBodyGate(pageId, async () => {
      const saved = await savePage(pageSaveStore, pageId, update, mode, {
        baseRevision,
        bodyInDocument: heldOnArrival || hasOpenDocument(pageId),
      });
      if (saved) await refreshDocuments(saved);
      return saved;
    });
  };
  // A page as GET /api/pages/:id answers it: the stored fields plus the revision to base saves on
  // and, per field, which stored value it is (see page-revision.ts).
  const withRevision = <T extends WikiPage>(page: T) => ({
    ...page,
    revision: pageRevision(page),
    fieldRevisions: pageFieldRevisions(page),
  });
  // The 409 for a save based on an older revision: the page exactly as GET answers it now (the
  // caller passed the editor check for this page, which includes reading it), and its revision.
  const revisionConflictBody = (current: WikiPage, realtimeOpen = false) => ({
    ...(realtimeOpen ? { realtimeOpen } : {}),
    message: 'This page was changed by someone else',
    code: 'page_revision_conflict',
    currentRevision: pageRevision(current),
    page: withRevision(current),
  });

  app.get('/api/pages/:id', optionalAuth, requirePagePermission('viewer'), async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const page = await storage.getWikiPage(id);

      if (!page) {
        return res.status(404).json({ message: 'Page not found' });
      }

      res.json(withRevision(page));
    } catch (error) {
      res.status(400).json({ message: 'Invalid page ID' });
    }
  });

  app.get(
    '/api/pages/slug/:slug',
    optionalAuth,
    requirePagePermission('viewer'),
    async (req, res) => {
      try {
        // Use page resolved by requirePagePermission middleware if available
        const page =
          (req as any)._resolvedPage || (await storage.getWikiPageBySlug(req.params.slug));

        if (!page) {
          return res.status(404).json({ message: 'Page not found' });
        }

        res.json(withRevision(page));
      } catch (error) {
        res.status(500).json({ message: 'Server error' });
      }
    }
  );

  app.post(
    '/api/pages',
    optionalAuth,
    requireAuthIfEnabled,
    requireSessionToCreatePage,
    requireTeamMembership,
    async (req: AuthRequest, res) => {
      try {
        // Removed temporary E2E triage logging. The instrumentation used to write
        // `test-server-received-posts.log` during debugging has been cleaned up.

        // The author and the creator are the session's account, recorded by storage; an `author`
        // in the body is dropped.
        const pageData = createPageRequestSchema.parse(req.body);

        // If teamId is provided, find the actual team ID
        if (pageData.teamId && typeof pageData.teamId === 'string') {
          const team = await storage.getTeamByName(pageData.teamId);
          if (team) {
            pageData.teamId = team.id;
          } else {
            return res.status(400).json({ message: 'Team not found' });
          }
        }

        // A child page (issue #103 E5) joins its parent's team.
        if (pageData.parentId != null) {
          const parent = await storage.getWikiPage(pageData.parentId);
          if (pageData.teamId == null && parent?.teamId != null) pageData.teamId = parent.teamId;
        }
        // The page's own team and parent decide, not only the team requireTeamMembership saw in the
        // request: an inherited team, or a query teamId that differs from the body's, needs the
        // same membership. A child page also needs editor on its parent.
        const refused = await checkPagePlace(req.user?.id, {
          teamId: pageData.teamId == null ? null : Number(pageData.teamId),
          parentId: pageData.parentId ?? null,
        });
        if (refused) return res.status(refused.status).json({ message: refused.message });

        const page = await storage.createWikiPage(pageData, { userId: req.user.id });

        // Trigger workflows for page_created event
        triggerWorkflows('page_created', {
          id: page.id,
          title: page.title,
          slug: page.slug,
          content: page.content,
          folder: page.folder,
          tags: page.tags,
          author: page.author,
          teamId: page.teamId,
        }).catch((error) => {
          logger.error('Failed to trigger workflows for page_created:', {
            pageId: page.id,
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        });

        // The revision is what the editor bases its first saves on.
        await recordAuditEvent(storage, {
          organizationId: page.organizationId,
          actorUserId: req.user?.id ? Number(req.user.id) : null,
          actorEmail: req.user?.email ?? null,
          eventType: 'page.created',
          targetType: 'page',
          targetId: page.id,
          ...requestAuditContext(req),
          metadata: { teamId: page.teamId ?? null },
        });
        res.status(201).json(withRevision(page));
      } catch (error) {
        if (error instanceof OrganizationRequiredError) return organizationRequired(req, res);
        if (error instanceof PageCreatorUnavailableError) return pageCreatorUnavailable(res);
        res.status(400).json(failureBody('Invalid page data', error));
      }
    }
  );

  app.put(
    '/api/pages/:id',
    requireAuthIfEnabled,
    requirePagePermission('editor'),
    requireLivePage,
    async (req: AuthRequest, res) => {
      try {
        const id = parseInt(req.params.id);
        const updateData = updateWikiPageSchema.parse(req.body);
        const baseRevision = parseBaseRevision(req.body);
        if (baseRevision === null) {
          return res.status(400).json({ message: 'Invalid base revision' });
        }
        // Only the daily-note route gives out daily note slugs (#111).
        if (updateData.slug !== undefined && isReservedDailyNoteSlug(updateData.slug)) {
          return res.status(400).json({ message: 'This slug is reserved for daily notes' });
        }

        // Get old page data for comparison and version snapshot
        const oldPage = await storage.getWikiPage(id);

        // Authorship counts as ownership on a page with no recorded creator (its author text
        // naming an account's email makes that account its owner), the team decides who may access the page, and trash state is the
        // owner's call, so changing any of them needs owner. A page can only move
        // into a team the caller belongs to.
        const changesAuthor =
          updateData.author !== undefined && updateData.author !== oldPage?.author;
        const changesTeam =
          updateData.teamId !== undefined && updateData.teamId !== (oldPage?.teamId ?? null);
        if (changesAuthor || changesTeam || updateData.deletedAt !== undefined) {
          if (!(await storage.checkPagePermission(req.user?.id, id, 'owner'))) {
            return res.status(403).json({ message: 'Insufficient permissions: owner required' });
          }
        }
        if (changesTeam && updateData.teamId != null) {
          const userTeamIds = req.user?.id ? await storage.getUserTeamIds(req.user.id) : [];
          if (!userTeamIds.includes(Number(updateData.teamId))) {
            return res.status(403).json({ message: 'You are not a member of the target team' });
          }
        }

        // Page tree rules (issue #103 E5): a new parent must be editable, in the page's team, and
        // not below the page; a page with a parent or children keeps its team.
        const changesParent =
          updateData.parentId !== undefined &&
          (updateData.parentId ?? null) !== (oldPage?.parentId ?? null);
        const teamAfter = (changesTeam ? updateData.teamId : oldPage?.teamId) ?? null;
        if (changesParent && updateData.parentId != null) {
          const refused = await checkParent(pageTreeStore, req.user?.id, updateData.parentId, {
            id,
            teamId: teamAfter as number | null,
          });
          if (refused) return res.status(refused.status).json({ message: refused.message });
        }
        if (changesTeam) {
          // Trashed children count too: restoring them would put them under another team.
          if ((await storage.getAllDescendantIds(id)).length > 0) {
            return res.status(409).json({
              message: '하위 문서(휴지통 포함)가 있는 문서는 다른 워크스페이스로 옮길 수 없습니다',
            });
          }
          if (!changesParent && oldPage?.parentId != null) {
            return res.status(409).json({
              message:
                '상위 문서 아래에 있는 문서는 다른 워크스페이스로 옮길 수 없습니다. 먼저 최상위로 옮기세요.',
            });
          }
        }

        // One save pipeline (issue #103 E1): content is derived from blocks when only blocks are
        // sent, and the pre-save state is kept as one version, as before.
        const saved = await saveFromRest(id, updateData, 'manual', baseRevision);
        const page = saved?.after;

        if (!page) {
          return res.status(404).json({ message: 'Page not found' });
        }

        // Trigger workflows for page_updated event
        triggerWorkflows('page_updated', {
          id: page.id,
          title: page.title,
          slug: page.slug,
          content: page.content,
          folder: page.folder,
          tags: page.tags,
          author: page.author,
          teamId: page.teamId,
          oldTags: oldPage?.tags || [],
          newTags: page.tags,
        }).catch((error) => {
          console.error('Failed to trigger workflows for page_updated:', error);
        });

        // Check if tags were added
        if (oldPage && updateData.tags) {
          const addedTags = updateData.tags.filter((tag) => !oldPage.tags.includes(tag));
          if (addedTags.length > 0) {
            triggerWorkflows('tag_added', {
              id: page.id,
              title: page.title,
              tags: addedTags,
              teamId: page.teamId,
            }).catch((error) => {
              console.error('Failed to trigger workflows for tag_added:', error);
            });
          }
        }

        await recordAuditEvent(storage, {
          organizationId: page.organizationId,
          actorUserId: req.user?.id ? Number(req.user.id) : null,
          actorEmail: req.user?.email ?? null,
          eventType: 'page.updated',
          targetType: 'page',
          targetId: page.id,
          ...requestAuditContext(req),
          metadata: { teamId: page.teamId ?? null, changesTeam, changesParent },
        });
        res.json(withRevision(page));
      } catch (error) {
        if (error instanceof PageRevisionConflictError) {
          return res.status(409).json(revisionConflictBody(error.current, error.realtimeOpen));
        }
        res.status(400).json(failureBody('Invalid update data', error));
      }
    }
  );

  // Autosave (issue #103 E1). Body edits only: moving teams, authorship, trash state and slugs
  // stay on PUT /api/pages/:id, where they need owner.
  const autosaveSchema = z
    .object({
      title: z.string().min(1).max(500).optional(),
      content: z.string().optional(),
      blocks: z.array(z.any()).optional(),
      tags: z.array(z.string()).optional(),
      folder: z.string().min(1).optional(),
      // Page icon (issue #103 E4): one emoji, or null to remove it.
      icon: pageIconSchema.nullable().optional(),
      // Page cover (issue #134): a preset or an image uploaded here, or null to remove it. Stored
      // as metadata.cover; the page's other metadata is kept.
      cover: pageCoverSchema.nullable().optional(),
      // The revision of the page this change was based on (WP1); a stale one is refused (409).
      baseRevision: baseRevisionSchema.optional(),
    })
    .strict();

  app.put(
    '/api/pages/:id/autosave',
    requireAuthIfEnabled,
    requirePagePermission('editor'),
    requireLivePage,
    async (req: AuthRequest, res) => {
      const id = parseInt(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: 'Invalid page ID' });
      }
      const parsed = autosaveSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json(failureBody('Invalid autosave data', parsed.error));
      }
      try {
        const { baseRevision, ...changes } = parsed.data;
        const saved = await saveFromRest(id, changes, 'autosave', baseRevision);
        if (!saved) return res.status(404).json({ message: 'Page not found' });
        const { after } = saved;
        res.json({
          id: after.id,
          slug: after.slug,
          title: after.title,
          savedAt: new Date(),
          revision: pageRevision(after),
          fieldRevisions: pageFieldRevisions(after),
        });
      } catch (error) {
        if (error instanceof PageRevisionConflictError) {
          return res.status(409).json(revisionConflictBody(error.current, error.realtimeOpen));
        }
        logger.error('Autosave failed', { pageId: id, error: (error as Error)?.message });
        res.status(500).json({ message: 'Failed to save page' });
      }
    }
  );

  // What the current user may do with a page, so the page view can open in edit or read mode.
  // Same check as the write routes; it reveals nothing beyond what viewing the page already does.
  app.get(
    '/api/pages/:id/access',
    optionalAuth,
    requirePagePermission('viewer'),
    async (req: AuthRequest, res) => {
      const id = parseInt(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: 'Invalid page ID' });
      }
      const canEdit = req.user?.id
        ? await storage.checkPagePermission(req.user.id, id, 'editor')
        : false;
      // An editor may comment too; the comment panel offers a block comment only when true.
      const canComment =
        canEdit ||
        (req.user?.id ? await storage.checkPagePermission(req.user.id, id, 'commenter') : false);
      res.json({ canEdit, canComment });
    }
  );

  // Leaving the page closes its autosave session, so the next edit starts a new version.
  app.post(
    '/api/pages/:id/checkpoint',
    requireAuthIfEnabled,
    requirePagePermission('editor'),
    async (req: AuthRequest, res) => {
      const id = parseInt(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: 'Invalid page ID' });
      }
      res.json({ checkpointed: await checkpointPage(id) });
    }
  );

  // Page Version History API
  app.get(
    '/api/pages/:id/versions',
    optionalAuth,
    requirePagePermission('viewer'),
    async (req, res) => {
      try {
        const pageId = parseInt(req.params.id);
        if (!Number.isInteger(pageId) || pageId <= 0) {
          return res.status(400).json({ error: 'Invalid page ID' });
        }

        const db = (storage as any).db;
        if (!db) return res.status(500).json({ error: 'Database not available' });

        const { desc } = await import('drizzle-orm');
        const versions = await db
          .select({
            id: pageVersions.id,
            pageId: pageVersions.pageId,
            title: pageVersions.title,
            author: pageVersions.author,
            versionNumber: pageVersions.versionNumber,
            changeDescription: pageVersions.changeDescription,
            createdAt: pageVersions.createdAt,
          })
          .from(pageVersions)
          .where(eq(pageVersions.pageId, pageId))
          .orderBy(desc(pageVersions.versionNumber));

        res.json(versions);
      } catch (error) {
        console.error('Error fetching page versions:', error);
        res.status(500).json({ error: 'Failed to fetch page versions' });
      }
    }
  );

  app.get(
    '/api/pages/:id/versions/:versionId',
    optionalAuth,
    requirePagePermission('viewer'),
    async (req, res) => {
      try {
        const pageId = parseInt(req.params.id);
        const versionId = parseInt(req.params.versionId);
        if (
          !Number.isInteger(pageId) ||
          pageId <= 0 ||
          !Number.isInteger(versionId) ||
          versionId <= 0
        ) {
          return res.status(400).json({ error: 'Invalid page or version ID' });
        }

        const db = (storage as any).db;
        if (!db) return res.status(500).json({ error: 'Database not available' });

        const [version] = await db
          .select()
          .from(pageVersions)
          .where(and(eq(pageVersions.id, versionId), eq(pageVersions.pageId, pageId)));

        if (!version) {
          return res.status(404).json({ error: 'Version not found' });
        }

        res.json(version);
      } catch (error) {
        console.error('Error fetching page version:', error);
        res.status(500).json({ error: 'Failed to fetch page version' });
      }
    }
  );

  // Restore a specific version
  app.post(
    '/api/pages/:id/versions/:versionId/restore',
    requireAuthIfEnabled,
    requirePagePermission('editor'),
    requireLivePage,
    async (req: AuthRequest, res) => {
      try {
        const pageId = parseInt(req.params.id);
        const versionId = parseInt(req.params.versionId);
        if (
          !Number.isInteger(pageId) ||
          pageId <= 0 ||
          !Number.isInteger(versionId) ||
          versionId <= 0
        ) {
          return res.status(400).json({ error: 'Invalid page or version ID' });
        }

        // The version must be one of this page before anything is closed or fired; then the
        // session closes; then, in one transaction on the locked page (which checks again), the
        // page as it is now is kept as a version and replaced by the chosen one.
        if (!(await storage.getPageVersion(pageId, versionId))) {
          return res.status(404).json({ error: 'Version not found' });
        }
        const { reloadCollaborativeDocs, saveCollaborativeDocs } = await import(
          './services/yjs-collaboration.js'
        );
        await saveCollaborativeDocs(pageId);
        // No save is being written while the version replaces the page and documents take it up,
        // so editors with the page open get the restored blocks, and their next save cannot write
        // the pre-restore blocks back.
        const restored = await withPageBodyGate(pageId, async () => {
          await closeSessionForRestore(pageId);
          const result = await storage.restorePageVersion(pageId, versionId);
          if (!('missing' in result)) await reloadCollaborativeDocs(pageId, { gateHeld: true });
          return result;
        });
        if ('missing' in restored) {
          return res.status(404).json({
            error: restored.missing === 'version' ? 'Version not found' : 'Page not found',
          });
        }
        res.json(restored.page);
      } catch (error) {
        console.error('Error restoring page version:', error);
        res.status(500).json({ error: 'Failed to restore page version' });
      }
    }
  );

  app.delete(
    '/api/pages/:id',
    requireAuthIfEnabled,
    requirePagePermission('owner'),
    async (req: AuthRequest, res) => {
      try {
        const id = parseInt(req.params.id);

        // Get page data before deletion
        const page = await storage.getWikiPage(id);
        if (!page || page.deletedAt) {
          return res.status(404).json({ message: 'Page not found' });
        }

        // The whole subtree goes to the trash together, or nothing does (issue #103 E5, D5).
        const subtree = await subtreeForTrash(pageTreeStore, req.user?.id, id);
        if ('error' in subtree) {
          return res.status(subtree.error.status).json({ message: subtree.error.message });
        }
        const deleted = await storage.trashPages(subtree.ids);

        if (!deleted) {
          return res.status(404).json({ message: 'Page not found' });
        }

        // Trigger workflows for page_deleted event
        if (page) {
          triggerWorkflows('page_deleted', {
            id: page.id,
            title: page.title,
            slug: page.slug,
            folder: page.folder,
            tags: page.tags,
            teamId: page.teamId,
          }).catch((error) => {
            console.error('Failed to trigger workflows for page_deleted:', error);
          });
        }

        await recordAuditEvent(storage, {
          organizationId: page.organizationId,
          actorUserId: req.user?.id ? Number(req.user.id) : null,
          actorEmail: req.user?.email ?? null,
          eventType: 'page.deleted',
          targetType: 'page',
          targetId: page.id,
          ...requestAuditContext(req),
          metadata: { mode: 'trash', trashedCount: subtree.ids.length },
        });
        res.json({ message: 'Page moved to trash', trashed: subtree.ids.length });
      } catch (error) {
        res.status(400).json({ message: 'Invalid page ID' });
      }
    }
  );

  // ==================== Trash / Recycle Bin API ====================

  // List trashed pages: only those the caller can read, without their content (it listed every
  // trashed page in the instance, body included, to any signed-in user).
  app.get('/api/trash', requireAuthIfEnabled, async (req: AuthRequest, res) => {
    try {
      // A team id must be a strict id, like DELETE /api/trash (nothing in the client sends one)
      const team = readTeamIdQuery(req.query.teamId);
      if (!team.ok) return res.status(400).json({ error: 'Invalid team ID' });
      const teamId = team.id;
      const viewer = await storage.getPageViewer(req.user?.id);
      const rows = await storage.getTrashPages(viewer, teamId);
      // `canRestore`: whether the caller holds the owner right that restoring and deleting
      // forever need (the same check as those routes), so the screen offers the actions only
      // where they can succeed. Rows are exactly the listed ones; a failed check fails the list.
      const answer: Array<(typeof rows)[number] & { canRestore: boolean }> = [];
      for (let i = 0; i < rows.length; i += 10) {
        const batch = rows.slice(i, i + 10);
        const owned = await Promise.all(
          batch.map((row) => storage.checkPagePermission(req.user?.id, row.id, 'owner'))
        );
        batch.forEach((row, index) => answer.push({ ...row, canRestore: owned[index] === true }));
      }
      res.json(answer);
    } catch (error) {
      logger.error('Error fetching trash:', { error });
      res.status(500).json({ error: 'Failed to fetch trash' });
    }
  });

  // Restore a page from trash (undoes DELETE /api/pages/:id, so it needs the same owner level)
  app.post(
    '/api/trash/:id/restore',
    requireAuthIfEnabled,
    requirePagePermission('owner'),
    async (req: AuthRequest, res) => {
      try {
        const id = parseInt(req.params.id);
        // Pages trashed together with this one (its subtree, D5) come back with it; each needs
        // owner, as trashing them did.
        const together = await storage.getTrashedTogetherIds(id);
        if (together.length === 0) {
          return res.status(404).json({ error: 'Page not found in trash' });
        }
        for (const pageId of together) {
          if (
            pageId !== id &&
            !(await storage.checkPagePermission(req.user?.id, pageId, 'owner'))
          ) {
            return res.status(403).json({
              error: '함께 삭제된 하위 문서 중 복원할 권한이 없는 문서가 있어 복원할 수 없습니다',
            });
          }
        }
        await storage.restorePages(together);
        // Editors with a restored page open: their documents re-read it from the database (what a
        // document held while the page was trashed is discarded, never written back) and they can
        // edit again
        for (const pageId of together) await notifyPageRestored(pageId);
        const restored = await storage.getWikiPage(id);
        await recordAuditEvent(storage, {
          organizationId: restored?.organizationId ?? null,
          actorUserId: req.user?.id ? Number(req.user.id) : null,
          actorEmail: req.user?.email ?? null,
          eventType: 'page.restored',
          targetType: 'page',
          targetId: id,
          ...requestAuditContext(req),
          metadata: { restoredCount: together.length },
        });
        res.json({ ...restored, restoredCount: together.length });
      } catch (error) {
        logger.error('Error restoring page:', { error });
        res.status(500).json({ error: 'Failed to restore page' });
      }
    }
  );

  // Permanently delete a trashed page (owner only; pages that are not in the trash are kept)
  app.delete(
    '/api/trash/:id',
    requireAuthIfEnabled,
    requirePagePermission('owner'),
    async (req: AuthRequest, res) => {
      try {
        const id = parseInt(req.params.id);
        const deleted = await storage.permanentlyDeleteWikiPage(id);
        if (!deleted) {
          return res.status(404).json({ error: 'Page not found' });
        }
        await recordAuditEvent(storage, {
          actorUserId: req.user?.id ? Number(req.user.id) : null,
          actorEmail: req.user?.email ?? null,
          eventType: 'page.deleted',
          targetType: 'page',
          targetId: id,
          ...requestAuditContext(req),
          metadata: { mode: 'permanent' },
        });
        res.json({ message: 'Page permanently deleted' });
      } catch (error) {
        logger.error('Error permanently deleting page:', { error });
        res.status(500).json({ error: 'Failed to permanently delete page' });
      }
    }
  );

  // Empty entire trash
  app.delete('/api/trash', requireAuthIfEnabled, requireAdmin, async (req: AuthRequest, res) => {
    try {
      // Emptying the trash of one team needs that team named as a strict id; any other spelling
      // is refused rather than widened to every team.
      const team = readTeamIdQuery(req.query.teamId);
      if (!team.ok) return res.status(400).json({ error: 'Invalid team ID' });
      const count = await storage.emptyTrash(team.id);
      res.json({ message: `${count} page(s) permanently deleted` });
    } catch (error) {
      logger.error('Error emptying trash:', { error });
      res.status(500).json({ error: 'Failed to empty trash' });
    }
  });

  // ==================== Page Duplicate / Clone API ====================

  app.post(
    '/api/pages/:id/duplicate',
    optionalAuth,
    requireAuthIfEnabled,
    requireSessionToCreatePage,
    requirePagePermission('viewer'),
    async (req: AuthRequest, res) => {
      try {
        const id = parseInt(req.params.id);
        const original = await storage.getWikiPage(id);
        if (!original) {
          return res.status(404).json({ error: 'Page not found' });
        }
        // The copy goes into the source's team and under its parent, so besides reading the
        // source it needs what POST /api/pages needs to create a page there.
        const refused = await checkPagePlace(req.user?.id, {
          teamId: original.teamId ?? null,
          parentId: original.parentId ?? null,
        });
        if (refused) return res.status(refused.status).json({ message: refused.message });

        // Generate unique slug
        const baseSlug = `${original.slug}-copy`;
        let slug = baseSlug;
        let suffix = 1;
        while (await storage.getWikiPageBySlug(slug)) {
          slug = `${baseSlug}-${suffix++}`;
        }

        // The copy gets its own copies of the page's inline databases (#113 §4), in the same
        // transaction as the page.
        const cloned = await storage.duplicateWikiPage(
          id,
          {
            title: `${original.title} (Copy)`,
            slug,
            content: original.content,
            blocks: original.blocks as any,
            folder: original.folder,
            tags: original.tags,
            parentId: original.parentId,
            teamId: original.teamId,
            isPublished: false,
            // The copy keeps the cover only if it is valid (issue #134), as a write would.
            metadata: sanitizePageMetadata(original.metadata) as any,
          },
          { userId: req.user.id }
        );

        res.status(201).json(cloned);
      } catch (error) {
        if (error instanceof OrganizationRequiredError) return organizationRequired(req, res);
        if (error instanceof PageCreatorUnavailableError) return pageCreatorUnavailable(res);
        logger.error('Error duplicating page:', { error });
        res.status(500).json({ error: 'Failed to duplicate page' });
      }
    }
  );

  // ==================== Bulk Operations API ====================

  // A bulk call needs, on every listed page, the level its single-page route requires (move
  // and tags: editor, delete: owner). One page falling short rejects the whole call before
  // anything changes.
  const parseBulkPageIds = (value: unknown): number[] | null => {
    if (!Array.isArray(value)) return null;
    const ids = value.map(Number);
    return ids.every((id) => Number.isInteger(id) && id > 0) ? Array.from(new Set(ids)) : null;
  };
  const bulkDenial = async (
    userId: number | undefined,
    pageIds: number[],
    level: 'owner' | 'editor'
  ): Promise<{ status: number; error: string } | null> => {
    for (const pageId of pageIds) {
      if (!(await storage.checkPagePermission(userId, pageId, level))) {
        return userId
          ? { status: 403, error: `Insufficient permissions: ${level} required` }
          : { status: 401, error: 'Authentication required' };
      }
    }
    return null;
  };

  // Bulk move pages to folder
  app.post('/api/pages/bulk/move', requireAuthIfEnabled, async (req: AuthRequest, res) => {
    try {
      const { folder } = req.body;
      const pageIds = parseBulkPageIds(req.body.pageIds);
      if (!pageIds || !folder || typeof folder !== 'string') {
        return res.status(400).json({ error: 'pageIds (array) and folder (string) required' });
      }
      const denial = await bulkDenial(req.user?.id, pageIds, 'editor');
      if (denial) return res.status(denial.status).json({ error: denial.error });

      const db = (storage as any).db;
      const { inArray } = await import('drizzle-orm');
      const results = await db
        .update(wikiPages)
        .set({ folder, updatedAt: new Date() })
        .where(and(inArray(wikiPages.id, pageIds), isNull(wikiPages.deletedAt)))
        .returning();

      res.json({ updated: results.length });
    } catch (error) {
      logger.error('Error in bulk move:', { error });
      res.status(500).json({ error: 'Failed to move pages' });
    }
  });

  // Bulk add/remove tags
  app.post('/api/pages/bulk/tags', requireAuthIfEnabled, async (req: AuthRequest, res) => {
    try {
      const { addTags, removeTags } = req.body;
      const pageIds = parseBulkPageIds(req.body.pageIds);
      if (!pageIds) {
        return res.status(400).json({ error: 'pageIds (array) required' });
      }
      const denial = await bulkDenial(req.user?.id, pageIds, 'editor');
      if (denial) return res.status(denial.status).json({ error: denial.error });

      let updated = 0;

      // Each page's tags are merged in one statement against the tags it has at that moment, so a
      // tag someone saved in between is kept.
      for (const pageId of pageIds) {
        const page = await storage.mergePageTags(pageId, bulkTagChange(addTags, removeTags));
        if (page) updated++;
      }

      res.json({ updated });
    } catch (error) {
      logger.error('Error in bulk tag update:', { error });
      res.status(500).json({ error: 'Failed to update tags' });
    }
  });

  // Bulk delete (soft delete)
  app.post('/api/pages/bulk/delete', requireAuthIfEnabled, async (req: AuthRequest, res) => {
    try {
      const pageIds = parseBulkPageIds(req.body.pageIds);
      if (!pageIds) {
        return res.status(400).json({ error: 'pageIds (array) required' });
      }
      const denial = await bulkDenial(req.user?.id, pageIds, 'owner');
      if (denial) return res.status(denial.status).json({ error: denial.error });

      // Each page takes its subtree to the trash (issue #103 E5, D5): all or nothing.
      const ids = new Set<number>();
      for (const pageId of pageIds) {
        const subtree = await subtreeForTrash(pageTreeStore, req.user?.id, pageId);
        if ('error' in subtree) {
          return res.status(subtree.error.status).json({ error: subtree.error.message });
        }
        subtree.ids.forEach((subtreeId) => ids.add(subtreeId));
      }
      const deleted = await storage.trashPages([...ids]);

      res.json({ deleted });
    } catch (error) {
      logger.error('Error in bulk delete:', { error });
      res.status(500).json({ error: 'Failed to delete pages' });
    }
  });

  // ==================== Markdown Import API ====================

  // Like POST /api/pages, a page can only be imported into a team the caller belongs to. The
  // body names the team; the page goes into that team as requireTeamMembership resolved and
  // checked it (a query naming another team is refused there), never a raw conversion of it.
  app.post(
    '/api/pages/import/markdown',
    optionalAuth,
    requireAuthIfEnabled,
    requireSessionToCreatePage,
    requireTeamMembership,
    async (req: AuthRequest, res) => {
      try {
        const { title, content, folder, tags, teamId } = req.body;
        if (!content || typeof content !== 'string') {
          return res.status(400).json({ error: 'content (string) required' });
        }
        const pageTeamId = teamId ? req.checkedTeamId : undefined;
        if (teamId && pageTeamId === undefined) {
          // Only without a signed-in user in development: the named team does not exist
          return res.status(404).json({ error: 'Team not found' });
        }

        const pageTitle =
          title ||
          content
            .split('\n')[0]
            ?.replace(/^#+\s*/, '')
            .trim() ||
          'Untitled Import';
        const slug =
          pageTitle
            .toLowerCase()
            .replace(/[^a-z0-9가-힣]+/g, '-')
            .replace(/^-|-$/g, '') +
          '-' +
          Date.now().toString(36);

        const page = await storage.createWikiPage(
          {
            title: pageTitle,
            slug,
            content,
            folder: folder || 'docs',
            tags: Array.isArray(tags) ? tags : [],
            teamId: pageTeamId,
            isPublished: true,
          },
          { userId: req.user.id }
        );

        res.status(201).json(page);
      } catch (error) {
        if (error instanceof OrganizationRequiredError) return organizationRequired(req, res);
        if (error instanceof PageCreatorUnavailableError) return pageCreatorUnavailable(res);
        logger.error('Error importing markdown:', { error });
        res.status(500).json({ error: 'Failed to import markdown' });
      }
    }
  );

  // ==================== Dashboard Stats API ====================

  // Instance-wide figures were a read across organizations and teams. Both stats routes now
  // always require a session (whatever ENFORCE_AUTH_WRITES says) and count only what the caller
  // may list (issue #124 X1b): see DBStorage.getDashboardStats.
  app.get('/api/stats/dashboard', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const viewer = await storage.getPageViewer(req.user!.id);
      res.json(await storage.getDashboardStats(viewer));
    } catch (error) {
      logger.error('Error fetching dashboard stats:', { error });
      res.status(500).json({ error: 'Failed to fetch dashboard stats' });
    }
  });

  // Folder and Tag APIs
  // Folder names, folder listings and tag counts are derived from page titles, content and
  // tags, so they follow the page read boundary: always authenticated (fail closed regardless
  // of ENFORCE_AUTH_WRITES), limited to the caller's teams plus team-less pages, and never
  // including a page whose explicit permissions deny the caller viewer access. A folder
  // holding only other teams' pages answers exactly like an unknown folder: 200 [], and
  // GET /api/folders leaves it out (#130).
  app.get('/api/folders', authMiddleware, async (req: AuthRequest, res) => {
    if (!req.user?.id) {
      return res.status(401).json({ message: 'Authentication required' });
    }
    try {
      const folders = await storage.getReadableFolders(req.user.id);
      res.json(folders);
    } catch (error) {
      res.status(500).json({ message: 'Server error' });
    }
  });

  app.get('/api/folders/:folder/pages', authMiddleware, async (req: AuthRequest, res) => {
    if (!req.user?.id) {
      return res.status(401).json({ message: 'Authentication required' });
    }
    try {
      const pages = await storage.getReadableWikiPagesByFolder(req.params.folder, req.user.id);
      res.json(pages);
    } catch (error) {
      res.status(500).json({ message: 'Server error' });
    }
  });

  app.get('/api/tags', authMiddleware, async (req: AuthRequest, res) => {
    if (!req.user?.id) {
      return res.status(401).json({ message: 'Authentication required' });
    }
    try {
      const tags = await storage.getReadableTags(req.user.id);
      res.json(tags);
    } catch (error) {
      res.status(500).json({ message: 'Server error' });
    }
  });

  // The tag pane (#137): tags of one workspace scope, nested, and the pages of a tag.
  registerTagRoutes(app, storage);

  if (featureFlags.FEATURE_CALENDAR) {
    // Calendar Events API
    app.get('/api/calendar', optionalAuth, requireTeamMembership, async (req: AuthRequest, res) => {
      try {
        // The team requireTeamMembership resolved and checked. Converting the raw value here
        // turned a team name into NaN, which getCalendarEvents reads as "every team".
        const teamId = req.checkedTeamId;

        // If no teamId specified, scope to user's teams to prevent full data leak
        let events: CalendarEvent[];
        if (teamId === undefined) {
          const userTeamIds = (req as any).userTeamIds as number[] | undefined;
          if (userTeamIds && userTeamIds.length > 0) {
            const allEvents = await Promise.all(
              userTeamIds.map((id) => storage.getCalendarEvents(id))
            );
            events = allEvents.flat();
          } else {
            events = [];
          }
        } else {
          events = await storage.getCalendarEvents(teamId);
        }

        // Ensure compatibility with new fields - add defaults if missing
        const safeEvents = events.map((event) => ({
          ...event,
          startTime: event.startTime || null,
          endTime: event.endTime || null,
          priority: event.priority || 1,
        }));

        res.json(safeEvents);
      } catch (error) {
        console.error('Error fetching calendar events:', error);
        res.status(500).json({ message: 'Server error' });
      }
    });

    app.get(
      '/api/calendar/:teamId',
      optionalAuth,
      requireTeamMembership,
      async (req: AuthRequest, res) => {
        try {
          // The team requireTeamMembership resolved and checked (see GET /api/calendar). It is
          // undefined only for an unknown team name in development without a user: no events.
          const teamId = req.checkedTeamId;
          const events = teamId === undefined ? [] : await storage.getCalendarEvents(teamId);

          // Ensure compatibility with new fields - add defaults if missing
          const safeEvents = events.map((event) => ({
            ...event,
            startTime: event.startTime || null,
            endTime: event.endTime || null,
            priority: event.priority || 1,
          }));

          res.json(safeEvents);
        } catch (error) {
          console.error('Error fetching calendar events:', error);
          res.status(500).json({ message: 'Server error' });
        }
      }
    );

    app.get('/api/calendar/event/:id', optionalAuth, async (req: AuthRequest, res) => {
      try {
        const id = parseInt(req.params.id);
        const event = await storage.getCalendarEvent(id);
        if (!event) {
          return res.status(404).json({ message: 'Event not found' });
        }

        // Verify the requester belongs to the event's team
        if (event.teamId && req.user?.id) {
          const userTeamIds = await storage.getUserTeamIds(req.user.id);
          if (!userTeamIds.includes(Number(event.teamId))) {
            return res.status(403).json({ message: 'You are not a member of this team' });
          }
        } else if (event.teamId && config.enforceAuthForWrites) {
          return res.status(401).json({ message: 'Authentication required' });
        }

        res.json(event);
      } catch (error) {
        res.status(500).json({ message: 'Server error' });
      }
    });

    app.post(
      '/api/calendar',
      requireAuthIfEnabled,
      requireTeamMembership,
      async (req: AuthRequest, res) => {
        try {
          // Convert ISO string dates to Date objects
          const requestData = { ...req.body };
          if (requestData.startDate && typeof requestData.startDate === 'string') {
            requestData.startDate = new Date(requestData.startDate);
          }
          if (requestData.endDate && typeof requestData.endDate === 'string') {
            requestData.endDate = new Date(requestData.endDate);
          }

          // If endDate is not provided or is null, set it to startDate
          if (!requestData.endDate && requestData.startDate) {
            requestData.endDate = new Date(requestData.startDate);
          }

          // Handle time fields - convert empty strings to null
          if (requestData.startTime === '' || requestData.startTime === undefined) {
            requestData.startTime = null;
          }
          if (requestData.endTime === '' || requestData.endTime === undefined) {
            requestData.endTime = null;
          }

          // Handle priority field - convert to integer and set default
          if (!requestData.priority || requestData.priority === undefined) {
            requestData.priority = 1;
          } else {
            requestData.priority = parseInt(requestData.priority);
          }

          const eventData = insertCalendarEventSchema.parse(requestData);
          const event = await storage.createCalendarEvent(eventData);
          res.status(201).json(event);
        } catch (error: any) {
          console.error('Calendar event creation error:', error);
          if (error.name === 'ZodError') {
            return res.status(400).json({
              message: 'Invalid event data',
              errors: error.issues,
            });
          }
          res.status(400).json({ message: 'Invalid event data' });
        }
      }
    );

    app.patch('/api/calendar/event/:id', requireAuthIfEnabled, async (req: AuthRequest, res) => {
      try {
        const id = parseInt(req.params.id);

        // Verify team membership from the resource itself ? never trust request-supplied teamId
        const existingEvent = await storage.getCalendarEvent(id);
        if (!existingEvent) {
          return res.status(404).json({ message: 'Event not found' });
        }
        if (req.user?.id) {
          const userTeamIds = await storage.getUserTeamIds(req.user.id);
          // Check membership on the current team (if event has one)
          if (existingEvent.teamId && !userTeamIds.includes(Number(existingEvent.teamId))) {
            return res.status(403).json({ message: 'You are not a member of this team' });
          }
          // Prevent cross-team reassignment ? validate new teamId regardless of whether
          // the original event was team-scoped (blocks moving global events to unauthorized teams)
          const incomingTeamId = req.body.teamId;
          if (
            incomingTeamId !== undefined &&
            incomingTeamId !== null &&
            Number(incomingTeamId) !== Number(existingEvent.teamId)
          ) {
            if (!userTeamIds.includes(Number(incomingTeamId))) {
              return res.status(403).json({ message: 'You are not a member of the target team' });
            }
          }
        } else if (existingEvent.teamId && config.enforceAuthForWrites) {
          return res.status(401).json({ message: 'Authentication required' });
        }

        // Convert ISO string dates to Date objects (same logic as POST)
        const requestData = { ...req.body };
        if (requestData.startDate && typeof requestData.startDate === 'string') {
          requestData.startDate = new Date(requestData.startDate);
        }
        if (requestData.endDate && typeof requestData.endDate === 'string') {
          requestData.endDate = new Date(requestData.endDate);
        }

        // If endDate is not provided or is null, set it to startDate
        if (!requestData.endDate && requestData.startDate) {
          requestData.endDate = new Date(requestData.startDate);
        }

        // Handle time fields - convert empty strings to null
        if (requestData.startTime === '' || requestData.startTime === undefined) {
          requestData.startTime = null;
        }
        if (requestData.endTime === '' || requestData.endTime === undefined) {
          requestData.endTime = null;
        }

        // Handle priority field - convert to integer and set default
        if (!requestData.priority || requestData.priority === undefined) {
          requestData.priority = 1;
        } else {
          requestData.priority = parseInt(requestData.priority);
        }

        const updateData = updateCalendarEventSchema.parse(requestData);
        const event = await storage.updateCalendarEvent(id, updateData);
        if (!event) {
          return res.status(404).json({ message: 'Event not found' });
        }
        res.json(event);
      } catch (error: any) {
        console.error('Calendar event update error:', error);
        if (error.name === 'ZodError') {
          return res.status(400).json({
            message: 'Invalid event data',
            errors: error.issues,
          });
        }
        res.status(400).json({ message: 'Invalid event data' });
      }
    });

    app.delete('/api/calendar/event/:id', requireAuthIfEnabled, async (req: AuthRequest, res) => {
      try {
        const id = parseInt(req.params.id);

        // Verify requester belongs to the event's team
        const event = await storage.getCalendarEvent(id);
        if (event?.teamId && req.user?.id) {
          const userTeamIds = await storage.getUserTeamIds(req.user.id);
          if (!userTeamIds.includes(Number(event.teamId))) {
            return res.status(403).json({ message: 'You are not a member of this team' });
          }
        }

        const deleted = await storage.deleteCalendarEvent(id);
        if (!deleted) {
          return res.status(404).json({ message: 'Event not found' });
        }
        res.status(204).send();
      } catch (error) {
        res.status(500).json({ message: 'Server error' });
      }
    });
  }

  // Realtime: a notification row and its recipient's unread count go to the room of the recipient
  // account (`user:<id>`), and nowhere else. The one emit path for every producer.
  const emitNotificationEvent = async (
    event: 'notification:new' | 'notification:updated',
    notification: { recipientUserId: number; organizationId: number }
  ) => {
    const ns = io?.of('/collab');
    if (!ns) return;
    const room = `user:${notification.recipientUserId}`;
    ns.to(room).emit(event, notification);
    const count = await storage.getUnreadNotificationCount(
      notification.recipientUserId,
      notification.organizationId
    );
    ns.to(room).emit('notification:unread-count', {
      recipientUserId: notification.recipientUserId,
      count,
    });
  };

  // Mentions are a feature of members: whether the account is an active member of the
  // organization. A failed lookup counts as no.
  const isActiveOrganizationMember = async (
    userId: number | undefined,
    organizationId: number
  ): Promise<boolean> => {
    if (!userId) return false;
    try {
      if ((await storage.getUserAccount(userId))?.isActive !== true) return false;
      return (await storage.getUserOrganizationId(userId)) === organizationId;
    } catch {
      return false;
    }
  };
  // What is logged about a failure: a name or database code, never the message (it can carry text).
  const failureCode = (error: unknown): string =>
    postgresErrorOf(error)?.code ?? (error instanceof Error ? error.name : 'unknown');
  const commentsUnavailable = {
    message: 'Comments are temporarily unavailable. Please try again.',
  };
  const rlCommentCreate = buildAccountRateLimiter({ windowMs: 60_000, max: 30 });
  const rlCommentEdit = buildAccountRateLimiter({ windowMs: 60_000, max: 60 });

  // Comments API
  app.get(
    '/api/pages/:pageId/comments',
    optionalAuth,
    requirePagePermission('viewer'),
    async (req, res) => {
      try {
        const pageId = parseInt(req.params.pageId);
        const rows = await storage.getCommentsByPageId(pageId);
        // Anchor, resolved state and whether the anchored block still exists, from the page's
        // current blocks. Nothing here is shown to anyone who may not read the page (the gate
        // above), and the resolver is named, never identified by id.
        const comments = withThreadFields(
          rows,
          rows.some((row) => row.parentId == null && row.blockId != null)
            ? await storage.getWikiPage(pageId)
            : undefined
        );

        // A comment that holds mention tokens carries the current names of the people they name,
        // for a caller who is an active member of the page's organization, and only for those who
        // are active members who may read the page. Anyone else (signed out, another
        // organization) gets every token as the neutral label and no `mentions` field, whatever
        // the ids: the answer does not tell them who is in the organization.
        const tokenIds = new Map<number, number[]>();
        for (const comment of comments) {
          const ids = extractMentionIds(comment.content);
          if (ids.length > 0) tokenIds.set(comment.id, ids);
        }
        if (tokenIds.size === 0) return res.json(comments);

        const page = await storage.getWikiPage(pageId);
        const callerId = (req as AuthRequest).user?.id;
        const member = page
          ? await isActiveOrganizationMember(callerId, Number(page.organizationId))
          : false;
        if (!page || !member) {
          return res.json(
            comments.map((comment) =>
              tokenIds.has(comment.id)
                ? { ...comment, content: stripUnlistedMentions(comment.content, new Set()) }
                : comment
            )
          );
        }

        let names = new Map<number, string>();
        try {
          names = await storage.getReadableOrganizationMembers(
            Number(page.organizationId),
            pageId,
            [...new Set([...tokenIds.values()].flat())]
          );
        } catch (error) {
          logger.warn('Mention names could not be resolved', { pageId, code: failureCode(error) });
        }
        res.json(
          comments.map((comment) => {
            const ids = tokenIds.get(comment.id);
            if (!ids) return comment;
            return {
              ...comment,
              mentions: ids
                .filter((id) => names.has(id))
                .map((id) => ({ userId: id, name: names.get(id) as string })),
            };
          })
        );
      } catch (error) {
        res.status(400).json({ message: 'Invalid page ID' });
      }
    }
  );

  // The mention picker: people the caller may mention on this page, found by name. Candidates are
  // active members of the page's organization who may read the page (each one is checked against
  // the page before it is listed), so nobody who cannot read the page is ever offered. Id and name
  // only. Limited per account; only members of the page's own organization may search.
  const rlMentionCandidates = buildAccountRateLimiter({ windowMs: 60_000, max: 30 });
  app.get(
    '/api/pages/:pageId/mention-candidates',
    authMiddleware,
    rlMentionCandidates,
    requirePagePermission('commenter'),
    async (req: AuthRequest, res) => {
      try {
        const pageId = parseInt(req.params.pageId);
        const callerId = Number(req.user?.id);
        const rawQuery = req.query.q;
        if (
          rawQuery !== undefined &&
          (typeof rawQuery !== 'string' || rawQuery.length > MENTION_SEARCH_MAX_LENGTH)
        ) {
          return res.status(400).json({ message: 'Invalid search' });
        }
        if ((await storage.getUserAccount(callerId))?.isActive !== true) {
          return res.status(403).json({ message: 'Account is not active' });
        }
        const page = await storage.getWikiPage(pageId);
        if (!page) return res.status(404).json({ message: 'Page not found' });
        const callerOrganizationId = await storage.getUserOrganizationId(callerId);
        if (callerOrganizationId === null || callerOrganizationId !== Number(page.organizationId)) {
          return res.status(403).json({ message: 'Only members of the organization can mention' });
        }
        res.json(
          await storage.listMentionCandidates(
            callerOrganizationId,
            pageId,
            rawQuery ?? '',
            callerId
          )
        );
      } catch (error) {
        res.status(500).json({ message: 'Server error' });
      }
    }
  );

  app.post(
    '/api/pages/:pageId/comments',
    // A comment always needs a session (the handler refused a request without one in both modes),
    // so the session is verified here whatever ENFORCE_AUTH_WRITES says: the account limiter
    // needs the verified account.
    authMiddleware,
    rlCommentCreate,
    requirePagePermission('commenter'),
    requireLivePage,
    async (req: AuthRequest, res) => {
      try {
        const pageId = parseInt(req.params.pageId);
        const authenticatedUser = req.user as any;

        // Server-derive identity from authenticated user; reject anonymous for protected paths
        if (!authenticatedUser?.id) {
          return res.status(401).json({ message: 'Authentication required to create comments' });
        }
        const authorName = authenticatedUser.email || authenticatedUser.name || 'User';
        const authorUserId: number = authenticatedUser.id;

        const commentData = insertCommentSchema.parse({
          content: req.body.content,
          author: authorName,
          authorUserId,
          pageId,
          ...(req.body.parentId !== undefined && { parentId: req.body.parentId }),
        });

        // A reply belongs to a comment of this same page.
        const parentId = commentData.parentId ?? null;
        if (parentId !== null) {
          const parent = await storage.getComment(parentId);
          if (!parent || parent.pageId !== pageId) {
            return res.status(400).json({ message: 'Invalid comment data' });
          }
        }

        // A thread may be anchored to a block of this page's stored blocks; a reply is never
        // anchored (it belongs to its thread). The excerpt comes from the stored block.
        if (req.body.blockId !== undefined && req.body.blockId !== null) {
          const blockId = req.body.blockId;
          if (parentId !== null || typeof blockId !== 'string' || blockId.length === 0) {
            return res.status(400).json({ message: 'Invalid comment data' });
          }
          if (blockId.length > BLOCK_ID_MAX) {
            return res.status(400).json({ message: 'Invalid comment data' });
          }
          const block = findBlock(blocksOfPage(await storage.getWikiPage(pageId)), blockId);
          if (!block) return res.status(400).json({ message: 'Invalid comment data' });
          commentData.blockId = blockId;
          commentData.blockExcerpt = blockExcerptOf(block);
        }

        // Mentions are validated and notifications decided before anything is written. When that
        // cannot be done for a member's comment, nothing is stored and the client keeps the draft.
        const page = await storage.getWikiPage(pageId);
        let plan = failClosedPlan(commentData.content);
        if (page) {
          const actorIsMember = await isActiveOrganizationMember(
            authorUserId,
            Number(page.organizationId)
          );
          try {
            plan = await planCommentNotifications(storage, {
              page: {
                id: page.id,
                title: page.title,
                organizationId: Number(page.organizationId),
                createdByUserId: page.createdByUserId ?? null,
              },
              actorUserId: authorUserId,
              actorIsMember,
              content: commentData.content,
              parentId,
            });
          } catch (error) {
            logger.error('Failed to plan comment notifications', {
              pageId,
              code: failureCode(error),
            });
            if (actorIsMember) return res.status(503).json(commentsUnavailable);
            // A commenter outside the organization: stored without live mentions, nobody notified.
          }
        }
        commentData.content = plan.content;
        const drafts = featureFlags.FEATURE_NOTIFICATIONS ? plan.notifications : [];

        let comment;
        let created: Notification[] = [];
        if (drafts.length === 0) {
          comment = await storage.createComment(commentData);
        } else {
          const written = await storage.createCommentWithNotifications(commentData, drafts);
          comment = written.comment;
          created = written.notifications;
        }

        // Realtime delivery after the commit; a failure to emit never reaches the commenter.
        for (const notification of created) {
          emitNotificationEvent('notification:new', notification).catch((emitErr) => {
            logger.warn('Socket emit failed for comment notification', {
              code: failureCode(emitErr),
            });
          });
        }

        // Trigger workflows for comment_added event
        if (page) {
          triggerWorkflows('comment_added', {
            id: comment.id,
            content: comment.content,
            author: comment.author,
            pageId: page.id,
            pageTitle: page.title,
            teamId: page.teamId,
          }).catch((error) => {
            logger.error('Failed to trigger workflows for comment_added:', {
              commentId: comment.id,
              pageId: page.id,
              error: error instanceof Error ? error.message : 'Unknown error',
            });
          });
        }

        res.status(201).json(publicComment(comment));
      } catch (error) {
        res.status(400).json(failureBody('Invalid comment data', error));
      }
    }
  );

  // Resolve or reopen a thread. Whoever may comment on the page may do either (viewers and
  // callers who cannot read the page may not); a top-level comment only; a live page only.
  // Repeating a request changes nothing. Neither sends a notification.
  const resolveRoute = (resolve: boolean) => async (req: AuthRequest, res: Response) => {
    try {
      const id = Number(req.params.id);
      const userId = Number((req.user as any)?.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: 'Invalid comment ID' });
      }
      const existing = await storage.getComment(id);
      if (!existing) return res.status(404).json({ message: 'Comment not found' });
      // A caller who cannot view the comment's page is answered as for an unknown comment.
      if (!(await storage.checkPagePermission(userId, existing.pageId, 'viewer'))) {
        return res.status(404).json({ message: 'Comment not found' });
      }
      // A comment of a page in the trash is not changed
      if (!(await storage.getWikiPage(existing.pageId))) {
        return res.status(404).json({ message: 'Page not found' });
      }
      if (!(await storage.checkPagePermission(userId, existing.pageId, 'commenter'))) {
        return res.status(403).json({ message: 'Insufficient permissions: commenter required' });
      }
      if (existing.parentId != null) {
        return res.status(400).json({ message: 'Only a top-level comment can be resolved' });
      }
      const updated = await storage.setCommentResolved(id, resolve ? userId : null);
      if (!updated) return res.status(404).json({ message: 'Comment not found' });
      const resolvedBy =
        updated.resolvedAt && updated.resolvedByUserId != null
          ? ((await storage.getAccountDisplayName(updated.resolvedByUserId)) ?? 'Unknown User')
          : updated.resolvedAt
            ? 'Unknown User'
            : null;
      res.json({ id: updated.id, resolvedAt: updated.resolvedAt ?? null, resolvedBy });
    } catch (error) {
      logger.error('Failed to change a comment thread state', { code: failureCode(error) });
      res.status(500).json({ message: 'Server error' });
    }
  };
  app.post('/api/comments/:id/resolve', authMiddleware, rlCommentEdit, resolveRoute(true));
  app.post('/api/comments/:id/reopen', authMiddleware, rlCommentEdit, resolveRoute(false));

  app.put('/api/comments/:id', authMiddleware, rlCommentEdit, async (req: AuthRequest, res) => {
    try {
      const id = parseInt(req.params.id);
      const userId = (req.user as any)?.id;

      // Look up the comment to verify ownership
      const existing = await storage.getComment(id);
      if (!existing) {
        return res.status(404).json({ message: 'Comment not found' });
      }

      // A caller who cannot view the comment's page is answered as for an unknown comment. The
      // author may then edit only while they may still comment on the page (the level creating
      // a comment requires); anyone else who can view the page is refused.
      if (!(await storage.checkPagePermission(userId, existing.pageId, 'viewer'))) {
        return res.status(404).json({ message: 'Comment not found' });
      }
      // A comment of a page in the trash is not changed
      if (!(await storage.getWikiPage(existing.pageId))) {
        return res.status(404).json({ message: 'Page not found' });
      }
      const isOwner = existing.authorUserId != null && existing.authorUserId === userId;
      if (!isOwner) {
        return res.status(403).json({ message: 'Only the comment author can edit this comment' });
      }
      if (!(await storage.checkPagePermission(userId, existing.pageId, 'commenter'))) {
        return res.status(404).json({ message: 'Comment not found' });
      }

      // updateCommentSchema already strips author/authorUserId to prevent identity tampering
      const updateData = updateCommentSchema.parse(req.body);
      // Edited text keeps only mention tokens that name a current reader of the page, and a
      // member's edit notifies each eligible account it newly mentions (`mention`, once per
      // edit, never for a token that was already there). Notifications already sent are not
      // rewritten. An edit by an account outside the organization keeps no token.
      let drafts: Awaited<ReturnType<typeof planEditNotifications>>['notifications'] = [];
      if (
        typeof updateData.content === 'string' &&
        extractMentionIds(updateData.content).length > 0
      ) {
        const page = await storage.getWikiPage(existing.pageId);
        let plan = failClosedPlan(updateData.content);
        if (page) {
          const actorIsMember = await isActiveOrganizationMember(
            userId,
            Number(page.organizationId)
          );
          try {
            plan = await planEditNotifications(storage, {
              page: {
                id: page.id,
                title: page.title,
                organizationId: Number(page.organizationId),
                createdByUserId: page.createdByUserId ?? null,
              },
              actorUserId: userId,
              actorIsMember,
              content: updateData.content,
              previousContent: existing.content,
            });
          } catch (error) {
            logger.error('Failed to plan comment edit', { code: failureCode(error) });
            if (actorIsMember) return res.status(503).json(commentsUnavailable);
          }
        }
        updateData.content = plan.content;
        if (featureFlags.FEATURE_NOTIFICATIONS) drafts = plan.notifications;
      }
      let comment;
      let created: Notification[] = [];
      if (drafts.length === 0) {
        comment = await storage.updateComment(id, updateData);
      } else {
        const written = await storage.updateCommentWithNotifications(id, updateData, drafts);
        comment = written.comment;
        created = written.notifications;
      }
      for (const notification of created) {
        emitNotificationEvent('notification:new', notification).catch((emitErr) => {
          logger.warn('Socket emit failed for comment notification', {
            code: failureCode(emitErr),
          });
        });
      }

      if (!comment) {
        return res.status(404).json({ message: 'Comment not found' });
      }

      res.json(publicComment(comment));
    } catch (error) {
      res.status(400).json(failureBody('Invalid update data', error));
    }
  });

  app.delete('/api/comments/:id', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const id = parseInt(req.params.id);
      const userId = (req.user as any)?.id;

      // Look up the comment to verify ownership
      const existing = await storage.getComment(id);
      if (!existing) {
        return res.status(404).json({ message: 'Comment not found' });
      }

      // A caller who cannot view the comment's page is answered as for an unknown comment. The
      // author may then delete only while they may still comment on the page; anyone else needs
      // to be a page editor.
      if (!(await storage.checkPagePermission(userId, existing.pageId, 'viewer'))) {
        return res.status(404).json({ message: 'Comment not found' });
      }
      // A comment of a page in the trash is not changed
      if (!(await storage.getWikiPage(existing.pageId))) {
        return res.status(404).json({ message: 'Page not found' });
      }
      const isOwner = existing.authorUserId != null && existing.authorUserId === userId;
      if (isOwner) {
        if (!(await storage.checkPagePermission(userId, existing.pageId, 'commenter'))) {
          return res.status(404).json({ message: 'Comment not found' });
        }
      } else if (!(await storage.checkPagePermission(userId, existing.pageId, 'editor'))) {
        return res.status(403).json({
          message: 'Only the comment author or a page editor can delete this comment',
        });
      }

      const deleted = await storage.deleteComment(id);

      if (!deleted) {
        return res.status(404).json({ message: 'Comment not found' });
      }

      res.json({ message: 'Comment deleted successfully' });
    } catch (error) {
      res.status(400).json({ message: 'Invalid comment ID' });
    }
  });

  // ==================== Page Permissions API ====================

  // Get all permissions for a page
  app.get('/api/pages/:id/permissions', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const pageId = parsePageIdParam(req.params.id);
      if (pageId === null) return res.status(404).json({ message: 'Page not found' });

      // Check if user has owner permission to view permissions
      const hasOwnerPermission = await storage.checkPagePermission(req.user?.id, pageId, 'owner');
      if (!hasOwnerPermission) {
        return res.status(403).json({ message: 'Only page owners can view permissions' });
      }

      const permissions = await storage.getPagePermissions(pageId);
      res.json(permissions);
    } catch (error) {
      res.status(500).json(failureBody('Failed to get permissions', error));
    }
  });

  // Add or update a permission for a page
  app.post('/api/pages/:id/permissions', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const pageId = parsePageIdParam(req.params.id);
      if (pageId === null) return res.status(404).json({ message: 'Page not found' });

      // Check if user has owner permission to manage permissions
      const hasOwnerPermission = await storage.checkPagePermission(req.user?.id, pageId, 'owner');
      if (!hasOwnerPermission) {
        return res.status(403).json({ message: 'Only page owners can manage permissions' });
      }
      // Access to a page in the trash is not granted (removing a grant stays possible)
      if (!(await storage.getWikiPage(pageId))) {
        return res.status(404).json({ message: 'Page not found' });
      }

      // A user or team at any level, or the public at viewer or commenter (never above)
      const parsedGrant = parsePermissionGrant(req.body);
      if (!parsedGrant) {
        return res.status(400).json({ message: 'Invalid permission data' });
      }
      const permissionData = {
        pageId,
        entityType: parsedGrant.entityType,
        entityId: parsedGrant.entityId,
        permission: parsedGrant.permission,
        grantedBy: req.user?.id,
      };

      // Users and teams of another organization cannot be granted anything (issue #124 X1).
      // The answer does not tell them apart from unknown ids.
      if (
        !(await storage.isGranteeInPageOrganization(
          pageId,
          permissionData.entityType,
          permissionData.entityId
        ))
      ) {
        return res.status(400).json({ message: 'Unknown user or team' });
      }

      // Public access is one row that names nobody; setting it replaces all the page's public rows
      const permission =
        permissionData.entityType === 'public'
          ? await storage.setPagePublicAccess(
              pageId,
              permissionData.permission as 'viewer' | 'commenter',
              req.user?.id
            )
          : await storage.addPagePermission(permissionData);
      // The grantee's open sessions (every member of a granted team) check again now
      await notifyGrantChanged(storage, permissionData);
      if (permissionData.entityType === 'public') await notifyPublicAccessChanged(pageId);
      await recordAuditEvent(storage, {
        actorUserId: req.user?.id ? Number(req.user.id) : null,
        actorEmail: req.user?.email ?? null,
        eventType: 'page.permission.granted',
        targetType: 'permission',
        targetId: permission?.id ?? pageId,
        ...requestAuditContext(req),
        metadata: {
          pageId,
          entityType: permissionData.entityType,
          entityId: permissionData.entityId ?? null,
          permission: permissionData.permission,
        },
      });
      res.status(201).json(permission);
    } catch (error) {
      res.status(400).json(failureBody('Invalid permission data', error));
    }
  });

  // Remove a permission from a page
  app.delete(
    '/api/pages/:id/permissions/:permissionId',
    authMiddleware,
    async (req: AuthRequest, res) => {
      try {
        const pageId = parsePageIdParam(req.params.id);
        if (pageId === null) return res.status(404).json({ message: 'Page not found' });
        const permissionId = parseInt(req.params.permissionId);

        // Check if user has owner permission to manage permissions
        const hasOwnerPermission = await storage.checkPagePermission(req.user?.id, pageId, 'owner');
        if (!hasOwnerPermission) {
          return res.status(403).json({ message: 'Only page owners can manage permissions' });
        }

        // Only a permission of this page: owning one page grants nothing on another
        // (read first, only to know whom to tell; failing to read never blocks the removal)
        let existing: PagePermission | undefined;
        try {
          existing = (await storage.getPagePermissions(pageId))?.find(
            (grant: PagePermission) => grant.id === permissionId
          );
        } catch {
          existing = undefined;
        }
        // Removing a public row removes every public row of the page
        const deleted =
          existing?.entityType === 'public'
            ? (await storage.setPagePublicAccess(pageId, null), true)
            : await storage.removePagePermission(pageId, permissionId);
        if (!deleted) {
          return res.status(404).json({ message: 'Permission not found' });
        }
        // The removed grantee's open sessions (every member of a removed team) check again now
        if (existing) await notifyGrantChanged(storage, existing);
        if (existing?.entityType === 'public') await notifyPublicAccessChanged(pageId);

        await recordAuditEvent(storage, {
          actorUserId: req.user?.id ? Number(req.user.id) : null,
          actorEmail: req.user?.email ?? null,
          eventType: 'page.permission.revoked',
          targetType: 'permission',
          targetId: permissionId,
          ...requestAuditContext(req),
          metadata: {
            pageId,
            entityType: existing?.entityType ?? null,
          },
        });
        res.json({ message: 'Permission removed successfully' });
      } catch (error) {
        res.status(500).json(failureBody('Failed to remove permission', error));
      }
    }
  );

  // ==================== Public Links API ====================

  // Share links are managed by the owner of the page in the path, and only through that page
  const requireShareOwner = pageOwnerGate(storage);

  // Get all public links for a page
  app.get(
    '/api/pages/:id/share',
    authMiddleware,
    requireShareOwner,
    async (req: AuthRequest, res) => {
      try {
        const pageId = checkedPageId(res);

        // The password hash never leaves the server: the answer says whether a link has one
        const links = await storage.getPagePublicLinks(pageId);
        res.json(links.map(toShareLink));
      } catch (error) {
        res.status(500).json(failureBody('Failed to get share links', error));
      }
    }
  );

  // Create a public link for a page
  app.post(
    '/api/pages/:id/share',
    authMiddleware,
    requireShareOwner,
    async (req: AuthRequest, res) => {
      try {
        const pageId = checkedPageId(res);

        // A public link, like a public grant, carries viewer or commenter at most
        const linkPermission = req.body.permission ?? 'viewer';
        if (!(PUBLIC_GRANT_LEVELS as readonly string[]).includes(linkPermission)) {
          return res.status(400).json({ message: 'Invalid permission data' });
        }

        // Generate random token
        const token = storage.generatePublicLinkToken();

        // Hash password if provided
        let hashedPassword: string | undefined;
        if (req.body.password) {
          hashedPassword = await bcrypt.hash(req.body.password, 10);
        }

        const linkData = {
          pageId,
          token,
          password: hashedPassword,
          permission: linkPermission,
          expiresAt: req.body.expiresAt ? new Date(req.body.expiresAt) : undefined,
          createdBy: req.user?.id,
        };

        const link = await storage.createPublicLink(linkData);

        await recordAuditEvent(storage, {
          actorUserId: req.user?.id ? Number(req.user.id) : null,
          actorEmail: req.user?.email ?? null,
          eventType: 'page.public_link.created',
          targetType: 'public_link',
          targetId: link?.id ?? pageId,
          ...requestAuditContext(req),
          metadata: {
            pageId,
            permission: linkPermission,
            hasPassword: Boolean(hashedPassword),
          },
        });
        // Don't send password hash to client
        res.status(201).json(toShareLink(link));
      } catch (error) {
        res.status(400).json(failureBody('Failed to create share link', error));
      }
    }
  );

  // Delete a public link
  app.delete(
    '/api/pages/:id/share/:token',
    authMiddleware,
    requireShareOwner,
    async (req: AuthRequest, res) => {
      try {
        const pageId = checkedPageId(res);
        const token = req.params.token;

        // Only a link of the page in the path, and only by an owner of that page
        const deleted = await storage.deletePublicLinkForPage(pageId, token);
        if (!deleted) {
          return res.status(404).json({ message: 'Share link not found' });
        }

        await recordAuditEvent(storage, {
          actorUserId: req.user?.id ? Number(req.user.id) : null,
          actorEmail: req.user?.email ?? null,
          eventType: 'page.public_link.revoked',
          targetType: 'public_link',
          targetId: pageId,
          ...requestAuditContext(req),
          metadata: { pageId },
        });
        res.json({ message: 'Share link deleted successfully' });
      } catch (error) {
        res.status(500).json(failureBody('Failed to delete share link', error));
      }
    }
  );

  // Access a page via public link
  app.get('/api/share/:token', async (req, res) => {
    try {
      const token = req.params.token;
      const password = req.query.password as string | undefined;

      // Verify the link
      const verification = await storage.verifyPublicLink(token, password);

      if (!verification.valid) {
        return res.status(verification.notFound ? 404 : 403).json({
          message: verification.error,
          ...(verification.expired && { code: 'link_expired' }),
        });
      }

      const link = verification.link!;

      // Get the page
      const page = await storage.getWikiPage(link.pageId);
      if (!page) {
        return res.status(404).json({ message: 'Page not found' });
      }

      // Return page with permission level
      res.json({
        page,
        permission: effectivePublicLevel(link.permission) ?? 'viewer',
        isPublicLink: true,
      });
    } catch (error) {
      res.status(500).json(failureBody('Failed to access shared page', error));
    }
  });

  // Verify public link password (for password-protected links)
  app.post('/api/share/:token/verify', async (req, res) => {
    try {
      const token = req.params.token;
      const password = req.body.password;

      const verification = await storage.verifyPublicLink(token, password);

      if (!verification.valid) {
        return res.status(verification.notFound ? 404 : 403).json({
          valid: false,
          message: verification.error,
          ...(verification.expired && { code: 'link_expired' }),
        });
      }

      res.json({
        valid: true,
        permission: effectivePublicLevel(verification.link?.permission) ?? 'viewer',
      });
    } catch (error) {
      res.status(500).json({ valid: false, message: 'Verification failed' });
    }
  });

  // Members API (see unified team-aware routes below)

  // Sub-pages API (nested pages)
  app.get(
    '/api/pages/:id/children',
    optionalAuth,
    requirePagePermission('viewer'),
    async (req: AuthRequest, res) => {
      try {
        const parentId = parseInt(req.params.id);
        // Reading the parent does not grant reading its children: list only readable ones.
        const children = await storage.getReadableChildPages(parentId, req.user?.id);
        res.json(children);
      } catch (error) {
        console.error('Error fetching sub-pages:', error);
        res.status(500).json({ error: 'Failed to fetch sub-pages' });
      }
    }
  );

  // Move a page in the tree (issue #103 E5): under `parentId` (null = root), right after the
  // sibling `afterId` (null = first). Needs editor on the page and on the new parent; the parent
  // must be in the same team (or both personal) and not below the page. Only the siblings the
  // caller can read are renumbered.
  const moveSchema = z
    .object({
      parentId: z.number().int().positive().nullable(),
      afterId: z.number().int().positive().nullable().default(null),
    })
    .strict();

  app.post(
    '/api/pages/:id/move',
    requireAuthIfEnabled,
    requirePagePermission('editor'),
    async (req: AuthRequest, res) => {
      const id = parseInt(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: 'Invalid page ID' });
      }
      const parsed = moveSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json(failureBody('Invalid move', parsed.error));
      }
      const { parentId, afterId } = parsed.data;
      try {
        const page = await storage.getWikiPage(id);
        if (!page || page.deletedAt) return res.status(404).json({ message: 'Page not found' });
        const teamId = page.teamId ?? null;
        if (parentId !== null) {
          const refused = await checkParent(pageTreeStore, req.user?.id, parentId, {
            id,
            teamId,
          });
          if (refused) return res.status(refused.status).json({ message: refused.message });
        }
        const siblings = await storage.getReadableSiblingIds(req.user?.id, parentId, teamId);
        if (afterId !== null && (afterId === id || !siblings.includes(afterId))) {
          return res.status(400).json({ message: '옮길 위치가 올바르지 않습니다' });
        }
        const ordered = orderWithMove(siblings, id, afterId);
        await storage.placePageInTree(id, parentId, ordered);
        await recordAuditEvent(storage, {
          organizationId: page.organizationId,
          actorUserId: req.user?.id ? Number(req.user.id) : null,
          actorEmail: req.user?.email ?? null,
          eventType: 'page.moved',
          targetType: 'page',
          targetId: id,
          ...requestAuditContext(req),
          metadata: { parentId },
        });
        res.json({ id, parentId, position: ordered.indexOf(id) });
      } catch (error) {
        logger.error('Page move failed', { pageId: id, error: (error as Error)?.message });
        res.status(500).json({ message: 'Failed to move page' });
      }
    }
  );

  // Page tree for the sidebar (issue #103 E5). Nested pages in sibling order, limited to what
  // the caller may list. `teamId` limits the tree to one team (members only) and
  // `scope=personal` to team-less pages; without either it spans the caller's teams and team-less
  // pages. A readable page under an unreadable parent is listed at the root (decision D4).
  app.get('/api/page-tree', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const teamParam = req.query.teamId as string | undefined;
      const personalOnly = req.query.scope === 'personal';
      let teamId: number | undefined;

      if (teamParam && teamParam !== 'null') {
        const team = readTeamIdQuery(teamParam);
        if (!team.ok || team.id === undefined) {
          return res.status(400).json({ message: 'Invalid team ID' });
        }
        teamId = team.id;
        if (!req.user?.id) {
          return res.status(401).json({ message: 'Authentication required' });
        }
        const userTeamIds = await storage.getUserTeamIds(req.user.id);
        if (!userTeamIds.includes(teamId)) {
          return res.status(403).json({ message: 'You are not a member of this team' });
        }
      } else if (!req.user?.id && config.enforceAuthForWrites) {
        // Unauthenticated: in production reject, in development list only open team-less pages.
        return res.status(401).json({ message: 'Authentication required' });
      }

      const rows = await storage.getReadablePageTreeRows(
        req.user?.id,
        { teamId, personalOnly: personalOnly || teamParam === 'null' },
        req.user?.id ? undefined : ANONYMOUS_PAGE_VIEWER
      );
      res.json(buildPageTree(rows));
    } catch (error) {
      console.error('Error fetching page tree:', error);
      res.status(500).json({ error: 'Failed to fetch page tree' });
    }
  });

  // ==================== Page links (issue #103 E6) ====================

  // What a `[[page:<id>]]` link shows: the target's current title and icon when the caller may
  // read it, otherwise only `accessible: false`. Missing, trashed and unreadable targets get the
  // same answer, so a link reveals nothing about a page the caller cannot open. Embeds
  // (`![[page:<id>]]`, #135) use the same rule (routes/page-embeds.ts).
  // A readable target also gets its hover card (issue #133): a plain-text excerpt of its content
  // and its last update time. Links inside the excerpt are named only for pages the caller may
  // read by id (the rule of this route), others read "[링크]".
  app.get('/api/pages/:id/link-preview', optionalAuth, async (req: AuthRequest, res) => {
    const id = parseInt(req.params.id, 10);
    if (!isPageId(id)) {
      return res.status(400).json({ message: 'Invalid page ID' });
    }
    try {
      const page = await readableLinkTarget(storage, req.user?.id, id);
      if (!page) return res.json({ id, accessible: false });
      const draft = draftPageExcerpt(page.content);
      const linkIds = excerptLinkIds(draft);
      const titles = new Map<number, string>();
      if (linkIds.length > 0) {
        const viewer = await storage.getPageViewer(req.user?.id);
        for (const target of await storage.resolveReadablePageLinks(viewer, linkIds)) {
          titles.set(target.id, target.title);
        }
      }
      res.json({
        id,
        accessible: true,
        title: page.title,
        slug: page.slug,
        icon: page.icon ?? null,
        excerpt: renderPageExcerpt(draft, titles),
        updatedAt: page.updatedAt,
      });
    } catch (error) {
      logger.error('Link preview failed', { pageId: id, error: (error as Error)?.message });
      res.status(500).json({ message: 'Failed to load link' });
    }
  });

  // "이 문서를 링크한 문서": live pages linking here that the caller may list.
  app.get(
    '/api/pages/:id/backlinks',
    optionalAuth,
    requirePagePermission('viewer'),
    async (req: AuthRequest, res) => {
      const id = parseInt(req.params.id, 10);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ message: 'Invalid page ID' });
      }
      try {
        res.json(await storage.getReadableBacklinks(req.user?.id, id));
      } catch (error) {
        logger.error('Backlinks failed', { pageId: id, error: (error as Error)?.message });
        res.status(500).json({ message: 'Failed to load backlinks' });
      }
    }
  );

  // Link picker: pages whose title matches `q` that the caller may read, in the team
  // `teamId` (members only) or among personal pages (`scope=personal`).
  app.get('/api/page-links/search', requireAuthIfEnabled, async (req: AuthRequest, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 200) : '';
    const teamParam = req.query.teamId as string | undefined;
    let teamId: number | undefined;
    if (teamParam) {
      const team = readTeamIdQuery(teamParam);
      if (!team.ok || team.id === undefined) {
        return res.status(400).json({ message: 'Invalid team ID' });
      }
      teamId = team.id;
      const userTeamIds = req.user?.id ? await storage.getUserTeamIds(req.user.id) : [];
      if (!userTeamIds.includes(teamId)) {
        return res.status(403).json({ message: 'You are not a member of this team' });
      }
    }
    try {
      const results = await storage.searchLinkTargets(
        req.user?.id,
        teamId !== undefined ? { teamId } : { personalOnly: true },
        q
      );
      res.json(results);
    } catch (error) {
      logger.error('Link search failed', { error: (error as Error)?.message });
      res.status(500).json({ message: 'Failed to search pages' });
    }
  });

  // File Upload API. The team is a multipart field, so the membership check runs after the
  // multipart parser (files stay in memory until the handler saves them); before it, the check
  // saw no body and a file could be saved under any team. A session is always required: the
  // file is recorded under the uploader's organization (issue #124 X1b).
  app.post(
    '/api/upload',
    rlUpload,
    authMiddleware,
    upload.array('files', 5),
    requireTeamMembership,
    async (req: any, res) => {
      try {
        if (!req.files || !Array.isArray(req.files) || req.files.length === 0) {
          return res.status(400).json({ message: 'No files uploaded' });
        }

        const userId = Number(req.user?.id);
        const organizationId = await storage.getUserOrganizationId(userId);
        if (organizationId === null || organizationId === undefined) {
          return organizationRequired(req, res);
        }

        // The team requireTeamMembership resolved and checked (from the query, the body or a
        // team name), stored as its numeric id; never the raw field.
        const teamId: string | undefined =
          req.checkedTeamId !== undefined ? String(req.checkedTeamId) : undefined;
        const owner = { organizationId, uploadedBy: userId };
        const uploadedFiles = await Promise.all(
          req.files.map((file: any) => processUploadedFile(file, teamId, owner))
        );

        res.status(201).json({
          message: `${uploadedFiles.length} file(s) uploaded successfully`,
          files: uploadedFiles,
        });
      } catch (error: any) {
        console.error('Upload error:', error);
        res.status(400).json({
          message: 'Upload failed',
          error: error.message,
        });
      }
    }
  );

  // May the signed-in caller read or delete this upload (issue #124 X1b)? Answers the refusal
  // itself and returns false when not. The rule is checkUploadAccess; any failing lookup denies.
  async function authorizeUploadAccess(
    req: AuthRequest,
    res: Response,
    filename: string,
    isImg: boolean
  ): Promise<boolean> {
    const userId = Number(req.user?.id);
    if (!Number.isInteger(userId) || userId <= 0) {
      res.status(401).json({ message: 'Authentication required' });
      return false;
    }
    const meta = await getFileMeta(filename, isImg);
    if (!meta) {
      res.status(403).json({ message: 'File metadata unavailable' });
      return false;
    }
    const organizationId = await storage.getUserOrganizationId(userId);
    if (organizationId === null || organizationId === undefined) {
      organizationRequired(req, res);
      return false;
    }
    const access = await checkUploadAccess(
      meta,
      { organizationId, teamIds: await storage.getUserTeamIds(userId) },
      {
        defaultOrganizationId: () => storage.getDefaultOrganizationId(),
        teamByName: async (name) => {
          const team = await storage.getTeamByName(name);
          return team
            ? { id: Number(team.id), organizationId: Number(team.organizationId) }
            : undefined;
        },
      }
    );
    if (access !== 'allowed') {
      res.status(403).json({ message: 'You are not a member of this team' });
      return false;
    }
    return true;
  }

  // Serve uploaded images
  app.get('/api/uploads/images/:filename', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const { filename } = req.params;
      if (!isSafeUploadFilename(filename)) {
        return res.status(400).json({ message: 'Invalid filename' });
      }

      if (!(await authorizeUploadAccess(req, res, filename, true))) return;

      const fileInfo = await getFileInfo(filename, true);

      if (!fileInfo || !existsSync(fileInfo.path)) {
        return res.status(404).json({ message: 'Image not found' });
      }

      // Set appropriate headers
      res.setHeader('Content-Type', fileInfo.mimetype);
      res.setHeader('Content-Length', fileInfo.size);
      res.setHeader('Cache-Control', 'private, max-age=3600');

      res.sendFile(path.resolve(fileInfo.path));
    } catch (error) {
      res.status(500).json({ message: 'Error serving image' });
    }
  });

  // Serve uploaded files
  app.get('/api/uploads/files/:filename', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const { filename } = req.params;
      if (!isSafeUploadFilename(filename)) {
        return res.status(400).json({ message: 'Invalid filename' });
      }

      if (!(await authorizeUploadAccess(req, res, filename, false))) return;

      const fileInfo = await getFileInfo(filename, false);

      if (!fileInfo || !existsSync(fileInfo.path)) {
        return res.status(404).json({ message: 'File not found' });
      }

      // Set appropriate headers
      res.setHeader('Content-Type', fileInfo.mimetype);
      res.setHeader('Content-Length', fileInfo.size);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

      res.sendFile(path.resolve(fileInfo.path));
    } catch (error) {
      res.status(500).json({ message: 'Error serving file' });
    }
  });

  // List uploaded files
  app.get('/api/uploads', authMiddleware, requireTeamMembership, async (req: AuthRequest, res) => {
    try {
      // A team's files carry its numeric id, or (older uploads) its name.
      const listTeam = async (id: number) => {
        // A legacy sidecar holding a team name is the default organization's (D5): the name
        // counts only for a team of that organization.
        const team = await storage.getTeam(id);
        const legacy =
          team?.name && Number(team.organizationId) === (await storage.getDefaultOrganizationId());
        return listUploadedFiles(String(id), legacy ? [team!.name] : []);
      };
      const teamId = req.checkedTeamId;

      if (teamId === undefined) {
        // No team specified: scope to the user's teams to prevent full data leak
        const userTeamIds = (req as any).userTeamIds as number[] | undefined;
        if (userTeamIds && userTeamIds.length > 0) {
          const allLists = await Promise.all(userTeamIds.map((tid) => listTeam(tid)));
          return res.json({
            images: allLists.flatMap((l) => l.images),
            files: allLists.flatMap((l) => l.files),
          });
        }
        return res.json({ images: [], files: [] });
      }

      res.json(await listTeam(teamId));
    } catch (error) {
      res.status(500).json({ message: 'Error listing files' });
    }
  });

  // Delete uploaded file. Needs a session and the same access as reading it: a team's file is
  // deleted by that team's members, a team-less file by accounts of its organization, a file
  // without readable ownership by nobody (issue #124 X1b).
  app.delete('/api/uploads/:type/:filename', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const { type, filename } = req.params;
      const isImg = type === 'images';

      if (type !== 'images' && type !== 'files') {
        return res.status(400).json({ message: 'Invalid file type' });
      }
      // The name is one path segment of an upload, nothing else (a decoded parameter can hold
      // separators). Checked before any lookup or file-system call.
      if (!isSafeUploadFilename(filename)) {
        return res.status(400).json({ message: 'Invalid filename' });
      }

      if (!(await authorizeUploadAccess(req, res, filename, isImg))) return;

      const deleted = await deleteUploadedFile(filename, isImg);

      if (!deleted) {
        return res.status(404).json({ message: 'File not found' });
      }

      res.json({ message: 'File deleted successfully' });
    } catch (error) {
      res.status(500).json({ message: 'Error deleting file' });
    }
  });

  if (featureFlags.FEATURE_ADMIN) {
    // Whether the signed-in user is a platform admin (the admin panel asks before showing itself).
    // Admins sign in with their own account; there is no shared admin password (issue #124 X0).
    app.get('/api/admin/session', rlAdmin, requireAdmin, (_req, res) => {
      res.json({ admin: true });
    });

    // Directory password verification: for a signed-in account, with a small per-account
    // allowance. Directories belong to no organization, so the lookup is by name.
    const rlDirectoryVerify = buildAccountRateLimiter({ windowMs: 60_000, max: 10 });
    app.post('/api/directory/verify', authMiddleware, rlDirectoryVerify, async (req, res) => {
      try {
        const { directoryName, password } = req.body ?? {};
        if (typeof directoryName !== 'string' || typeof password !== 'string') {
          return res.json({ success: false });
        }
        const isValid = await storage.verifyDirectoryPassword(directoryName, password);
        res.json({ success: isValid });
      } catch (error) {
        res.status(500).json({ message: 'Server error' });
      }
    });

    // Admin Directory Management
    app.get('/api/admin/directories', rlAdmin, requireAdmin, async (req, res) => {
      try {
        const directories = await storage.getDirectories();
        res.json(directories.map(directoryAnswer));
      } catch (error) {
        res.status(500).json({ message: 'Server error' });
      }
    });

    app.post('/api/admin/directories', rlAdmin, requireAdmin, async (req, res) => {
      try {
        const validatedData = insertDirectorySchema.parse(req.body);
        const directory = await storage.createDirectory(validatedData);
        res.status(201).json(directoryAnswer(directory));
      } catch (error) {
        res.status(400).json({ message: 'Invalid directory data' });
      }
    });

    app.patch('/api/admin/directories/:id', rlAdmin, requireAdmin, async (req, res) => {
      try {
        const id = parseInt(req.params.id);
        const validatedData = updateDirectorySchema.parse(req.body);
        const directory = await storage.updateDirectory(id, validatedData);
        if (!directory) {
          return res.status(404).json({ message: 'Directory not found' });
        }
        res.json(directoryAnswer(directory));
      } catch (error) {
        res.status(400).json({ message: 'Invalid directory data' });
      }
    });

    app.delete('/api/admin/directories/:id', rlAdmin, requireAdmin, async (req, res) => {
      try {
        const id = parseInt(req.params.id);
        const deleted = await storage.deleteDirectory(id);
        if (!deleted) {
          return res.status(404).json({ message: 'Directory not found' });
        }
        res.status(204).send();
      } catch (error) {
        res.status(500).json({ message: 'Server error' });
      }
    });
  }

  // Dashboard API
  app.get(
    '/api/dashboard/overview',
    requireAuthIfEnabled,
    requireTeamMembership,
    async (req: AuthRequest, res) => {
      try {
        const userTeamIds: number[] = (req as any).userTeamIds ?? [];
        const overview = await storage.getDashboardOverview(userTeamIds);
        res.json(overview);
      } catch (error) {
        res.status(500).json({ message: 'Server error' });
      }
    }
  );

  app.get(
    '/api/dashboard/team/:teamId',
    requireAuthIfEnabled,
    requireTeamMembership,
    async (req: AuthRequest, res) => {
      try {
        const teamId = req.params.teamId;
        // Verify requester belongs to the team being queried
        const userTeamIds = (req as any).userTeamIds as number[] | undefined;
        if (userTeamIds && !userTeamIds.map(String).includes(teamId)) {
          return res.status(403).json({ message: 'You are not a member of this team' });
        }
        const stats = await storage.getTeamProgressStats(teamId);
        res.json(stats);
      } catch (error) {
        res.status(500).json({ message: 'Server error' });
      }
    }
  );

  app.get('/api/dashboard/member/:memberId', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const memberId = parseInt(req.params.memberId);
      const member = await storage.getMember(memberId);
      if (!member) {
        return res.status(404).json({ message: 'Member not found' });
      }

      const userTeamIds = req.user?.id ? await storage.getUserTeamIds(req.user.id) : [];
      if (!userTeamIds.includes(Number(member.teamId))) {
        return res.status(403).json({ message: 'You are not a member of this team' });
      }

      const stats = await storage.getMemberProgressStats(memberId);
      if (!stats) {
        return res.status(404).json({ message: 'Member stats not found' });
      }
      res.json(stats);
    } catch (error) {
      res.status(500).json({ message: 'Server error' });
    }
  });

  // Tasks API
  app.get('/api/tasks', optionalAuth, requireTeamMembership, async (req: AuthRequest, res) => {
    try {
      const teamId = req.query.teamId as string;
      const status = req.query.status as string;
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 50;
      const cursor = req.query.cursor as string | undefined;

      // If no teamId specified, scope to user's teams to prevent full data leak
      let tasks: Task[];
      if (!teamId) {
        const userTeamIds = (req as any).userTeamIds as number[] | undefined;
        if (userTeamIds && userTeamIds.length > 0) {
          const allTasks = await Promise.all(
            userTeamIds.map((id) => storage.getTasks(String(id), status))
          );
          tasks = allTasks.flat();
        } else {
          tasks = [];
        }
      } else {
        tasks = await storage.getTasks(teamId, status);
      }

      // Apply cursor-based pagination if cursor provided
      let paginatedTasks = tasks;
      if (cursor) {
        const cursorId = parseInt(cursor);
        const cursorIndex = tasks.findIndex((t) => t.id === cursorId);
        if (cursorIndex >= 0) {
          paginatedTasks = tasks.slice(cursorIndex + 1, cursorIndex + 1 + limit);
        }
      } else {
        paginatedTasks = tasks.slice(0, limit);
      }

      const hasMore = cursor
        ? tasks.length > tasks.findIndex((t) => t.id === parseInt(cursor)) + 1 + limit
        : tasks.length > limit;
      const nextCursor =
        hasMore && paginatedTasks.length > 0
          ? paginatedTasks[paginatedTasks.length - 1]?.id.toString()
          : null;

      res.json({
        tasks: paginatedTasks,
        pagination: {
          hasMore,
          nextCursor,
          count: paginatedTasks.length,
          total: tasks.length,
        },
      });
    } catch (error) {
      res.status(500).json({ message: 'Server error' });
    }
  });

  app.get('/api/tasks/:id', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const id = parseInt(req.params.id);
      const task = await storage.getTask(id);

      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      // Verify the requester belongs to the task's team
      if (task.teamId && req.user?.id) {
        const userTeamIds = await storage.getUserTeamIds(req.user.id);
        if (!userTeamIds.includes(Number(task.teamId))) {
          return res.status(403).json({ message: 'You are not a member of this team' });
        }
      } else if (task.teamId && config.enforceAuthForWrites) {
        return res.status(401).json({ message: 'Authentication required' });
      }

      res.json(task);
    } catch (error) {
      res.status(400).json({ message: 'Invalid task ID' });
    }
  });

  app.post(
    '/api/tasks',
    requireAuthIfEnabled,
    requireTeamMembership,
    async (req: AuthRequest, res) => {
      try {
        const taskData = insertTaskSchema.parse(normalizeTaskDueDate(req.body));
        const task = await storage.createTask(taskData);

        // Trigger workflows for task_created event
        triggerWorkflows('task_created', {
          id: task.id,
          title: task.title,
          description: task.description,
          status: task.status,
          priority: task.priority,
          assignedTo: task.assignedTo,
          dueDate: task.dueDate,
          teamId: task.teamId,
        }).catch((error) => {
          logger.error('Failed to trigger workflows for task_created:', {
            taskId: task.id,
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        });

        res.status(201).json(task);
      } catch (error) {
        res.status(400).json(failureBody('Invalid task data', error));
      }
    }
  );

  app.put('/api/tasks/:id', requireAuthIfEnabled, async (req: AuthRequest, res) => {
    try {
      const id = parseInt(req.params.id);

      // Get old task data first so auth checks happen before Zod schema parsing
      const oldTask = await storage.getTask(id);

      // Verify team membership before allowing update
      if (req.user?.id) {
        const userTeamIds = await storage.getUserTeamIds(req.user.id);
        // Check membership on the current team (if task has one)
        if (oldTask?.teamId && !userTeamIds.includes(Number(oldTask.teamId))) {
          return res.status(403).json({ message: 'You are not a member of this team' });
        }
        // Prevent cross-team reassignment ? validate new teamId regardless of whether
        // the original task was team-scoped (blocks moving global tasks to unauthorized teams)
        const rawNewTeamId = req.body.teamId;
        if (
          rawNewTeamId !== undefined &&
          rawNewTeamId !== null &&
          String(rawNewTeamId) !== String(oldTask?.teamId)
        ) {
          if (!userTeamIds.map(String).includes(String(rawNewTeamId))) {
            return res.status(403).json({ message: 'You are not a member of the target team' });
          }
        }
      }

      const updateData = updateTaskSchema.parse(normalizeTaskDueDate(req.body));

      const task = await storage.updateTask(id, updateData);

      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      // Trigger workflows for task_status_changed event
      if (oldTask && updateData.status && oldTask.status !== updateData.status) {
        triggerWorkflows('task_status_changed', {
          id: task.id,
          title: task.title,
          oldStatus: oldTask.status,
          newStatus: task.status,
          priority: task.priority,
          assignedTo: task.assignedTo,
          teamId: task.teamId,
        }).catch((error) => {
          logger.error('Failed to trigger workflows for task_status_changed:', {
            taskId: task.id,
            oldStatus: oldTask.status,
            newStatus: task.status,
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        });
      }

      // Trigger workflows for task_assigned event
      if (oldTask && updateData.assignedTo && oldTask.assignedTo !== updateData.assignedTo) {
        triggerWorkflows('task_assigned', {
          id: task.id,
          title: task.title,
          status: task.status,
          priority: task.priority,
          oldAssignee: oldTask.assignedTo,
          newAssignee: task.assignedTo,
          teamId: task.teamId,
        }).catch((error) => {
          logger.error('Failed to trigger workflows for task_assigned:', {
            taskId: task.id,
            oldAssignee: oldTask.assignedTo,
            newAssignee: task.assignedTo,
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        });
      }

      res.json(task);
    } catch (error) {
      res.status(400).json(failureBody('Invalid update data', error));
    }
  });

  app.delete('/api/tasks/:id', requireAuthIfEnabled, async (req: AuthRequest, res) => {
    try {
      const id = parseInt(req.params.id);

      // Verify team membership before allowing delete
      const task = await storage.getTask(id);
      if (task?.teamId && req.user?.id) {
        const userTeamIds = await storage.getUserTeamIds(req.user.id);
        if (!userTeamIds.includes(Number(task.teamId))) {
          return res.status(403).json({ message: 'You are not a member of this team' });
        }
      }

      const deleted = await storage.deleteTask(id);

      if (!deleted) {
        return res.status(404).json({ message: 'Task not found' });
      }

      res.json({ message: 'Task deleted successfully' });
    } catch (error) {
      res.status(400).json({ message: 'Invalid task ID' });
    }
  });

  app.patch('/api/tasks/:id/progress', requireAuthIfEnabled, async (req: AuthRequest, res) => {
    try {
      const id = parseInt(req.params.id);
      const { progress } = req.body;

      if (typeof progress !== 'number' || progress < 0 || progress > 100) {
        return res.status(400).json({ message: 'Progress must be a number between 0 and 100' });
      }

      // Verify team membership from the resource itself ? never trust request-supplied teamId
      const existingTask = await storage.getTask(id);
      if (!existingTask) {
        return res.status(404).json({ message: 'Task not found' });
      }
      if (existingTask.teamId && req.user?.id) {
        const userTeamIds = await storage.getUserTeamIds(req.user.id);
        if (!userTeamIds.includes(Number(existingTask.teamId))) {
          return res.status(403).json({ message: 'You are not a member of this team' });
        }
      } else if (existingTask.teamId && config.enforceAuthForWrites) {
        return res.status(401).json({ message: 'Authentication required' });
      }

      const task = await storage.updateTaskProgress(id, progress);

      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      res.json(task);
    } catch (error) {
      res.status(400).json({ message: 'Invalid progress data' });
    }
  });

  if (featureFlags.FEATURE_NOTIFICATIONS) {
    // Notifications API (WP0a). A notification is addressed to an account (users.id) and belongs
    // to the organization it was created in. The caller's account and organization come from the
    // session and from storage, never from the request; every storage call below takes both.
    // Anything that is not the caller's, including an unknown id, answers 404.
    const notificationNotFound = { message: 'Notification not found' };
    const noOrganization = { message: 'Your account does not belong to an organization' };

    // The account and organization a notification route acts for. Answers 401 without a session
    // and 403 without an organization (a failed lookup counts as none) and returns null, before
    // any notification row is read or written.
    const notificationScope = async (
      req: AuthRequest,
      res: Response
    ): Promise<{ userId: number; organizationId: number } | null> => {
      const userId = req.user?.id;
      if (!userId) {
        res.status(401).json({ message: 'Authentication required' });
        return null;
      }
      let organizationId: number | null | undefined = null;
      try {
        organizationId = await storage.getUserOrganizationId(userId);
      } catch {
        organizationId = null;
      }
      if (organizationId === null || organizationId === undefined) {
        res.status(403).json(noOrganization);
        return null;
      }
      return { userId, organizationId };
    };

    // Whether `userId`, in `organizationId`, may create a notification with this content: the
    // recipient is an active account of that organization, and every related record is one the
    // caller may read. Unknown records and records that cannot be read refuse alike.
    const mayCreateNotification = async (
      userId: number,
      organizationId: number,
      data: {
        recipientUserId: number;
        relatedPageId?: number | null;
        relatedTaskId?: number | null;
        relatedCommentId?: number | null;
      }
    ): Promise<boolean> => {
      const recipientOrganizationId = await storage.getNotificationRecipientOrganizationId(
        data.recipientUserId
      );
      if (recipientOrganizationId !== organizationId) return false;

      const readablePage = async (pageId: number): Promise<boolean> => {
        const page = await storage.getWikiPage(pageId);
        if (!page) return false;
        return (await storage.checkPagePermission(userId, pageId, 'viewer')) === true;
      };
      if (data.relatedPageId != null && !(await readablePage(data.relatedPageId))) return false;
      if (data.relatedCommentId != null) {
        const comment = await storage.getComment(data.relatedCommentId);
        if (!comment || !(await readablePage(comment.pageId))) return false;
      }
      if (data.relatedTaskId != null) {
        const task = await storage.getTask(data.relatedTaskId);
        if (!task) return false;
        const teamIds = (await storage.getUserTeamIds(userId)).map((id) => String(id));
        if (!teamIds.includes(String(task.teamId))) return false;
      }
      return true;
    };

    app.get('/api/notifications', authMiddleware, async (req: AuthRequest, res) => {
      try {
        const scope = await notificationScope(req, res);
        if (!scope) return;

        const limit = req.query.limit ? parseInt(req.query.limit as string) : 50;
        const cursor = req.query.cursor as string | undefined;

        const notifications = await storage.getNotifications(scope.userId, scope.organizationId);

        // Apply cursor-based pagination
        let paginatedNotifications = notifications;
        if (cursor) {
          const cursorId = parseInt(cursor);
          const cursorIndex = notifications.findIndex((n) => n.id === cursorId);
          if (cursorIndex >= 0) {
            paginatedNotifications = notifications.slice(cursorIndex + 1, cursorIndex + 1 + limit);
          }
        } else {
          paginatedNotifications = notifications.slice(0, limit);
        }

        const hasMore = cursor
          ? notifications.length >
            notifications.findIndex((n) => n.id === parseInt(cursor)) + 1 + limit
          : notifications.length > limit;
        const nextCursor =
          hasMore && paginatedNotifications.length > 0
            ? paginatedNotifications[paginatedNotifications.length - 1]?.id.toString()
            : null;

        res.json({
          notifications: paginatedNotifications,
          pagination: {
            hasMore,
            nextCursor,
            count: paginatedNotifications.length,
            total: notifications.length,
          },
        });
      } catch (error) {
        res.status(500).json({ message: 'Server error' });
      }
    });

    app.get('/api/notifications/unread-count', authMiddleware, async (req: AuthRequest, res) => {
      try {
        const scope = await notificationScope(req, res);
        if (!scope) return;
        const count = await storage.getUnreadNotificationCount(scope.userId, scope.organizationId);
        res.json({ count });
      } catch (error) {
        res.status(500).json({ message: 'Server error' });
      }
    });

    app.get('/api/notifications/:id', authMiddleware, async (req: AuthRequest, res) => {
      try {
        const scope = await notificationScope(req, res);
        if (!scope) return;
        const id = parseInt(req.params.id);
        const notification = await storage.getNotificationForUser(
          id,
          scope.userId,
          scope.organizationId
        );

        if (!notification) {
          return res.status(404).json(notificationNotFound);
        }

        res.json(notification);
      } catch (error) {
        res.status(400).json({ message: 'Invalid notification ID' });
      }
    });

    app.post('/api/notifications', authMiddleware, async (req: AuthRequest, res) => {
      try {
        // There is no organization to check against without a session, so no session, no write.
        const userId = req.user?.id;
        if (!userId) {
          return res.status(401).json({ message: 'Authentication required' });
        }
        // Strict: a body that names a roster id, a sender or an organization is refused.
        const notificationData = createNotificationRequestSchema.parse(req.body);
        const organizationId = await storage.getUserOrganizationId(userId);
        if (
          organizationId === null ||
          organizationId === undefined ||
          !(await mayCreateNotification(userId, organizationId, notificationData))
        ) {
          return res.status(400).json({ message: 'Invalid notification data' });
        }
        // The sender and the organization are the caller's, decided here and nowhere else.
        const notification = await storage.createNotification({
          ...notificationData,
          senderUserId: userId,
          organizationId,
        });
        try {
          await emitNotificationEvent('notification:new', notification);
        } catch (emitErr) {
          console.warn('Socket emit failed for notification:new', emitErr);
        }

        res.status(201).json(notification);
      } catch (error) {
        res.status(400).json(failureBody('Invalid notification data', error));
      }
    });

    app.put('/api/notifications/:id', authMiddleware, async (req: AuthRequest, res) => {
      try {
        const scope = await notificationScope(req, res);
        if (!scope) return;
        const { userId, organizationId } = scope;
        const id = parseInt(req.params.id);
        // Ownership check: fetch before updating
        const existing = await storage.getNotificationForUser(id, userId, organizationId);
        if (!existing) {
          return res.status(404).json(notificationNotFound);
        }
        const updateData = updateNotificationRequestSchema.parse(req.body);
        // Content may change; who a notification is for, who sent it, the organization it belongs
        // to and what it points at may not. Repeating the stored value is accepted.
        const fixedFields = [
          'recipientUserId',
          'senderUserId',
          'organizationId',
          'relatedPageId',
          'relatedTaskId',
          'relatedCommentId',
        ] as const;
        for (const field of fixedFields) {
          if (updateData[field] !== undefined && updateData[field] !== existing[field]) {
            return res.status(400).json({ message: 'Invalid update data' });
          }
        }
        const changes: Record<string, unknown> = {};
        for (const field of ['isRead', 'title', 'content', 'type'] as const) {
          if (updateData[field] !== undefined) changes[field] = updateData[field];
        }
        // Nothing to write (the body only repeated stored values): answer with the row as it is.
        if (Object.keys(changes).length === 0) return res.json(existing);
        const notification = await storage.updateNotification(id, changes, userId, organizationId);

        if (!notification) {
          return res.status(404).json(notificationNotFound);
        }

        // Realtime: emit updated notification and possibly unread count change
        try {
          await emitNotificationEvent('notification:updated', notification);
        } catch (emitErr) {
          console.warn('Socket emit failed for notification:updated', emitErr);
        }

        res.json(notification);
      } catch (error) {
        res.status(400).json(failureBody('Invalid update data', error));
      }
    });

    app.delete('/api/notifications/:id', authMiddleware, async (req: AuthRequest, res) => {
      try {
        const scope = await notificationScope(req, res);
        if (!scope) return;
        const { userId, organizationId } = scope;
        const id = parseInt(req.params.id);
        // Ownership check: fetch before deleting
        const existing = await storage.getNotificationForUser(id, userId, organizationId);
        if (!existing) {
          return res.status(404).json(notificationNotFound);
        }
        const deleted = await storage.deleteNotification(id, userId, organizationId);

        if (!deleted) {
          return res.status(404).json(notificationNotFound);
        }

        // Realtime: tell the deleting account's own sockets only, and refresh its unread count.
        try {
          const ns = io?.of('/collab');
          if (ns) {
            ns.to(`user:${userId}`).emit('notification:deleted', { id });
            const count = await storage.getUnreadNotificationCount(userId, organizationId);
            ns.to(`user:${userId}`).emit('notification:unread-count', {
              recipientUserId: userId,
              count,
            });
          }
        } catch (emitErr) {
          console.warn('Socket emit failed for notification:deleted', emitErr);
        }

        res.json({ message: 'Notification deleted successfully' });
      } catch (error) {
        res.status(400).json({ message: 'Invalid notification ID' });
      }
    });

    app.patch('/api/notifications/:id/read', authMiddleware, async (req: AuthRequest, res) => {
      try {
        const scope = await notificationScope(req, res);
        if (!scope) return;
        const { userId, organizationId } = scope;
        const id = parseInt(req.params.id);
        // Ownership check: fetch before marking as read
        const existing = await storage.getNotificationForUser(id, userId, organizationId);
        if (!existing) {
          return res.status(404).json(notificationNotFound);
        }
        const notification = await storage.markNotificationAsRead(id, userId, organizationId);

        if (!notification) {
          return res.status(404).json(notificationNotFound);
        }

        // Realtime: emit updated notification and new unread count
        try {
          await emitNotificationEvent('notification:updated', notification);
        } catch (emitErr) {
          console.warn('Socket emit failed for notification:read', emitErr);
        }

        res.json(notification);
      } catch (error) {
        res.status(400).json({ message: 'Invalid notification ID' });
      }
    });

    app.patch('/api/notifications/read-all', authMiddleware, async (req: AuthRequest, res) => {
      try {
        // The authenticated account and its organization; nothing comes from the request
        const scope = await notificationScope(req, res);
        if (!scope) return;
        const { userId, organizationId } = scope;

        await storage.markAllNotificationsAsRead(userId, organizationId);

        // Realtime: one unread count for the caller's own sockets
        try {
          const ns = io?.of('/collab');
          if (ns) {
            const count = await storage.getUnreadNotificationCount(userId, organizationId);
            ns.to(`user:${userId}`).emit('notification:unread-count', {
              recipientUserId: userId,
              count,
            });
          }
        } catch (emitErr) {
          console.warn('Socket emit failed for notification:read-all', emitErr);
        }

        res.json({ message: 'All notifications marked as read' });
      } catch (error) {
        res.status(400).json({ message: 'Invalid request data' });
      }
    });
  }

  if (featureFlags.FEATURE_TEMPLATES) {
    // Template Categories API: an instance-wide taxonomy. Anyone may read it; only platform
    // admins change it, since a category's deletion removes its templates in every organization.
    app.get('/api/template-categories', async (req, res) => {
      try {
        const categories = await storage.getTemplateCategories();
        res.json(categories);
      } catch (error) {
        console.error('Error fetching template categories:', error);
        res.status(500).json({ error: 'Failed to fetch template categories' });
      }
    });

    app.get('/api/template-categories/:id', async (req, res) => {
      try {
        const id = parseInt(req.params.id);
        if (isNaN(id)) {
          return res.status(400).json({ error: 'Invalid category ID' });
        }

        const category = await storage.getTemplateCategory(id);
        if (!category) {
          return res.status(404).json({ error: 'Template category not found' });
        }

        res.json(category);
      } catch (error) {
        console.error('Error fetching template category:', error);
        res.status(500).json({ error: 'Failed to fetch template category' });
      }
    });

    app.post('/api/template-categories', requireAdmin, async (req, res) => {
      try {
        const validatedData = insertTemplateCategorySchema.parse(req.body);
        const category = await storage.createTemplateCategory(validatedData);
        res.status(201).json(category);
      } catch (error) {
        console.error('Error creating template category:', error);
        res.status(400).json({ error: 'Failed to create template category' });
      }
    });

    app.put('/api/template-categories/:id', requireAdmin, async (req, res) => {
      try {
        const id = parseInt(req.params.id);
        if (isNaN(id)) {
          return res.status(400).json({ error: 'Invalid category ID' });
        }

        const validatedData = updateTemplateCategorySchema.parse(req.body);
        const category = await storage.updateTemplateCategory(id, validatedData);
        if (!category) {
          return res.status(404).json({ error: 'Template category not found' });
        }

        res.json(category);
      } catch (error) {
        console.error('Error updating template category:', error);
        res.status(400).json({ error: 'Failed to update template category' });
      }
    });

    app.delete('/api/template-categories/:id', requireAdmin, async (req, res) => {
      try {
        const id = parseInt(req.params.id);
        if (isNaN(id)) {
          return res.status(400).json({ error: 'Invalid category ID' });
        }

        const success = await storage.deleteTemplateCategory(id);
        if (!success) {
          return res.status(404).json({ error: 'Template category not found' });
        }

        res.status(204).send();
      } catch (error) {
        console.error('Error deleting template category:', error);
        res.status(500).json({ error: 'Failed to delete template category' });
      }
    });

    // Templates API (issue #124 X1b): templates belong to an organization, taken from the signed-in
    // account and never from the request. Another organization's template and an unknown id
    // answer alike (404).
    const templateOrganization = async (req: AuthRequest, res: Response) => {
      const organizationId = await storage.getUserOrganizationId(Number(req.user?.id));
      if (organizationId === null || organizationId === undefined) {
        organizationRequired(req, res);
        return undefined;
      }
      return organizationId;
    };

    app.get('/api/templates', authMiddleware, async (req: AuthRequest, res) => {
      try {
        const categoryId = req.query.categoryId
          ? parseInt(req.query.categoryId as string)
          : undefined;
        if (req.query.categoryId && isNaN(categoryId!)) {
          return res.status(400).json({ error: 'Invalid category ID' });
        }

        const organizationId = await templateOrganization(req, res);
        if (organizationId === undefined) return;
        const templates = await storage.getTemplates(organizationId, categoryId);
        res.json(templates);
      } catch (error) {
        console.error('Error fetching templates:', error);
        res.status(500).json({ error: 'Failed to fetch templates' });
      }
    });

    app.get('/api/templates/:id', authMiddleware, async (req: AuthRequest, res) => {
      try {
        const id = parseInt(req.params.id);
        if (isNaN(id)) {
          return res.status(400).json({ error: 'Invalid template ID' });
        }

        const organizationId = await templateOrganization(req, res);
        if (organizationId === undefined) return;
        const template = await storage.getTemplate(id, organizationId);
        if (!template) {
          return res.status(404).json({ error: 'Template not found' });
        }

        res.json(template);
      } catch (error) {
        console.error('Error fetching template:', error);
        res.status(500).json({ error: 'Failed to fetch template' });
      }
    });

    app.post('/api/templates', authMiddleware, async (req: AuthRequest, res) => {
      try {
        const organizationId = await templateOrganization(req, res);
        if (organizationId === undefined) return;
        // The schema has no organizationId: one in the body is dropped.
        const validatedData = insertTemplateSchema.parse(req.body);
        const template = await storage.createTemplate(validatedData, organizationId);
        res.status(201).json(template);
      } catch (error) {
        console.error('Error creating template:', error);
        res.status(400).json({ error: 'Failed to create template' });
      }
    });

    app.put('/api/templates/:id', authMiddleware, async (req: AuthRequest, res) => {
      try {
        const id = parseInt(req.params.id);
        if (isNaN(id)) {
          return res.status(400).json({ error: 'Invalid template ID' });
        }

        const organizationId = await templateOrganization(req, res);
        if (organizationId === undefined) return;
        const validatedData = updateTemplateSchema.parse(req.body);
        const template = await storage.updateTemplate(id, validatedData, organizationId);
        if (!template) {
          return res.status(404).json({ error: 'Template not found' });
        }

        res.json(template);
      } catch (error) {
        console.error('Error updating template:', error);
        res.status(400).json({ error: 'Failed to update template' });
      }
    });

    app.delete('/api/templates/:id', authMiddleware, async (req: AuthRequest, res) => {
      try {
        const id = parseInt(req.params.id);
        if (isNaN(id)) {
          return res.status(400).json({ error: 'Invalid template ID' });
        }

        const organizationId = await templateOrganization(req, res);
        if (organizationId === undefined) return;
        const success = await storage.deleteTemplate(id, organizationId);
        if (!success) {
          return res.status(404).json({ error: 'Template not found' });
        }

        res.status(204).send();
      } catch (error) {
        console.error('Error deleting template:', error);
        res.status(500).json({ error: 'Failed to delete template' });
      }
    });

    app.post('/api/templates/:id/use', authMiddleware, async (req: AuthRequest, res) => {
      try {
        const id = parseInt(req.params.id);
        if (isNaN(id)) {
          return res.status(400).json({ error: 'Invalid template ID' });
        }

        const organizationId = await templateOrganization(req, res);
        if (organizationId === undefined) return;
        const success = await storage.incrementTemplateUsage(id, organizationId);
        if (!success) {
          return res.status(404).json({ error: 'Template not found' });
        }

        res.json({ success: true });
      } catch (error) {
        console.error('Error incrementing template usage:', error);
        res.status(500).json({ error: 'Failed to increment template usage' });
      }
    });
  }

  if (featureFlags.FEATURE_TEAMS) {
    // Teams API
    app.get('/api/teams', optionalAuth, async (req: AuthRequest, res) => {
      try {
        // If user is authenticated, only return teams they belong to
        if (req.user?.id) {
          const userTeamIds = await storage.getUserTeamIds(req.user.id);
          const allTeams = await storage.getTeams();
          const userTeams = allTeams.filter((t) => userTeamIds.includes(t.id));
          return res.json(userTeams.map(teamAnswer));
        }
        // If auth not enforced (dev mode), return all
        if (!config.enforceAuthForWrites) {
          const teams = await storage.getTeams();
          return res.json(teams.map(teamAnswer));
        }
        return res.status(401).json({ error: 'Authentication required' });
      } catch (error) {
        console.error('Error fetching teams:', error);
        res.status(500).json({ error: 'Failed to fetch teams' });
      }
    });

    app.get('/api/teams/:id', optionalAuth, async (req: AuthRequest, res) => {
      try {
        const callerId = req.user?.id;
        if (!callerId && config.enforceAuthForWrites) {
          return res.status(401).json({ error: 'Authentication required' });
        }
        // Only a plain team id names a team; any other spelling names none
        const id = parseTeamIdParam(req.params.id);
        if (id === null) return res.status(404).json({ error: 'Team not found' });

        // Verify membership for the specific team
        if (callerId) {
          const userTeamIds = await storage.getUserTeamIds(callerId);
          if (!userTeamIds.includes(id)) {
            return res.status(403).json({ error: 'You are not a member of this team' });
          }
        }

        const team = await storage.getTeam(id);
        if (!team) {
          return res.status(404).json({ error: 'Team not found' });
        }
        res.json(teamAnswer(team));
      } catch (error) {
        console.error('Error fetching team:', error);
        res.status(500).json({ error: 'Failed to fetch team' });
      }
    });

    // Any signed-in member of an organization may create a team in it and becomes its owner. The
    // URL name is the caller's own (a platform admin or an API caller may name it) or made from
    // the display name. Team names are unique across the instance: when a requested name is
    // already held, by any organization, the team is created under a suffixed name instead of the
    // request failing. So a caller who requests a name can tell from the answer whether it was
    // free (before this a clash answered 500); nothing else about the other team is revealed, and
    // a name the server makes itself is never taken from the caller.
    const rlTeamCreate = buildAccountRateLimiter({ windowMs: 60_000, max: 10 });
    app.post(
      '/api/teams',
      optionalAuth,
      requireAuthIfEnabled,
      rlTeamCreate,
      async (req: AuthRequest, res) => {
        try {
          // A team belongs to its creator's organization (issue #124 X1), so it needs a creator
          const creatorUserId = req.user?.id;
          if (!creatorUserId) {
            return res.status(401).json({ error: 'Authentication required' });
          }
          // A deactivated account is answered like one without an organization
          if ((await storage.getUserAccount(creatorUserId))?.isActive !== true) {
            return res
              .status(403)
              .json({ error: 'Your account does not belong to an organization' });
          }
          const parsed = createTeamSchema.safeParse(req.body);
          if (!parsed.success) {
            return res.status(400).json({ error: 'Invalid team data' });
          }
          const { name: requestedName, ...rest } = parsed.data;
          for (let attempt = 0; attempt < 5; attempt += 1) {
            const name =
              attempt === 0 && requestedName
                ? requestedName
                : generateTeamUrlName(requestedName ?? rest.displayName);
            try {
              const team = await storage.createTeamWithOwner({ ...rest, name }, creatorUserId);
              return res.status(201).json(teamAnswer(team));
            } catch (error) {
              const db = postgresErrorOf(error);
              const nameTaken =
                db?.code === '23505' && (!db.constraint || db.constraint.includes('name'));
              if (!nameTaken) throw error;
            }
          }
          return res.status(503).json({ error: 'Could not create the team, try again' });
        } catch (error) {
          if (error instanceof OrganizationRequiredError) {
            return res
              .status(403)
              .json({ error: 'Your account does not belong to an organization' });
          }
          console.error('Error creating team:', error);
          res.status(500).json({ error: 'Failed to create team' });
        }
      }
    );

    app.put('/api/teams/:id', optionalAuth, requireAuthIfEnabled, async (req: AuthRequest, res) => {
      try {
        // Always verify user's team membership and role for team updates
        const userId = req.user?.id;
        if (!userId) {
          return res.status(401).json({ error: 'Authentication required' });
        }
        // Only a plain team id names a team; any other spelling names none
        const id = parseTeamIdParam(req.params.id);
        if (id === null) return res.status(404).json({ error: 'Team not found' });
        const userRole = await storage.getUserTeamRole(userId, id);
        if (!userRole) {
          return res.status(403).json({ error: 'You are not a member of this team' });
        }
        if (userRole === 'member') {
          return res.status(403).json({ error: 'Admin or owner role required to update team' });
        }

        // Only the columns updateTeamSchema allows are written; the team's organization and id
        // are never taken from the request.
        const parsed = updateTeamSchema.safeParse(req.body);
        if (!parsed.success || Object.keys(parsed.data).length === 0) {
          return res.status(400).json({ error: 'Invalid team data' });
        }

        // "Members can edit team pages" is changed under the team's lock, which reads the
        // caller's role again; the other fields are written as before.
        const { membersCanEdit, ...otherFields } = parsed.data;
        // The setting is changed on its own: a body that carries it carries nothing else, so a
        // refused or failed second write can never leave the setting changed
        if (membersCanEdit !== undefined && Object.keys(otherFields).length > 0) {
          return res.status(400).json({ error: 'Invalid team data' });
        }
        let team: Team | undefined;
        if (membersCanEdit !== undefined) {
          const result = await storage.setTeamMembersCanEdit(id, userId, membersCanEdit);
          if (!result.ok) {
            return res.status(result.status).json({
              error:
                result.status === 403
                  ? 'Admin or owner role required to update team'
                  : result.body.message,
            });
          }
          team = result.value.team;
          // Members' open sessions on the team's pages check their access again now
          if (result.value.changed) {
            for (const memberId of result.value.memberIds) {
              await notifyPageAccessChanged(memberId);
            }
          }
        }
        if (Object.keys(otherFields).length > 0) {
          team = await storage.updateTeam(id, otherFields);
        }
        if (!team) {
          return res.status(404).json({ error: 'Team not found' });
        }
        res.json(teamAnswer(team));
      } catch (error) {
        if (error instanceof TeamBusyError) {
          return res.status(503).json({ error: 'Team is busy, try again' });
        }
        console.error('Error updating team:', error);
        res.status(500).json({ error: 'Failed to update team' });
      }
    });

    app.delete(
      '/api/teams/:id',
      optionalAuth,
      requireAuthIfEnabled,
      async (req: AuthRequest, res) => {
        try {
          // Always verify user's team ownership for team deletion
          const userId = req.user?.id;
          if (!userId) {
            return res.status(401).json({ error: 'Authentication required' });
          }
          // Only a plain team id names a team; any other spelling names none
          const id = parseTeamIdParam(req.params.id);
          if (id === null) return res.status(404).json({ error: 'Team not found' });
          const userRole = await storage.getUserTeamRole(userId, id);
          if (!userRole) {
            return res.status(403).json({ error: 'You are not a member of this team' });
          }
          if (userRole !== 'owner') {
            return res.status(403).json({ error: 'Owner role required to delete team' });
          }

          const result = await storage.deleteTeam(id);
          if (result === 'not-found') {
            return res.status(404).json({ error: 'Team not found' });
          }
          if (result === 'has-pages') {
            return res.status(409).json({
              error:
                'The team still has pages. Move or delete them, including those in the trash, before deleting the team.',
            });
          }
          res.status(204).send();
        } catch (error) {
          console.error('Error deleting team:', error);
          res.status(500).json({ error: 'Failed to delete team' });
        }
      }
    );

    // A team's password is checked for a signed-in account, in that account's organization only
    // (a team of another organization answers as a team that does not exist), with a small
    // per-account allowance.
    const rlTeamVerify = buildAccountRateLimiter({ windowMs: 60_000, max: 10 });
    app.post('/api/teams/verify', authMiddleware, rlTeamVerify, async (req: AuthRequest, res) => {
      try {
        const { teamName, password } = req.body ?? {};
        if (typeof teamName !== 'string' || typeof password !== 'string') {
          return res.json({ isValid: false });
        }
        const organizationId = await storage.getUserOrganizationId(Number(req.user?.id));
        if (organizationId === null || organizationId === undefined) {
          return res.json({ isValid: false });
        }
        const isValid = await storage.verifyTeamPassword(teamName, password, organizationId);
        res.json({ isValid });
      } catch (error) {
        console.error('Error verifying team password:', error);
        res.status(500).json({ error: 'Failed to verify team password' });
      }
    });
  }

  // Members API (unified, team-aware)
  app.get('/api/members', optionalAuth, requireTeamMembership, async (req: AuthRequest, res) => {
    try {
      // The team requireTeamMembership resolved and checked. Converting the raw value here could
      // read a team name such as `20-team` as team 20, a team that was never checked.
      const teamId = req.checkedTeamId;
      if (req.query.teamId && teamId === undefined) {
        // Only without a signed-in user in development: the named team does not exist
        return res.status(404).json({ error: 'Team not found' });
      }

      // If no teamId specified, scope to user's teams to prevent full data leak
      if (!teamId) {
        const userTeamIds = (req as any).userTeamIds as number[] | undefined;
        if (userTeamIds && userTeamIds.length > 0) {
          // Fetch members for each of user's teams and combine
          const allMembers = await Promise.all(userTeamIds.map((id) => storage.getMembers(id)));
          return res.json(allMembers.flat());
        } else {
          return res.json([]); // No teams = no members
        }
      }

      const members = await storage.getMembers(teamId);
      res.json(members);
    } catch (error) {
      console.error('Error fetching members:', error);
      res.status(500).json({ error: 'Failed to fetch members' });
    }
  });

  app.get('/api/members/:id', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const id = parseInt(req.params.id);
      const member = await storage.getMember(id);
      if (!member) {
        return res.status(404).json({ error: 'Member not found' });
      }

      // Verify the requester belongs to the same team as the member
      if (member.teamId && req.user?.id) {
        const userTeamIds = await storage.getUserTeamIds(req.user.id);
        if (!userTeamIds.includes(member.teamId)) {
          return res.status(403).json({ error: 'You are not a member of this team' });
        }
      } else if (member.teamId && config.enforceAuthForWrites) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      res.json(member);
    } catch (error) {
      res.status(400).json({ error: 'Invalid member ID' });
    }
  });

  app.get('/api/members/email/:email', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const email = req.params.email;
      const member = await storage.getMemberByEmail(email);
      if (!member) {
        return res.status(404).json({ error: 'Member not found' });
      }

      // Verify the requester belongs to the same team as the member
      if (member.teamId && req.user?.id) {
        const userTeamIds = await storage.getUserTeamIds(req.user.id);
        if (!userTeamIds.includes(member.teamId)) {
          return res.status(403).json({ error: 'You are not a member of this team' });
        }
      } else if (member.teamId && config.enforceAuthForWrites) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      res.json(member);
    } catch (error) {
      res.status(400).json({ error: 'Invalid email' });
    }
  });

  app.post('/api/members', requireAuthIfEnabled, async (req: AuthRequest, res) => {
    try {
      const memberData = insertMemberSchema.parse(req.body);

      // If teamId is provided as a string (team name), find the actual team ID
      if (memberData.teamId && typeof memberData.teamId === 'string') {
        const team = await storage.getTeamByName(memberData.teamId);
        if (team) {
          memberData.teamId = team.id;
        } else {
          return res.status(400).json({ error: 'Team not found' });
        }
      }

      // A directory row names a person and grants nothing: it does not make its email a member
      // of the team (that is POST /api/teams/:teamId/memberships). Writing the directory of a
      // team still needs a current owner or admin of that team.
      if (memberData.teamId && req.user?.id) {
        const userRole = await storage.getUserTeamRole(req.user.id, memberData.teamId as number);
        if (!userRole) {
          return res.status(403).json({ error: 'You are not a member of this team' });
        }
        if (userRole === 'member') {
          return res.status(403).json({ error: 'Admin or owner role required to add members' });
        }
      }

      const member = await storage.createMember(memberData);
      res.status(201).json(member);
    } catch (error) {
      console.error('Error creating member:', error);
      res.status(400).json({ error: 'Failed to create member' });
    }
  });

  app.put('/api/members/:id', requireAuthIfEnabled, async (req: AuthRequest, res) => {
    try {
      const id = parseInt(req.params.id);

      // Verify requester belongs to the same team
      const existing = await storage.getMember(id);
      if (existing?.teamId && req.user?.id) {
        const userRole = await storage.getUserTeamRole(req.user.id, existing.teamId);
        if (!userRole) {
          return res.status(403).json({ error: 'You are not a member of this team' });
        }
        if (userRole === 'member') {
          return res.status(403).json({ error: 'Admin or owner role required to update members' });
        }
      }

      const memberData = updateMemberSchema.parse(req.body);
      // Moving a directory row to another team writes that team's directory, so it needs the same
      // owner or admin role on the target team
      if (
        memberData.teamId !== undefined &&
        memberData.teamId !== null &&
        Number(memberData.teamId) !== Number(existing?.teamId)
      ) {
        if (req.user?.id) {
          const targetRole = await storage.getUserTeamRole(req.user.id, Number(memberData.teamId));
          if (!targetRole) {
            return res.status(403).json({ error: 'You are not a member of the target team' });
          }
          if (targetRole === 'member') {
            return res
              .status(403)
              .json({ error: 'Admin or owner role required on the target team' });
          }
        } else if (config.enforceAuthForWrites) {
          return res.status(401).json({ error: 'Authentication required' });
        }
      }
      const member = await storage.updateMember(id, memberData);
      if (!member) {
        return res.status(404).json({ error: 'Member not found' });
      }
      res.json(member);
    } catch (error) {
      console.error('Error updating member:', error);
      res.status(400).json({ error: 'Failed to update member' });
    }
  });

  app.delete('/api/members/:id', requireAuthIfEnabled, async (req: AuthRequest, res) => {
    try {
      const id = parseInt(req.params.id);

      // Verify requester belongs to the same team with admin+ role
      const existing = await storage.getMember(id);
      if (existing?.teamId && req.user?.id) {
        const userRole = await storage.getUserTeamRole(req.user.id, existing.teamId);
        if (!userRole) {
          return res.status(403).json({ error: 'You are not a member of this team' });
        }
        if (userRole === 'member') {
          return res.status(403).json({ error: 'Admin or owner role required to remove members' });
        }
      }

      const success = await storage.deleteMember(id);
      if (!success) {
        return res.status(404).json({ error: 'Member not found' });
      }
      res.status(204).send();
    } catch (error) {
      console.error('Error deleting member:', error);
      res.status(500).json({ error: 'Failed to delete member' });
    }
  });

  // AI ??��??API
  app.post('/api/ai/generate', aiGate, requireAuthIfEnabled, async (req, res) => {
    try {
      const { prompt, type } = req.body;
      const { generateContent } = await import('./services/ai.js');
      const content = await generateContent(prompt, type);
      res.json({ content });
    } catch (error) {
      res
        .status(500)
        .json({ message: 'Failed to generate content', error: (error as Error).message });
    }
  });

  app.post('/api/ai/improve', aiGate, requireAuthIfEnabled, async (req, res) => {
    try {
      const { content, title } = req.body;
      const { generateContentSuggestions } = await import('./services/ai.js');
      const suggestions = await generateContentSuggestions(content, title);
      res.json({ suggestions });
    } catch (error) {
      res
        .status(500)
        .json({ message: 'Failed to generate suggestions', error: (error as Error).message });
    }
  });

  // AI search API.
  //
  // Pipeline: authenticate → resolve accessible teams → team-scoped Postgres FTS
  // retrieval (top-k, ranked in the database) → optional LLM re-ranking over the
  // retrieved candidates only. The LLM never sees more than `limit` snippets, so
  // token cost is bounded by the request rather than by workspace size.
  app.post('/api/ai/search', aiSession, requireAuthIfEnabled, async (req: AuthRequest, res) => {
    try {
      const { query, teamId, limit } = req.body;

      if (!req.user?.id) {
        return res.status(401).json({ message: 'Authentication required' });
      }

      // Gather the user's authorized team IDs once to avoid duplicate DB calls
      const userTeamIds = await storage.getUserTeamIds(req.user.id);

      // If a specific teamId is requested, verify membership
      if (teamId) {
        if (!userTeamIds.map(String).includes(String(teamId))) {
          return res.status(403).json({ message: 'You are not a member of this team' });
        }
      }

      // Validate request fields before the no-team success path so query/limit
      // semantics do not depend on current workspace membership.
      let normalizedRequest;
      try {
        normalizedRequest = normalizeSearchRequest({
          query,
          userId: req.user.id,
          limit,
        });
      } catch (error) {
        if (error instanceof RetrievalValidationError) {
          return res.status(error.statusCode).json({ message: error.message });
        }
        throw error;
      }

      // Scoped set of team IDs — never falls through to undefined / full-DB scan.
      const effectiveTeamIds = teamId ? [Number(teamId)] : userTeamIds.map(Number);

      // A valid search with no accessible teams has no documents to retrieve, but
      // still returns the same successful SearchResponse contract as every other
      // zero-result path. Retrieval itself retains its non-empty team invariant.
      if (effectiveTeamIds.length === 0) {
        return res.json({
          results: [],
          rankingSource: 'fts',
          query: normalizedRequest.query,
          totalResults: 0,
        });
      }

      let retrievalQuery;
      try {
        retrievalQuery = normalizeRetrievalQuery({
          ...normalizedRequest,
          teamIds: effectiveTeamIds,
        });
      } catch (error) {
        if (error instanceof RetrievalValidationError) {
          return res.status(error.statusCode).json({ message: error.message });
        }
        throw error;
      }

      const retrieved = await retrieveDocuments(storage, retrievalQuery);

      if (retrieved.length === 0) {
        return res.json({
          results: [],
          rankingSource: 'fts',
          query: retrievalQuery.query,
          totalResults: 0,
        });
      }

      // Re-rank with the LLM when one is configured. Only the head of the
      // candidate list is ever sent: retrieval may return up to 50 documents, but
      // the prompt is capped independently at MAX_AI_RERANK_CANDIDATES. The tail
      // keeps its FTS ordering and is re-appended by applyAiReranking.
      //
      // If the provider is unreachable or answers with something unusable, the FTS
      // ordering is returned and the request still succeeds — retrieval does not
      // depend on AI.
      let outcome = applyAiReranking(retrieved, null);
      if (isAIAvailable() && (await aiUsableBy(storage, req.user.id))) {
        try {
          const candidates = retrieved.slice(0, MAX_AI_RERANK_CANDIDATES);
          const scored = await smartSearch(
            retrievalQuery.query,
            candidates.map((doc) => ({
              id: doc.pageId,
              title: doc.title,
              content: doc.snippet,
              type: 'page' as const,
              url: `/page/${doc.slug}`,
            }))
          );
          // Merge against the full retrieved set so documents outside the AI
          // window are preserved rather than dropped.
          outcome = applyAiReranking(retrieved, scored);
        } catch (error) {
          logger.warn('[Route] /api/ai/search — AI re-ranking failed, using FTS ranking', {
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }

      res.json({
        results: outcome.results,
        rankingSource: outcome.rankingSource,
        query: retrievalQuery.query,
        totalResults: outcome.results.length,
      });
    } catch (error) {
      logger.error('[Route] /api/ai/search failed', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      res.status(500).json({ message: 'Failed to perform AI search' });
    }
  });

  app.post('/api/ai/search-suggestions', aiGate, requireAuthIfEnabled, async (req, res) => {
    try {
      const { query } = req.body;

      if (!query || query.trim().length === 0) {
        return res.json({ suggestions: [] });
      }

      const suggestions = await generateSearchSuggestions(query);
      res.json({ suggestions });
    } catch (error) {
      console.error('Search suggestions error:', error);
      res.status(500).json({
        message: 'Failed to generate search suggestions',
        error: (error as Error).message,
      });
    }
  });

  // AI Copilot Chat
  app.post('/api/ai/copilot/chat', aiGate, requireAuthIfEnabled, async (req, res) => {
    try {
      const { messages, context } = req.body;

      if (!messages || !Array.isArray(messages)) {
        return res.status(400).json({ error: 'Messages array is required' });
      }

      const response = await aiService.chatWithCopilot(messages, context || {});
      res.json({ response });
    } catch (error) {
      console.error('Copilot chat error:', error);
      res.status(500).json({
        message: 'Failed to chat with copilot',
        error: (error as Error).message,
      });
    }
  });

  // Extract tasks from content
  app.post('/api/ai/extract-tasks', aiGate, requireAuthIfEnabled, async (req, res) => {
    try {
      const { content } = req.body;

      if (!content) {
        return res.status(400).json({ error: 'Content is required' });
      }

      const tasks = await aiService.extractTasks(content);
      res.json({ tasks });
    } catch (error) {
      console.error('Extract tasks error:', error);
      res.status(500).json({
        message: 'Failed to extract tasks',
        error: (error as Error).message,
      });
    }
  });

  // Find related pages
  app.post('/api/ai/related-pages', aiGate, requireAuthIfEnabled, async (req: AuthRequest, res) => {
    try {
      const { content, title, pageId } = req.body;

      if (!content || !title) {
        return res.status(400).json({ error: 'Content and title are required' });
      }

      // AI on a page follows the page's organization: a named page must exist, be readable by the
      // caller and belong to the caller's organization. One answer for every refusal.
      const relatedViewer = await storage.getPageViewer(req.user?.id);
      if (pageId !== undefined && pageId !== null) {
        const namedPage = Number.isInteger(Number(pageId))
          ? await storage.getWikiPage(Number(pageId))
          : undefined;
        if (
          !namedPage ||
          relatedViewer.organizationId == null ||
          Number(namedPage.organizationId) !== Number(relatedViewer.organizationId) ||
          !(await storage.checkPagePermission(req.user?.id, namedPage.id, 'viewer'))
        ) {
          return res.status(404).json({ message: 'Page not found' });
        }
      }

      // Scope pages to the authenticated user's accessible teams ? never pass undefined
      const userTeamIdsForRelated = req.user?.id ? await storage.getUserTeamIds(req.user.id) : [];
      if (userTeamIdsForRelated.length === 0) {
        return res.json({ relatedPages: [] });
      }
      // Aggregate pages across ALL of the user's teams ? not just the first one
      const relatedPageResults = await Promise.all(
        userTeamIdsForRelated.map((tid) =>
          storage.searchWikiPages(
            { query: '', teamId: String(tid), limit: 100, offset: 0 },
            { readableBy: relatedViewer }
          )
        )
      );
      const searchResults = { pages: relatedPageResults.flatMap((r: any) => r.pages) };
      const availablePages = searchResults.pages
        .filter((p: any) => p.id !== pageId)
        .map((p: any) => ({
          id: p.id,
          title: p.title,
          content: p.content,
          tags: p.tags || [],
        }));

      const relatedPages = await aiService.findRelatedPages(content, title, availablePages);
      res.json({ relatedPages });
    } catch (error) {
      console.error('Find related pages error:', error);
      res.status(500).json({
        message: 'Failed to find related pages',
        error: (error as Error).message,
      });
    }
  });

  // Knowledge Graph API (#111 §1): readable pages of the caller's teams (or one team), with
  // page-link, legacy [[Title]], tag and optional AI edges. Never carries page content.
  app.get(
    '/api/knowledge-graph',
    optionalAuth,
    requireAuthIfEnabled,
    requireTeamMembership,
    async (req: AuthRequest, res) => {
      try {
        const teamParam = typeof req.query.teamId === 'string' ? req.query.teamId : undefined;
        const includeAILinks = req.query.includeAI === 'true';

        // AI links send page content to the provider: only for a caller who may use AI
        if (includeAILinks) {
          if (!req.user?.id) {
            return res.status(401).json({ message: 'Authentication required' });
          }
          const refusal = await aiRefusalFor(storage, req.user.id);
          if (refusal) return res.status(refusal.status).json(refusal.body);
        }

        // Use team IDs already resolved by requireTeamMembership middleware
        const userTeamIds: number[] = (req as any).userTeamIds ?? [];

        // A team may be named like everywhere else; requireTeamMembership already refused
        // unknown names and teams the caller is not in.
        let teamId: number | undefined;
        if (teamParam) {
          teamId = /^\d+$/.test(teamParam)
            ? Number(teamParam)
            : (await storage.getTeamByName(teamParam))?.id;
          if (!teamId || !userTeamIds.includes(teamId)) {
            return res.status(403).json({ message: 'You are not a member of this team' });
          }
        }

        // Build the set of team IDs to query ? never falls through to undefined / full-DB scan
        const effectiveTeamIds: number[] = teamId ? [teamId] : userTeamIds;

        // If user belongs to no teams, return an empty graph immediately
        if (effectiveTeamIds.length === 0 || !req.user?.id) {
          return res.json({ nodes: [], links: [] });
        }

        const viewer = await storage.getPageViewer(req.user.id);
        const { pages, links } = await storage.getKnowledgeGraphSource(viewer, effectiveTeamIds);
        const aiLinks =
          includeAILinks && pages.length > 0
            ? await suggestAiLinks(pages, aiService.findRelatedPages)
            : [];

        res.json(buildKnowledgeGraph(pages, links, { aiLinks }));
      } catch (error) {
        logger.error('Knowledge graph failed', { error: (error as Error)?.message });
        res.status(500).json({ message: 'Failed to generate knowledge graph' });
      }
    }
  );

  // Creating or changing a workflow or saved view needs a session, whatever ENFORCE_AUTH_WRITES
  // says: it runs before any team resolution, lookup or write.
  const requireSession = (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user?.id) return res.status(401).json({ message: 'Authentication required' });
    next();
  };

  if (featureFlags.FEATURE_AUTOMATION) {
    // ==================== Workflows API ====================

    const validateWorkflowActions = (actions: unknown) => {
      if (!Array.isArray(actions)) return null;

      for (const action of actions) {
        if (
          (action.type === 'webhook' || action.type === 'slack_webhook') &&
          (!action.config?.url || !String(action.config.url).trim())
        ) {
          return 'Webhook actions require a URL in config';
        }

        if (
          action.type === 'send_notification' &&
          (!action.config?.message || !String(action.config.message).trim())
        ) {
          return 'Notification actions require a message in config';
        }

        if (action.type === 'send_notification') {
          // Notifications are addressed to accounts (WP0a): a roster-id list is refused, never read.
          if (action.config && 'recipients' in action.config) {
            return 'Notification actions take recipientUserIds';
          }
          const ids = action.config?.recipientUserIds;
          if (
            ids !== undefined &&
            (!Array.isArray(ids) ||
              !ids.every((id: unknown) => Number.isInteger(id) && (id as number) > 0))
          ) {
            return 'recipientUserIds must be an array of positive integers';
          }
        }

        if (action.type === 'send_email') {
          const hasRecipients = !!(action.config?.to || action.config?.recipients);
          const hasSubject = !!String(action.config?.subject || '').trim();
          const hasBody = !!(action.config?.message || action.config?.body);
          if (!hasRecipients || !hasSubject || !hasBody) {
            return 'Email actions require recipients (to or recipients), subject, and message (or body) in config';
          }
        }
      }

      return null;
    };

    app.get(
      '/api/workflows',
      optionalAuth,
      requireTeamMembership,
      requireAuthIfEnabled,
      async (req, res) => {
        try {
          // The team requireTeamMembership resolved and checked (see GET /api/members)
          const teamId = (req as AuthRequest).checkedTeamId;

          // If no teamId specified, scope to user's teams to prevent full data leak
          if (!teamId) {
            const userTeamIds = (req as any).userTeamIds as number[] | undefined;
            if (userTeamIds && userTeamIds.length > 0) {
              const allWorkflows = await Promise.all(
                userTeamIds.map((tid) => storage.getWorkflows(tid))
              );
              return res.json(allWorkflows.flat());
            }
            return res.json([]);
          }

          const workflows = await storage.getWorkflows(teamId);
          res.json(workflows);
        } catch (error) {
          console.error('Error fetching workflows:', error);
          res.status(500).json({ error: 'Failed to fetch workflows' });
        }
      }
    );

    // Every single-workflow route answers through this: a workflow belongs to a team (D4), so a
    // row without one is not found for anyone, and the caller must be a member of that team. It
    // sends the refusal itself and returns null; the handler continues only on a workflow.
    const loadWorkflowForMember = async (req: AuthRequest, res: Response) => {
      // The session comes first, so a signed-out caller cannot tell workflows apart
      if (!req.user?.id) {
        res.status(401).json({ message: 'Authentication required' });
        return null;
      }
      const id = Number(req.params.id);
      const workflow = Number.isInteger(id) ? await storage.getWorkflow(id) : undefined;
      if (!workflow || workflow.teamId == null) {
        res.status(404).json({ error: 'Workflow not found' });
        return null;
      }
      const userTeamIds = await storage.getUserTeamIds(req.user.id);
      if (!userTeamIds.includes(Number(workflow.teamId))) {
        res.status(403).json({ message: 'You are not a member of this team' });
        return null;
      }
      return workflow;
    };

    app.get(
      '/api/workflows/:id',
      optionalAuth,
      requireAuthIfEnabled,
      async (req: AuthRequest, res) => {
        try {
          const workflow = await loadWorkflowForMember(req, res);
          if (!workflow) return;
          res.json(workflow);
        } catch (error) {
          console.error('Error fetching workflow:', error);
          res.status(500).json({ error: 'Failed to fetch workflow' });
        }
      }
    );

    app.post(
      '/api/workflows',
      optionalAuth,
      requireAuthIfEnabled,
      requireSession,
      requireTeamMembership,
      async (req: AuthRequest, res) => {
        try {
          // The team requireTeamMembership resolved and checked, never a raw body value
          const teamId = req.checkedTeamId;
          if (!teamId) {
            return res.status(400).json({ error: 'teamId is required' });
          }
          // The creator is the signed-in account, read from the database: a value in the body is
          // ignored, and a session whose account is gone or deactivated creates nothing.
          const account = await storage.getUserAccount(req.user!.id);
          if (!account || !account.isActive) {
            return res.status(401).json({ message: 'Authentication required' });
          }
          // Saving a workflow with the AI action needs the caller's AI access
          if (workflowUsesAi(req.body?.actions)) {
            const refusal = await aiRefusalFor(storage, req.user!.id);
            if (refusal) return res.status(refusal.status).json(refusal.body);
          }
          const workflowData = { ...req.body, teamId, createdBy: account.email };
          // Validate action configs
          const actionValidationError = validateWorkflowActions(workflowData.actions);
          if (actionValidationError) {
            return res.status(400).json({ error: actionValidationError });
          }
          const workflow = await storage.createWorkflow(workflowData);
          res.status(201).json(workflow);
        } catch (error) {
          console.error('Error creating workflow:', error);
          res.status(400).json({ error: 'Failed to create workflow' });
        }
      }
    );

    app.put(
      '/api/workflows/:id',
      optionalAuth,
      requireAuthIfEnabled,
      requireSession,
      requireTeamMembership,
      async (req: AuthRequest, res) => {
        try {
          const existingWorkflow = await loadWorkflowForMember(req, res);
          if (!existingWorkflow) return;
          // The actions after this write need the caller's AI access when they include AI
          const actionsAfter =
            'actions' in (req.body ?? {}) ? req.body.actions : existingWorkflow.actions;
          if (workflowUsesAi(actionsAfter)) {
            const refusal = await aiRefusalFor(storage, req.user!.id);
            if (refusal) return res.status(refusal.status).json(refusal.body);
          }
          const workflowData = { ...req.body };
          // The creator is set once, on create, from the session
          delete workflowData.createdBy;
          // A workflow always keeps a team. A named target team was resolved and membership
          // checked by requireTeamMembership (any source that names a team names the same one).
          if ('teamId' in workflowData) {
            if (!req.checkedTeamId) {
              return res.status(400).json({ error: 'teamId is required' });
            }
            workflowData.teamId = req.checkedTeamId;
          }
          const actionValidationError = validateWorkflowActions(workflowData.actions);
          if (actionValidationError) {
            return res.status(400).json({ error: actionValidationError });
          }
          const workflow = await storage.updateWorkflow(existingWorkflow.id, workflowData);
          if (!workflow) {
            return res.status(404).json({ error: 'Workflow not found' });
          }
          res.json(workflow);
        } catch (error) {
          console.error('Error updating workflow:', error);
          res.status(400).json({ error: 'Failed to update workflow' });
        }
      }
    );

    app.delete(
      '/api/workflows/:id',
      optionalAuth,
      requireAuthIfEnabled,
      async (req: AuthRequest, res) => {
        try {
          const existingWorkflow = await loadWorkflowForMember(req, res);
          if (!existingWorkflow) return;
          const success = await storage.deleteWorkflow(existingWorkflow.id);
          if (!success) {
            return res.status(404).json({ error: 'Workflow not found' });
          }
          res.status(204).send();
        } catch (error) {
          console.error('Error deleting workflow:', error);
          res.status(500).json({ error: 'Failed to delete workflow' });
        }
      }
    );

    app.post(
      '/api/workflows/:id/toggle',
      optionalAuth,
      requireAuthIfEnabled,
      async (req: AuthRequest, res) => {
        try {
          const existingWorkflow = await loadWorkflowForMember(req, res);
          if (!existingWorkflow) return;
          const { isActive } = req.body;
          // Anything that could turn an AI workflow on needs the caller's AI access
          if (isActive !== false && workflowUsesAi(existingWorkflow.actions)) {
            const refusal = await aiRefusalFor(storage, req.user!.id);
            if (refusal) return res.status(refusal.status).json(refusal.body);
          }
          const workflow = await storage.toggleWorkflow(existingWorkflow.id, isActive);
          if (!workflow) {
            return res.status(404).json({ error: 'Workflow not found' });
          }
          res.json(workflow);
        } catch (error) {
          console.error('Error toggling workflow:', error);
          res.status(500).json({ error: 'Failed to toggle workflow' });
        }
      }
    );

    // Runs the workflow's actions with the given trigger data. The service confines every
    // action to the workflow's own team, whatever the trigger data names.
    app.post(
      '/api/workflows/:id/test',
      optionalAuth,
      requireAuthIfEnabled,
      async (req: AuthRequest, res) => {
        try {
          const workflow = await loadWorkflowForMember(req, res);
          if (!workflow) return;
          if (workflowUsesAi(workflow.actions)) {
            const refusal = await aiRefusalFor(storage, req.user!.id);
            if (refusal) return res.status(refusal.status).json(refusal.body);
          }
          const triggerData = req.body.triggerData || {};
          const run = await executeWorkflow(workflow, triggerData);
          res.json({ dryRun: true, run });
        } catch (error) {
          console.error('Error testing workflow:', error);
          res.status(500).json({ error: 'Failed to test workflow' });
        }
      }
    );

    app.get(
      '/api/workflows/:id/runs',
      optionalAuth,
      requireAuthIfEnabled,
      async (req: AuthRequest, res) => {
        try {
          const existingWorkflow = await loadWorkflowForMember(req, res);
          if (!existingWorkflow) return;
          const limit = req.query.limit ? parseInt(req.query.limit as string) : 50;
          const runs = await storage.getWorkflowRuns(existingWorkflow.id, limit);
          res.json(runs);
        } catch (error) {
          console.error('Error fetching workflow runs:', error);
          res.status(500).json({ error: 'Failed to fetch workflow runs' });
        }
      }
    );
  }

  // ==================== Saved Views API ====================

  app.get(
    '/api/saved-views',
    optionalAuth,
    requireTeamMembership,
    async (req: AuthRequest, res) => {
      try {
        // The team requireTeamMembership resolved and checked (see GET /api/members)
        const teamId = req.checkedTeamId;
        const createdBy = req.query.createdBy ? parseInt(req.query.createdBy as string) : undefined;
        const entityType = req.query.entityType as string | undefined;
        const isPublic =
          req.query.isPublic === 'true' ? true : req.query.isPublic === 'false' ? false : undefined;

        // If no teamId specified, scope to user's teams to prevent full data leak
        if (!teamId) {
          const userTeamIds = (req as any).userTeamIds as number[] | undefined;
          if (userTeamIds && userTeamIds.length > 0) {
            const allViews = await Promise.all(
              userTeamIds.map((tid) =>
                storage.getSavedViews({ teamId: tid, createdBy, entityType, isPublic })
              )
            );
            return res.json(allViews.flat());
          }
          return res.json([]);
        }

        const views = await storage.getSavedViews({
          teamId,
          createdBy,
          entityType,
          isPublic,
        });

        res.json(views);
      } catch (error) {
        console.error('Error fetching saved views:', error);
        res.status(500).json({ error: 'Failed to fetch saved views' });
      }
    }
  );

  // Every single-view route answers through this: a view belongs to a team (D4), so a row
  // without one is not found for anyone, and the caller must be a member of that team. It sends
  // the refusal itself and returns null; the handler continues only on a view.
  const loadSavedViewForMember = async (req: AuthRequest, res: Response) => {
    // The session comes first, so a signed-out caller cannot tell views apart
    if (!req.user?.id) {
      res.status(401).json({ message: 'Authentication required' });
      return null;
    }
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      res.status(400).json({ error: 'Invalid view ID' });
      return null;
    }
    const view = await storage.getSavedView(id);
    if (!view || view.teamId == null) {
      res.status(404).json({ error: 'View not found' });
      return null;
    }
    const userTeamIds = await storage.getUserTeamIds(req.user.id);
    if (!userTeamIds.includes(Number(view.teamId))) {
      res.status(403).json({ message: 'You are not a member of this team' });
      return null;
    }
    return view;
  };

  app.get('/api/saved-views/:id', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const view = await loadSavedViewForMember(req, res);
      if (!view) return;
      res.json(view);
    } catch (error) {
      console.error('Error fetching saved view:', error);
      res.status(500).json({ error: 'Failed to fetch saved view' });
    }
  });

  app.post(
    '/api/saved-views',
    optionalAuth,
    requireAuthIfEnabled,
    requireSession,
    requireTeamMembership,
    async (req: AuthRequest, res) => {
      try {
        // The team requireTeamMembership resolved and checked, never a raw body value
        const teamId = req.checkedTeamId;
        if (!teamId) {
          return res.status(400).json({ error: 'teamId is required' });
        }
        const validatedData = insertSavedViewSchema.parse({ ...req.body, teamId });
        const view = await storage.createSavedView(validatedData);
        res.status(201).json(view);
      } catch (error) {
        console.error('Error creating saved view:', error);
        res.status(400).json({ error: 'Failed to create saved view' });
      }
    }
  );

  app.put(
    '/api/saved-views/:id',
    optionalAuth,
    requireAuthIfEnabled,
    requireSession,
    requireTeamMembership,
    async (req: AuthRequest, res) => {
      try {
        // Ownership comes from the existing resource's team, not the request body
        const existingView = await loadSavedViewForMember(req, res);
        if (!existingView) return;

        // A view always keeps a team. A named target team was resolved and membership checked
        // by requireTeamMembership (any source that names a team names the same one).
        if ('teamId' in req.body && !req.checkedTeamId) {
          return res.status(400).json({ error: 'teamId is required' });
        }
        const validatedData = updateSavedViewSchema.parse(
          'teamId' in req.body ? { ...req.body, teamId: req.checkedTeamId } : req.body
        );
        const view = await storage.updateSavedView(existingView.id, validatedData);
        if (!view) {
          return res.status(404).json({ error: 'View not found' });
        }

        res.json(view);
      } catch (error) {
        console.error('Error updating saved view:', error);
        res.status(400).json({ error: 'Failed to update saved view' });
      }
    }
  );

  app.delete(
    '/api/saved-views/:id',
    optionalAuth,
    requireAuthIfEnabled,
    async (req: AuthRequest, res) => {
      try {
        const existingView = await loadSavedViewForMember(req, res);
        if (!existingView) return;

        const success = await storage.deleteSavedView(existingView.id);
        if (!success) {
          return res.status(404).json({ error: 'View not found' });
        }

        res.status(204).send();
      } catch (error) {
        console.error('Error deleting saved view:', error);
        res.status(500).json({ error: 'Failed to delete saved view' });
      }
    }
  );

  app.post(
    '/api/saved-views/:id/set-default',
    optionalAuth,
    requireAuthIfEnabled,
    requireSession,
    requireTeamMembership,
    async (req: AuthRequest, res) => {
      try {
        // Use the existing resource's values; never trust request body for teamId/entityType
        const existingView = await loadSavedViewForMember(req, res);
        if (!existingView) return;

        if (!existingView.entityType) {
          return res.status(400).json({ error: 'View is missing entityType' });
        }
        await storage.setDefaultView(
          existingView.id,
          Number(existingView.teamId),
          existingView.entityType
        );
        res.json({ success: true });
      } catch (error) {
        console.error('Error setting default view:', error);
        res.status(500).json({ error: 'Failed to set default view' });
      }
    }
  );

  // Inline databases (#113 §4): every route checks the owning page (P2-D4).
  registerDatabaseRoutes(app, storage);

  // Synced blocks: every route checks the block's owning page, like inline databases.
  registerSyncedBlockRoutes(app, storage);
  registerPageEmbedRoutes(app, storage);

  // ==================== AI Assistant Routes ====================

  // Check AI availability
  app.get('/api/ai/status', (req, res) => {
    res.json({
      available: aiAssistant.isAvailable(),
      message: aiAssistant.isAvailable()
        ? 'AI assistant is ready'
        : 'AI assistant requires OPENAI_API_KEY configuration',
    });
  });

  // AI text assistance
  app.post('/api/ai/assist', aiGate, requireAuthIfEnabled, async (req, res) => {
    try {
      const { command, text, language, targetCase } = req.body;

      if (!command || !text) {
        return res.status(400).json({ error: 'command and text are required' });
      }

      const result = await aiAssistant.assist({
        command,
        text,
        language,
        targetCase,
      });

      res.json(result);
    } catch (error) {
      logger.error('[Route] /api/ai/assist ? upstream failure', {
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(502).json({ error: 'Upstream AI failure' });
    }
  });

  // AI block generation
  app.post('/api/ai/generate-block', aiGate, requireAuthIfEnabled, async (req, res) => {
    try {
      const { prompt, blockType } = req.body;

      if (!prompt || !blockType) {
        return res.status(400).json({ error: 'prompt and blockType are required' });
      }

      if (!['table', 'list', 'code'].includes(blockType)) {
        return res.status(400).json({ error: 'Invalid blockType. Must be: table, list, or code' });
      }

      const result = await aiAssistant.generateBlock(prompt, blockType);
      res.json(result);
    } catch (error) {
      logger.error('[Route] /api/ai/generate-block ? upstream failure', {
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(502).json({ error: 'Upstream AI failure' });
    }
  });

  // AI smart suggestions
  app.post('/api/ai/suggestions', aiGate, requireAuthIfEnabled, async (req, res) => {
    try {
      const { text, cursorPosition } = req.body;

      if (text === undefined || cursorPosition === undefined) {
        return res.status(400).json({ error: 'text and cursorPosition are required' });
      }

      const suggestions = await aiAssistant.getSuggestions(text, cursorPosition);
      res.json({ suggestions });
    } catch (error) {
      logger.error('[Route] /api/ai/suggestions ? upstream failure', {
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(502).json({ error: 'Upstream AI failure' });
    }
  });

  // AI auto-format
  app.post('/api/ai/auto-format', aiGate, requireAuthIfEnabled, async (req, res) => {
    try {
      const { text } = req.body;

      if (!text) {
        return res.status(400).json({ error: 'text is required' });
      }

      const result = await aiAssistant.autoFormat(text);
      res.json(result);
    } catch (error) {
      logger.error('[Route] /api/ai/auto-format ? upstream failure', {
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(502).json({ error: 'Upstream AI failure' });
    }
  });

  // Inline AI action on selected text (summarize | rewrite | taskify)
  app.post('/api/ai/inline', aiGate, requireAuthIfEnabled, async (req, res) => {
    try {
      const { action, text } = req.body;

      if (!action || !text) {
        return res.status(400).json({ error: 'action and text are required' });
      }

      if (!['summarize', 'rewrite', 'taskify'].includes(action)) {
        return res
          .status(400)
          .json({ error: 'Invalid action. Must be: summarize, rewrite, or taskify' });
      }

      const result = await inlineAIAction(action, text);
      res.json(result);
    } catch (error) {
      logger.error('[Route] /api/ai/inline ? upstream failure', {
        error: error instanceof Error ? error.message : String(error),
      });
      return res.status(502).json({ error: 'Upstream AI failure' });
    }
  });

  // ==================== Page Favorites / Bookmarks API ====================

  // Favorites hold only pages the caller may list (issue #124 X1b): the list hides rows whose
  // page is trashed or no longer listable for them (it never deletes them), and a page they
  // cannot list cannot be added: it answers exactly like an unknown page.

  // Get user's favorite pages
  app.get('/api/favorites', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const viewer = await storage.getPageViewer(req.user!.id);
      res.json(await storage.getFavoritePages(viewer));
    } catch (error) {
      logger.error('Error fetching favorites:', { error });
      res.status(500).json({ error: 'Failed to fetch favorites' });
    }
  });

  // Add a page to favorites
  app.post('/api/favorites/:pageId', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const userId = req.user!.id;
      const pageId = parseInt(req.params.pageId);
      if (isNaN(pageId)) return res.status(400).json({ error: 'Invalid page ID' });

      const viewer = await storage.getPageViewer(userId);
      if (!(await storage.isPageListableBy(viewer, pageId))) {
        return res.status(404).json({ error: 'Page not found' });
      }

      const favorite = await storage.addPageFavorite(userId, pageId);
      if (!favorite) {
        return res.status(409).json({ error: 'Page already in favorites' });
      }

      res.status(201).json(favorite);
    } catch (error) {
      logger.error('Error adding favorite:', { error });
      res.status(500).json({ error: 'Failed to add favorite' });
    }
  });

  // Remove a page from favorites
  app.delete('/api/favorites/:pageId', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const userId = req.user!.id;
      const pageId = parseInt(req.params.pageId);
      if (isNaN(pageId)) return res.status(400).json({ error: 'Invalid page ID' });

      const { eq, and } = await import('drizzle-orm');
      const db = (storage as any).db;

      const result = await db
        .delete(pageFavorites)
        .where(and(eq(pageFavorites.userId, userId), eq(pageFavorites.pageId, pageId)))
        .returning();

      if (result.length === 0) {
        return res.status(404).json({ error: 'Favorite not found' });
      }

      res.status(204).send();
    } catch (error) {
      logger.error('Error removing favorite:', { error });
      res.status(500).json({ error: 'Failed to remove favorite' });
    }
  });

  // Check if a page is favorited
  app.get('/api/favorites/check/:pageId', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const userId = req.user!.id;
      const pageId = parseInt(req.params.pageId);
      if (isNaN(pageId)) return res.status(400).json({ error: 'Invalid page ID' });

      const { eq, and } = await import('drizzle-orm');
      const db = (storage as any).db;

      const existing = await db
        .select()
        .from(pageFavorites)
        .where(and(eq(pageFavorites.userId, userId), eq(pageFavorites.pageId, pageId)));

      res.json({ isFavorited: existing.length > 0 });
    } catch (error) {
      res.status(500).json({ error: 'Failed to check favorite status' });
    }
  });

  // ==================== Page Analytics API ====================

  // Per-page analytics follow the page read rule of GET /api/pages/:id (issue #124 X1b): a view
  // is recorded and the counts are read only by a caller who may read the page, and a trashed or
  // unknown page answers 404 either way. A refused view is not recorded.

  // Record a page view
  app.post(
    '/api/pages/:id/view',
    rlAnalytics,
    optionalAuth,
    requirePagePermission('viewer'),
    async (req: AuthRequest, res) => {
      try {
        const pageId = parseInt(req.params.id);
        if (isNaN(pageId)) return res.status(400).json({ error: 'Invalid page ID' });

        const page = await storage.getWikiPage(pageId);
        if (!page) return res.status(404).json({ error: 'Page not found' });

        try {
          await storage.recordPageView(pageId, req.user?.id || null);
          res.status(201).json({ recorded: true });
        } catch {
          // Don't fail the request if analytics recording fails
          res.status(201).json({ recorded: false });
        }
      } catch (error) {
        logger.error('Error recording page view:', { error });
        res.status(500).json({ error: 'Failed to record page view' });
      }
    }
  );

  // Get page view stats
  app.get(
    '/api/pages/:id/analytics',
    optionalAuth,
    requirePagePermission('viewer'),
    async (req: AuthRequest, res) => {
      try {
        const pageId = parseInt(req.params.id);
        if (isNaN(pageId)) return res.status(400).json({ error: 'Invalid page ID' });

        const page = await storage.getWikiPage(pageId);
        if (!page) return res.status(404).json({ error: 'Page not found' });

        res.json(await storage.getPageViewStats(pageId));
      } catch (error) {
        logger.error('Error fetching page analytics:', { error });
        res.status(500).json({ error: 'Failed to fetch analytics' });
      }
    }
  );

  // Get popular pages (top viewed). The ranking shows page titles, so it follows the page read
  // boundary (#141): only live pages the caller may list, like GET /api/pages. Without a session
  // the answer is 401 when auth is enforced, and an empty list otherwise, never other callers'
  // pages.
  app.get(
    '/api/analytics/popular',
    optionalAuth,
    requireTeamMembership,
    async (req: AuthRequest, res) => {
      try {
        const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
        const days = Math.min(parseInt(req.query.days as string) || 30, 365);

        const viewer = await storage.getPageViewer(req.user?.id);
        res.json(await storage.getPopularPages(viewer, { days, limit }));
      } catch (error) {
        logger.error('Error fetching popular pages:', { error });
        res.status(500).json({ error: 'Failed to fetch popular pages' });
      }
    }
  );

  // ==================== Activity Feed API ====================

  // Get activity feed. Rows are limited to the caller's teams plus team-less rows about a page
  // the caller may list (issue #124 X1b): see DBStorage.getActivityFeed. Without a team the
  // feed is still scoped, never read unfiltered.
  app.get('/api/activity', optionalAuth, requireTeamMembership, async (req: AuthRequest, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
      const offset = parseInt(req.query.offset as string) || 0;
      const action = req.query.action as string | undefined;
      const targetType = req.query.targetType as string | undefined;

      const viewer = await storage.getPageViewer(req.user?.id);
      const activities = await storage.getActivityFeed(viewer, {
        limit,
        offset,
        action,
        targetType,
      });

      res.json({
        activities,
        pagination: { limit, offset, count: activities.length },
      });
    } catch (error) {
      logger.error('Error fetching activity feed:', { error });
      res.status(500).json({ error: 'Failed to fetch activity feed' });
    }
  });

  // ==================== Page Export API ====================

  // Export a page in various formats
  app.get(
    '/api/pages/:id/export',
    optionalAuth,
    requirePagePermission('viewer'),
    async (req: AuthRequest, res) => {
      try {
        const pageId = parseInt(req.params.id);
        const format = (req.query.format as string) || 'markdown';
        const page = await storage.getWikiPage(pageId);

        if (!page) return res.status(404).json({ error: 'Page not found' });

        // Link tokens become titles of pages the viewer can read, never others' (#113 P2-D2).
        const viewer = await storage.getPageViewer(req.user?.id);
        const linked = await storage.resolveReadablePageLinks(
          viewer,
          pageLinkTokenIds(page.content || '')
        );
        const linkedTitles = new Map<number, string>(
          linked.map((target) => [target.id, target.title])
        );

        switch (format) {
          case 'markdown':
          case 'md': {
            const markdown = singlePageMarkdown(page, linkedTitles);
            res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
            // RFC 5987 encoding: a raw non-Latin-1 slug (e.g. Korean) is an invalid header.
            res.setHeader('Content-Disposition', attachmentDisposition(`${page.slug}.md`));
            return res.send(markdown);
          }

          case 'html': {
            const { remark } = await import('remark');
            const remarkGfm = (await import('remark-gfm')).default;
            const remarkRehype = (await import('remark-rehype')).default;
            const rehypeStringify = (await import('rehype-stringify')).default;

            const processor = remark().use(remarkGfm).use(remarkRehype).use(rehypeStringify);
            const result = await processor.process(
              contentWithLinkTitles(page.content || '', linkedTitles)
            );

            const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${page.title.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 800px; margin: 0 auto; padding: 2rem; line-height: 1.6; color: #1a1a1a; }
    h1, h2, h3 { margin-top: 1.5em; }
    code { background: #f4f4f4; padding: 0.2em 0.4em; border-radius: 3px; font-size: 0.9em; }
    pre code { display: block; padding: 1em; overflow-x: auto; }
    blockquote { border-left: 3px solid #ddd; margin: 0; padding-left: 1em; color: #555; }
    table { border-collapse: collapse; width: 100%; }
    th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
    img { max-width: 100%; }
  </style>
</head>
<body>
  <h1>${page.title.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</h1>
  <p><em>Author: ${page.author} | Updated: ${new Date(page.updatedAt).toLocaleDateString()}</em></p>
  <hr>
  ${String(result)}
</body>
</html>`;

            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            // RFC 5987 encoding: a raw non-Latin-1 slug (e.g. Korean) is an invalid header.
            res.setHeader('Content-Disposition', attachmentDisposition(`${page.slug}.html`));
            return res.send(html);
          }

          case 'json': {
            const exportData = {
              title: page.title,
              slug: page.slug,
              content: page.content,
              blocks: page.blocks,
              folder: page.folder,
              tags: page.tags,
              author: page.author,
              metadata: page.metadata,
              createdAt: page.createdAt,
              updatedAt: page.updatedAt,
            };

            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            // RFC 5987 encoding: a raw non-Latin-1 slug (e.g. Korean) is an invalid header.
            res.setHeader('Content-Disposition', attachmentDisposition(`${page.slug}.json`));
            return res.json(exportData);
          }

          default:
            return res
              .status(400)
              .json({ error: 'Invalid format. Supported: markdown, html, json' });
        }
      } catch (error) {
        logger.error('Error exporting page:', { error });
        res.status(500).json({ error: 'Failed to export page' });
      }
    }
  );

  // ==================== User Profile API ====================

  // Update user profile
  app.put('/api/auth/profile', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const userId = req.user!.id;
      const { name } = req.body;

      if (!name || typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 100) {
        return res.status(400).json({ error: 'Name must be between 1 and 100 characters' });
      }

      const { eq } = await import('drizzle-orm');
      const db = (storage as any).db;

      const [updated] = await db
        .update(users)
        .set({ name: name.trim(), updatedAt: new Date() })
        .where(eq(users.id, userId))
        .returning({ id: users.id, name: users.name, email: users.email });

      if (!updated) {
        return res.status(404).json({ error: 'User not found' });
      }

      res.json(updated);
    } catch (error) {
      logger.error('Error updating profile:', { error });
      res.status(500).json({ error: 'Failed to update profile' });
    }
  });

  // Change password
  app.post('/api/auth/change-password', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const userId = req.user!.id;
      const { currentPassword, newPassword } = req.body;

      if (!currentPassword || !newPassword) {
        return res.status(400).json({ error: 'Current password and new password are required' });
      }

      // Validate new password strength
      const problem = passwordProblem(newPassword);
      if (problem === 'length') {
        return res.status(400).json({ error: 'New password must be between 8 and 128 characters' });
      }
      if (problem === 'classes') {
        return res.status(400).json({
          error:
            'New password must contain at least one letter, one number, and one special character',
        });
      }

      const { eq } = await import('drizzle-orm');
      const db = (storage as any).db;

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user || !user.hashedPassword) {
        return res.status(400).json({ error: 'Password change not available for OAuth accounts' });
      }

      const isValid = await bcrypt.compare(currentPassword, user.hashedPassword);
      if (!isValid) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }

      const hashedPassword = await bcrypt.hash(newPassword, 12);
      // Ends every session from before now, and the account's unused reset links
      const passwordChangedAt = await storage.changePassword(
        user.id,
        user.hashedPassword,
        hashedPassword
      );
      if (!passwordChangedAt) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }

      // The person who changed it stays signed in, with the version this change stored; their
      // connections reconnect with these
      setSessionCookies(res, { id: user.id, email: user.email, passwordChangedAt });
      await recordAuditEvent(storage, {
        actorUserId: user.id,
        actorEmail: user.email,
        eventType: 'auth.password.changed',
        targetType: 'user',
        targetId: user.id,
        ...requestAuditContext(req),
      });
      res.json({ message: 'Password changed successfully' });
      await notifySessionsEnded(user.id);
    } catch (error) {
      // Not the error itself: a failed query carries its parameters, the new hash among them
      logger.error('Error changing password:', { code: postgresErrorOf(error)?.code ?? 'none' });
      if (!res.headersSent) res.status(500).json({ error: 'Failed to change password' });
    }
  });

  // ==================== System Stats API (Dashboard) ====================

  // Counts only what the caller may list (issue #124 X1b): see DBStorage.getStatsOverview.
  app.get('/api/stats/overview', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const viewer = await storage.getPageViewer(req.user!.id);
      res.json(await storage.getStatsOverview(viewer));
    } catch (error) {
      logger.error('Error fetching stats:', { error });
      res.status(500).json({ error: 'Failed to fetch stats' });
    }
  });

  return { httpServer, io };
}
