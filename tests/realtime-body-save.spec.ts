/**
 * While a realtime document holds a page, only that document saves the page body; the other
 * fields, and the body without a document, are saved over REST. Run against a server with
 * FEATURE_COLLABORATION=true; in CI it fails if the flag is off, and locally it is skipped.
 * Every account and page is made by the spec.
 */
import { test, expect, type Browser, type Page, type WebSocketRoute } from '@playwright/test';
import { Pool } from 'pg';
import * as Y from 'yjs';
import { readBlocks } from '../shared/yjs-blocks';
import {
  createAuthenticatedApiContext,
  loginPageWithCookies,
  registerTestUser,
} from './e2e-helpers';

/** What the test does to the realtime connection of one browser. */
interface Link {
  /** Joins are sent as from an older editor, which the server refuses. */
  outdated: boolean;
  /** New connections are closed at once. */
  down: boolean;
  /** The server's document is kept back until `release` is called. */
  holdInit: boolean;
  release: () => void;
  drop: () => Promise<void>;
}

async function control(page: Page): Promise<Link> {
  const sockets: WebSocketRoute[] = [];
  const waiting: Array<() => void> = [];
  const link: Link = {
    outdated: false,
    down: false,
    holdInit: false,
    release: () => {
      link.holdInit = false;
      waiting.splice(0).forEach((send) => send());
    },
    drop: async () => {
      for (const socket of sockets.splice(0)) await socket.close();
    },
  };
  await page.routeWebSocket(/\/socket\.io\//, (socket) => {
    if (link.down) {
      void socket.close();
      return;
    }
    sockets.push(socket);
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      const text = String(message);
      server.send(
        link.outdated && text.includes('yjs:join')
          ? text.replace(/"schema":\d+/, '"schema":1')
          : message
      );
    });
    server.onMessage((message) => {
      if (link.holdInit && String(message).includes('yjs:init')) {
        waiting.push(() => socket.send(message));
      } else socket.send(message);
    });
  });
  return link;
}

async function setup(browser: Browser, request: Parameters<typeof registerTestUser>[0]) {
  const flags = await (await request.get('/api/features')).json();
  test.skip(
    !process.env.CI && !flags.FEATURE_COLLABORATION,
    'FEATURE_COLLABORATION is disabled on this server'
  );
  expect(flags.FEATURE_COLLABORATION).toBe(true);

  const user = await registerTestUser(request, 'body-save');
  const api = await createAuthenticatedApiContext(user.email, user.password);
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const slug = `body-save-${stamp}`;
  const created = await api.post('/api/pages', {
    data: {
      title: `Body ${stamp}`,
      slug,
      content: 'seed',
      blocks: [{ id: 'b1', type: 'paragraph', content: 'seed', properties: {}, order: 0 }],
      folder: 'docs',
      author: 'u',
      tags: [],
    },
  });
  expect(created.status()).toBe(201);
  const pageId: number = (await created.json()).id;

  const context = await browser.newContext();
  const page = await context.newPage();
  const link = await control(page);
  /** The body of every REST save of this page that carried blocks. */
  const restBodies: Array<Record<string, unknown>> = [];
  page.on('request', (sent) => {
    if (sent.method() !== 'PUT') return;
    if (!new RegExp(`/api/pages/${pageId}(/autosave)?$`).test(new URL(sent.url()).pathname)) return;
    const body = sent.postDataJSON() as Record<string, unknown>;
    if ('blocks' in body) restBodies.push(body);
  });
  const logs: string[] = [];
  page.on('console', (message) => logs.push(message.text()));
  await loginPageWithCookies(page, user.email, user.password);
  const open = async () => {
    await page.goto(`/page/${slug}`);
    await expect(page.getByTestId('page-title')).toHaveAttribute('contenteditable', 'true');
  };
  const joined = () =>
    expect.poll(() => logs.some((log) => log.startsWith('[Yjs] Document initialized'))).toBe(true);
  const stored = async (): Promise<string> =>
    (await (await api.get(`/api/pages/${pageId}`)).json()).content;
  const close = async () => {
    await context.close();
    await api.delete(`/api/pages/${pageId}`).catch(() => {});
    await api.dispose();
  };
  return { api, user, page, pageId, link, restBodies, logs, open, joined, stored, close };
}

const rows = (page: Page) => page.locator('[data-page-body] [data-block-row]');
const field = (page: Page, at: number) => rows(page).nth(at).locator('textarea');
const saveStatus = (page: Page) => page.getByRole('status').filter({ hasText: /저장/ }).first();

