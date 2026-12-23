/**
 * Who saves the page body: the realtime document while the session holds one, else the REST
 * autosave. These cover the hand-over in both directions (client/src/lib/yjs-session.ts,
 * body-handover.ts, page-autosave-controller.ts).
 */
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { YjsSession, bytesToBase64, type SessionOptions } from '../../client/src/lib/yjs-session';
import {
  confirmUnload,
  recordRestBody,
  sameBody,
  throttled,
  type RestBody,
} from '../../client/src/lib/body-handover';
import { AutosaveController } from '../../client/src/lib/page-autosave-controller';
import { YJS_SCHEMA_VERSION, readBlocks, seedBlocks, updateBlock } from '../../shared/yjs-blocks';
import type { Block } from '../../shared/schema';

class FakeSocket {
  connected = true;
  emitted: Array<[string, any]> = [];
  private handlers = new Map<string, Set<(payload: any) => void>>();
  on(event: string, handler: (payload: any) => void) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(handler);
    return this;
  }
  off(event: string, handler: (payload: any) => void) {
    this.handlers.get(event)?.delete(handler);
    return this;
  }
  acks: Array<() => void> = [];
  emit(event: string, payload?: unknown, ack?: () => void) {
    this.emitted.push([event, payload]);
    if (ack) this.acks.push(ack);
    return this;
  }
  receive(event: string, payload?: unknown) {
    this.handlers.get(event)?.forEach((handler) => handler(payload));
  }
  sent(event: string) {
    return this.emitted.filter(([name]) => name === event);
  }
  drop() {
    this.connected = false;
    this.receive('disconnect');
  }
  reconnect() {
    this.connected = true;
    this.receive('connect');
  }
}

const block = (id: string, content: string, order = 0): Block => ({
  id,
  type: 'paragraph',
  content,
  properties: {},
  order,
  children: [],
});

function setup(options: Partial<SessionOptions> = {}, stored = [block('b1', 'Base')]) {
  const server = new Y.Doc();
  seedBlocks(server, stored);
  const socket = new FakeSocket();
  const session = new YjsSession(socket as any, {
    documentId: 'page-1',
    pageId: 1,
    onBlocksChange: () => {},
    ...options,
  });
  const init = () =>
    socket.receive('yjs:init', {
      stateVector: bytesToBase64(Y.encodeStateAsUpdate(server)),
      serverStateVector: bytesToBase64(Y.encodeStateVector(server)),
      epoch: 'e1',
      schema: YJS_SCHEMA_VERSION,
      userCount: 1,
      canEdit: true,
    });
  return { socket, session, init };
}

const contents = (session: YjsSession) => readBlocks(session.doc!).map((b) => b.content);

describe('REST edits made before the document arrived', () => {
  const base = [block('b1', 'Base')];
  const typed = [block('b1', 'Base typed'), block('b2', 'New', 1)];
  const held: RestBody = recordRestBody(null, base, typed);

  it('are written into a document that nobody else changed, and sent to the server', () => {
    const onOfflineChanges = vi.fn();
    const { socket, session, init } = setup({ takeOver: () => held, onOfflineChanges });
    init();
    expect(contents(session)).toEqual(['Base typed', 'New']);
    expect(socket.sent('yjs:update').length).toBeGreaterThan(0);
    expect(onOfflineChanges).not.toHaveBeenCalled();
  });

  it('are written when the document holds an earlier state of the same typing', () => {
    const later = recordRestBody(held, typed, [block('b1', 'Base typed more')]);
    const { session, init } = setup({ takeOver: () => later }, typed);
    init();
    expect(contents(session)).toEqual(['Base typed more']);
  });

  it('are handed back, not written, when someone else changed the body', () => {
    const onOfflineChanges = vi.fn();
    const { socket, session, init } = setup({ takeOver: () => held, onOfflineChanges }, [
      block('b1', 'Someone else'),
    ]);
    init();
    expect(contents(session)).toEqual(['Someone else']);
    expect(socket.sent('yjs:update')).toHaveLength(0);
    expect(onOfflineChanges.mock.calls[0][0].cause).toBe('changed-meanwhile');
    expect(onOfflineChanges.mock.calls[0][0].blocks.map((b: any) => b.text)).toEqual([
      'Base typed',
      'New',
    ]);
  });

  it('need nothing when the document already holds them', () => {
    const { socket, init } = setup({ takeOver: () => held }, typed);
    init();
    expect(socket.sent('yjs:update')).toHaveLength(0);
  });

  it('are not asked for again while the session holds its document', () => {
    const takeOver = vi.fn(() => null);
    const { socket, init } = setup({ takeOver });
    init();
    socket.drop();
    socket.reconnect();
    init();
    expect(takeOver).toHaveBeenCalledTimes(1);
  });
});

