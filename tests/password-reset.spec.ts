/**
 * Password reset end to end against the real server and PostgreSQL, with a link issued by the
 * operator script (scripts/issue-password-reset.mjs, DATABASE_URL). Synthetic accounts only. The
 * route rules are in server/tests/password-reset-routes.test.ts.
 *
 * Rules under test:
 * - the login page leads to the request page, whose confirmation is the same for any address;
 * - a link sets a new password once, and the page takes the token out of the address bar;
 * - a session signed in before the reset is signed out;
 * - the old password is refused, the new one works, and the used link is refused;
 * - both pages work by keyboard on a narrow screen.
 */
import { execFileSync } from 'node:child_process';
import { test, expect, request as playwrightRequest } from '@playwright/test';
import { loginPageWithCookies, registerTestUser } from './e2e-helpers';

const BASE_URL = process.env.BASE_URL || 'http://localhost:5003';
const NEW_PASSWORD = 'Changed-password9!';

test.describe('Password reset', () => {
  test('a reset link changes the password once and signs other sessions out', async ({
    browser,
    request,
  }) => {
    test.setTimeout(120_000);
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required to issue a link');
    const user = await registerTestUser(request, 'reset');

    // A browser already signed in to the account
    const signedIn = await browser.newContext({ baseURL: BASE_URL });
    // The browser of the person who forgot the password, on a phone-sized screen
    const forgetful = await browser.newContext({
      baseURL: BASE_URL,
      viewport: { width: 390, height: 844 },
      storageState: { cookies: [], origins: [] },
    });
    const api = await playwrightRequest.newContext({ baseURL: BASE_URL });
    try {
      const other = await signedIn.newPage();
      await loginPageWithCookies(other, user.email, user.password);
      expect((await other.request.get('/api/auth/me')).status()).toBe(200);

      const page = await forgetful.newPage();
      const overflow = () =>
        page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      await page.goto('/login');
      const forgotLink = page.getByRole('link', { name: '비밀번호를 잊으셨나요?' });
      await expect(forgotLink).toBeVisible();
      expect(await overflow()).toBeLessThanOrEqual(0);
      await forgotLink.press('Enter');
      await expect(page).toHaveURL(/\/forgot-password$/);
      // The place the confirmation appears in is there before it does, so it is announced
      const confirmationRegion = page.getByTestId('forgot-password-sent');
      await expect(confirmationRegion).toHaveAttribute('role', 'status');
      await expect(confirmationRegion).toBeEmpty();
      const backHeight = async () =>
        (await page.getByRole('link', { name: '로그인으로 돌아가기' }).boundingBox())!.height;
      expect(await backHeight()).toBeGreaterThanOrEqual(24);
      await expect(page.getByLabel('이메일')).toBeFocused();
      expect(await overflow()).toBeLessThanOrEqual(0);
      await page.keyboard.type(user.email);
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('forgot-password-sent')).toContainText('운영자에게 문의');

      const link = execFileSync(
        process.execPath,
        ['scripts/issue-password-reset.mjs', user.email],
        {
          env: { ...process.env, APP_BASE_URL: BASE_URL },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      ).trim();
      expect(link).toContain(`${BASE_URL}/reset-password#token=`);

      await page.goto(link);
      await expect(page).toHaveURL(`${BASE_URL}/reset-password`);
      const password = page.getByLabel('새 비밀번호', { exact: true });
      const confirmation = page.getByLabel('새 비밀번호 확인');
      await expect(password).toBeFocused();
      expect(await backHeight()).toBeGreaterThanOrEqual(24);
      expect(await overflow()).toBeLessThanOrEqual(0);

      // A mismatch is said at the field it belongs to
      await page.keyboard.type(NEW_PASSWORD);
      await page.keyboard.press('Tab');
      await page.keyboard.type('Different-password9!');
      await page.keyboard.press('Enter');
      await expect(confirmation).toHaveAttribute('aria-invalid', 'true');
      await expect(confirmation).toHaveAccessibleDescription('두 비밀번호가 같지 않습니다.');
      await expect(confirmation).toBeFocused();

      await confirmation.fill(NEW_PASSWORD);
      const reset = page.waitForResponse('**/api/auth/reset-password');
      await confirmation.press('Enter');
      expect((await reset).status()).toBe(200);
      await expect(page).toHaveURL(`${BASE_URL}/login`);

      // The other browser is signed out, by its own requests and on its next page load
      expect((await other.request.get('/api/auth/me')).status()).toBe(401);
      expect((await other.request.post('/api/auth/refresh')).status()).toBe(401);
      await other.goto('/');
      await expect(other).toHaveURL(/\/login/);

      const login = (secret: string) =>
        api.post('/api/auth/login', { data: { email: user.email, password: secret } });
      expect((await login(user.password)).status()).toBe(401);
      expect((await login(NEW_PASSWORD)).status()).toBe(200);

      // The used link sets nothing again
      await page.goto(link);
      await expect(page).toHaveURL(`${BASE_URL}/reset-password`);
      await password.fill('Another-password9!');
      await confirmation.fill('Another-password9!');
      await confirmation.press('Enter');
      await expect(page.getByTestId('reset-link-unusable')).toBeVisible();
      expect((await login('Another-password9!')).status()).toBe(401);
      expect((await login(NEW_PASSWORD)).status()).toBe(200);
    } finally {
      await signedIn.close();
      await forgetful.close();
      await api.dispose();
    }
  });
});
