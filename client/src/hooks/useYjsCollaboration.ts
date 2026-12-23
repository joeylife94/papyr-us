import { useEffect, useRef, useState, useCallback } from 'react';
import { flushSync } from 'react-dom';
import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { io, Socket } from 'socket.io-client';
import { Block } from '@shared/schema';
import {
  updateBlock as updateBlockIn,
  insertBlock as insertBlockIn,
  deleteBlock as deleteBlockIn,
  type BlockPatch,
} from '@shared/yjs-blocks';
import { isComposing, watchComposition } from '@/lib/collab-text';
import {
  YjsSession,
  type OfflineChanges,
  type SaveState,
  type SessionOptions,
} from '@/lib/yjs-session';
import { refreshSession } from '@/lib/http';
import { leaveSession } from '@/lib/unsent-edits';
import { editTree as editTreeIn, moveBlockRange } from '@/lib/yjs-block-ops';
import type { SubtreeMove } from '@/lib/block-order';
import { normalizeBlockTree } from '@shared/block-tree';

export interface User {
  id: string;
  name: string;
  color: string;
  cursor?: { x: number; y: number; blockId?: string };
}

export type { OfflineChanges };

interface YjsCollaborationOptions {
  pageId: number;
  userId?: string;
  userName?: string;
  enabled?: boolean;
  onBlocksChange: (blocks: Block[]) => void;
  onUsersChange?: (users: User[]) => void;
  onUserCountChange?: (count: number) => void;
  onError?: (error: string) => void;
  /** The server started a new incarnation of the document and edits made offline were not applied. */
  onOfflineChanges?: (changes: OfflineChanges) => void;
  /** What was typed before the first document arrived (see YjsSession). */
  earlyEdits?: SessionOptions['earlyEdits'];
}

interface YjsCollaborationState {
  isConnected: boolean;
  userCount: number;
  /** Connected, and the document is in step with the server's. */
  isSynced: boolean;
  /** A shared document exists in this browser (it stays after a disconnect, edits go to it). */
  hasDocument: boolean;
  /** Where this browser's edits are (see YjsSession). */
  saveState: SaveState;
  users: User[];
}

// User color palette
const USER_COLORS = [
  '#FF6B6B',
  '#4ECDC4',
  '#45B7D1',
  '#FFA07A',
  '#98D8C8',
  '#F7DC6F',
  '#BB8FCE',
  '#85C1E2',
  '#F8B739',
  '#52B788',
];

function getUserColor(userId: string): string {
  const hash = userId.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0);
  return USER_COLORS[hash % USER_COLORS.length];
}

/**
 * React hook for Yjs-based collaborative editing.
 *
 * Document: see shared/yjs-blocks.ts. Joining: every (re)connect sends `yjs:join`; the server
 * answers with the document's state and its epoch (the incarnation of the document). A browser
 * keeps the document it holds only while the epoch is the one it joined before: then the server's
 * state is merged into it and what the server lacks is sent back, so edits made while
 * disconnected merge. With another epoch (the server rebuilt the document) the held document is
 * not a replica of the server's, so a fresh one replaces it, and edits made offline are reported
 * through `onOfflineChanges` instead of being merged or lost. Edits the server refused are never
 * merged, whatever the epoch: the document starts over and they are reported the same way.
 */
