import { test, expect, type Page } from '@playwright/test';
import {
  createAuthenticatedApiContext,
  loginPageWithCookies,
  registerTestUser,
} from './e2e-helpers';

// Realtime (Yjs) collaboration is feature-flagged off by default. Run this spec against a
// server started with FEATURE_COLLABORATION=true; in CI it fails if the flag is off, and
// locally it is skipped.
test('two editors share edits in real time and the save keeps them', async ({
  browser,
  request,
}) => {
  const flags = await (await request.get('/api/features')).json();
  if (process.env.CI) {
    expect(flags.FEATURE_COLLABORATION).toBe(true);
  } else {
    test.skip(!flags.FEATURE_COLLABORATION, 'FEATURE_COLLABORATION is disabled on this server');
  }

  const user = await registerTestUser(request, 'collab');
  const api = await createAuthenticatedApiContext(user.email, user.password);
  const stamp = Date.now();
  const slug = `collab-${stamp}`;
  // No stored blocks: the server seeds the shared document from the page content.
  const created = await api.post('/api/pages', {
    data: {
      title: `Collab ${stamp}`,
      slug,
      content: 'seed',
      folder: 'docs',
      author: 'u',
      tags: [],
    },
  });
  expect(created.status()).toBe(201);
  const pageId = (await created.json()).id;

  const openEditor = async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const yjsLogs: string[] = [];
    page.on('console', (message) => {
      if (message.text().startsWith('[Yjs]')) yjsLogs.push(message.text());
    });
    await loginPageWithCookies(page, user.email, user.password);
    // In-place editing (#103 E2): the page view is the collaborative editor.
    await page.goto(`/page/${slug}`);
    await expect(page.getByTestId('page-title')).toHaveAttribute('contenteditable', 'true');
    await expect
      .poll(() => yjsLogs.some((log) => log.startsWith('[Yjs] Document initialized')))
      .toBe(true);
    return { context, page, yjsLogs };
  };
  const textarea = (page: Page) => page.locator('textarea').first();

  const a = await openEditor();
  const b = await openEditor();
  await expect(textarea(a.page)).toHaveValue('seed');
  await expect(textarea(b.page)).toHaveValue('seed');

  // The connection stays up while idle (no reconnect churn).
  const connectsBefore = a.yjsLogs.filter((log) => log.startsWith('[Yjs] Connected')).length;
  await a.page.waitForTimeout(2000);
  expect(a.yjsLogs.filter((log) => log.startsWith('[Yjs] Connected')).length).toBe(connectsBefore);

  await textarea(a.page).fill(`from A ${stamp}`);
  await expect(textarea(b.page)).toHaveValue(`from A ${stamp}`);
  await textarea(b.page).fill(`from B ${stamp}`);
  await expect(textarea(a.page)).toHaveValue(`from B ${stamp}`);

  // No save button: autosave (and the Yjs server's own saves) persist the merged text, and the
  // server derives `content` from the blocks.
  await expect
    .poll(async () => (await (await api.get(`/api/pages/${pageId}`)).json()).content, {
      timeout: 15_000,
    })
    .toBe(`from B ${stamp}`);

  // A block reorder (#103 E3) is one Yjs move, so both editors converge on the new order and
  // the stored content follows it.
  const order = (page: Page) =>
    page
      .locator('[data-page-body] [data-block-row] textarea')
      .evaluateAll((els) => els.map((el) => (el as HTMLTextAreaElement).value));
  await textarea(a.page).press('End');
  await textarea(a.page).press('Enter');
  const second = a.page.locator('[data-page-body] [data-block-row] textarea').nth(1);
  await expect(second).toBeFocused();
  await second.fill(`second ${stamp}`);
  await expect.poll(() => order(b.page)).toEqual([`from B ${stamp}`, `second ${stamp}`]);
  await second.press('Alt+ArrowUp');
  await expect.poll(() => order(a.page)).toEqual([`second ${stamp}`, `from B ${stamp}`]);
  await expect.poll(() => order(b.page)).toEqual([`second ${stamp}`, `from B ${stamp}`]);
  await expect
    .poll(async () => (await (await api.get(`/api/pages/${pageId}`)).json()).content, {
      timeout: 15_000,
    })
    .toBe(`second ${stamp}\n\nfrom B ${stamp}`);

  await a.context.close();
  await b.context.close();
  await api.delete(`/api/pages/${pageId}`).catch(() => {});
  await api.dispose();
});

