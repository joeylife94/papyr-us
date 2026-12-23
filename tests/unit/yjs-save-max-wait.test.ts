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