test('a page with a realtime document saves its body through it and its title over REST', async ({
  browser,
  request,
}) => {
  const t = await setup(browser, request);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await t.open();
    await t.joined();

    await field(t.page, 0).fill('typed in the document');
    await field(t.page, 0).press('End');
    await field(t.page, 0).press('Enter');
    await expect(rows(t.page)).toHaveCount(2);
    await field(t.page, 1).fill('a second block');
    await expect(saveStatus(t.page)).toHaveText('저장됨');
    await expect
      .poll(t.stored, { timeout: 20_000 })
      .toBe('typed in the document\n\na second block');

    const titleSaved = t.page.waitForResponse(
      (res) => new URL(res.url()).pathname === `/api/pages/${t.pageId}/autosave`
    );
    await t.page.getByTestId('page-title').fill('Retitled');
    expect((await titleSaved).request().postDataJSON()).toEqual({ title: 'Retitled' });

    // The stored realtime state reads as the page does
    await expect
      .poll(async () => {
        const { rows: states } = await pool.query(
          'select state from page_yjs_states where page_id = $1',
          [t.pageId]
        );
        const doc = new Y.Doc();
        Y.applyUpdate(doc, states[0].state);
        return readBlocks(doc).map((block) => block.content);
      })
      .toEqual(['typed in the document', 'a second block']);

    // A comment on a block typed a moment ago waits for the document to be stored
    await rows(t.page).nth(1).locator('textarea').fill('typed just now');
    await rows(t.page).nth(1).getByTestId('block-comment-button').click();
    await t.page.getByTestId('comment-input').fill('About this block');
    const posted = t.page.waitForResponse(
      (res) =>
        res.request().method() === 'POST' &&
        new URL(res.url()).pathname === `/api/pages/${t.pageId}/comments`
    );
    await t.page.getByRole('button', { name: 'Post Comment' }).click();
    const comment = await posted;
    expect(comment.status()).toBe(201);
    expect((await comment.json()).blockExcerpt).toBe('typed just now');

    expect(t.restBodies).toEqual([]);
  } finally {
    await pool.end();
    await t.close();
  }
});

test('a page whose realtime join is refused saves its body over REST', async ({
  browser,
  request,
}) => {
  const t = await setup(browser, request);
  try {
    t.link.outdated = true;
    await t.open();
    await expect
      .poll(() => t.logs.some((log) => log.includes('This page editor is out of date')))
      .toBe(true);
    await field(t.page, 0).fill('saved without a document');
    await expect.poll(t.stored).toBe('saved without a document');
    expect(t.restBodies.length).toBeGreaterThan(0);
  } finally {
    await t.close();
  }
});

test('when a rejoin is refused the unsent text is handed back and the body goes over REST again', async ({
  browser,
  request,
}) => {
  const t = await setup(browser, request);
  try {
    await t.open();
    await t.joined();
    await field(t.page, 0).fill('stored by the document');
    await expect.poll(t.stored, { timeout: 20_000 }).toBe('stored by the document');

    t.link.down = true;
    await t.link.drop();
    await expect(t.page.getByText('Yjs 연결 끊김')).toBeVisible();
    await field(t.page, 0).fill('typed while disconnected');
    await expect(saveStatus(t.page)).toHaveText('저장 대기 중');
    t.link.outdated = true;
    t.link.down = false;

    // The stored body is shown again and the unsent text is offered back
    await expect(t.page.getByTestId('offline-change-text')).toHaveValue(
      'typed while disconnected',
      { timeout: 20_000 }
    );
    await expect(field(t.page, 0)).toHaveValue('stored by the document');
    expect(t.restBodies).toEqual([]);

    await field(t.page, 0).fill('saved over REST again');
    await expect.poll(t.stored).toBe('saved over REST again');
    expect(t.restBodies.length).toBeGreaterThan(0);
  } finally {
    await t.close();
  }
});

test('text typed before the document arrives is carried into it', async ({ browser, request }) => {
  const t = await setup(browser, request);
  try {
    t.link.holdInit = true;
    await t.open();
    const early = t.page.waitForResponse(
      (res) => new URL(res.url()).pathname === `/api/pages/${t.pageId}/autosave`
    );
    await field(t.page, 0).fill('typed before joining');
    await early;
    t.link.release();
    await t.joined();
    await expect(field(t.page, 0)).toHaveValue('typed before joining');

    const before = t.restBodies.length;
    await field(t.page, 0).fill('typed before joining, and after');
    await expect.poll(t.stored, { timeout: 20_000 }).toBe('typed before joining, and after');
    expect(t.restBodies.length).toBe(before);
  } finally {
    await t.close();
  }
});

test('leaving a page while disconnected keeps what was typed', async ({ browser, request }) => {
  const t = await setup(browser, request);
  try {
    await t.open();
    await t.joined();
    t.link.down = true;
    await t.link.drop();
    await expect(t.page.getByText('Yjs 연결 끊김')).toBeVisible();
    await field(t.page, 0).fill('typed just before leaving');
    expect(t.restBodies).toEqual([]);

    await t.page.getByRole('navigation', { name: '문서 경로' }).getByRole('link').click();
    await expect.poll(t.stored, { timeout: 20_000 }).toBe('typed just before leaving');
    expect(t.restBodies).toHaveLength(1);
    expect(t.restBodies[0]).toHaveProperty('baseRevision');
  } finally {
    await t.close();
  }
});

