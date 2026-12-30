// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  createContext,
  use,
  useLayoutEffect,
  useState,
  useCallback,
  useEffectEvent,
} from 'react';
import { createStore, useStore, type StoreApi } from 'zustand';
import { useShallow } from 'zustand/react/shallow';

import { ownsAgentPost } from '@/hooks/agentStreamCoordinator';
import { useChatHistory } from '@/hooks/useChatHistory';
import { subscribeHistoryChanges } from '@/store/canvasSyncSubscription';
import {
  invalidatedHistory,
  patchThread,
  useChatStore,
} from '@/store/chatStore';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';

import type { ChatHistoryWindow } from '@/hooks/useChatHistory';
import type { ChatSession } from '@/hooks/useChatSession';
import type { CanvasPreviewWorkspace } from '@/store/previewWorkspace/model';
import type { HistoryPosition } from '@huabu/shared';
import type { ReactNode } from 'react';

interface Reader {
  session: ChatSession;
  tabId: string;
  unavailable: boolean;
  shared: SharedHistory;
}

interface SharedHistory {
  window: StoreApi<ChatHistoryWindow | null>;
  position?: HistoryPosition;
}

function createReaders() {
  return createStore<Reader[]>(() => []);
}

export const RecentHistories = createContext<ReturnType<
  typeof createReaders
> | null>(null);
const noReaders = createReaders();
const noHistory = createStore<ChatHistoryWindow | null>(() => null);

export function useRecentChatTabs() {
  const store = use(RecentHistories) ?? noReaders;
  return useStore(
    store,
    useShallow((readers) => readers.map(({ tabId }) => tabId)),
  );
}

function invalidate(reader: Reader) {
  const { threadId, ownerCanvasId } = reader.session;
  if (reader.unavailable || ownsAgentPost(ownerCanvasId, threadId)) return;
  useChatStore.setState((state) => {
    const thread = state.threadsById[threadId];
    if (!thread) return state;
    return patchThread(state, threadId, {
      ...invalidatedHistory(thread),
      historyError: null,
    });
  });
}

function follows(reader: Reader) {
  const current =
    useChatStore.getState().threadsById[reader.session.threadId]
      ?.historyCheckpoint;
  return (
    current &&
    reader.shared.position &&
    current.epoch === reader.shared.position.epoch &&
    current.revision >= reader.shared.position.revision
  );
}

function HistoryReader({ reader }: { reader: Reader }) {
  const { shared } = reader;
  const { threadId, ownerCanvasId } = reader.session;
  const [reconnecting, setReconnecting] = useState(false);
  const history = useChatHistory(
    reader.session,
    useChatStore.getState().setThreadLoading,
    reader.tabId,
    reader.unavailable,
    reconnecting ? 'reconnecting' : 'space',
  );
  useLayoutEffect(() => {
    shared.window.setState(history, true);
  });
  const onChange = useEffectEvent((initial: boolean, connected: boolean) => {
    if (!initial && (!connected || !follows(reader))) invalidate(reader);
  });
  useLayoutEffect(() => {
    let initial = true;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    const release = subscribeHistoryChanges(
      ownerCanvasId,
      threadId,
      (change) => {
        if (!change && !shared.position) return;
        if (change) {
          clearTimeout(fallback);
          setReconnecting(false);
        } else {
          // Let the shared transport re-establish its baseline before reading.
          // HTTP must still work if sync stays offline or the host was downgraded.
          setReconnecting(true);
          fallback = setTimeout(() => setReconnecting(false), 1000);
        }
        shared.position = change;
        onChange(initial, !!change);
      },
    );
    initial = false;
    return () => {
      clearTimeout(fallback);
      release();
    };
  }, [ownerCanvasId, threadId, shared]);
  return null;
}

