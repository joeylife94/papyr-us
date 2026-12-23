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
  acks: Array<(answer?: any) => void> = [];
  emit(event: string, payload?: unknown, ack?: (answer?: any) => void) {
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

  it('after a hand-back the server is asked to store the document', async () => {
    const { socket, init } = setup({ takeOver: () => held }, [block('b1', 'Someone else')]);
    init();
    await vi.waitFor(() => expect(socket.sent('yjs:save')).toHaveLength(1));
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
    confirmed.socket.acks[0]({ ok: true });
    confirmed.socket.receive('yjs:saved', { success: true });
    await expect(left).resolves.toBeNull();

    const offline = setup();
    offline.init();
    offline.socket.drop();
    updateBlock(offline.session.doc!, 'b1', { content: 'Typed offline' });
    const left2 = await offline.session.leave();
    expect(left2?.blocks[0].content).toBe('Typed offline');
    expect(left2?.confirmed[0].content).toBe('Base');
  });

  it('leaving returns nothing when a refused save holds only received updates', async () => {
    const { socket, session, init } = setup();
    init();
    updateBlock(session.doc!, 'b1', { content: 'Typed' });
    socket.acks[0]({ ok: true });
    const left = session.leave();
    await vi.waitFor(() => expect(socket.sent('yjs:save')).toHaveLength(1));
    socket.receive('yjs:saved', { success: false, error: 'Save skipped' });
    await expect(left).resolves.toBeNull();
  });

  it('an answer to another request confirms nothing', async () => {
    const { socket, session, init } = setup();
    init();
    const done = vi.fn();
    void session.save().then(done);
    await vi.waitFor(() => expect(socket.sent('yjs:save')).toHaveLength(1));
    const { requestId } = socket.sent('yjs:save')[0][1];
    socket.receive('yjs:saved', { success: true, requestId: 'an earlier one' });
    // Everything the answer could have set off has run once the queue is empty
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).not.toHaveBeenCalled();
    socket.receive('yjs:saved', { success: true, requestId });
    await vi.waitFor(() => expect(done).toHaveBeenCalled());
  });
});

describe('an update the server did not apply', () => {
  it('stays unreceived, and the session joins again after a pause to send it', () => {
    vi.useFakeTimers();
    const { socket, session, init } = setup();
    init();
    updateBlock(session.doc!, 'b1', { content: 'Dropped' });
    socket.acks[0]({ ok: false, reason: 'rate-limited' } as any);
    updateBlock(session.doc!, 'b1', { content: 'Dropped, then more' });
    socket.acks[1]({ ok: true } as any);
    expect(session.hasUnreceived).toBe(true);
    expect(socket.sent('yjs:join')).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(socket.sent('yjs:join')).toHaveLength(2);
    // The server still has neither: both go again
    init();
    expect(socket.sent('yjs:update')).toHaveLength(3);
    socket.acks.at(-1)!({ ok: true } as any);
    expect(session.hasUnreceived).toBe(false);
    vi.useRealTimers();
  });

  it('is not sent again when the right to edit is what refused it', () => {
    vi.useFakeTimers();
    const { socket, session, init } = setup();
    init();
    updateBlock(session.doc!, 'b1', { content: 'Refused' });
    socket.acks[0]({ ok: false, reason: 'not-allowed' } as any);
    vi.advanceTimersByTime(60_000);
    expect(socket.sent('yjs:join')).toHaveLength(1);
    expect(session.hasUnreceived).toBe(true);
    vi.useRealTimers();
  });
});

