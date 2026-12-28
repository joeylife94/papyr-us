import { clearAllRecent } from './recent-pages';

// Capture the native fetch at module-init time, before setup-fetch.ts can override
// window.fetch. All calls in this module must use _nativeFetch to avoid the infinite
// recursion: window.fetch → http() → window.fetch → ...
const _nativeFetch = fetch;

// Flag to prevent multiple concurrent refresh attempts
let _refreshing: Promise<boolean> | null = null;

/**
 * Attempt to refresh the access token using the stored HttpOnly refresh-token cookie.
 * Returns true if the server issued new cookies.
 */
async function tryRefreshToken(): Promise<boolean> {
  try {
    const res = await _nativeFetch('/api/auth/refresh', {
      method: 'POST',
      credentials: 'include',
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Renews the access token once for everyone who asks at the same time. */
export function refreshSession(): Promise<boolean> {
  _refreshing ??= tryRefreshToken().finally(() => {
    _refreshing = null;
  });
  return _refreshing;
}

// Lightweight fetch wrapper: sends cookies automatically and handles 401
export async function http(input: RequestInfo | URL, init: RequestInit = {}) {
  // Always include credentials so HttpOnly auth cookies are forwarded
  const res = await _nativeFetch(input, { ...init, credentials: 'include' });

  // Determine the request URL string for path-based skip logic
  const urlStr =
    typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;

  // Skip forced logout/redirect for auth-related endpoints.
  // - /api/auth/me returning 401 is expected during initial load when not logged in
  // - /api/auth/login, /api/auth/register should never trigger a redirect loop
  // - /api/features is a public endpoint
  const isAuthEndpoint = /\/api\/auth\//.test(urlStr) || /\/api\/features/.test(urlStr);

  // Only treat 401 (unauthorized) as an authentication failure. 403 means
  // "forbidden" (insufficient permissions) and should not force a logout.
  if (res.status === 401 && !isAuthEndpoint) {
    // Attempt to refresh the access token using the cookie before giving up
    const refreshed = await refreshSession();

    if (refreshed) {
      // Retry with the new cookies the server just set
      return _nativeFetch(input, { ...init, credentials: 'include' });
    }

    // Refresh failed: the session is over. The recent-page lists of this browser go with it, as
    // they do on sign out.
    try {
      clearAllRecent(window.localStorage);
    } catch {
      // Storage unavailable: nothing stored to clear
    }
    // Redirect to login
    const current = window.location.pathname + window.location.search;
    // Pages a signed-out person works on: leaving one would lose what they are doing
    const signedOutPage = /^\/(login|register|forgot-password|reset-password)/.test(current);
    if (!signedOutPage) {
      const url = new URL('/login', window.location.origin);
      url.searchParams.set('redirect', current);
      window.location.replace(url.toString());
    }
    throw new Error(`Auth error: ${res.status}`);
  }

  return res;
}
