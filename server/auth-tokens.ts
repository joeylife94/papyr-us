import jwt from 'jsonwebtoken';
import { config } from './config.js';

/**
 * Verifies `token` as an access token and returns its payload; throws otherwise.
 *
 * Access and refresh tokens are signed with the same secret. A refresh token only buys new
 * tokens at POST /api/auth/refresh and outlives an access token by weeks, so it must never be
 * accepted where a session is checked: REST middleware, the Socket.IO namespaces and the
 * collaboration server all verify through this function.
 */
export function verifyAccessToken(token: string): any {
  const payload = jwt.verify(token, config.jwtSecret);
  if (!payload || typeof payload !== 'object' || (payload as any).type === 'refresh') {
    throw new Error('Not an access token');
  }
  return payload;
}

/** The part of storage that tells whether an account may hold a session. */
export type AccountActivityStore = {
  getUserAccount(
    userId: number
  ): Promise<{ isActive: boolean; passwordChangedAt?: Date | null } | undefined>;
};

/**
 * Whether a token issued at `iat` (seconds) is older than the account's last password change, and
 * so is no session. `iat` has whole seconds, so the time of the change is floored to the second:
 * a token issued in the second of the change is accepted. An account whose password never changed
 * accepts any; after a change, a token that does not say when it was issued is refused.
 */
export function predatesPasswordChange(
  iat: unknown,
  passwordChangedAt: Date | null | undefined
): boolean {
  if (!passwordChangedAt) return false;
  const changedSecond = Math.floor(passwordChangedAt.getTime() / 1000);
  return typeof iat !== 'number' || !(iat >= changedSecond);
}

/**
 * A valid token that is no session: its account is deactivated, missing or not named by it, or the
 * password changed after it was issued.
 */
export class InactiveAccountError extends Error {
  constructor() {
    super('Account is not active');
    this.name = 'InactiveAccountError';
  }
}

/** The account could not be read, so no session can be confirmed. */
export class AccountLookupError extends Error {
  constructor(cause: unknown) {
    super('Account lookup failed');
    this.name = 'AccountLookupError';
    (this as { cause?: unknown }).cause = cause;
  }
}

/**
 * Verifies `token` as an access token of an account that is active now, and returns its payload.
 * The flag is read from storage on every call, so deactivating an account ends its sessions at
 * once, and so is the time of its last password change, which ends the sessions from before it.
 * Throws InactiveAccountError (the account is deactivated or missing, the token names no account,
 * or the token is older than the password), AccountLookupError (the account could not be read) or the verification error of
 * verifyAccessToken; nothing is accepted on a failure.
 */
export async function verifyActiveAccessToken(
  token: string,
  store: AccountActivityStore
): Promise<any> {
  const payload = verifyAccessToken(token);
  const accountId = Number(payload.id);
  if (!Number.isInteger(accountId) || accountId <= 0) throw new InactiveAccountError();
  let account: Awaited<ReturnType<AccountActivityStore['getUserAccount']>>;
  try {
    account = await store.getUserAccount(accountId);
  } catch (error) {
    throw new AccountLookupError(error);
  }
  if (account?.isActive !== true) throw new InactiveAccountError();
  if (predatesPasswordChange(payload.iat, account.passwordChangedAt)) {
    throw new InactiveAccountError();
  }
  return payload;
}
