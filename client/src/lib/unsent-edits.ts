import type { Socket } from 'socket.io-client';
import { toast } from '@/hooks/use-toast';
import type { OfflineChanges, YjsSession } from './yjs-session';

/**
 * Edits of the shared document that the server did not have yet when the person left the page
 * inside the app. Their session goes on in the background until the server has them. What the
 * server will not take is kept for the next time the page is opened in this tab.
 */
const leaving = new Map<YjsSession, Socket>();
const handedBack = new Map<number, OfflineChanges>();

export function joinChanges(first: OfflineChanges, then: OfflineChanges): OfflineChanges {
  return {
    blocks: [...first.blocks, ...then.blocks],
    removed: first.removed + then.removed,
  };
}

const warnBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();

function finish(session: YjsSession): void {
  leaving.get(session)?.disconnect();
  leaving.delete(session);
  session.destroy();
  if (leaving.size === 0) window.removeEventListener('beforeunload', warnBeforeUnload);
}

export function leaveSession(session: YjsSession, socket: Socket, pageId: number): void {
  if (leaving.size === 0) window.addEventListener('beforeunload', warnBeforeUnload);
  leaving.set(session, socket);
  session.leave({
    onHandBack: (changes) => {
      const before = handedBack.get(pageId);
      handedBack.set(pageId, before ? joinChanges(before, changes) : changes);
      toast({
        title: '저장하지 못한 글이 있습니다',
        description: '그 페이지를 이 탭에서 다시 열면 확인하고 복사할 수 있습니다.',
        variant: 'destructive',
      });
    },
    onDone: () => finish(session),
  });
}

/** What was handed back for this page after the person had left it. */
export function takeHandedBack(pageId: number): OfflineChanges | null {
  const changes = handedBack.get(pageId) ?? null;
  handedBack.delete(pageId);
  return changes;
}

/** Another account may sign in next: nothing of this one is sent or shown any more. */
export function discardUnsentEdits(): void {
  for (const session of Array.from(leaving.keys())) finish(session);
  handedBack.clear();
}
