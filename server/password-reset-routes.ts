/**
 * Password reset (WP16a). Registered in server/index.ts before the legacy route bundle.
 *
 * - POST /api/auth/forgot-password takes same-origin JSON only, answers every such request with
 *   the same 200 body and does nothing about the named account before answering. The account is read, and the mail sent, afterwards.
 *   Limited per client address (429) and per address asked for (same 200, no mail).
 * - POST /api/auth/reset-password uses a link's token once: same-origin JSON only, the sign-up
 *   password rule, one 400 for every token that cannot be used. It signs nobody in.
 * - The token travels in the link's fragment and in a POST body, never in a path or query, and is
 *   never logged. Only its SHA-256 is stored.
 * - A mailed link points at APP_BASE_URL. Without it, only a request made to a loopback address
 *   is used as the base: the Host of any other request is chosen by its sender, so no link is
 *   built from it.
 * - A failure is logged by its Postgres code only: a query error carries the statement's
 *   parameters, which here are addresses and hashes.
 * - No route here lets one account act on another's password.
 */
import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { Express, Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { passwordProblem } from '../shared/password-policy.js';
import { config } from './config.js';
import { postgresErrorOf } from './db-errors.js';
import {
  buildAddressRateLimiter,
  requireSameOriginJson,
} from './organization-invitation-routes.js';
import { isEmailConfigured, sendEmail } from './services/email.js';
import { recordAuditEvent, requestAuditContext } from './services/audit-events.js';
import logger from './services/logger.js';
import { notifySessionsEnded } from './services/page-access-events.js';
import { clearSessionCookies } from './session-cookies.js';
import type { DBStorage } from './storage.js';

export const PASSWORD_RESET_LIFETIME_MS = 60 * 60 * 1000;

export const FORGOT_PASSWORD_ANSWER = {
  message: 'If this address has an account, a mail with what to do next is on its way',
};

export const RESET_LINK_INVALID_BODY = {
  code: 'reset_link_invalid',
  message: 'This password reset link cannot be used',
};

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?$/i;

export function hashResetToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

const resetBodySchema = z.object({ token: z.string().max(512), password: z.string() }).strict();

function requestedEmail(req: Request): string | null {
  const raw = req.body?.email;
  if (typeof raw !== 'string') return null;
  const email = raw.trim();
  return email.length <= 255 && EMAIL_PATTERN.test(email) ? email : null;
}

/** The address a mailed link starts with, or null when there is none that can be relied on. */
function resetLinkBase(req: Request): string | null {
  const configured = (process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[^\s]+$/i.test(configured)) return configured;
  const host = req.get('host') ?? '';
  return LOOPBACK_HOST.test(host) ? `${req.protocol}://${host}` : null;
}

type ResetRequest = Request & { resetMailLimited?: boolean };

/** What of a failure may be logged (see the rule above). */
const failureCode = (error: unknown) => ({ code: postgresErrorOf(error)?.code ?? 'none' });

/** Counts the requests for one address. Past the limit the answer is the same; no mail is sent. */
function buildResetEmailLimiter(opts: { windowMs: number; max: number }): RequestHandler {
  return rateLimit({
    windowMs: opts.windowMs,
    max: opts.max,
    // No headers: they would say how often this address has been asked for
    standardHeaders: false,
    legacyHeaders: false,
    skip: (req) => !config.rateLimitEnabled || requestedEmail(req) === null,
    keyGenerator: (req) => `reset-email:${requestedEmail(req)!.toLowerCase()}`,
    handler: (req, _res, next) => {
      (req as ResetRequest).resetMailLimited = true;
      next();
    },
  });
}

/** The work of a reset request, done after it is answered. Never throws. */
async function sendResetMail(storage: DBStorage, email: string, base: string | null) {
  try {
    if (!isEmailConfigured()) return;
    const account = await storage.findAccountForPasswordReset(email);
    if (!account?.isActive) return;
    if (!account.hasPassword) {
      await sendEmail({
        to: account.email,
        subject: '[Papyr.us] 비밀번호 재설정 안내',
        text:
          '이 계정은 비밀번호 없이 Google 또는 GitHub 로그인을 사용합니다. ' +
          '로그인 화면에서 해당 로그인 버튼으로 들어오세요.\n\n' +
          '요청한 적이 없다면 이 메일을 무시하세요.',
      });
      return;
    }
    if (!base) {
      logger.warn('[PasswordReset] No mail sent: set APP_BASE_URL to the address of this server');
      return;
    }
    const token = randomBytes(32).toString('base64url');
    const issued = await storage.issuePasswordResetToken(
      account.id,
      hashResetToken(token),
      PASSWORD_RESET_LIFETIME_MS
    );
    if (!issued) return;
    await sendEmail({
      to: account.email,
      subject: '[Papyr.us] 비밀번호 재설정',
      text:
        `아래 링크를 열어 새 비밀번호를 정하세요. 링크는 1시간 동안 한 번만 쓸 수 있습니다.\n` +
        `${base}/reset-password#token=${token}\n\n` +
        '요청한 적이 없다면 이 메일을 무시하세요. 비밀번호는 바뀌지 않습니다.',
    });
  } catch (error) {
    logger.error('[PasswordReset] Failed to prepare a reset mail', failureCode(error));
  }
}

export function registerPasswordResetRoutes(app: Express, storage: DBStorage) {
  const rlForgotAddress = buildAddressRateLimiter({ windowMs: 60_000, max: 10 });
  const rlForgotEmail = buildResetEmailLimiter({ windowMs: 15 * 60_000, max: 3 });
  const rlReset = buildAddressRateLimiter({ windowMs: 60_000, max: 10 });

  app.post(
    '/api/auth/forgot-password',
    requireSameOriginJson,
    rlForgotAddress,
    rlForgotEmail,
    (req: Request, res: Response) => {
      const email = requestedEmail(req);
      const base = resetLinkBase(req);
      res.set('Cache-Control', 'no-store');
      res.json(FORGOT_PASSWORD_ANSWER);
      if (email !== null && !(req as ResetRequest).resetMailLimited) {
        setImmediate(() => void sendResetMail(storage, email, base));
      }
    }
  );

  app.post('/api/auth/reset-password', requireSameOriginJson, rlReset, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const parsed = resetBodySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json(RESET_LINK_INVALID_BODY);
    // Said before the link is looked at, so a password that is refused leaves the link usable
    if (passwordProblem(parsed.data.password)) {
      return res.status(400).json({
        code: 'password_policy',
        message:
          'Password must be 8 to 128 characters with at least one letter, one number, and one special character',
      });
    }
    if (!TOKEN_PATTERN.test(parsed.data.token)) {
      return res.status(400).json(RESET_LINK_INVALID_BODY);
    }
    try {
      const hashedPassword = await bcrypt.hash(parsed.data.password, 12);
      const userId = await storage.resetPasswordWithToken(
        hashResetToken(parsed.data.token),
        hashedPassword
      );
      if (userId === null) return res.status(400).json(RESET_LINK_INVALID_BODY);
      clearSessionCookies(res);
      await recordAuditEvent(storage, {
        actorUserId: userId,
        eventType: 'auth.password.reset',
        targetType: 'user',
        targetId: userId,
        ...requestAuditContext(req),
      });
      res.json({ message: 'Password changed. Sign in with the new password' });
      await notifySessionsEnded(userId);
    } catch (error) {
      logger.error('[PasswordReset] Failed to reset a password', failureCode(error));
      if (!res.headersSent) return res.status(500).json({ message: 'Server error' });
    }
  });
}