/** The text of every version in the page's history. */
async function versionTexts(t: Awaited<ReturnType<typeof setup>>): Promise<string[]> {
  const listed = await (await t.api.get(`/api/pages/${t.pageId}/versions`)).json();
  return Promise.all(
    listed.map(async ({ id }: { id: number }) => {
      const version = await t.api.get(`/api/pages/${t.pageId}/versions/${id}`);
      return (await version.json()).content;
    })
  );
}

/** A page stored once by the document, then typed into with the connection down. */
async function typedOfflineAfterASave(t: Awaited<ReturnType<typeof setup>>) {
  await t.open();
  await t.joined();
  await field(t.page, 0).fill('saved first');
  await expect.poll(t.stored, { timeout: 20_000 }).toBe('saved first');
  t.link.down = true;
  await t.link.drop();
  await expect(t.page.getByText('Yjs 연결 끊김')).toBeVisible();
  await field(t.page, 0).fill('saved first, then typed offline');
}

const leaveByBreadcrumb = (page: Page) =>
  page.getByRole('navigation', { name: '문서 경로' }).getByRole('link').click();

test('leaving while disconnected, after an earlier save, stores the typed text', async ({
  browser,
  request,
}) => {
  const t = await setup(browser, request);
  try {
    await typedOfflineAfterASave(t);
    await leaveByBreadcrumb(t.page);
    await expect.poll(t.stored, { timeout: 20_000 }).toBe('saved first, then typed offline');
  } finally {
    await t.close();
  }
});

test('leaving while disconnected a page someone else changed keeps the text in its history', async ({
  browser,
  request,
}) => {
  const t = await setup(browser, request);
  try {
    await typedOfflineAfterASave(t);
    const other = await t.api.put(`/api/pages/${t.pageId}/autosave`, {
      data: {
        blocks: [
          { id: 'b1', type: 'paragraph', content: 'changed elsewhere', properties: {}, order: 0 },
        ],
      },
    });
    expect(other.status()).toBe(200);
    await leaveByBreadcrumb(t.page);

    await expect(
      t.page.getByText('편집 내용을 문서 기록에 보관했습니다', { exact: true })
    ).toBeVisible({ timeout: 20_000 });
    expect(await t.stored()).toBe('changed elsewhere');
    expect(await versionTexts(t)).toContain('saved first, then typed offline');
    await t.page.getByRole('link', { name: '문서 기록 보기' }).click();
    await expect(t.page.getByRole('navigation', { name: '버전 목록' })).toBeVisible();
  } finally {
    await t.close();
  }
});

test('a dropped document whose stored page cannot be read saves the screen over REST', async ({
  browser,
  request,
}) => {
  const t = await setup(browser, request);
  try {
    await t.open();
    await t.joined();
    await t.page.route(
      (url) => url.pathname === `/api/pages/${t.pageId}`,
      (route) => (route.request().method() === 'GET' ? route.abort() : route.continue())
    );
    t.link.down = true;
    await t.link.drop();
    await expect(t.page.getByText('Yjs 연결 끊김')).toBeVisible();
    await field(t.page, 0).fill('typed before the document was dropped');
    t.link.outdated = true;
    t.link.down = false;
    await expect.poll(t.stored, { timeout: 30_000 }).toBe('typed before the document was dropped');
  } finally {
    await t.close();
  }
});

test('leaving while another editor is in the document keeps the text in history, and their save erases nothing', async ({
  browser,
  request,
}) => {
  const t = await setup(browser, request);
  const context = await browser.newContext();
  try {
    await t.open();
    await t.joined();
    await field(t.page, 0).fill('saved first');
    await expect.poll(t.stored, { timeout: 20_000 }).toBe('saved first');

    // A second editor opens the page and stays idle
    const other = await context.newPage();
    const logs: string[] = [];
    other.on('console', (message) => logs.push(message.text()));
    await loginPageWithCookies(other, t.user.email, t.user.password);
    await other.goto(t.page.url());
    await expect
      .poll(() => logs.some((log) => log.startsWith('[Yjs] Document initialized')))
      .toBe(true);

    t.link.down = true;
    await t.link.drop();
    await expect(t.page.getByText('Yjs 연결 끊김')).toBeVisible();
    await field(t.page, 0).fill('saved first, then typed offline');
    await leaveByBreadcrumb(t.page);
    await expect(
      t.page.getByText('편집 내용을 문서 기록에 보관했습니다', { exact: true })
    ).toBeVisible({ timeout: 20_000 });
    await expect(
      t.page.getByText(
        '이 페이지를 실시간으로 편집 중인 사람이 있어 내 편집은 버전 기록에 보관했습니다.',
        { exact: true }
      )
    ).toBeVisible();

    // The other editor's save, answered before the page is read again
    await other.keyboard.press('ControlOrMeta+s');
    await expect(field(other, 0)).toHaveValue('saved first');
    expect(await t.stored()).toBe('saved first');
    expect(await versionTexts(t)).toContain('saved first, then typed offline');
  } finally {
    await context.close();
    await t.close();
  }
});
