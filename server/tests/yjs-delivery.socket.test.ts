/**
 * An update the server does not apply (here: the per-connection rate limit) is sent again by the
 * browser's session and stored. Real Socket.IO connections, the real client session class and the
 * real /yjs namespace over an in-memory page.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import { Server as SocketIOServer } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import jwt from 'jsonwebtoken';
import { YjsSession } from '../../client/src/lib/yjs-session.js';
import { updateBlock } from '../../shared/yjs-blocks.js';

const PAGE_ID = 91;
const SECRET = 'yjs-delivery-socket-test-secret';
let page: any = {
  id: PAGE_ID,
  title: 'Delivery',
  content: '',
  blocks: [{ id: 'd1', type: 'paragraph', content: '', properties: {}, order: 0, children: [] }],
  tags: [],
  folder: 'docs',
  author: 'a@example.com',
  metadata: {},
  updatedAt: new Date(),
};
const storage: any = {
  getUserAccount: async (id: number) => ({ id, email: 'editor@example.com', isActive: true }),
  getWikiPage: async () => page,
  updateWikiPage: async (_id: number, data: object) => (page = { ...page, ...data }),
  checkPagePermission: async () => true,
  canEditPage: async () => true,
};

let server: http.Server;
let io: SocketIOServer;
let socket: Socket;
let session: YjsSession;

beforeAll(async () => {
  process.env.JWT_SECRET = SECRET;
  process.env.COLLAB_REQUIRE_AUTH = '1';
  process.env.COLLAB_RATE_LIMIT_UPDATES_PER_SEC = '10';
  server = http.createServer();
  io = new SocketIOServer(server, { cors: { origin: false } });
  const { setupYjsCollaboration } = await import('../services/yjs-collaboration.js');
  setupYjsCollaboration(io, storage);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
}, 30000);

afterAll(async () => {
  session?.destroy();
  socket?.disconnect();
  io.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}, 15000);

it('a rate-limited update is resent and stored', async () => {
  const token = jwt.sign({ id: 7, email: 'editor@example.com' }, SECRET, { expiresIn: '1h' });
  socket = connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}/yjs`, {
    transports: ['websocket'],
    forceNew: true,
    extraHeaders: { Authorization: `Bearer ${token}` },
  });
  session = new YjsSession(socket, {
    documentId: `page-${PAGE_ID}`,
    pageId: PAGE_ID,
    onBlocksChange: () => {},
  });
  await expect.poll(() => session.synced, { timeout: 8000 }).toBe(true);

  // More updates in one second than the limit: the later ones are not applied
  let text = '';
  for (let n = 0; n < 30; n += 1) {
    text += 'x';
    updateBlock(session.doc!, 'd1', { content: text });
  }
  await expect.poll(() => session.hasUnreceived, { timeout: 8000 }).toBe(false);
  await session.save();
  expect(page.blocks[0].content).toBe(text);
});

it('leaving right after a burst over the limit still stores all of it', async () => {
  const token = jwt.sign({ id: 8, email: 'editor@example.com' }, SECRET, { expiresIn: '1h' });
  const other = connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}/yjs`, {
    transports: ['websocket'],
    forceNew: true,
    extraHeaders: { Authorization: `Bearer ${token}` },
  });
  const leaving = new YjsSession(other, {
    documentId: `page-${PAGE_ID}`,
    pageId: PAGE_ID,
    onBlocksChange: () => {},
  });
  try {
    await expect.poll(() => leaving.synced, { timeout: 8000 }).toBe(true);
    let text = '';
    for (let n = 0; n < 30; n += 1) {
      text += 'y';
      updateBlock(leaving.doc!, 'd1', { content: text });
    }
    // Leaving at once: either everything is stored, or the body is returned to be kept
    await expect(leaving.leave()).resolves.toBeNull();
    expect(page.blocks[0].content).toBe(text);
  } finally {
    leaving.destroy();
    other.disconnect();
  }
}, 15_000);
