// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import deepEqual from 'fast-deep-equal';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { isCanvasIntent } from '@huabu/shared';
import { createId } from '@huabu/shared';
import { settleInkInterpretation } from '@huabu/shared/ink-interpretation';

import { ApiError } from '@/api/_client';
import { agentApi } from '@/api/agent';
import { i18n } from '@/i18n';
import { useAcpThreadChangesStore } from '@/store/acpThreadChangesStore';
import { observesHistory } from '@/store/canvasSyncSubscription';
import {
  HISTORY_PAGE_TURNS,
  keepUnsentMessages,
  MAX_HISTORY_PAGES,
} from '@/store/chatHistoryCache';
import { requestIndex } from '@/store/chatRecords';
import {
  selectThreadHistoryLoaded,
  selectThreadHistoryPageState,
  selectThreadLastAction,
  selectThreadMessages,
  selectThreadIsLoading,
  selectThreadTurnPhase,
  patchThread,
  useChatStore,
} from '@/store/chatStore';
import {
  ConversationIntegrityError,
  validateConversationView,
  useConversationOwnerSource,
} from '@/store/conversationOwner';
import { refreshConversationTitleAfterStream } from '@/store/conversationTitleStore';
import {
  messageListViewKey,
  remapMessageListScrollAnchor,
} from '@/store/previewWorkspace/scrollMemory';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';

import {
  claimAgentStream,
  hasAgentStreamClaim,
  subscribeAgentStreamRelease,
} from './agentStreamCoordinator';
import {
  hasUnreconciledAgentTurn,
  observeAgentTurnAcceptance,
  reconcileAgentTurnAfterReconnect,
  pauseAgentTurnQueueAfterFailure,
  settleAgentTurnQueue,
} from './agentTurnController';
import {
  clearInkInterpretationStream,
  inkTurnOutcome,
  settleTurnInkInterpretation,
} from './agentTurnInk';
import { applyTurnAcceptance } from './agentTurnRegistry';
import { handleStreamEvent } from './useAgentStream';

import type { ChatSession } from './useChatSession';
import type { ChatMessage } from '../store/chatTypes';
import type { ChatHistoryPage } from '@/store/chatHistoryCache';
import type {
  AgentHistoryDisplayTurn,
  AgentHistoryPageResponse,
  AgentStreamEvent,
  ChatHistoryItem,
} from '@huabu/shared';

/**
 * Roles the transcript renderer still understands. Anything else in a
 * persisted transcript belongs to a removed feature and is dropped on load.
 */
const KNOWN_HISTORY_ROLES = new Set<string>(['user', 'assistant', 'status']);
const INITIAL_ATTACH_RETRY_MS = 500;
const MAX_ATTACH_RETRY_MS = 10_000;
/** How long a retried load shows as loading even when it fails at once. */
const RETRY_FEEDBACK_MS = 400;
const HISTORY_SETTLE_RETRY_MS = [500, 1_000, 2_000];
const attachRetryDelayByThread = new Map<string, number>();

