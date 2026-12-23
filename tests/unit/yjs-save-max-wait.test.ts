/**
 * The realtime server's debounced save waits at most ten seconds from the first edit it has not
 * saved, however often further edits arrive (server/services/yjs-collaboration.ts).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  YjsCollaborationManager,
  type CollabConfig,
} from '../../server/services/yjs-collaboration';
import { insertBlock } from '../../shared/yjs-blocks';

const config: CollabConfig = {
  requireAuth: false,
  saveDebounceMs: 3000,
  snapshotIntervalMs: 60_000,
  docTtlMs: 300_000,
  maxDocs: 10,
  maxClientsPerDoc: 10,
  rateLimitUpdatesPerSec: 50,
  rateLimitAwarenessPerSec: 30,
  rateLimitSavesPerMin: 6,
  maxUpdateBytes: 512 * 1024,
};

async function openDocument(overrides: Partial<CollabConfig> = {}) {
  const namespace = {
    to: () => ({ except: () => ({ emit: () => {} }), emit: () => {} }),
  };
  const storage = { getWikiPage: vi.fn().mockResolvedValue({ id: 1, blocks: [] }) };
  const manager = new YjsCollaborationManager(namespace as any, storage as any, {
    ...config,
    ...overrides,
  });
  const doc = await manager.getOrCreate('page-1', 1);
  const startedAt = Date.now();
  const saves: number[] = [];
  vi.spyOn(manager, 'saveDoc').mockImplementation(async () => {
    saves.push(Date.now() - startedAt);
    return 'saved';
  });
  let count = 0;
  const edit = () =>
    insertBlock(doc.ydoc, 0, { id: `b${++count}`, type: 'paragraph', content: 'x' });
  return { edit, saves };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the debounced realtime save', () => {
  it('happens by ten seconds while edits arrive every second', async () => {
    vi.useFakeTimers();
    const { edit, saves } = await openDocument();
    for (let second = 0; second < 12; second += 1) {
      edit();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(saves).toEqual([10_000]);
    // The edits after that save are saved once they pause
    await vi.advanceTimersByTimeAsync(10_000);
    expect(saves).toEqual([10_000, 14_000]);
  });

  it('keeps the ten seconds with a longer debounce', async () => {
    vi.useFakeTimers();
    const { edit, saves } = await openDocument({ saveDebounceMs: 60_000 });
    edit();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(saves).toEqual([10_000]);
  });

  it('still follows the pause after one edit', async () => {
    vi.useFakeTimers();
    const { edit, saves } = await openDocument();
    edit();
    await vi.advanceTimersByTimeAsync(3000);
    expect(saves).toEqual([3000]);
  });
});

/** A document on a store that records its writes; the save limiter is the real one. */
async function storedDocument(overrides: Partial<CollabConfig> = {}) {
  const emit = vi.fn();
  const namespace = {
    to: () => ({ except: () => ({ emit: () => {} }), emit }),
  };
  let page: any = { id: 1, title: 'P', content: '', blocks: [], tags: [], metadata: {} };
  const storage = {
    getWikiPage: vi.fn(async () => page),
    updateWikiPage: vi.fn(async (_id: number, data: object) => (page = { ...page, ...data })),
    savePageYjsState: vi.fn(async () => {}),
  };
  const manager = new YjsCollaborationManager(namespace as any, storage as any, {
    ...config,
    ...overrides,
  });
  const doc = await manager.getOrCreate('page-1', 1);
  let count = 0;
  const edit = () =>
    insertBlock(doc.ydoc, 0, { id: `b${++count}`, type: 'paragraph', content: 'x' });
  return {
    manager,
    storage,
    doc,
    edit,
    stored: () => page.blocks.length,
    change: (data: object) => (page = { ...page, ...data }),
    told: () => emit.mock.calls.filter(([event]) => event === 'yjs:stored').length,
  };
}

describe('the save limit', () => {
  it('does not refuse a requested save after a minute of typing', async () => {
    vi.useFakeTimers();
    const { manager, edit, stored } = await storedDocument();
    for (let second = 0; second < 62; second += 1) {
      edit();
      await vi.advanceTimersByTimeAsync(1000);
    }
    await expect(manager.saveDoc('page-1', 'manual')).resolves.toBe('saved');
    expect(stored()).toBe(62);
  });

  it('holds an automatic save back until the window is over, then runs it', async () => {
    vi.useFakeTimers();
    const { storage, edit, stored } = await storedDocument({ rateLimitSavesPerMin: 1 });
    edit();
    await vi.advanceTimersByTimeAsync(3000);
    edit();
    await vi.advanceTimersByTimeAsync(3000);
    expect(stored()).toBe(1);
    // Further edits do not start a new attempt before the window is over
    edit();
    await vi.advanceTimersByTimeAsync(57_000);
    expect(stored()).toBe(3);
    expect(storage.updateWikiPage).toHaveBeenCalledTimes(2);
  });

  it('writes nothing for a requested save with nothing new', async () => {
    vi.useFakeTimers();
    const { manager, storage, edit, told } = await storedDocument();
    edit();
    await manager.saveDoc('page-1', 'manual');
    storage.savePageYjsState.mockClear();
    await expect(manager.saveDoc('page-1', 'manual')).resolves.toBe('saved');
    // No save was run: nothing written, no state stored, nobody told
    expect(storage.updateWikiPage).toHaveBeenCalledTimes(1);
    expect(storage.savePageYjsState).not.toHaveBeenCalled();
    expect(told()).toBe(1);
  });

  it('bounds the writes all connections ask of one document to thirty a minute', async () => {
    vi.useFakeTimers();
    const { manager, edit, stored } = await storedDocument();
    const outcomes: string[] = [];
    for (let n = 0; n < 31; n += 1) {
      edit();
      outcomes.push(await manager.saveDoc('page-1', 'manual'));
    }
    expect(outcomes.filter((outcome) => outcome === 'saved')).toHaveLength(30);
    expect(outcomes[30]).toBe('skipped');
    expect(stored()).toBe(30);
  });
});

/** A socket as far as joining and leaving go. */
const member = (id: string) => ({ id, data: {}, join: () => {}, leave: () => {} }) as any;

describe('a document nobody is in', () => {
  it('is checked against the page once for two joins at once', async () => {
    const { manager, storage, doc, change } = await storedDocument();
    const first = member('one');
    await manager.joinDocument(first, 'page-1', 1);
    manager.leaveDocument(first);
    change({ blocks: [{ id: 'z', type: 'paragraph', content: 'elsewhere', properties: {} }] });
    storage.savePageYjsState.mockClear();
    await Promise.all([
      manager.joinDocument(member('two'), 'page-1', 1),
      manager.joinDocument(member('three'), 'page-1', 1),
    ]);
    expect(storage.savePageYjsState).toHaveBeenCalledTimes(1);
    expect(doc.clients.size).toBe(2);
  });

  it('stays loaded when someone joins while it is saved before unloading', async () => {
    const { manager, storage, edit } = await storedDocument();
    edit();
    let finish!: () => void;
    const write = storage.updateWikiPage.getMockImplementation()!;
    storage.updateWikiPage.mockImplementationOnce(async (id: number, data: object) => {
      await new Promise<void>((resolve) => (finish = resolve));
      return write(id, data);
    });
    const unloading = manager.unloadDoc('page-1', 'ttl');
    await vi.waitFor(() => expect(finish).toBeDefined());
    await manager.joinDocument(member('late'), 'page-1', 1);
    finish();
    await unloading;
    expect(manager.getDoc('page-1')).toBeDefined();
  });
});