describe('the REST autosave hands the body over', () => {
  const answer = (status: number, body: unknown = {}) =>
    new Response(JSON.stringify(body), { status });
  const sent = (fetchImpl: ReturnType<typeof vi.fn>) =>
    fetchImpl.mock.calls.flatMap(([, init]) =>
      init?.body ? [JSON.parse(init.body as string)] : []
    );
  const opened = {
    revision: 'opened',
    fieldRevisions: { title: 't1', blocks: 'b1' },
  };
  /** A controller as the page has it with realtime collaboration on. */
  const controllerFor = (fetchImpl: ReturnType<typeof vi.fn>) =>
    new AutosaveController({
      pageId: 1,
      page: opened,
      guarded: false,
      fetchImpl: fetchImpl as any,
    });

  it('does not send the pending body, only the other fields', async () => {
    const fetchImpl = vi.fn(async () => answer(200));
    const controller = controllerFor(fetchImpl);
    controller.queue({ title: 'T', blocks: [block('b1', 'Typed')] });
    controller.releaseBody();
    await controller.flush();
    expect(sent(fetchImpl)).toEqual([{ title: 'T' }]);
  });

  it('does not repeat a body save that fails after the document took over', async () => {
    let fail!: (response: Response) => void;
    const fetchImpl = vi.fn(async () => new Promise<Response>((resolve) => (fail = resolve)));
    const controller = controllerFor(fetchImpl);
    controller.setMounted(false);
    controller.queue({ blocks: [block('b1', 'Typed')] });
    const sending = controller.flush();
    controller.releaseBody();
    fail(answer(500));
    await sending;
    await controller.flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().status).toBe('idle');
  });

  it('names a base for a body save, and keeps it across saves that name none', async () => {
    const fetchImpl = vi.fn(async () =>
      answer(200, { revision: 'later', fieldRevisions: { title: 't2', blocks: 'b9' } })
    );
    const controller = controllerFor(fetchImpl);
    controller.queue({ title: 'T' });
    await controller.flush();
    controller.queue({ blocks: [block('b1', 'Typed')] });
    await controller.flush();
    expect(sent(fetchImpl)).toEqual([
      { title: 'T' },
      { blocks: [block('b1', 'Typed')], baseRevision: 'opened' },
    ]);
  });

  it('takes the stored page read after a drop as the base of the next save', async () => {
    const fetchImpl = vi.fn(async () => answer(200));
    const controller = controllerFor(fetchImpl);
    const adopt = vi.fn();
    controller.handlers = { adopt };
    const stored = { revision: 'now', fieldRevisions: { title: 't2', blocks: 'b2' } } as any;
    controller.adoptStored(stored, ['blocks']);
    expect(adopt).toHaveBeenCalledWith(stored, expect.not.arrayContaining(['blocks']));
    controller.queue({ blocks: [] });
    await controller.flush();
    expect(sent(fetchImpl)).toEqual([{ blocks: [], baseRevision: 'now' }]);
  });

  it('takes the revision of a title save when nothing else changed', async () => {
    const fetchImpl = vi.fn(async () =>
      answer(200, { revision: 'titled', fieldRevisions: { title: 't2', blocks: 'b1' } })
    );
    const controller = controllerFor(fetchImpl);
    controller.queue({ title: 'T' });
    await controller.flush();
    controller.queue({ blocks: [] });
    await controller.flush();
    expect(sent(fetchImpl)[1]).toEqual({ blocks: [], baseRevision: 'titled' });
  });

  it('waits for the person, without sending again, when the document holds the body', async () => {
    const fetchImpl = vi.fn(async () =>
      answer(409, {
        code: 'page_revision_conflict',
        realtimeOpen: true,
        currentRevision: 'opened',
        page: opened,
      })
    );
    const controller = controllerFor(fetchImpl);
    const onBodyKept = vi.fn();
    controller.handlers = { onBodyKept };
    controller.queue({ blocks: [] });
    await controller.flush();
    await controller.flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(onBodyKept).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().status).toBe('conflict');
    expect(controller.getSnapshot().conflict?.realtimeOpen).toBe(true);
    expect(controller.hasPendingEdits).toBe(true);
  });

  /** `keepBody` against a page that stores `stored` and refuses any base but its own. */
  async function keep(stored: string) {
    const page = { id: 1, revision: 'current', blocks: [block('b1', stored)], content: stored };
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT'
        ? answer(JSON.parse(init.body as string).baseRevision === 'current' ? 200 : 409)
        : answer(200, page)
    );
    const outcome = await controllerFor(fetchImpl as any).keepBody(
      [block('b1', 'typed offline')],
      [block('b1', 'last received')]
    );
    return { outcome, sent: sent(fetchImpl as any) };
  }

  it('writes a left body on the current revision when nobody changed the page', async () => {
    const { outcome, sent } = await keep('last received');
    expect(outcome).toBe('written');
    expect(sent).toEqual([{ blocks: [block('b1', 'typed offline')], baseRevision: 'current' }]);
  });

  it('has a left body kept as a version when the page changed', async () => {
    const { outcome, sent } = await keep('someone else');
    expect(outcome).toBe('kept');
    expect(sent[0].baseRevision).not.toBe('current');
  });

  it('writes nothing when the page already holds the left body', async () => {
    const { outcome, sent } = await keep('typed offline');
    expect(outcome).toBe('stored');
    expect(sent).toEqual([]);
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

describe('saving while an update was not applied', () => {
  it('joins again and waits for the resend before asking', async () => {
    const { socket, session, init } = setup();
    init();
    updateBlock(session.doc!, 'b1', { content: 'Dropped' });
    socket.acks[0]({ ok: false, reason: 'rate-limited' });
    const saved = session.save();
    await vi.waitFor(() => expect(socket.sent('yjs:join')).toHaveLength(2));
    expect(socket.sent('yjs:save')).toHaveLength(0);
    init();
    expect(socket.sent('yjs:update')).toHaveLength(2);
    socket.acks[1]({ ok: true });
    await vi.waitFor(() => expect(socket.sent('yjs:save')).toHaveLength(1));
    socket.receive('yjs:saved', { success: true });
    await expect(saved).resolves.toBeUndefined();
  });

  it('does not report a save that the server answered without the update', async () => {
    vi.useFakeTimers();
    const { socket, session, init } = setup();
    init();
    updateBlock(session.doc!, 'b1', { content: 'Never applied' });
    const left = session.leave(5000);
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent('yjs:save')).toHaveLength(1);
    socket.receive('yjs:saved', { success: true });
    await vi.advanceTimersByTimeAsync(5000);
    await expect(left).resolves.toMatchObject({ blocks: [{ content: 'Never applied' }] });
    vi.useRealTimers();
  });

  it('pauses longer each time the server refuses again, up to thirty seconds', () => {
    vi.useFakeTimers();
    const { socket, session, init } = setup();
    init();
    updateBlock(session.doc!, 'b1', { content: 'Refused again and again' });
    const pauses: number[] = [];
    for (let round = 0; round < 7; round += 1) {
      socket.acks.at(-1)!({ ok: false, reason: 'failed' });
      const joins = socket.sent('yjs:join').length;
      let waited = 0;
      while (socket.sent('yjs:join').length === joins) {
        vi.advanceTimersByTime(1000);
        waited += 1000;
      }
      pauses.push(waited);
      init();
    }
    expect(pauses).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
    vi.useRealTimers();
  });
});

describe('an update too large for the server', () => {
  it('is handed back from a fresh document, and the status says so until an edit lands', () => {
    const onOfflineChanges = vi.fn();
    const onStatus = vi.fn();
    const { socket, session, init } = setup({ onOfflineChanges, onStatus });
    init();
    updateBlock(session.doc!, 'b1', { content: 'Far too long' });
    socket.acks[0]({ ok: false, reason: 'too-large' });
    expect(socket.sent('yjs:join')).toHaveLength(2);
    init();
    expect(contents(session)).toEqual(['Base']);
    expect(onOfflineChanges.mock.calls[0][0]).toMatchObject({
      cause: 'too-large',
      blocks: [{ text: 'Far too long' }],
    });
    expect(onStatus.mock.calls.at(-1)![0].tooLarge).toBe(true);
    expect(session.hasUnreceived).toBe(false);

    updateBlock(session.doc!, 'b1', { content: 'Short' });
    socket.acks.at(-1)!({ ok: true });
    expect(onStatus.mock.calls.at(-1)![0].tooLarge).toBe(false);
  });
});