function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      window.clearTimeout(timeout);
      finish();
    };
    const timeout = window.setTimeout(finish, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function historyItemsToMessages(
  turnId: string,
  messages: ChatHistoryItem[],
  activeMessageStart: number | undefined,
): ChatMessage[] {
  return messages.flatMap((message, index): ChatMessage[] => {
    const id = `${turnId}:${index}`;
    const historyTurnActive =
      activeMessageStart !== undefined && index >= activeMessageStart;
    if (!KNOWN_HISTORY_ROLES.has(message.role)) return [];

    if (message.role === 'status') {
      return [
        {
          id,
          historyTurnId: turnId,
          historyTurnActive,
          role: 'status',
          status: message.status,
          detail: message.detail,
        },
      ];
    }

    const attachments =
      message.attachments && message.attachments.length > 0
        ? { attachments: message.attachments }
        : {};
    const selectedNodeIds =
      message.selectedNodeIds && message.selectedNodeIds.length > 0
        ? { selectedNodeIds: message.selectedNodeIds }
        : {};

    if (message.role === 'assistant') {
      return [
        {
          id,
          historyTurnId: turnId,
          historyTurnActive,
          role: 'assistant',
          segments: message.parts,
          ...attachments,
          ...selectedNodeIds,
        },
      ];
    }

    return [
      {
        id,
        historyTurnId: turnId,
        historyTurnActive,
        role: 'user',
        ...(message.requestId && { requestId: message.requestId }),
        content: message.content || '',
        // The Agent never received it: shown like a send that did not go out.
        ...(message.notDelivered
          ? {
              delivery: 'undelivered' as const,
              deliveryError: message.notDelivered.reason,
            }
          : {}),
        ...(message.quotedComments?.length
          ? { quotedComments: message.quotedComments }
          : {}),
        ...(message.inputKind ? { inputKind: message.inputKind } : {}),
        ...(isCanvasIntent(message.inputKind)
          ? {
              inkInterpretation: historyTurnActive
                ? (message.inkInterpretation ?? { state: 'pending' as const })
                : message.inkInterpretation
                  ? settleInkInterpretation(message.inkInterpretation, 'done')
                  : { state: 'legacy' as const },
            }
          : {}),
        ...(message.groundingVisual
          ? { groundingVisual: message.groundingVisual }
          : {}),
        ...(message.inkResources?.length
          ? { inkResources: message.inkResources }
          : {}),
        ...attachments,
        ...selectedNodeIds,
        ...(message.selectedStrokeIds && message.selectedStrokeIds.length > 0
          ? { selectedStrokeIds: message.selectedStrokeIds }
          : {}),
        ...(message.invokedSkills && message.invokedSkills.length > 0
          ? { invokedSkills: message.invokedSkills }
          : {}),
      },
    ];
  });
}

function historyTurnsToMessages(
  turns: AgentHistoryDisplayTurn[],
  threadId: string,
): ChatMessage[] {
  const thread = useChatStore.getState().threadsById[threadId];
  const { requests, retired } = requestIndex(thread);
  const directory = new Map<string, string>();
  for (const page of thread?.historyPages ?? [])
    for (const [request, id] of page.requestIds ?? [])
      directory.set(request, id);
  return turns
    .flatMap((turn) =>
      historyItemsToMessages(
        turn.id,
        turn.messages,
        turn.active === true ? (turn.activeMessageStart ?? 0) : undefined,
      ),
    )
    .flatMap((message): ChatMessage[] => {
      if (message.role !== 'user') return [message];
      if (!message.requestId) {
        // Retry reuses the exact legacy row ID for its new request.
        if (
          message.delivery === 'undelivered' &&
          thread?.records.get(message.id)?.requestId
        )
          return [];
        return [message];
      }
      if (retired.has(message.requestId)) return [];
      return [
        {
          ...message,
          id:
            requests.get(message.requestId)?.id ??
            directory.get(message.requestId) ??
            message.id,
        },
      ];
    });
}

function historyPage(
  messages: ChatMessage[],
  limit: number,
  before?: string,
): ChatHistoryPage {
  const requestIds: [string, string, string?][] = [];
  for (const message of messages) {
    if (message.role === 'user' && message.requestId)
      requestIds.push([message.requestId, message.id, message.historyTurnId]);
  }
  return {
    before,
    limit,
    messageIds: messages.map((message) => message.id),
    requestIds,
    loaded: true,
  };
}

function applyInitialHistoryPage(
  response: AgentHistoryPageResponse,
  messages: ChatMessage[],
): void {
  const state = useChatStore.getState();
  state.setMessages(
    response.threadId,
    keepUnsentMessages(
      selectThreadMessages(state, response.threadId),
      messages,
    ),
  );
  state.setHistoryPages(response.threadId, [
    historyPage(messages, HISTORY_PAGE_TURNS),
  ]);
  state.setHistoryPageState(response.threadId, {
    before: response.before ?? null,
    hasOlder: response.hasMore,
    loadingOlder: false,
    error: null,
  });
  state.setHistoryLoaded(response.threadId, true);
  state.setHistoryError(response.threadId, null);
}

interface LatestHistoryWindow {
  requestedThreadId: string;
  revision?: number;
  response: AgentHistoryPageResponse;
  hadCachedHistory: boolean;
  overlapsCache: boolean;
  pages: ChatHistoryPage[];
}

async function fetchLatestHistoryWindow(
  threadId: string,
  canvasId: string,
  limit: number,
): Promise<LatestHistoryWindow> {
  const revision =
    useChatStore.getState().threadsById[threadId]?.historyRevision;
  const cachedTurnIds = new Set(
    selectThreadMessages(useChatStore.getState(), threadId).flatMap(
      (message) => (message.historyTurnId ? [message.historyTurnId] : []),
    ),
  );
  const cachedPages =
    useChatStore.getState().threadsById[threadId]?.historyPages ?? [];
  const cachedMessageIds = new Set(
    cachedPages.flatMap((page) => page.messageIds),
  );
  const overlaps = (turns: AgentHistoryDisplayTurn[]) =>
    turns.some((turn) => cachedTurnIds.has(turn.id)) ||
    historyTurnsToMessages(turns, threadId).some((message) =>
      cachedMessageIds.has(message.id),
    );
  const hadCachedHistory = cachedTurnIds.size > 0 || cachedMessageIds.size > 0;
  const localTurnCount = selectThreadMessages(
    useChatStore.getState(),
    threadId,
  ).filter(
    (message) => message.role === 'user' && !message.historyTurnId,
  ).length;
  const latest = await agentApi.fetchHistoryPage(threadId, canvasId, limit);
  const latestPage = useChatStore
    .getState()
    .threadsById[
      threadId
    ]?.historyPages?.find((page) => page.before === undefined);
  const boundary = latestPage?.messageIds[0];
  const pages: ChatHistoryPage[] = [
    historyPage(historyTurnsToMessages(latest.turns, threadId), limit),
  ];
  const bodies = [latest.turns];
  let before = latest.before;
  let hasMore = latest.hasMore;
  let overlapsCache = overlaps(latest.turns);
  let fetchedTurnCount = latest.turns.length;

  while (
    ((hadCachedHistory &&
      (boundary
        ? !pages.some((page) => page.messageIds.includes(boundary))
        : !overlapsCache)) ||
      fetchedTurnCount < localTurnCount) &&
    hasMore &&
    before
  ) {
    const older = await agentApi.fetchHistoryPage(
      threadId,
      canvasId,
      limit,
      before,
    );
    pages.unshift(
      historyPage(historyTurnsToMessages(older.turns, threadId), limit, before),
    );
    bodies.unshift(older.turns);
    fetchedTurnCount += older.turns.length;
    if (pages.length > MAX_HISTORY_PAGES) {
      const middle = pages[1];
      if (middle) middle.loaded = false;
      bodies.splice(1, 1);
    }
    before = older.before;
    hasMore = older.hasMore;
    overlapsCache ||= overlaps(older.turns);
  }

  return {
    requestedThreadId: threadId,
    revision,
    response: { ...latest, turns: bodies.flat(), before, hasMore },
    hadCachedHistory,
    overlapsCache,
    pages,
  };
}

function isCurrentHistoryWindow(window: LatestHistoryWindow) {
  return (
    useChatStore.getState().threadsById[window.requestedThreadId]
      ?.historyRevision === window.revision
  );
}

function applyLatestHistoryWindow(
  window: LatestHistoryWindow,
  canvasId: string,
): void {
  const { threadId, checkpoint } = window.response;
  // A notification can precede the HTTP response, including while React
  // hasn't yet cleaned up the effect which started the read.
  if (!isCurrentHistoryWindow(window)) return;
  useChatStore.setState((state) =>
    patchThread(state, threadId, {
      historyCheckpoint: checkpoint,
      ...(checkpoint?.running === false && { completedTurnId: undefined }),
    }),
  );
  const incoming = historyTurnsToMessages(
    window.response.turns,
    window.response.threadId,
  );
  const current = selectThreadMessages(
    useChatStore.getState(),
    window.response.threadId,
  );
  // Steer can split identical answers. Pair the assistant tail once, newest
  // first, for scroll restoration only; never infer user identity from output.
  const aliases = new Map<string, string>();
  const answers = incoming.filter((item) => item.role === 'assistant');
  for (let i = current.length - 1; i >= 0; i--) {
    const local = current[i];
    if (local?.historyTurnId) break;
    if (local?.role !== 'assistant') continue;
    const saved = answers.pop();
    if (!saved) break;
    if (deepEqual(saved.segments, local.segments))
      aliases.set(local.id, saved.id);
  }
  remapMessageListScrollAnchor(
    messageListViewKey(canvasId, window.response.threadId),
    aliases,
  );
  if (window.hadCachedHistory && window.overlapsCache) {
    const state = useChatStore.getState();
    const pages =
      state.threadsById[window.response.threadId]?.historyPages ?? [];
    const incomingIds = new Set(
      window.pages.flatMap((page) => page.messageIds),
    );
    const overlap = pages.findIndex((page) =>
      page.messageIds.some((id) => incomingIds.has(id)),
    );
    const partial = overlap >= 0 ? pages[overlap] : undefined;
    const prefixIds =
      partial?.messageIds.filter((id) => !incomingIds.has(id)) ?? [];
    const preservedPages = [
      ...pages.slice(0, overlap < 0 ? pages.length : overlap),
      ...(partial?.before && prefixIds.length
        ? [
            {
              ...partial,
              messageIds: prefixIds,
              requestIds: partial.requestIds?.filter(([, id]) =>
                prefixIds.includes(id),
              ),
            },
          ]
        : []),
    ];
    state.setHistoryPages(window.response.threadId, [
      ...preservedPages,
      ...window.pages,
    ]);
    if (!preservedPages.length) {
      state.setHistoryPageState(window.response.threadId, {
        before: window.response.before ?? null,
        hasOlder: window.response.hasMore,
        loadingOlder: false,
        error: null,
      });
    }
    state.mergeLatestHistoryMessages(window.response.threadId, incoming);
    state.setHistoryLoaded(window.response.threadId, true);
    state.trimHistoryCache(
      window.response.threadId,
      state.threadsById[window.response.threadId]?.historyVisibleIds ?? [],
    );
    return;
  }
  applyInitialHistoryPage(window.response, incoming);
  useChatStore
    .getState()
    .setHistoryPages(window.response.threadId, window.pages);
  useChatStore.getState().trimHistoryCache(window.response.threadId, []);
}

export interface ChatHistoryWindow {
  loadOlderHistory: () => void;
  loadHistoryPage: (page: ChatHistoryPage) => void;
  /** A failed page refill or completed-turn refresh; visible history is kept. */
  historyPageError?: string;
  /** The single retry for every history read failure, whichever one is showing. */
  retryHistory: () => void;
  updateHistoryViewport: (ids: string[]) => void;
  isCurrentOwnerHistory: boolean;
}

/**
 * Hook that loads chat history from the server and handles reconnection
 * to an active agent run after page refresh.
 *
 * @param session - The conversation to load. All reads and writes are
 *   addressed to `session.threadId`, so a reconnect on a backgrounded
 *   thread never paints into a different renderer.
 * @param setIsLoading - Setter from useAgentStream to reflect reconnect
 *   loading state. Takes an explicit `threadId` so reconnects on a
 *   backgrounded thread don't flip loading on the visible one.
 */
export function useChatHistory(
  session: ChatSession,
  setIsLoading: (threadId: string, loading: boolean) => void,
  previewTabId?: string,
  ownerUnavailable = false,
  source: 'panel' | 'space' | 'reconnecting' = 'panel',
): ChatHistoryWindow {
  const { threadId, canvasId } = session;
  const currentTab = useEffectEvent(() => previewTabId);
  const [historyViewId] = useState(() => createId('history-view'));
  const updateHistoryViewport = useCallback(
    (ids: string[]) => {
      useChatStore.getState().trimHistoryCache(threadId, ids, historyViewId);
    },
    [threadId, historyViewId],
  );
  const pendingPages = useRef(new Set<ChatHistoryPage>());
  const staleCursor = useRef<string | undefined>(undefined);
  const resetOnHydration = useRef(false);
  const [refreshFailure, setRefreshFailure] = useState<{
    threadId: string;
    message: string;
  }>();
  const refreshError =
    refreshFailure?.threadId === threadId ? refreshFailure.message : undefined;
  const setRefreshError = useCallback(
    (message?: string) => {
      setRefreshFailure(message ? { threadId, message } : undefined);
    },
    [threadId],
  );
  const [pageFailure, setPageFailure] = useState<{
    threadId: string;
    message: string;
  }>();
  const isHistoryLoaded = useChatStore((state) =>
    selectThreadHistoryLoaded(state, threadId),
  );
  // An in-flight read may predate the new turn. Restart it on departure
  // even if history was already marked unloaded.
  const historyRevision = useChatStore(
    (state) => state.threadsById[threadId]?.historyRevision,
  );
  const addMessage = useChatStore((state) => state.addMessage);
  const historyError = useChatStore(
    (state) => state.threadsById[threadId]?.historyError ?? null,
  );
  const presentationCanvasId =
    session.conversationView?.presentationAnchor.canvasId;
  const presentationNodeId =
    session.conversationView?.presentationAnchor.nodeId;
  const conversationCanvasId =
    session.conversationView?.conversationOwner.canvasId;
  const conversationNodeId = session.conversationView?.conversationOwner.nodeId;
  const conversationThreadId =
    session.conversationView?.conversationOwner.threadId;
  // Node metadata updates recreate sessions, but do not change stream ownership.
  const effectiveConversationView = useMemo(
    () =>
      presentationCanvasId &&
      presentationNodeId &&
      conversationCanvasId &&
      conversationNodeId &&
      conversationThreadId
        ? {
            presentationAnchor: {
              canvasId: presentationCanvasId,
              nodeId: presentationNodeId,
            },
            conversationOwner: {
              canvasId: conversationCanvasId,
              nodeId: conversationNodeId,
              threadId: conversationThreadId,
            },
          }
        : null,
    [
      presentationCanvasId,
      presentationNodeId,
      conversationCanvasId,
      conversationNodeId,
      conversationThreadId,
    ],
  );
  const ownerCanvasId =
    effectiveConversationView?.conversationOwner.canvasId || canvasId;
  const ownerNodeId =
    effectiveConversationView?.conversationOwner.nodeId ?? null;
  const receivedMessageId = useChatStore((state) => {
    const thread = state.threadsById[threadId];
    if (!ownerCanvasId || !thread || thread.historyLoaded) return;
    return thread.messages.findLast(
      (message) =>
        message.role === 'user' &&
        message.receivedInboxCanvasId === ownerCanvasId,
    )?.id;
  });
  const standalone = source === 'panel';
  useLayoutEffect(() => {
    if (!standalone || !threadId || !ownerCanvasId) return;
    return useChatStore.getState().retainHistoryView(threadId, historyViewId);
  }, [threadId, ownerCanvasId, historyViewId, standalone]);
  const [attachAttempt, setAttachAttempt] = useState(0);
  const attachRetryAt = useRef(0);
  /** When the user last asked for a failed initial load to run again. */
  const retriedAt = useRef(0);
  const reloadHistory = useCallback(() => {
    const state = useChatStore.getState();
    if (selectThreadTurnPhase(state, threadId) !== 'idle') {
      setRefreshError(i18n.t('chat.historyReloadBusy'));
      return;
    }
    if (hasUnreconciledAgentTurn(ownerCanvasId, threadId)) {
      // A reload would drop a send whose delivery is still being confirmed.
      // The attachment confirms it and then refreshes history, so start one;
      // one already in flight is doing this, and restarting would cancel it.
      setPageFailure(undefined);
      setRefreshError(undefined);
      if (!hasAgentStreamClaim(ownerCanvasId, threadId))
        setAttachAttempt((attempt) => attempt + 1);
      return;
    }
    resetOnHydration.current = true;
    staleCursor.current = undefined;
    setPageFailure(undefined);
    setRefreshError(undefined);
    state.setHistoryError(threadId, null);
    state.setHistoryLoaded(threadId, false);
  }, [threadId, ownerCanvasId, setRefreshError]);
  const ownerSource = useConversationOwnerSource(
    effectiveConversationView,
    source === 'panel',
  );
  const ownerStatus = ownerSource?.status;
  const ownerInvocationToken = ownerSource?.invocationToken;
  const ownerHistoryKey = effectiveConversationView
    ? JSON.stringify([
        ownerCanvasId,
        threadId,
        ownerInvocationToken ?? null,
        ownerStatus,
      ])
    : null;
  const [hydratedOwnerKey, setHydratedOwnerKey] = useState<string | null>(null);
  const isStreaming = useChatStore((state) =>
    selectThreadIsLoading(state, threadId),
  );
  const serverRunning = useChatStore(
    (state) => state.threadsById[threadId]?.historyCheckpoint?.running,
  );
  const needsOwnerRefresh =
    (ownerStatus === 'done' || ownerStatus === 'error') &&
    ownerHistoryKey !== hydratedOwnerKey;

  // A terminal token can change without a visible running transition.
  // Wait for canvasId to be available — on initial mount the canvas may
  // not have loaded yet, causing a request without canvasId that 404s.
  useEffect(() => {
    if (!ownerCanvasId || source === 'reconnecting') return;
    // Snapshot the thread we're loading for. If the user switches threads
    // mid-fetch, we still want to land the response on the originating
    // thread (cache survives navigation) rather than the current one.
    const tid = threadId;
    const loaded = selectThreadHistoryLoaded(useChatStore.getState(), tid);
    // History remains readable after node deletion; never replace a retained transcript.
    if (
      ownerUnavailable &&
      (loaded || selectThreadMessages(useChatStore.getState(), tid).length > 0)
    )
      return;
    if (loaded && (!needsOwnerRefresh || isStreaming)) return;
    if (historyError) return;

    let cancelled = false;

    const currentState = useChatStore.getState();
    const action = selectThreadLastAction(currentState, tid);

    const fetchValidatedHistory = async () => {
      const retryIn = attachRetryAt.current - Date.now();
      if (retryIn > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryIn));
        if (cancelled) return;
      }
      if (effectiveConversationView && !ownerUnavailable) {
        try {
          await validateConversationView(effectiveConversationView, {
            allowObserved: true,
          });
        } catch (error) {
          if (error instanceof ConversationIntegrityError) {
            const tab = currentTab();
            if (tab && canvasId === ownerCanvasId) {
              usePreviewWorkspaceStore.getState().closeTab(tab);
              return;
            }
          }
          throw error;
        }
      }
      if (cancelled) return;
      if (resetOnHydration.current) {
        const response = await agentApi.fetchHistoryPage(
          tid,
          ownerCanvasId,
          HISTORY_PAGE_TURNS,
        );
        return {
          requestedThreadId: tid,
          revision: historyRevision,
          response,
          hadCachedHistory: false,
          overlapsCache: false,
          pages: [
            historyPage(
              historyTurnsToMessages(response.turns, response.threadId),
              HISTORY_PAGE_TURNS,
            ),
          ],
        };
      }
      return fetchLatestHistoryWindow(tid, ownerCanvasId, HISTORY_PAGE_TURNS);
    };

    fetchValidatedHistory()
      .then((window) => {
        if (cancelled || !window || !isCurrentHistoryWindow(window)) return;
        const res = window.response;
        resetOnHydration.current = false;

        // If the server returned a different threadId (fallback to latest),
        // update the client's threadMap so future requests use the correct id.
        const overrideTid =
          res.threadId && res.threadId !== tid ? res.threadId : null;
        const finalTid = overrideTid ?? tid;
        const tab = currentTab();
        if (overrideTid && !effectiveConversationView && tab) {
          usePreviewWorkspaceStore.getState().replaceTabTarget(tab, {
            kind: 'chat',
            canvasId,
            threadId: overrideTid,
          });
          useChatStore.setState((state) => ({
            threadMap: {
              ...state.threadMap,
              [canvasId]: overrideTid,
            },
          }));
        }

        applyLatestHistoryWindow(
          { ...window, response: { ...res, threadId: finalTid } },
          ownerCanvasId,
        );
        setHydratedOwnerKey(ownerHistoryKey);
      })
      .catch(async (err: unknown) => {
        // An unreachable server refuses within a frame. A retry the user asked
        // for stays visibly loading long enough to be seen as an attempt.
        const shown = RETRY_FEEDBACK_MS - (Date.now() - retriedAt.current);
        if (shown > 0)
          await new Promise((resolve) => setTimeout(resolve, shown));
        if (
          cancelled ||
          useChatStore.getState().threadsById[tid]?.historyRevision !==
            historyRevision
        )
          return;
        console.warn(`Could not load ${action} history:`, err);
        useChatStore
          .getState()
          .setHistoryError(
            tid,
            err instanceof Error ? err.message : 'Failed to load history',
          );
      });

    return () => {
      cancelled = true;
    };
  }, [
    threadId,
    ownerCanvasId,
    effectiveConversationView,
    canvasId,
    historyError,
    isHistoryLoaded,
    historyRevision,
    receivedMessageId,
    isStreaming,
    needsOwnerRefresh,
    ownerHistoryKey,
    ownerUnavailable,
    source,
  ]);

  const loadOlderHistory = useCallback(() => {
    const thread = useChatStore.getState().threadsById[threadId];
    if (!ownerCanvasId || !thread?.historyLoaded) return;
    if (staleCursor.current === threadId) {
      reloadHistory();
      return;
    }
    if (
      thread.isLoadingOlderHistory ||
      !thread.hasOlderHistory ||
      !thread.historyBefore
    ) {
      return;
    }
    const requestedBefore = thread.historyBefore;
    const revision = thread.historyRevision;
    useChatStore.getState().setHistoryPageState(threadId, {
      before: requestedBefore,
      hasOlder: true,
      loadingOlder: true,
      error: null,
    });
    void agentApi
      .fetchHistoryPage(
        threadId,
        ownerCanvasId,
        HISTORY_PAGE_TURNS,
        requestedBefore,
      )
      .then((response) => {
        const current = selectThreadHistoryPageState(
          useChatStore.getState(),
          threadId,
        );
        if (
          current.historyBefore !== requestedBefore ||
          useChatStore.getState().threadsById[threadId]?.historyRevision !==
            revision
        )
          return;
        const state = useChatStore.getState();
        const messages = historyTurnsToMessages(response.turns, threadId);
        state.setHistoryPages(threadId, [
          historyPage(messages, HISTORY_PAGE_TURNS, requestedBefore),
          ...(state.threadsById[threadId]?.historyPages ?? []),
        ]);
        state.prependHistoryMessages(threadId, messages);
        state.setHistoryPageState(threadId, {
          before: response.before ?? null,
          hasOlder: response.hasMore,
          loadingOlder: false,
          error: null,
        });
      })
      .catch((error: unknown) => {
        const current = selectThreadHistoryPageState(
          useChatStore.getState(),
          threadId,
        );
        if (
          current.historyBefore !== requestedBefore ||
          useChatStore.getState().threadsById[threadId]?.historyRevision !==
            revision
        )
          return;
        if (error instanceof ApiError && error.status === 409) {
          staleCursor.current = threadId;
        }
        console.warn('[useChatHistory] older history load failed', error);
        useChatStore.getState().setHistoryPageState(threadId, {
          before: requestedBefore,
          hasOlder: true,
          loadingOlder: false,
          error: i18n.t(
            staleCursor.current === threadId
              ? 'chat.historyChanged'
              : 'chat.olderHistoryFailed',
          ),
        });
      });
  }, [ownerCanvasId, threadId, reloadHistory]);

  const loadHistoryPage = useCallback(
    (page: ChatHistoryPage) => {
      const thread = useChatStore.getState().threadsById[threadId];
      if (
        !ownerCanvasId ||
        page.loaded ||
        !thread?.historyPages?.includes(page) ||
        pendingPages.current.has(page) ||
        pageFailure?.threadId === threadId
      )
        return;
      const revision = thread.historyRevision;
      const isCurrentPage = () => {
        const current = useChatStore.getState().threadsById[threadId];
        return (
          current?.historyRevision === revision &&
          current?.historyPages?.includes(page)
        );
      };
      pendingPages.current.add(page);
      void agentApi
        .fetchHistoryPage(threadId, ownerCanvasId, page.limit, page.before)
        .then((response) => {
          if (!isCurrentPage()) return;
          const messages = historyTurnsToMessages(response.turns, threadId);
          const ids = new Set(messages.map((message) => message.id));
          if (page.messageIds.some((id) => !ids.has(id))) {
            staleCursor.current = threadId;
            throw new Error('History page changed');
          }
          useChatStore.getState().refillHistoryPage(threadId, page, messages);
        })
        .catch((error: unknown) => {
          if (!isCurrentPage()) return;
          if (error instanceof ApiError && error.status === 409)
            staleCursor.current = threadId;
          console.warn('[useChatHistory] page refill failed', error);
          setPageFailure({
            threadId,
            message: i18n.t(
              staleCursor.current === threadId
                ? 'chat.historyChanged'
                : 'chat.historyPageFailed',
            ),
          });
        })
        .finally(() => pendingPages.current.delete(page));
    },
    [ownerCanvasId, threadId, pageFailure],
  );

  const completedTurnId = useChatStore(
    (state) => state.threadsById[threadId]?.completedTurnId,
  );
  const interruptedMessageId = useChatStore((state) => {
    const last = state.threadsById[threadId]?.messages.at(-1);
    return last?.role === 'status' &&
      last.status === 'interrupted' &&
      !last.localOnly &&
      !last.historyTurnId
      ? last.id
      : undefined;
  });
  const streaming = useChatStore(
    (state) => state.threadsById[threadId]?.isStreaming,
  );
  useEffect(() => {
    if (
      ownerUnavailable ||
      (!completedTurnId && !interruptedMessageId) ||
      streaming ||
      !ownerCanvasId ||
      !isHistoryLoaded
    )
      return;
    const controller = new AbortController();
    const original = selectThreadMessages(useChatStore.getState(), threadId);
    const isCurrent = () => {
      const current = useChatStore.getState().threadsById[threadId];
      return (
        !controller.signal.aborted &&
        current?.historyLoaded &&
        selectThreadTurnPhase(useChatStore.getState(), threadId) === 'idle' &&
        current.completedTurnId === completedTurnId &&
        current.messages.at(-1) === original.at(-1)
      );
    };
    // A message marked with its delivery is local too, but this refresh is
    // not waiting for its turn.
    const localUser = original
      .filter(
        (message) =>
          message.role === 'user' &&
          !message.historyTurnId &&
          !message.delivery,
      )
      .at(-1);
    const lastPersistedTurn = [...original]
      .reverse()
      .find((message) => message.historyTurnId)?.historyTurnId;
    setRefreshError(undefined);
    void (async () => {
      for (let attempt = 0; isCurrent(); attempt++) {
        const window = await fetchLatestHistoryWindow(
          threadId,
          ownerCanvasId,
          HISTORY_PAGE_TURNS,
        );
        if (!isCurrent()) return;
        const lastTurn = window.response.turns.at(-1);
        const persistedUser = [...(lastTurn?.messages ?? [])]
          .reverse()
          .find((message) => message.role === 'user');
        if (
          lastTurn?.active ||
          (localUser?.role === 'user' &&
            (lastTurn?.id === lastPersistedTurn ||
              persistedUser?.role !== 'user' ||
              (localUser.requestId &&
                !lastTurn?.messages.some(
                  (item) =>
                    item.role === 'user' &&
                    item.requestId === localUser.requestId,
                ))))
        ) {
          const delay = HISTORY_SETTLE_RETRY_MS[attempt];
          if (delay !== undefined) {
            await waitForRetry(delay, controller.signal);
            continue;
          }
          setRefreshError(i18n.t('chat.historyTurnNotSaved'));
          return;
        }
        applyLatestHistoryWindow(window, ownerCanvasId);
        return;
      }
    })().catch((error: unknown) => {
      if (isCurrent()) {
        console.warn(
          '[useChatHistory] completed history refresh failed',
          error,
        );
        setRefreshError(i18n.t('chat.historyRefreshFailed'));
      }
    });
    return () => {
      controller.abort();
    };
  }, [
    completedTurnId,
    interruptedMessageId,
    streaming,
    ownerCanvasId,
    threadId,
    isHistoryLoaded,
    setRefreshError,
    ownerUnavailable,
  ]);

  // Try to reconnect to an active server-side run after history is loaded.
  // This handles the page-refresh case: events buffered during the refresh
  // are replayed, then live streaming resumes.
  useEffect(() => {
    if (!isHistoryLoaded || !threadId || !ownerCanvasId || ownerUnavailable)
      return;

    const msgs = selectThreadMessages(useChatStore.getState(), threadId);
    const lastMessage = msgs[msgs.length - 1];
    const historyLooksIncomplete =
      lastMessage?.role === 'user' || lastMessage?.historyTurnActive === true;
    const hasOutstandingRequest = hasUnreconciledAgentTurn(
      ownerCanvasId,
      threadId,
    );
    const confirmedIdle =
      serverRunning === false &&
      !standalone &&
      observesHistory(ownerCanvasId, threadId);
    if (
      !serverRunning &&
      (ownerStatus !== 'running' || confirmedIdle) &&
      !historyLooksIncomplete &&
      !hasOutstandingRequest
    )
      return;

    let cancelled = false;
    const ownerThreadId = threadId;
    const ownerView = effectiveConversationView;
    const retryController = new AbortController();
    const claim = claimAgentStream(ownerCanvasId, ownerThreadId, 'attach');
    if (!claim) {
      return subscribeAgentStreamRelease(ownerCanvasId, ownerThreadId, () =>
        setAttachAttempt((attempt) => attempt + 1),
      );
    }
    let retryInactive = false;

    const tryReconnect = async () => {
      if (ownerView) {
        try {
          await validateConversationView(ownerView, { allowObserved: true });
        } catch (error) {
          if (error instanceof ConversationIntegrityError) {
            const tab = currentTab();
            if (tab) {
              usePreviewWorkspaceStore.getState().closeTab(tab);
            }
            return;
          }
          throw error;
        }
      }
      if (cancelled) return;

      if (!serverRunning) {
        const refreshed = await fetchLatestHistoryWindow(
          ownerThreadId,
          ownerCanvasId,
          HISTORY_PAGE_TURNS,
        );
        if (cancelled || !isCurrentHistoryWindow(refreshed)) return;
        applyLatestHistoryWindow(refreshed, ownerCanvasId);
      }

      const assistantId = createId('message');
      const userMessageId = [
        ...selectThreadMessages(useChatStore.getState(), ownerThreadId),
      ]
        .reverse()
        .find((message) => message.role === 'user')?.id;
      const streamContext = {
        threadId: ownerThreadId,
        assistantId,
        userMessageId,
      };
      let eventContext: Parameters<typeof handleStreamEvent>[1] | undefined;
      // Flag set to true once we know the server has an active run
      let streaming = false;
      let outcome: 'done' | 'error' | 'interrupted' | undefined;
      const refreshObservation = () => {
        if (!ownerView) return;
        void Promise.all([
          useAcpThreadChangesStore
            .getState()
            .load(ownerCanvasId, ownerThreadId),
        ]).catch((error) =>
          console.error('[useChatHistory] observation refresh failed', error),
        );
      };

      // The reconnect event buffer replays the active Tier-1 projection.
      // Keep the active request only: the replay brings back everything after
      // it, messages steered into the turn included, so those rows hydrated
      // from history would be shown twice.
      const clearStaleMessages = () => {
        const current = selectThreadMessages(
          useChatStore.getState(),
          ownerThreadId,
        );
        let keptRequest = false;
        useChatStore.getState().setMessages(
          ownerThreadId,
          current.filter((message) => {
            if (message.historyTurnActive !== true) return true;
            if (message.role !== 'user') return false;
            if (!keptRequest) {
              keptRequest = true;
              return true;
            }
            return false;
          }),
        );
      };

      const result = await agentApi
        .reconnectStream(
          ownerThreadId,
          ownerCanvasId,
          {
            onAccepted: (accepted) => {
              if (
                cancelled ||
                !applyTurnAcceptance(
                  { ownerCanvasId, threadId: ownerThreadId },
                  accepted,
                )
              )
                return;
              observeAgentTurnAcceptance(ownerCanvasId, accepted);
              setIsLoading(ownerThreadId, true);
            },
            onEvent: (event: AgentStreamEvent) => {
              if (cancelled) return;
              if (event.type === 'done') {
                outcome = inkTurnOutcome(event.data.meta?.stopReason);
                // A known bad ending pauses the queue; a lost connection is
                // not one.
                if (outcome !== 'done')
                  pauseAgentTurnQueueAfterFailure(ownerThreadId);
              }
              if (!streaming) {
                streaming = true;
                if (!effectiveConversationView)
                  refreshConversationTitleAfterStream(
                    ownerCanvasId,
                    ownerThreadId,
                  );
                setIsLoading(ownerThreadId, true);
                clearStaleMessages();
              }
              // One context for the whole stream: a steer moves it on to a new
              // assistant message, and later events must follow it there.
              eventContext ??= {
                ...streamContext,
                titleCanvasId: effectiveConversationView
                  ? undefined
                  : ownerCanvasId,
              };
              handleStreamEvent(event, eventContext);
            },
            onError: (err) => {
              if (cancelled) return;
              outcome = 'error';
              pauseAgentTurnQueueAfterFailure(ownerThreadId);
              settleTurnInkInterpretation(streamContext, 'error');
              addMessage(ownerThreadId, {
                id: createId('status'),
                role: 'status',
                status: 'error',
                detail: err.message,
              });
              setIsLoading(ownerThreadId, false);
              refreshObservation();
            },
            onComplete: () => {
              if (cancelled) return;
              outcome ??= 'done';
              settleTurnInkInterpretation(streamContext, outcome);
              if (!effectiveConversationView)
                refreshConversationTitleAfterStream(
                  ownerCanvasId,
                  ownerThreadId,
                );
              setIsLoading(ownerThreadId, false);
              refreshObservation();
            },
          },
          claim.signal,
        )
        .finally(() => clearInkInterpretationStream(streamContext));

      if (result.status === 'inactive' && !cancelled) {
        retryInactive = ownerStatus === 'running';
        outcome = 'interrupted';
        settleTurnInkInterpretation(streamContext, 'interrupted');
      }
      if (result.status !== 'aborted' && !cancelled) {
        await reconcileAgentTurnAfterReconnect(ownerCanvasId, ownerThreadId);
        if (cancelled) return;
        const finalHistory = await fetchLatestHistoryWindow(
          ownerThreadId,
          ownerCanvasId,
          HISTORY_PAGE_TURNS,
        );
        if (!cancelled && isCurrentHistoryWindow(finalHistory)) {
          applyLatestHistoryWindow(finalHistory, ownerCanvasId);
          if (outcome) settleTurnInkInterpretation(streamContext, outcome);
          setIsLoading(ownerThreadId, false);
        }
      }
      if (result.status !== 'aborted' && !retryInactive) {
        attachRetryDelayByThread.delete(ownerThreadId);
      }
    };

    void tryReconnect()
      .catch(async (error) => {
        if (cancelled || claim.signal.aborted) return;
        console.error('[useChatHistory] reconnect failed', error);
        const ownerStillRunning = ownerStatus === 'running';
        if (
          serverRunning ||
          ownerStillRunning ||
          historyLooksIncomplete ||
          hasOutstandingRequest
        ) {
          const delay =
            attachRetryDelayByThread.get(ownerThreadId) ??
            INITIAL_ATTACH_RETRY_MS;
          attachRetryDelayByThread.set(
            ownerThreadId,
            Math.min(delay * 2, MAX_ATTACH_RETRY_MS),
          );
          // Hide a broken live projection immediately; back off the next read,
          // not the invalidation, so a gap never looks like a completed reply.
          if (serverRunning) attachRetryAt.current = Date.now() + delay;
          else await waitForRetry(delay, claim.signal);
        }
        if (cancelled || claim.signal.aborted) return;
        useChatStore.getState().setHistoryLoaded(ownerThreadId, false);
        setIsLoading(ownerThreadId, false);
      })
      .finally(() => {
        claim.release();
        // A disposed observer must not settle a successor's queue.
        if (cancelled) return;
        settleAgentTurnQueue({ threadId: ownerThreadId, ownerCanvasId });
        if (retryInactive) {
          const delay =
            attachRetryDelayByThread.get(ownerThreadId) ??
            INITIAL_ATTACH_RETRY_MS;
          attachRetryDelayByThread.set(
            ownerThreadId,
            Math.min(delay * 2, MAX_ATTACH_RETRY_MS),
          );
          void waitForRetry(delay, retryController.signal).then(() => {
            if (!cancelled) setAttachAttempt((attempt) => attempt + 1);
          });
        }
      });

    return () => {
      cancelled = true;
      retryController.abort();
      // Only this live attachment owns its loading state; a released claim may
      // already have been replaced by a new send.
      if (!claim.signal.aborted) setIsLoading(ownerThreadId, false);
      claim.release();
    };
  }, [
    isHistoryLoaded,
    threadId,
    ownerCanvasId,
    ownerNodeId,
    ownerStatus,
    ownerInvocationToken,
    effectiveConversationView,
    addMessage,
    setIsLoading,
    attachAttempt,
    serverRunning,
    standalone,
    ownerUnavailable,
  ]);

  // A send that got no answer holds every later send until the server says
  // whether it arrived. Only the attachment asks, and nothing else starts one
  // in an open conversation, so start one when the send's stream is released,
  // when the network returns, and again after a pause while it stays open.
  useEffect(() => {
    if (!threadId || !ownerCanvasId || ownerUnavailable) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const confirm = () => {
      clearTimeout(timer);
      if (!hasUnreconciledAgentTurn(ownerCanvasId, threadId)) return;
      // Ask again later for as long as it stays unconfirmed.
      timer = setTimeout(confirm, MAX_ATTACH_RETRY_MS);
      // Offline the attempt can only fail. A claim in flight is a send that
      // will report here when it ends, or an attachment already asking;
      // restarting that one would release it and land back here without end.
      if (!navigator.onLine || hasAgentStreamClaim(ownerCanvasId, threadId))
        return;
      const state = useChatStore.getState();
      // A failed load holds the attachment back; reloading leads to it.
      if (state.threadsById[threadId]?.historyError)
        state.setHistoryError(threadId, null);
      else setAttachAttempt((attempt) => attempt + 1);
    };
    // Only a send leaves a request unconfirmed. An attachment's own release
    // must not start the next one.
    const unsubscribe = subscribeAgentStreamRelease(
      ownerCanvasId,
      threadId,
      (owner) => {
        if (owner === 'post') confirm();
      },
    );
    window.addEventListener('online', confirm);
    confirm();
    return () => {
      clearTimeout(timer);
      unsubscribe();
      window.removeEventListener('online', confirm);
    };
  }, [threadId, ownerCanvasId, ownerUnavailable]);

  // An owner seen running that then reports an error has failed. Pause in the
  // same commit that releases the attachment, before a waiting queue can wake;
  // the token keeps a stale snapshot of an older run from pausing a newer one.
  const runningInvocation = useRef<{ threadId: string; token: string | null }>(
    undefined,
  );
  useEffect(() => {
    if (ownerUnavailable) return;
    const token = ownerInvocationToken ?? null;
    if (ownerStatus === 'running') {
      runningInvocation.current = { threadId, token };
      return;
    }
    const observed = runningInvocation.current;
    if (
      ownerStatus === 'error' &&
      observed?.threadId === threadId &&
      observed.token === token
    ) {
      pauseAgentTurnQueueAfterFailure(threadId);
    }
    runningInvocation.current = undefined;
  }, [ownerStatus, ownerInvocationToken, threadId, ownerUnavailable]);

  useEffect(() => {
    if (
      ownerUnavailable ||
      (ownerStatus !== 'done' && ownerStatus !== 'error') ||
      hydratedOwnerKey !== ownerHistoryKey ||
      hasAgentStreamClaim(ownerCanvasId, threadId) ||
      !useChatStore.getState().threadsById[threadId]?.queuedTurns.length
    )
      return;
    settleAgentTurnQueue({ threadId, ownerCanvasId });
  }, [
    ownerStatus,
    hydratedOwnerKey,
    ownerHistoryKey,
    ownerCanvasId,
    threadId,
    isStreaming,
    ownerUnavailable,
  ]);

  return {
    updateHistoryViewport,
    loadOlderHistory,
    loadHistoryPage,
    historyPageError:
      pageFailure?.threadId === threadId ? pageFailure.message : refreshError,
    retryHistory: () => {
      const state = useChatStore.getState();
      // A failed initial load reruns once its error clears.
      if (state.threadsById[threadId]?.historyError) {
        retriedAt.current = Date.now();
        state.setHistoryError(threadId, null);
        return;
      }
      // Repeating a refresh that history rejected would be rejected again, so
      // an explicit retry takes the server's history as it stands.
      if (staleCursor.current === threadId || refreshError) {
        reloadHistory();
        return;
      }
      // A cleared page failure lets the visible page request itself again.
      if (pageFailure?.threadId === threadId) {
        setPageFailure(undefined);
        return;
      }
      loadOlderHistory();
    },
    isCurrentOwnerHistory:
      isHistoryLoaded && !historyError && hydratedOwnerKey === ownerHistoryKey,
  };
}