test('with the shared document open, the body has one way to the page', async ({
  browser,
  request,
}) => {
  const flags = await (await request.get('/api/features')).json();
  if (process.env.CI) expect(flags.FEATURE_COLLABORATION).toBe(true);
  else test.skip(!flags.FEATURE_COLLABORATION, 'FEATURE_COLLABORATION is disabled on this server');

  const user = await registerTestUser(request, 'one-writer');
  const api = await createAuthenticatedApiContext(user.email, user.password);
  const slug = `one-writer-${Date.now()}`;
  const created = await api.post('/api/pages', {
    data: {
      title: 'One writer',
      slug,
      content: 'one\n\ntwo',
      folder: 'docs',
      author: 'u',
      tags: [],
    },
  });
  expect(created.status()).toBe(201);
  const pageId = (await created.json()).id;
  const stored = async () =>
    (await (await api.get(`/api/pages/${pageId}`)).json()).content as string;

  const context = await browser.newContext();
  const page = await context.newPage();
  // Chromium keeps open WebSockets when a context goes offline, so they are cut here
  let offline = false;
  const cut: Array<() => void> = [];
  await context.routeWebSocket(/\/socket\.io\//, (ws) => {
    if (offline) return void ws.close();
    const server = ws.connectToServer();
    cut.push(() => {
      void server.close();
      void ws.close();
    });
  });
  const autosaved: string[][] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/autosave')) autosaved.push(Object.keys(r.postDataJSON()));
  });
  const synced = page.waitForEvent('console', (m) =>
    m.text().startsWith('[Yjs] Document initialized')
  );
  await loginPageWithCookies(page, user.email, user.password);
  await page.goto(`/page/${slug}`);
  await synced;
  const block = (index: number) => page.locator('[data-block-row] textarea').nth(index);
  const status = page.locator('header').getByRole('status');

  // "Saved" means the page holds it
  await block(0).fill('one, typed');
  await expect(status).toHaveText('저장됨', { timeout: 15_000 });
  expect(await stored()).toBe('one, typed\n\ntwo');

  // Without a connection the person is told, and what they typed is saved when it returns
  offline = true;
  await context.setOffline(true);
  cut.splice(0).forEach((close) => close());
  await expect(page.getByText('Yjs 연결 끊김')).toBeVisible({ timeout: 40_000 });
  await block(1).fill('two, offline');
  await expect(status).toHaveText('저장되지 않음 · 서버에 연결되면 저장됩니다');
  offline = false;
  await context.setOffline(false);
  await expect(status).toHaveText('저장됨', { timeout: 30_000 });
  expect(await stored()).toBe('one, typed\n\ntwo, offline');

  // The other fields still go through autosave, and never carry the body
  await page.getByTestId('page-title').fill('One writer, renamed');
  await expect.poll(() => autosaved.length, { timeout: 15_000 }).toBeGreaterThan(0);
  expect(autosaved.flat()).not.toContain('blocks');

  // Leaving the page inside the app while the realtime connection is down loses nothing
  offline = true;
  cut.splice(0).forEach((close) => close());
  await expect(page.getByText('Yjs 연결 끊김')).toBeVisible();
  await block(1).fill('two, left behind');
  await expect(status).toHaveText('저장되지 않음 · 서버에 연결되면 저장됩니다');
  await page.getByRole('link', { name: '문서', exact: true }).first().click();
  await expect(page.getByTestId('page-title')).toHaveCount(0);
  offline = false;
  await expect.poll(stored, { timeout: 30_000 }).toBe('one, typed\n\ntwo, left behind');
  await context.close();
  await api.dispose();
});