describe('dropping the document', () => {
  it('a refused join ends it and hands back what was typed since the connection was lost', () => {
    const onDropped = vi.fn();
    const { socket, session, init } = setup({ onDropped });
    init();
    socket.drop();
    updateBlock(session.doc!, 'b1', { content: 'Base offline' });
    socket.reconnect();
    expect(session.hasDocument).toBe(true);
    socket.receive('yjs:error', { message: 'out of date', code: 'CLIENT_OUTDATED' });
    expect(session.hasDocument).toBe(false);
    expect(onDropped.mock.calls[0][0].blocks[0].text).toBe('Base offline');
  });

  it('a join that fails without a code ends it too', () => {
    const { socket, session, init } = setup();
    init();
    socket.drop();
    socket.reconnect();
    socket.receive('yjs:error', { message: 'Failed to join document' });
    expect(session.hasDocument).toBe(false);
  });

  it('neither a disconnect nor an error about an edit ends it', () => {
    const { socket, session, init } = setup();
    init();
    socket.receive('yjs:error', { message: 'Update payload too large', code: 'PAYLOAD_TOO_LARGE' });
    socket.receive('yjs:error', { message: 'no', code: 'PAGE_NOT_EDITABLE' });
    socket.drop();
    expect(session.hasDocument).toBe(true);
  });
});

describe('asking the server to store the document', () => {
  it('resolves once the server answers that it did', async () => {
    const { socket, session, init } = setup();
    init();
    const saved = session.save();
    await vi.waitFor(() => expect(socket.sent('yjs:save')).toHaveLength(1));
    socket.receive('yjs:saved', { success: true });
    await expect(saved).resolves.toBeUndefined();
  });

  it('rejects when the server did not, and while out of step with it', async () => {
    const { socket, session, init } = setup();
    init();
    const refused = session.save();
    await vi.waitFor(() => expect(socket.sent('yjs:save')).toHaveLength(1));
    socket.receive('yjs:saved', { success: false, error: 'Save skipped' });
    await expect(refused).rejects.toThrow('Save skipped');
    socket.drop();
    await expect(session.save()).rejects.toThrow('Not connected');
  });

  it('leaving saves once after an edit, and returns the body only when unconfirmed', async () => {
    const untouched = setup();
    untouched.init();
    await expect(untouched.session.leave()).resolves.toBeNull();
    expect(untouched.socket.sent('yjs:save')).toHaveLength(0);

    const confirmed = setup();
    confirmed.init();
    updateBlock(confirmed.session.doc!, 'b1', { content: 'Typed' });
    const left = confirmed.session.leave();
    await vi.waitFor(() => expect(confirmed.socket.sent('yjs:save')).toHaveLength(1));
    confirmed.socket.receive('yjs:saved', { success: true });
    await expect(left).resolves.toBeNull();

    const offline = setup();
    offline.init();
    offline.socket.drop();
    updateBlock(offline.session.doc!, 'b1', { content: 'Typed offline' });
    expect((await offline.session.leave())?.[0].content).toBe('Typed offline');
  });
});

