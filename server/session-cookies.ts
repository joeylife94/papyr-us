/**
 * The two session cookies: an access token (1 hour) and a refresh token (30 days).
 *
 * `issuedAt` is the tokens' `iat`, in seconds. A caller that checks something about the account
 * before issuing passes the time from before it read the account, so that a password change
 * committed after that read ends these tokens too.
 */
import type { Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from './config.js';

export const nowInSeconds = () => Math.floor(Date.now() / 1000);

function cookieOptions() {
  return { httpOnly: true, secure: config.isProduction, sameSite: 'lax' as const };
}

export function setSessionCookies(
  res: Response,
  account: { id: number; email: string },
  issuedAt: number
): { role: 'admin' | 'user' } {
  const role = config.adminEmails.includes(account.email.toLowerCase()) ? 'admin' : 'user';
  const accessToken = jwt.sign(
    { id: account.id, email: account.email, role, iat: issuedAt },
    config.jwtSecret,
    { expiresIn: '1h' }
  );
  const refreshToken = jwt.sign(
    { id: account.id, type: 'refresh', iat: issuedAt },
    config.jwtSecret,
    { expiresIn: '30d' }
  );
  res
    .cookie('accessToken', accessToken, { ...cookieOptions(), maxAge: 60 * 60 * 1000 })
    .cookie('refreshToken', refreshToken, { ...cookieOptions(), maxAge: 30 * 24 * 60 * 60 * 1000 });
  return { role };
}

export function clearSessionCookies(res: Response): void {
  res.clearCookie('accessToken', cookieOptions()).clearCookie('refreshToken', cookieOptions());
}
