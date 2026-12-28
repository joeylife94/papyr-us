/**
 * The two session cookies: an access token (1 hour) and a refresh token (30 days).
 *
 * Both carry the password version of the account row the caller read to decide on the session
 * (see passwordVersion), so a password change committed after that read ends them.
 */
import type { Response } from 'express';
import jwt from 'jsonwebtoken';
import { passwordVersion } from './auth-tokens.js';
import { config } from './config.js';

function cookieOptions() {
  return { httpOnly: true, secure: config.isProduction, sameSite: 'lax' as const };
}

export function setSessionCookies(
  res: Response,
  account: { id: number; email: string; passwordChangedAt: Date | null }
): { role: 'admin' | 'user' } {
  const pwd = passwordVersion(account.passwordChangedAt);
  const role = config.adminEmails.includes(account.email.toLowerCase()) ? 'admin' : 'user';
  const accessToken = jwt.sign(
    { id: account.id, email: account.email, role, pwd },
    config.jwtSecret,
    { expiresIn: '1h' }
  );
  const refreshToken = jwt.sign({ id: account.id, type: 'refresh', pwd }, config.jwtSecret, {
    expiresIn: '30d',
  });
  res
    .cookie('accessToken', accessToken, { ...cookieOptions(), maxAge: 60 * 60 * 1000 })
    .cookie('refreshToken', refreshToken, { ...cookieOptions(), maxAge: 30 * 24 * 60 * 60 * 1000 });
  return { role };
}

export function clearSessionCookies(res: Response): void {
  res.clearCookie('accessToken', cookieOptions()).clearCookie('refreshToken', cookieOptions());
}