export function useYjsCollaboration({
  pageId,
  userId = 'anonymous',
  userName = 'Anonymous User',
  enabled = true,
  onBlocksChange,
  onUsersChange,
  onUserCountChange,
  onError,
  onOfflineChanges,
  earlyEdits,
}: YjsCollaborationOptions) {
  const [state, setState] = useState<YjsCollaborationState>({
    isConnected: false,
    userCount: 0,
    isSynced: false,
    hasDocument: false,
    saveState: 'idle',
    users: [],
  });

  const socketRef = useRef<Socket | null>(null);
  const awarenessRef = useRef<Awareness | null>(null);
  const sessionRef = useRef<YjsSession | null>(null);

  // Callers pass inline callbacks, so read them through a ref instead of listing them as
  // effect dependencies; otherwise every render tears down and recreates the Y.Doc and the
  // /yjs socket, which reconnects in a loop and never finishes the initial sync.
  const callbacksRef = useRef({
    onBlocksChange,
    onUsersChange,
    onUserCountChange,
    onError,
    onOfflineChanges,
    earlyEdits,
  });
  callbacksRef.current = {
    onBlocksChange,
    onUsersChange,
    onUserCountChange,
    onError,
    onOfflineChanges,
    earlyEdits,
  };

  const documentId = `page-${pageId}`;

  // Presence (awareness). It lives on its own document: the shared one is replaced whenever the
  // server rebuilds it.
  useEffect(() => {
    if (!enabled || !pageId) {
      // If disabled, ensure we look disconnected. Keep the previous state when it already
      // is, so re-running this effect never forces a re-render.
      setState((prev) =>
        !prev.isConnected &&
        prev.userCount === 0 &&
        !prev.isSynced &&
        !prev.hasDocument &&
        prev.users.length === 0
          ? prev
          : {
              isConnected: false,
              userCount: 0,
              isSynced: false,
              hasDocument: false,
              saveState: 'idle',
              users: [],
            }
      );
      return;
    }

    const awarenessDoc = new Y.Doc();
    const awareness = new Awareness(awarenessDoc);
    awarenessRef.current = awareness;

    awareness.setLocalState({
      user: {
        id: userId,
        name: userName,
        color: getUserColor(userId),
      },
    });

    // Listen for awareness changes (other users' cursors)
    const awarenessChangeHandler = () => {
      const users: User[] = [];
      awareness.getStates().forEach((state: any, clientId: number) => {
        if (clientId !== awareness.clientID && state.user) {
          users.push({
            id: state.user.id,
            name: state.user.name,
            color: state.user.color,
            cursor: state.user.cursor,
          });
        }
      });

      setState((prev) => ({ ...prev, users }));
      callbacksRef.current.onUsersChange?.(users);
    };

    awareness.on('change', awarenessChangeHandler);

    return () => {
      awareness.off('change', awarenessChangeHandler);
      awareness.destroy();
      awarenessDoc.destroy();
      if (awarenessRef.current === awareness) awarenessRef.current = null;
    };
  }, [enabled, pageId, userId, userName]);

  // The shared document and its connection to the server (see lib/yjs-session.ts)
  useEffect(() => {
    if (!enabled || !pageId) return;

    // Auth is handled via httpOnly cookies — no localStorage token needed
    const socket = io('/yjs', {
      withCredentials: true,
      transports: ['websocket', 'polling'],
    });
    socketRef.current = socket;

    let shownDocument = false;
    const session = new YjsSession(socket, {
      documentId,
      pageId,
      composition: { isComposing },
      onBlocksChange: (stored, origin) => {
        // Nesting is shown as the server will store it: indent clamped, parentId recomputed.
        const blocks = normalizeBlockTree(stored);
        // A change from elsewhere is rendered before anything else can happen, so the next
        // keystroke is always made against the text on screen. The person's own edits render
        // with the event that made them.
        // (Text typed before the document arrived is merged while it is not in use yet: rendered
        // at once too.)
        if (origin === 'local' && shownDocument) callbacksRef.current.onBlocksChange(blocks);
        else flushSync(() => callbacksRef.current.onBlocksChange(blocks));
      },
      onStatus: ({ connected, synced, hasDocument, userCount }) => {
        const show = () =>
          setState((prev) => ({
            ...prev,
            isConnected: connected,
            isSynced: synced,
            hasDocument,
            userCount: userCount ?? prev.userCount,
          }));
        // Who saves the body changes with `hasDocument`: rendered at once, so that no keystroke
        // falls between the two. (Not in the effect that starts the session: React is rendering.)
        if (hasDocument !== shownDocument) {
          shownDocument = hasDocument;
          flushSync(show);
        } else show();
        if (userCount !== undefined) callbacksRef.current.onUserCountChange?.(userCount);
      },
      onOfflineChanges: (changes) => callbacksRef.current.onOfflineChanges?.(changes),
      onSaveState: (saveState) => setState((prev) => ({ ...prev, saveState })),
      earlyEdits: () => callbacksRef.current.earlyEdits?.() ?? null,
      refreshAuth: refreshSession,
      onError: (message) => {
        console.error('[Yjs] Server error:', message);
        callbacksRef.current.onError?.(message);
      },
      onLog: (message, detail) => console.log(`[Yjs] ${message}`, ...(detail ? [detail] : [])),
    });
    sessionRef.current = session;
    const stopWatchingComposition = watchComposition(() => session.releaseHeld());

    // Receive awareness updates from server
    socket.on('yjs:awareness', (data: { update: string }) => {
      // Presence is not wired up yet: the server relays `awarenessUpdate`, not `update`, and
      // this client never sends its own.
      void data;
      console.log('[Yjs] Received awareness update');
    });

    // Undo and redo (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl+Y, the Edit menu) act on this person's own
    // edits only: the browser's own undo would also have to cross collaborators' changes, which it
    // cannot (and it keeps no history for text that was set from the shared document).
    const inBlockRow = (target: EventTarget | null) =>
      target instanceof Element && target.closest('[data-block-row]') !== null;
    // The browser's own undo must never run on a block's text, so the default is prevented before
    // anything is attempted (session.step does not throw).
    const step = (event: Event, kind: 'undo' | 'redo'): void => {
      if (!session.canStep) return;
      event.preventDefault();
      session.step(kind);
    };
    const onBeforeInput = (event: InputEvent) => {
      if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return;
      if (!inBlockRow(event.target)) return;
      step(event, event.inputType === 'historyUndo' ? 'undo' : 'redo');
    };
    // Bubble phase: a block's own handling of the key (undoing a Markdown shortcut) goes first
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey) return;
      if (!(event.ctrlKey || event.metaKey) || !inBlockRow(event.target)) return;
      const key = event.key.toLowerCase();
      const kind =
        key === 'z'
          ? event.shiftKey
            ? 'redo'
            : 'undo'
          : key === 'y' && event.ctrlKey && !event.metaKey && !event.shiftKey
            ? 'redo'
            : null;
      if (kind) step(event, kind);
    };
    document.addEventListener('beforeinput', onBeforeInput, true);
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('beforeinput', onBeforeInput, true);
      document.removeEventListener('keydown', onKeyDown);
      stopWatchingComposition();
      // Edits the server does not have yet are still sent after the page is gone
      leaveSession(session, socket, pageId);
      if (sessionRef.current === session) sessionRef.current = null;
      if (socketRef.current === socket) socketRef.current = null;
      setState((prev) => ({ ...prev, hasDocument: false, isSynced: false, isConnected: false }));
    };
  }, [enabled, pageId, documentId]);

  const editable = () => {
    const session = sessionRef.current;
    if (!session?.doc) return null;
    if (!session.canEdit) {
      callbacksRef.current.onError?.('You do not have permission to edit this page.');
      return null;
    }
    return session.doc;
  };

  // Insert block at index
  const insertBlock = useCallback((index: number, block: Block) => {
    const doc = editable();
    return doc ? insertBlockIn(doc, index, block) : false;
  }, []);

  // Update the block with this id: `content` as a text edit (`caret` is the caret after it),
  // `properties` key by key.
  const updateBlock = useCallback((blockId: string, patch: BlockPatch, caret?: number) => {
    const doc = editable();
    return doc ? updateBlockIn(doc, blockId, patch, caret) : false;
  }, []);

  // Delete the block with this id
  const deleteBlock = useCallback((blockId: string) => {
    const doc = editable();
    return doc ? deleteBlockIn(doc, blockId) : false;
  }, []);

  // Move a block together with the blocks nested under it (WP11) as one change.
  const moveBlocks = useCallback((move: SubtreeMove) => {
    const doc = editable();
    return doc ? moveBlockRange(doc, move) : false;
  }, []);

  // Change the nesting of several blocks at once (WP11): `change` maps the list as it is shown to
  // a list of the same length; only the levels it changed are written, as one change.
  const editTree = useCallback((change: (blocks: Block[]) => Block[]) => {
    const doc = editable();
    return doc ? editTreeIn(doc, change) : false;
  }, []);

  // Update cursor position
  const updateCursor = useCallback((cursor: { x: number; y: number; blockId?: string }) => {
    const awareness = awarenessRef.current;
    if (!awareness) return;

    const currentState = awareness.getLocalState() as any;
    if (currentState?.user) {
      awareness.setLocalState({
        user: {
          ...currentState.user,
          cursor,
        },
      });
    }
  }, []);

  // Store the page now, with everything typed so far; false when it could not be
  const flushSaved = useCallback(
    () => sessionRef.current?.flushSaved() ?? Promise.resolve(true),
    []
  );

  const hasUnsent = useCallback(() => sessionRef.current?.hasUnsent ?? false, []);

  return {
    ...state,
    hasUnsent,
    insertBlock,
    updateBlock,
    deleteBlock,
    moveBlocks,
    editTree,
    updateCursor,
    flushSaved,
  };
}