test('a body written past the shared document is refused while it is open, and kept', async ({
  browser,
  request,
}) => {
  const flags = await (await request.get('/api/features')).json();
  if (process.env.CI) expect(flags.FEATURE_COLLABORATION).toBe(true);
  else test.skip(!flags.FEATURE_COLLABORATION, 'FEATURE_COLLABORATION is disabled on this server');

  const user = await registerTestUser(request, 'held-body');
  const api = await createAuthenticatedApiContext(user.email, user.password);
  const slug = `held-body-${Date.now()}`;
  const created = await api.post('/api/pages', {
    data: { title: 'Held body', slug, content: 'seed', folder: 'docs', author: 'u', tags: [] },
  });
  expect(created.status()).toBe(201);
  const pageId = (await created.json()).id;
  const stored = async () =>
    (await (await api.get(`/api/pages/${pageId}`)).json()).content as string;
  const keptVersions = async () => {
    const versions = await (await api.get(`/api/pages/${pageId}/versions`)).json();
    const contents: string[] = [];
    for (const v of versions) {
      if (v.changeDescription !== 'Not saved: page open in realtime editing') continue;
      const one = await (await api.get(`/api/pages/${pageId}/versions/${v.id}`)).json();
      contents.push(one.content);
    }
    return contents;
  };

  // B holds the shared document
  const holder = await browser.newContext();
  const b = await holder.newPage();
  const synced = b.waitForEvent('console', (m) =>
    m.text().startsWith('[Yjs] Document initialized')
  );
  await loginPageWithCookies(b, user.email, user.password);
  await b.goto(`/page/${slug}`);
  await synced;

  // A cannot reach the realtime server, so its editor saves the body over REST
  const other = await browser.newContext();
  await other.routeWebSocket(/\/socket\.io\//, (ws) => void ws.close());
  await other.route(/\/socket\.io\//, (route) => route.abort());
  const a = await other.newPage();
  await a.clock.install();
  await loginPageWithCookies(a, user.email, user.password);
  await a.goto(`/page/${slug}`);
  const block = (page: typeof a) => page.locator('[data-page-body] textarea').first();
  await expect(block(a)).toHaveValue('seed');
  let autosaves = 0;
  a.on('request', (r) => {
    if (r.url().endsWith('/autosave')) autosaves += 1;
  });
  const refused = a.waitForResponse(
    (r) => r.url().endsWith(`/api/pages/${pageId}/autosave`) && r.status() === 409
  );
  await block(a).fill('typed without the shared document');
  expect((await (await refused).json()).realtimeOpen).toBe(true);

  const notice = a.getByTestId('page-save-conflict');
  await expect(notice).toContainText(
    '이 페이지의 실시간 문서가 아직 열려 있어 내 편집은 버전 기록에 보관했습니다.'
  );
  await expect(a.locator('header').getByRole('status')).toHaveText(
    '저장되지 않음 · 실시간 편집 중'
  );
  expect(await stored()).toBe('seed');
  expect(await keptVersions()).toEqual(['typed without the shared document']);

  // More typing waits with the conflict instead of being sent again
  await block(a).fill('typed without the shared document, and more');
  // Past every autosave timer, then one round trip so that a request made by one has been seen
  await a.clock.fastForward(60_000);
  await a.evaluate(() => fetch('/api/features').then(() => null));
  expect(autosaves).toBe(1);

  await notice.getByRole('link', { name: '문서 기록 보기' }).click();
  await expect(a.getByRole('dialog')).toContainText('저장 안 됨: 실시간 편집 중인 페이지');

  // B's next realtime save is what the page holds, and A's text is still in the history
  await block(b).fill('typed in the shared document');
  await expect.poll(stored, { timeout: 15_000 }).toBe('typed in the shared document');
  expect(await keptVersions()).toEqual(['typed without the shared document']);

  // The same refusal for a direct API write with A's session
  const direct = await api.put(`/api/pages/${pageId}/autosave`, {
    data: {
      blocks: [
        { id: 'z', type: 'paragraph', content: 'by api', properties: {}, order: 0, children: [] },
      ],
    },
  });
  expect(direct.status()).toBe(409);
  expect((await direct.json()).realtimeOpen).toBe(true);
  expect(await stored()).toBe('typed in the shared document');
  expect(await keptVersions()).toContain('by api');

  await other.close();
  await holder.close();
  await api.delete(`/api/pages/${pageId}`).catch(() => {});
  await api.dispose();
});