describe('the REST autosave hands the body over', () => {
  const answer = (status: number, body: unknown = {}) =>
    new Response(JSON.stringify(body), { status });
  const bodies = (fetchImpl: ReturnType<typeof vi.fn>) =>
    fetchImpl.mock.calls.map(([, init]) => JSON.parse(init.body as string));

  it('sends the pending body once, and a failed send is not repeated', async () => {
    const fetchImpl = vi.fn(async () => answer(500));
    const controller = new AutosaveController({
      pageId: 1,
      guarded: false,
      fetchImpl: fetchImpl as any,
    });
    controller.setMounted(false);
    controller.queue({ title: 'T', blocks: [block('b1', 'Typed')] });
    await controller.releaseBody();
    await controller.flush();
    expect(bodies(fetchImpl)).toEqual([
      { title: 'T', blocks: [block('b1', 'Typed')] },
      { title: 'T' },
    ]);
  });

  it('discards an unsent body and keeps the other fields', async () => {
    const fetchImpl = vi.fn(async () => answer(200));
    const controller = new AutosaveController({ pageId: 1, fetchImpl: fetchImpl as any });
    controller.queue({ title: 'T', blocks: [] });
    controller.discardBody();
    await controller.flush();
    expect(bodies(fetchImpl)).toEqual([{ title: 'T' }]);
  });

  it('keeps an unconfirmed body on the revision the page was opened with', async () => {
    const fetchImpl = vi.fn(async () => answer(200));
    const controller = new AutosaveController({
      pageId: 1,
      page: { revision: 'opened', fieldRevisions: {} },
      guarded: false,
      fetchImpl: fetchImpl as any,
    });
    await controller.keepBody([block('b1', 'Kept')]);
    expect(bodies(fetchImpl)).toEqual([{ blocks: [block('b1', 'Kept')], baseRevision: 'opened' }]);
  });
});

describe('body comparison', () => {
  it('ignores how the same blocks are written, not their order or text', () => {
    const a = [block('b1', 'One'), block('b2', 'Two', 1)];
    const bare = a.map(({ id, type, content, order }) => ({ id, type, content, order }) as Block);
    expect(sameBody(a, bare)).toBe(true);
    expect(sameBody(a, [a[1], a[0]])).toBe(false);
    expect(sameBody(a, [a[0], block('b2', 'Other', 1)])).toBe(false);
  });
});

describe('closing the tab', () => {
  /** Whether closing now asks for confirmation. */
  const asks = (session: YjsSession, owns = true) => {
    const event = { preventDefault: vi.fn(), returnValue: true as any };
    confirmUnload(event, { owns: () => owns, unreceived: () => session.hasUnreceived });
    expect(event.returnValue === '').toBe(event.preventDefault.mock.calls.length === 1);
    return event.preventDefault.mock.calls.length === 1;
  };

  it('asks until the server says it received what was typed', () => {
    const { socket, session, init } = setup();
    init();
    expect(asks(session)).toBe(false);
    updateBlock(session.doc!, 'b1', { content: 'one' });
    updateBlock(session.doc!, 'b1', { content: 'one two' });
    expect(asks(session)).toBe(true);
    socket.acks[0]();
    expect(asks(session)).toBe(true);
    socket.acks[1]();
    expect(asks(session)).toBe(false);
  });

  it('asks while text typed without a connection is unsent, and not without it', () => {
    const { socket, session, init } = setup();
    init();
    socket.drop();
    expect(asks(session)).toBe(false);
    updateBlock(session.doc!, 'b1', { content: 'offline' });
    expect(asks(session)).toBe(true);
    socket.reconnect();
    init();
    // What the server lacks went with the rejoin and waits for its receipt
    expect(asks(session)).toBe(true);
    socket.acks.at(-1)!();
    expect(asks(session)).toBe(false);
  });

  it('never asks when no document holds the body', () => {
    const { session, init } = setup();
    init();
    updateBlock(session.doc!, 'b1', { content: 'typed' });
    expect(asks(session, false)).toBe(false);
  });
});

describe('refreshing page lists after realtime saves', () => {
  it('runs at once and then at most once per wait, keeping the last call', () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const refresh = throttled(run, 5000);
    refresh();
    refresh();
    refresh();
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    expect(run).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(20_000);
    expect(run).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('is told when the server says the document was stored', () => {
    const onStored = vi.fn();
    const { socket, init } = setup({ onStored });
    init();
    socket.receive('yjs:stored');
    expect(onStored).toHaveBeenCalledTimes(1);
  });
});