function retainedReaders(
  current: Reader[],
  { tabs, groups }: CanvasPreviewWorkspace,
) {
  const open = current.filter(({ tabId, session }) => {
    const target = tabs[tabId]?.target;
    return (
      target?.canvasId === session.ownerCanvasId &&
      (target.kind === 'node'
        ? target.nodeId === session.conversationView?.conversationOwner.nodeId
        : (target.kind === 'chat' || target.kind === 'conversation') &&
          target.threadId === session.threadId)
    );
  });
  // Rank distinct conversations without moving the live subscription from
  // one tab to its alias every time focus crosses the split.
  const recent = new Set<SharedHistory>();
  for (const { shared } of [...open].sort(
    (a, b) => tabs[b.tabId].lastActiveSeq - tabs[a.tabId].lastActiveSeq,
  )) {
    recent.add(shared);
    if (recent.size === 4) break;
  }
  return open.filter(({ shared, tabId }) => {
    return (
      recent.has(shared) || groups.some((group) => group.activeTabId === tabId)
    );
  });
}

function ViewportPin({ reader }: { reader: Reader }) {
  const {
    session: { threadId },
    tabId,
  } = reader;
  useLayoutEffect(
    () => useChatStore.getState().retainHistoryView(threadId, tabId),
    [threadId, tabId],
  );
  return null;
}

function Readers({ store }: { store: ReturnType<typeof createReaders> }) {
  const readers = useStore(store);
  const workspace = usePreviewWorkspaceStore((state) => state.workspace);
  useLayoutEffect(() => {
    const current = store.getState();
    const open = retainedReaders(current, workspace);
    if (open.length !== current.length) store.setState(open, true);
  }, [store, workspace]);
  const owners = new Map<SharedHistory, Reader>();
  for (const reader of readers) {
    const current = owners.get(reader.shared);
    if (!current || (current.unavailable && !reader.unavailable))
      owners.set(reader.shared, reader);
  }
  return (
    <>
      {readers.map((reader) => (
        <ViewportPin key={reader.tabId} reader={reader} />
      ))}
      {[...owners.values()].map((reader) => (
        <HistoryReader
          key={JSON.stringify([
            reader.session.ownerCanvasId,
            reader.session.threadId,
          ])}
          reader={reader}
        />
      ))}
    </>
  );
}

export function RecentChatHistories({ children }: { children: ReactNode }) {
  const [store] = useState(createReaders);
  return (
    <RecentHistories value={store}>
      <Readers store={store} />
      {children}
    </RecentHistories>
  );
}

export function useRecentChatHistory(
  session: ChatSession,
  tabId: string,
  unavailable = false,
) {
  const store = use(RecentHistories);
  if (!store) throw new Error('Missing RecentChatHistories provider');
  const { threadId, ownerCanvasId } = session;
  const match = useCallback(
    (reader: Reader) =>
      reader.session.threadId === threadId &&
      reader.session.ownerCanvasId === ownerCanvasId,
    [threadId, ownerCanvasId],
  );
  const reader = useStore(store, (readers) =>
    readers.find((item) => item.tabId === tabId && match(item)),
  );
  const history = useStore(reader?.shared.window ?? noHistory);
  const updateHistoryViewport = useCallback(
    (ids: string[]) =>
      useChatStore.getState().trimHistoryCache(threadId, ids, tabId),
    [threadId, tabId],
  );
  const nodeId = session.conversationView?.conversationOwner.nodeId;
  const currentSession = useEffectEvent(() => session);
  useLayoutEffect(() => {
    const current = store.getState();
    const previous = current.find(
      (item) =>
        item.tabId === tabId &&
        item.unavailable === unavailable &&
        match(item) &&
        item.session.conversationView?.conversationOwner.nodeId === nodeId,
    );
    const next = previous ?? {
      session: currentSession(),
      tabId,
      unavailable,
      shared: current.find(match)?.shared ?? {
        window: createStore<ChatHistoryWindow | null>(() => null),
      },
    };
    if (!follows(next)) invalidate(next);
    if (previous) return;
    store.setState(
      retainedReaders(
        [...current.filter((item) => item.tabId !== tabId), next],
        usePreviewWorkspaceStore.getState().workspace,
      ),
      true,
    );
  }, [store, tabId, match, nodeId, unavailable]);
  return history && { ...history, updateHistoryViewport };
}
