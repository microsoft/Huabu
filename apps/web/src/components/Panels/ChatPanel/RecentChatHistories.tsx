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
import type { HistoryPosition } from '@huabu/shared';
import type { ReactNode } from 'react';

interface Reader {
  session: ChatSession;
  tabId: string;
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

export function useRecentChatTabs() {
  const store = use(RecentHistories) ?? noReaders;
  return useStore(
    store,
    useShallow((readers) => readers.map(({ tabId }) => tabId)),
  );
}

function invalidate(reader: Reader) {
  const { threadId, ownerCanvasId } = reader.session;
  if (ownsAgentPost(ownerCanvasId, threadId)) return;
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
    reader.position &&
    current.epoch === reader.position.epoch &&
    current.revision >= reader.position.revision
  );
}

function HistoryReader({ reader }: { reader: Reader }) {
  const { threadId, ownerCanvasId } = reader.session;
  const [reconnecting, setReconnecting] = useState(false);
  const history = useChatHistory(
    reader.session,
    useChatStore.getState().setThreadLoading,
    reader.tabId,
    false,
    reconnecting ? 'reconnecting' : 'space',
  );
  useLayoutEffect(() => {
    reader.window.setState(history, true);
  });
  useLayoutEffect(() => {
    let initial = true;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    const release = subscribeHistoryChanges(
      ownerCanvasId,
      threadId,
      (change) => {
        if (!change && !reader.position) return;
        if (change) {
          clearTimeout(fallback);
          setReconnecting(false);
        } else {
          // Let the shared transport re-establish its baseline before reading.
          // HTTP must still work if sync stays offline or the host was downgraded.
          setReconnecting(true);
          fallback = setTimeout(() => setReconnecting(false), 1000);
        }
        reader.position = change;
        if (!initial && (!change || !follows(reader))) invalidate(reader);
      },
    );
    initial = false;
    return () => {
      clearTimeout(fallback);
      release();
    };
  }, [ownerCanvasId, threadId, reader]);
  return null;
}

function Readers({ store }: { store: ReturnType<typeof createReaders> }) {
  const readers = useStore(store);
  const tabs = usePreviewWorkspaceStore((state) => state.workspace.tabs);
  useLayoutEffect(() => {
    const current = store.getState();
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
    if (open.length !== current.length) store.setState(open, true);
  }, [readers, store, tabs]);
  return readers.map((reader) => (
    <HistoryReader
      key={JSON.stringify([
        reader.session.ownerCanvasId,
        reader.session.threadId,
      ])}
      reader={reader}
    />
  ));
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

export function useRecentChatHistory(session: ChatSession, tabId: string) {
  const store = use(RecentHistories);
  if (!store) throw new Error('Missing RecentChatHistories provider');
  const { threadId, ownerCanvasId } = session;
  const match = useCallback(
    (reader: Reader) =>
      reader.session.threadId === threadId &&
      reader.session.ownerCanvasId === ownerCanvasId,
    [threadId, ownerCanvasId],
  );
  const reader = useStore(store, (readers) => readers.find(match));
  const [empty] = useState(() =>
    createStore<ChatHistoryWindow | null>(() => null),
  );
  const history = useStore(reader?.window ?? empty);
  const nodeId = session.conversationView?.conversationOwner.nodeId;
  const currentSession = useEffectEvent(() => session);
  useLayoutEffect(() => {
    const current = store.getState();
    const previous = current.find(match);
    const next: Reader =
      previous &&
      previous.tabId === tabId &&
      previous.session.conversationView?.conversationOwner.nodeId === nodeId
        ? previous
        : { session: currentSession(), tabId, window: empty };
    if (!previous || !follows(next)) invalidate(next);
    if (current[0] === next) return;
    const recent = [
      next,
      ...current.filter((item) => item !== previous && item.tabId !== tabId),
    ];
    const groups = usePreviewWorkspaceStore.getState().workspace.groups;
    const keep = recent.filter(
      (item, index) =>
        index < 4 || groups.some((group) => group.activeTabId === item.tabId),
    );
    store.setState(keep, true);
  }, [store, tabId, match, nodeId, empty]);
  return history;
}
