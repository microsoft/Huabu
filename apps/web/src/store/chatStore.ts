// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import equal from 'fast-deep-equal';
import { create, type StoreApi } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import { createId } from '@huabu/shared';

import { desktopSpaceStorage } from '@/utils/desktopStorage';

import { getDefaultAgentBinding } from './acpProfilesStore';
import { canSteerInboxTurn } from './chatDelivery';
import {
  historyMessageIds,
  isProtectedHistoryMessage,
  keepUnsentMessages,
  trimHistoryPages,
} from './chatHistoryCache';
import {
  reconcileRecords,
  type AttemptChange,
  type UserRecord,
} from './chatRecords';
import { preserveLoadedToolDetails } from './chatToolDetails';

import type { ChatHistoryPage } from './chatHistoryCache';
import type { ChatMessage } from './chatTypes';
import type { PreparedAgentTurn } from '@/hooks/agentTurnController';
import type {
  AgentBinding,
  AgentMode,
  AssistantToolPart,
  ChatAttachment,
  InboxMessage,
  QuotedComment,
} from '@huabu/shared';

/**
 * Compatibility binding for existing threads without persisted metadata.
 * New threads must resolve the browser-local recent selection or supply a binding.
 */
const DEFAULT_BINDING: AgentBinding = { kind: 'internal' };
const DEFAULT_ACTION: AgentMode = 'operate';

function defaultActionForBinding(binding: AgentBinding): AgentMode {
  return binding.kind === 'external' ? 'ask' : DEFAULT_ACTION;
}

/**
 * Everything cached for one conversation thread.
 *
 * Held as one complete object per thread rather than as parallel maps so a
 * thread is created, migrated, and evicted atomically. Parallel maps could
 * drift — messages present with the history flag already cleared, say — and
 * every such combination is a state nobody designed.
 */
/** Stable inline-edit row identity, omitted from agent requests and history. */
export type DraftQuotedComment = QuotedComment & { draftId: string };

export type DraftAttachment = ChatAttachment & {
  upload?: { file: File; progress: StoreApi<number | null> | null };
};

export interface QueuedAgentTurn {
  id: string;
  prepared: PreparedAgentTurn;
  status: 'pending' | 'sending';
  /** Projection of the server Inbox, never consumed by the browser. */
  serverOwned?: boolean;
  /** Only original Chat submissions support server-side edits. */
  editable?: boolean;
  /** Server order is independent of local Steer promotion and presentation. */
  inbox?: Pick<InboxMessage, 'sequence' | 'status'>;
  /** Only definitively failed Chat submissions can be replaced on Retry. */
  inboxFailure?: 'retryable' | 'removeOnly';
  /** A failed row's removal still reports the pause that Retry will lift. */
  retryResume?: { control: symbol; revision: number };
  inboxError?: string;
  /** Queued while a settings save was in flight; read them again at send. */
  settingsPending?: boolean;
  /** Sent as a steer: it jumped the queue and interrupted the running turn. */
  steer?: boolean;
  /**
   * A steer for it failed without an answer, so the agent may have taken it.
   * Anonymous stream events cannot settle it or authorize another send.
   */
  steerAmbiguous?: boolean;
}

export interface ChatThreadState {
  records: ReadonlyMap<string, UserRecord>;
  queueIds: readonly string[];
  messages: ChatMessage[];
  historyPages?: ChatHistoryPage[];
  historyVisibleIds?: string[];
  historyRevision?: number;
  historyViewports?: Record<string, readonly string[]>;
  /** Free-form composer text; quoted comments are staged separately. */
  draft: string;
  pendingQuotedComments: DraftQuotedComment[];
  /** Omit live Canvas node and stroke selection from the next composer send. */
  excludeCanvasSelection: boolean;
  /** Whether history has been fetched from the server at least once. */
  historyLoaded: boolean;
  serverInboxRevision?: number;
  serverInboxPollRevision?: number;
  /** Minimum snapshot revision after applying only a named DELETE receipt. */
  serverInboxRemovalRevision?: number;
  serverInboxCanvasId?: string;
  /** Ephemeral local pause/resume intent, including redundant controls. */
  queueControlToken?: symbol;
  historyError?: string | null;
  /** Exclusive cursor for the next older server history page. */
  historyBefore: string | null;
  /** Whether complete display turns exist before the loaded window. */
  hasOlderHistory: boolean;
  /** Whether an older page is currently being fetched. */
  isLoadingOlderHistory: boolean;
  /** Recoverable older-page error; loaded messages stay usable. */
  olderHistoryError: string | null;
  /** Whether an agent run is streaming into this thread right now. */
  isStreaming: boolean;
  /** Local send preparation before transport dispatch; absent means idle. */
  isPreparing?: boolean;
  /**
   * A Stop was sent and the server has not confirmed the outcome yet. Mirrors
   * the server's Stopping phase so the UI can answer the click at once.
   */
  isStopping?: boolean;
  /** Last genuine stream done event, not a transport close or permission wait. */
  completedTurnId?: string;
  /** Last compose mode selected for this thread. */
  lastAction: AgentMode;
  /**
   * The agent this thread is bound to. 1 thread = 1 binding for its entire
   * lifetime; the only way to change it is to start a new thread.
   */
  binding: AgentBinding;
  /**
   * Built-in per-thread capability selection. `null` means "no override".
   * Read at send time so a model picked before the first message is carried
   * on the request. Lives on the thread, so a selection made in one Chat can
   * never be applied to another thread's request.
   */
  settings: { modelId: string | null; reasoningEffort: string | null };
  /**
   * Attachments staged for this thread's next message — PDF captures, pasted
   * files, dropped images. Thread-local so staging something in one Chat
   * cannot ride along on a different Chat's send.
   */
  pendingAttachments: DraftAttachment[];
  /** Read-only FIFO projection; every element is the corresponding record's attempt. */
  readonly queuedTurns: readonly QueuedAgentTurn[];
  queuePaused: boolean;
}

export interface ChatState {
  /**
   * Per-thread caches, in-memory only. A missing key means "nothing cached
   * for this thread yet"; the user-visible chat panel reads
   * `threadsById[threadId]` through the thread-scoped selectors below.
   *
   * Modelled per thread (instead of a single `messages` array plus a stash
   * pattern) so concurrent agent runs across multiple threads — canvas chat
   * plus one or more question-node threads — each write to their own entry
   * without colliding when the user navigates away mid-stream.
   */
  threadsById: Record<string, ChatThreadState>;
  /** Persisted compose mode for every independent thread. */
  lastActionByThread: Record<string, AgentMode>;
  /** Persisted binding identity for independent Preview Workspace threads. */
  bindingByThread: Record<string, AgentBinding>;
  /** Persisted built-in model settings for independent threads. */
  settingsByThread: Record<
    string,
    { modelId: string | null; reasoningEffort: string | null }
  >;
  /** Question-owned threads whose binding and mode are durable on the node. */
  ephemeralMetadataThreads: Record<string, true>;
  /** Threads whose built-in settings are durable on the server. */
  ephemeralSettingsThreads: Record<string, true>;
  /** Map of canvasId → threadId, persisted so each canvas keeps its own thread. */
  threadMap: Record<string, string>;

  /**
   * Map of canvasId → AgentBinding, persisted so each canvas keeps its
   * own binding across reloads. Seeds the binding of a canvas's chat
   * thread; the server is stateless about thread bindings and reads the
   * binding from each request body.
   */
  bindingMap: Record<string, AgentBinding>;

  /**
   * The one text-selection excerpt, shared by every visible Chat. This is
   * presentation context, not thread state: there is a single browser
   * selection, so several Chats may offer the same hint. Whichever one sends
   * or queues it spends it, and the hint retires everywhere.
   */
  selectionAttachment: ChatAttachment | null;

  // Actions
  /**
   * Append a message to a specific thread's list. All writers take a
   * threadId explicitly: SSE callbacks pass the owner-thread captured
   * at send time, UI handlers pass their own session's thread.
   */
  addMessage: (threadId: string, message: ChatMessage) => void;
  updateMessage: (
    threadId: string,
    id: string,
    updater: (msg: ChatMessage) => ChatMessage,
  ) => void;
  /**
   * Upsert a `kind:'tool'` segment on an assistant message identified
   * by `messageId`, matched by `toolCallId`. The `factory` receives
   * the prior part (or `undefined` for a fresh insertion) and must
   * return the full part with the same `toolCallId`. Used by the SSE
   * handler to merge `tool_call_update` into a previously appended
   * `tool_call`, and by the legacy `tool_start` → `tool_result` adapter
   * to fold those events into the same assistant turn.
   *
   * No-op if `messageId` does not resolve to an assistant message.
   */
  upsertAssistantToolPart: (
    threadId: string,
    messageId: string,
    toolCallId: string,
    factory: (existing: AssistantToolPart | undefined) => AssistantToolPart,
  ) => void;
  /** Replace the entire message list for a thread. */
  setMessages: (threadId: string, messages: ChatMessage[]) => void;
  setHistoryPages: (threadId: string, pages: ChatHistoryPage[]) => void;
  refillHistoryPage: (
    threadId: string,
    page: ChatHistoryPage,
    messages: ChatMessage[],
  ) => void;
  trimHistoryCache: (
    threadId: string,
    visibleIds: readonly string[],
    viewId?: string,
  ) => void;
  retainHistoryView: (threadId: string, viewId?: string) => () => void;
  markTurnCompleted: (threadId: string, assistantId: string) => void;
  /** Prepend a page while deduplicating stable server message IDs. */
  prependHistoryMessages: (threadId: string, messages: ChatMessage[]) => void;
  /** Replace the overlapping newest history suffix and preserve older pages. */
  mergeLatestHistoryMessages: (
    threadId: string,
    messages: ChatMessage[],
  ) => void;
  /** Mark a thread as history-loaded so `useChatHistory` skips it. */
  setHistoryLoaded: (threadId: string, loaded: boolean) => void;
  setHistoryError: (threadId: string, error: string | null) => void;
  setHistoryPageState: (
    threadId: string,
    state: {
      before: string | null;
      hasOlder: boolean;
      loadingOlder?: boolean;
      error?: string | null;
    },
  ) => void;
  setThreadLastAction: (threadId: string, action: AgentMode) => void;
  /**
   * Create an empty loaded thread without changing the active-canvas pointer.
   * Supply a resolved binding, or load defaults before this synchronous call.
   * Missing defaults reject creation rather than creating an internal Chat.
   */
  createThread: (options?: {
    binding?: AgentBinding;
    lastAction?: AgentMode;
  }) => string;
  /** Reuse legacy identity; new mappings require a resolved browser selection. */
  ensureCanvasThread: (canvasId: string, binding?: AgentBinding) => string;
  /**
   * Change a thread's agent binding. Pass `canvasId` to also persist the
   * choice to `bindingMap` so it seeds the next thread on this canvas. UI
   * guards against calling this once a thread has messages (1 thread = 1
   * binding).
   */
  setAgentBinding: (
    threadId: string,
    binding: AgentBinding,
    canvasId?: string,
  ) => void;

  /** Replace a thread's built-in capability selection. */
  setThreadSettings: (
    threadId: string,
    settings: { modelId: string | null; reasoningEffort: string | null },
  ) => void;

  /** Stop persisting metadata after its authoritative owner is durable. */
  makeThreadMetadataEphemeral: (
    threadId: string,
    options?: { preserveSettings?: boolean },
  ) => void;

  /** Stage an attachment (e.g. from PDF capture) on a thread's next message. */
  addPendingAttachment: (threadId: string, attachment: DraftAttachment) => void;
  replacePendingAttachment: (
    threadId: string,
    previous: DraftAttachment,
    next: DraftAttachment,
  ) => void;
  /** Remove one of a thread's staged attachments by index. */
  removePendingAttachment: (threadId: string, index: number) => void;
  /** Clear a thread's staged attachments (called after its message is sent). */
  clearPendingAttachments: (threadId: string) => void;

  /** Set free-form draft text without modifying staged quoted comments. */
  setDraft: (threadId: string, text: string) => void;
  setExcludeCanvasSelection: (threadId: string, excluded: boolean) => void;
  addQuotedComment: (threadId: string, comment: QuotedComment) => void;
  setQuotedComments: (threadId: string, comments: QuotedComment[]) => void;
  updateQuotedComment: (
    threadId: string,
    index: number,
    comment: string,
  ) => void;
  removeQuotedComment: (threadId: string, index: number) => void;
  /** Consume submitted text and unchanged entries from the captured draft. */
  consumeDraft: (
    threadId: string,
    text: string,
    comments: readonly DraftQuotedComment[],
  ) => void;
  /** Restore a rejected submission only if the composer has no newer draft. */
  restoreDraftIfEmpty: (
    threadId: string,
    text: string,
    comments: readonly DraftQuotedComment[],
  ) => boolean;

  /** Set/replace the text-selection-based attachment (auto-managed by ExpandedNodePanel). */
  setSelectionAttachment: (attachment: ChatAttachment | null) => void;

  /** Mark / unmark a thread as having an active streaming run. */
  setThreadLoading: (threadId: string, loading: boolean) => void;
  setThreadStopping: (threadId: string, stopping: boolean) => void;
  setThreadPreparing: (threadId: string, preparing: boolean) => void;
  enqueueTurn: (
    threadId: string,
    turn: QueuedAgentTurn,
    options?: { front?: boolean; retryOf?: string },
  ) => void;
  removeQueuedTurn: (threadId: string, id: string) => void;
  /** Move a pending queued turn to the head and mark it as a steer. */
  promoteQueuedTurnToSteer: (threadId: string, id: string) => void;
  /** A steer for this queued turn did not go out: it is an ordinary queued message again. */
  clearQueuedTurnSteer: (threadId: string, id: string) => void;
  /** Retain the request identity until delivery is reconciled. */
  markQueuedTurnSteerAmbiguous: (threadId: string, id: string) => void;
  setQueuedTurnStatus: (
    threadId: string,
    id: string,
    status: QueuedAgentTurn['status'],
    inboxError?: string,
  ) => void;
  setQueuePaused: (threadId: string, paused: boolean) => void;

  /**
   * Evict inactive bodies while retaining cursor directories. Active views,
   * Canvas mappings, unfinished input and unreconciled turns remain pinned.
   * Releasing a history view triggers eviction; reopening refetches its bodies.
   */
  evictInactiveThreads: (maxKeep?: number) => void;
}

/**
 * Soft upper bound on cached threads. Picked to comfortably cover the
 * realistic working set (1 canvas chat + a handful of recently opened
 * question threads) without holding on to dead history forever. Crossing the
 * threshold drops non-pinned bodies while retaining their cursor directories.
 */
const MAX_CACHED_THREADS = 10;

/** Stable empty array so selectors that miss the cache don't trigger renders. */
const EMPTY_MESSAGES: ChatMessage[] = [];

/** Stable default returned for a thread with nothing cached yet. */
const EMPTY_THREAD: ChatThreadState = {
  records: new Map(),
  queueIds: [],
  messages: EMPTY_MESSAGES,
  draft: '',
  pendingQuotedComments: [],
  excludeCanvasSelection: false,
  historyLoaded: false,
  historyBefore: null,
  hasOlderHistory: false,
  isLoadingOlderHistory: false,
  olderHistoryError: null,
  isStreaming: false,
  lastAction: DEFAULT_ACTION,
  binding: DEFAULT_BINDING,
  settings: { modelId: null, reasoningEffort: null },
  pendingAttachments: [],
  queuedTurns: [],
  queuePaused: false,
};

function threadOf(state: ChatState, threadId: string): ChatThreadState {
  const binding = state.bindingByThread[threadId] ?? DEFAULT_BINDING;
  return (
    state.threadsById[threadId] ?? {
      ...EMPTY_THREAD,
      lastAction:
        state.lastActionByThread[threadId] ?? defaultActionForBinding(binding),
      binding,
      settings: state.settingsByThread[threadId] ?? EMPTY_THREAD.settings,
    }
  );
}

function rememberLastAction(
  state: ChatState,
  threadId: string,
  action: AgentMode,
): Record<string, AgentMode> {
  const entries = { ...state.lastActionByThread };
  entries[threadId] = action;
  return entries;
}

function rememberThreadValue<T>(
  entries: Record<string, T>,
  threadId: string,
  value: T,
): Record<string, T> {
  return { ...entries, [threadId]: value };
}

function normalizeThreadSettings(value: unknown): ChatThreadState['settings'] {
  if (!value || typeof value !== 'object') return EMPTY_THREAD.settings;
  const candidate = value as Record<string, unknown>;
  return {
    modelId:
      typeof candidate.modelId === 'string' || candidate.modelId === null
        ? candidate.modelId
        : null,
    reasoningEffort:
      typeof candidate.reasoningEffort === 'string' ||
      candidate.reasoningEffort === null
        ? candidate.reasoningEffort
        : null,
  };
}

/** Obsolete page requests cannot clear their loading flag after the revision changes. */
export function invalidatedHistory(thread: ChatThreadState) {
  return {
    historyLoaded: false,
    historyRevision: (thread.historyRevision ?? 0) + 1,
    isLoadingOlderHistory: false,
  };
}

/** Immutably patches one thread entry, creating it when absent. */
export function patchThread(
  state: ChatState,
  threadId: string,
  patch: Partial<ChatThreadState>,
  change?: AttemptChange,
): Pick<ChatState, 'threadsById'> {
  const thread = threadOf(state, threadId);
  return {
    threadsById: {
      ...state.threadsById,
      [threadId]:
        patch.messages || patch.queuedTurns
          ? reconcileRecords(thread, patch, change)
          : { ...thread, ...patch },
    },
  };
}

export const useChatStore = create<ChatState>()(
  persist(
    (set, get) => ({
      threadsById: {},
      lastActionByThread: {},
      bindingByThread: {},
      settingsByThread: {},
      ephemeralMetadataThreads: {},
      ephemeralSettingsThreads: {},
      threadMap: {},
      bindingMap: {},
      selectionAttachment: null,

      addMessage: (threadId, message) =>
        set((state) => {
          const thread = threadOf(state, threadId);
          const messages =
            message.role === 'user' && thread.records.has(message.id)
              ? thread.messages.filter((item) => item.id !== message.id)
              : thread.messages;
          return patchThread(state, threadId, {
            messages: [...messages, message],
          });
        }),

      updateMessage: (threadId, id, updater) =>
        set((state) => {
          const entry = state.threadsById[threadId];
          if (!entry) return {};
          const messages = entry.messages.map((m) =>
            m.id === id ? updater(m) : m,
          );
          // Streaming assistant deltas never change user identity or queue order.
          if (!entry.records.has(id))
            return {
              threadsById: {
                ...state.threadsById,
                [threadId]: { ...entry, messages },
              },
            };
          return patchThread(state, threadId, { messages });
        }),

      upsertAssistantToolPart: (threadId, messageId, toolCallId, factory) =>
        set((state) => {
          const entry = state.threadsById[threadId];
          if (!entry) return {};
          return patchThread(state, threadId, {
            messages: entry.messages.map((m) => {
              if (m.id !== messageId || m.role !== 'assistant') return m;
              let found = false;
              const segments = m.segments.map((seg) => {
                if (seg.kind === 'tool' && seg.toolCallId === toolCallId) {
                  found = true;
                  return factory(seg);
                }
                return seg;
              });
              // If no existing tool part, append a new one. Callers
              // can rely on the inserted part's `kind`/`toolCallId`
              // being exactly what `factory(undefined)` produced.
              if (!found) segments.push(factory(undefined));
              return { ...m, segments };
            }),
          });
        }),

      setMessages: (threadId, messages) =>
        set((state) => {
          messages = preserveLoadedToolDetails(
            messages,
            threadOf(state, threadId).messages,
          );
          const ids = new Set(messages.map((message) => message.id));
          return patchThread(state, threadId, {
            messages,
            historyPages: threadOf(state, threadId).historyPages?.map((page) =>
              page.loaded
                ? {
                    ...page,
                    messageIds: page.messageIds.filter((id) => ids.has(id)),
                    requestIds: page.requestIds?.filter(([, id]) =>
                      ids.has(id),
                    ),
                  }
                : page,
            ),
          });
        }),

      setHistoryPages: (threadId, historyPages) =>
        set((state) => patchThread(state, threadId, { historyPages })),

      refillHistoryPage: (threadId, page, messages) =>
        set((state) => {
          const thread = threadOf(state, threadId);
          const pages = thread.historyPages ?? [];
          if (!pages.includes(page)) return {};
          const historyPages = pages.map((entry) =>
            entry === page ? { ...entry, loaded: true } : entry,
          );
          const byId = new Map(
            [...messages, ...thread.messages].map((message) => [
              message.id,
              message,
            ]),
          );
          return patchThread(state, threadId, {
            historyPages,
            messages: historyMessageIds(historyPages, thread.messages).flatMap(
              (id) => {
                const message = byId.get(id);
                return message ? [message] : [];
              },
            ),
          });
        }),

      trimHistoryCache: (threadId, visibleIds, viewId) =>
        set((state) => {
          const thread = threadOf(state, threadId);
          if (!thread.historyPages) return {};
          if (viewId && !Object.hasOwn(thread.historyViewports ?? {}, viewId))
            return {};
          const historyViewports = viewId
            ? { ...thread.historyViewports, [viewId]: visibleIds }
            : thread.historyViewports;
          const patch = trimHistoryPages(thread.historyPages, thread.messages, [
            ...visibleIds,
            ...Object.values(historyViewports ?? {}).flat(),
          ]);
          const previousViewport = viewId
            ? thread.historyViewports?.[viewId]
            : thread.historyVisibleIds;
          const sameViewport =
            visibleIds.length === previousViewport?.length &&
            visibleIds.every((id, index) => id === previousViewport?.[index]);
          return patch.messages.length === thread.messages.length &&
            sameViewport
            ? {}
            : patchThread(state, threadId, {
                ...patch,
                historyVisibleIds: [...visibleIds],
                historyViewports,
              });
        }),

      retainHistoryView: (threadId, viewId = createId('history-view')) => {
        set((state) =>
          patchThread(state, threadId, {
            historyViewports: {
              ...threadOf(state, threadId).historyViewports,
              [viewId]:
                threadOf(state, threadId).historyViewports?.[viewId] ?? [],
            },
          }),
        );
        let released = false;
        return () => {
          if (released) return;
          released = true;
          set((state) => {
            const thread = state.threadsById[threadId];
            if (!thread) return {};
            const historyViewports = { ...thread.historyViewports };
            delete historyViewports[viewId];
            return patchThread(state, threadId, { historyViewports });
          });
          get().evictInactiveThreads();
        };
      },

      markTurnCompleted: (threadId, assistantId) =>
        set((state) =>
          threadOf(state, threadId).completedTurnId === assistantId
            ? state
            : patchThread(state, threadId, { completedTurnId: assistantId }),
        ),

      prependHistoryMessages: (threadId, messages) =>
        set((state) => {
          const current = threadOf(state, threadId).messages;
          const currentIds = new Set(current.map((message) => message.id));
          return patchThread(state, threadId, {
            messages: [
              ...messages.filter((message) => !currentIds.has(message.id)),
              ...current,
            ],
          });
        }),

      mergeLatestHistoryMessages: (threadId, messages) =>
        set((state) => {
          const current = threadOf(state, threadId).messages;
          messages = preserveLoadedToolDetails(messages, current);
          const incomingTurnIds = new Set<string>();
          const incomingRequests = new Set<string>();
          for (const message of messages) {
            if (message.historyTurnId)
              incomingTurnIds.add(message.historyTurnId);
            if (message.role === 'user' && message.requestId)
              incomingRequests.add(message.requestId);
          }
          const overlap = current.findIndex(
            (message) =>
              message.historyTurnId !== undefined &&
              incomingTurnIds.has(message.historyTurnId),
          );
          let lastServerMessage = -1;
          for (let index = current.length - 1; index >= 0; index -= 1) {
            if (current[index]?.historyTurnId !== undefined) {
              lastServerMessage = index;
              break;
            }
          }
          // A retry can sit before the overlap. Its persisted request owns
          // the stable bubble even when the original failure was on an older page.
          const preservedPrefix = current
            .slice(0, overlap >= 0 ? overlap : lastServerMessage + 1)
            .filter(
              (message) =>
                message.role !== 'user' ||
                !message.requestId ||
                !incomingRequests.has(message.requestId),
            );
          const preservedIds = new Set(
            preservedPrefix.map((message) => message.id),
          );
          return patchThread(state, threadId, {
            messages: keepUnsentMessages(current, [
              ...preservedPrefix,
              ...messages.filter((message) => !preservedIds.has(message.id)),
            ]),
          });
        }),

      setHistoryLoaded: (threadId, loaded) =>
        set((state) => {
          const thread = threadOf(state, threadId);
          if (thread.historyLoaded === loaded) return {};
          return patchThread(
            state,
            threadId,
            loaded ? { historyLoaded: true } : invalidatedHistory(thread),
          );
        }),

      setHistoryError: (threadId, historyError) =>
        set((state) => patchThread(state, threadId, { historyError })),

      setHistoryPageState: (threadId, page) =>
        set((state) =>
          patchThread(state, threadId, {
            historyBefore: page.before,
            hasOlderHistory: page.hasOlder,
            ...(page.loadingOlder !== undefined
              ? { isLoadingOlderHistory: page.loadingOlder }
              : {}),
            ...(page.error !== undefined
              ? { olderHistoryError: page.error }
              : {}),
          }),
        ),

      setThreadLastAction: (threadId, action) =>
        set((state) => ({
          ...patchThread(state, threadId, { lastAction: action }),
          lastActionByThread: state.ephemeralMetadataThreads[threadId]
            ? state.lastActionByThread
            : rememberLastAction(state, threadId, action),
        })),

      createThread: (options) => {
        const threadId = createId('thread');
        const binding = options?.binding ?? getDefaultAgentBinding();
        const lastAction =
          options?.lastAction ?? defaultActionForBinding(binding);
        set((state) => ({
          ...patchThread(state, threadId, {
            messages: [],
            historyLoaded: true,
            historyBefore: null,
            hasOlderHistory: false,
            isLoadingOlderHistory: false,
            olderHistoryError: null,
            binding,
            lastAction,
          }),
          lastActionByThread: rememberLastAction(state, threadId, lastAction),
          bindingByThread: rememberThreadValue(
            state.bindingByThread,
            threadId,
            binding,
          ),
        }));
        return threadId;
      },

      ensureCanvasThread: (canvasId, initialBinding) => {
        const state = get();
        const existing = state.threadMap[canvasId];
        if (existing) return existing;

        const threadId = createId('thread');
        const binding = initialBinding ?? getDefaultAgentBinding();
        set({
          ...patchThread(state, threadId, {
            binding,
            lastAction: defaultActionForBinding(binding),
          }),
          threadMap: { ...state.threadMap, [canvasId]: threadId },
          bindingMap: { ...state.bindingMap, [canvasId]: binding },
          bindingByThread: rememberThreadValue(
            state.bindingByThread,
            threadId,
            binding,
          ),
        });
        return threadId;
      },

      setAgentBinding: (threadId, binding, canvasId) => {
        const state = get();
        set({
          ...patchThread(state, threadId, { binding }),
          bindingByThread: state.ephemeralMetadataThreads[threadId]
            ? state.bindingByThread
            : rememberThreadValue(state.bindingByThread, threadId, binding),
          bindingMap: canvasId
            ? { ...state.bindingMap, [canvasId]: binding }
            : state.bindingMap,
        });
      },

      setThreadSettings: (threadId, settings) =>
        set((state) => {
          const current = threadOf(state, threadId).settings;
          if (
            current.modelId === settings.modelId &&
            current.reasoningEffort === settings.reasoningEffort
          ) {
            return {};
          }
          return {
            ...patchThread(state, threadId, { settings }),
            settingsByThread: state.ephemeralSettingsThreads[threadId]
              ? state.settingsByThread
              : rememberThreadValue(state.settingsByThread, threadId, settings),
          };
        }),

      makeThreadMetadataEphemeral: (threadId, options) =>
        set((state) => {
          const lastActionByThread = { ...state.lastActionByThread };
          const bindingByThread = { ...state.bindingByThread };
          const settingsByThread = { ...state.settingsByThread };
          delete lastActionByThread[threadId];
          delete bindingByThread[threadId];
          if (!options?.preserveSettings) delete settingsByThread[threadId];
          return {
            lastActionByThread,
            bindingByThread,
            settingsByThread,
            ephemeralMetadataThreads: {
              ...state.ephemeralMetadataThreads,
              [threadId]: true,
            },
            ephemeralSettingsThreads: options?.preserveSettings
              ? state.ephemeralSettingsThreads
              : {
                  ...state.ephemeralSettingsThreads,
                  [threadId]: true,
                },
          };
        }),

      addPendingAttachment: (threadId, attachment) =>
        set((state) =>
          patchThread(state, threadId, {
            pendingAttachments: [
              ...threadOf(state, threadId).pendingAttachments,
              attachment,
            ],
          }),
        ),

      replacePendingAttachment: (threadId, previous, next) =>
        set((state) => {
          // Each upload attempt owns exactly one slot, even after earlier removals.
          const attachments = threadOf(state, threadId).pendingAttachments;
          const index = attachments.indexOf(previous);
          if (index < 0) return state;
          const pendingAttachments = attachments.slice();
          pendingAttachments[index] = next;
          return patchThread(state, threadId, { pendingAttachments });
        }),

      removePendingAttachment: (threadId, index) =>
        set((state) =>
          patchThread(state, threadId, {
            pendingAttachments: threadOf(
              state,
              threadId,
            ).pendingAttachments.filter((_, i) => i !== index),
          }),
        ),

      clearPendingAttachments: (threadId) =>
        set((state) =>
          patchThread(state, threadId, { pendingAttachments: [] }),
        ),

      setDraft: (threadId, text) =>
        set((state) => {
          if (threadOf(state, threadId).draft === text) return {};
          return patchThread(state, threadId, { draft: text });
        }),

      setExcludeCanvasSelection: (threadId, excluded) =>
        set((state) => {
          if (threadOf(state, threadId).excludeCanvasSelection === excluded)
            return {};
          return patchThread(state, threadId, {
            excludeCanvasSelection: excluded,
          });
        }),

      addQuotedComment: (threadId, comment) =>
        set((state) =>
          patchThread(state, threadId, {
            pendingQuotedComments: [
              ...threadOf(state, threadId).pendingQuotedComments,
              {
                ...comment,
                draftId: createId('quoted-comment'),
                quote: comment.quote.trim(),
                comment: comment.comment.trim(),
              },
            ],
          }),
        ),

      setQuotedComments: (threadId, comments) =>
        set((state) =>
          patchThread(state, threadId, {
            pendingQuotedComments: comments.map((comment) => ({
              ...comment,
              draftId:
                'draftId' in comment && typeof comment.draftId === 'string'
                  ? comment.draftId
                  : createId('quoted-comment'),
            })),
          }),
        ),

      updateQuotedComment: (threadId, index, comment) =>
        set((state) =>
          patchThread(state, threadId, {
            pendingQuotedComments: threadOf(
              state,
              threadId,
            ).pendingQuotedComments.map((item, i) =>
              i === index ? { ...item, comment } : item,
            ),
          }),
        ),

      removeQuotedComment: (threadId, index) =>
        set((state) =>
          patchThread(state, threadId, {
            pendingQuotedComments: threadOf(
              state,
              threadId,
            ).pendingQuotedComments.filter((_, i) => i !== index),
          }),
        ),

      consumeDraft: (threadId, text, comments) =>
        set((state) => {
          const thread = threadOf(state, threadId);
          return patchThread(state, threadId, {
            draft: thread.draft === text ? '' : thread.draft,
            pendingQuotedComments: thread.pendingQuotedComments.filter(
              (item) =>
                !comments.some(
                  (sent) =>
                    sent.draftId === item.draftId &&
                    sent.quote === item.quote &&
                    sent.contextBefore === item.contextBefore &&
                    sent.contextAfter === item.contextAfter &&
                    sent.comment === item.comment &&
                    equal(sent.source, item.source),
                ),
            ),
          });
        }),

      restoreDraftIfEmpty: (threadId, text, comments) => {
        let restored = false;
        set((state) => {
          const thread = threadOf(state, threadId);
          if (thread.draft || thread.pendingQuotedComments.length) return {};
          restored = true;
          return patchThread(state, threadId, {
            draft: text,
            pendingQuotedComments: [...comments],
          });
        });
        return restored;
      },

      setSelectionAttachment: (attachment) =>
        set({ selectionAttachment: attachment }),

      setThreadLoading: (threadId, loading) =>
        set((state) => {
          if (threadOf(state, threadId).isStreaming === loading) return {};
          return patchThread(state, threadId, {
            isStreaming: loading,
            ...(loading ? { completedTurnId: undefined } : {}),
          });
        }),

      setThreadStopping: (threadId, stopping) =>
        set((state) =>
          !!threadOf(state, threadId).isStopping === stopping
            ? state
            : patchThread(state, threadId, { isStopping: stopping }),
        ),

      setThreadPreparing: (threadId, preparing) =>
        set((state) =>
          !!threadOf(state, threadId).isPreparing === preparing
            ? state
            : patchThread(state, threadId, { isPreparing: preparing }),
        ),

      enqueueTurn: (threadId, turn, options) =>
        set((state) => {
          const thread = threadOf(state, threadId);
          const queued = thread.queuedTurns;
          const replaces = options?.retryOf;
          if (replaces) {
            return patchThread(
              state,
              threadId,
              {
                queuedTurns: [
                  ...queued.filter((item) => item.id !== replaces),
                  turn,
                ],
              },
              { from: replaces, to: turn.id },
            );
          }
          return patchThread(state, threadId, {
            queuedTurns: options?.front ? [turn, ...queued] : [...queued, turn],
          });
        }),

      removeQueuedTurn: (threadId, id) =>
        set((state) => {
          const thread = threadOf(state, threadId);
          return patchThread(
            state,
            threadId,
            {
              queuedTurns: thread.queuedTurns.filter((turn) => turn.id !== id),
            },
            { remove: id },
          );
        }),

      promoteQueuedTurnToSteer: (threadId, id) =>
        set((state) => {
          const queued = threadOf(state, threadId).queuedTurns;
          const turn = queued.find((item) => item.id === id);
          if (!turn || turn.status !== 'pending' || !canSteerInboxTurn(turn))
            return state;
          return patchThread(state, threadId, {
            queuedTurns: [
              { ...turn, steer: true },
              ...queued.filter((item) => item.id !== id),
            ],
          });
        }),

      clearQueuedTurnSteer: (threadId, id) =>
        set((state) =>
          patchThread(
            state,
            threadId,
            {
              queuedTurns: threadOf(state, threadId).queuedTurns.map((turn) =>
                turn.id === id &&
                (turn.steer || (turn.serverOwned && turn.steerAmbiguous))
                  ? { ...turn, steer: false, steerAmbiguous: false }
                  : turn,
              ),
            },
            { clearSteer: id },
          ),
        ),

      markQueuedTurnSteerAmbiguous: (threadId, id) =>
        set((state) =>
          patchThread(
            state,
            threadId,
            {
              queuedTurns: threadOf(state, threadId).queuedTurns.map((turn) =>
                turn.id === id && (!turn.serverOwned || turn.steer)
                  ? { ...turn, steer: false, steerAmbiguous: true }
                  : turn,
              ),
            },
            { clearSteer: id },
          ),
        ),

      setQueuedTurnStatus: (threadId, id, status, inboxError) =>
        set((state) =>
          patchThread(state, threadId, {
            queuedTurns: threadOf(state, threadId).queuedTurns.map((turn) =>
              turn.id === id ? { ...turn, status, inboxError } : turn,
            ),
          }),
        ),

      setQueuePaused: (threadId, paused) =>
        set((state) =>
          patchThread(state, threadId, {
            queuePaused: paused,
            queueControlToken: Symbol(),
          }),
        ),

      evictInactiveThreads: (maxKeep = MAX_CACHED_THREADS) =>
        set((state) => {
          const cached = Object.keys(state.threadsById).filter((tid) => {
            const thread = state.threadsById[tid];
            return thread?.messages.length || !thread?.historyPages?.length;
          });
          if (cached.length <= maxKeep) return {};

          const pinned = new Set<string>(Object.values(state.threadMap));
          for (const [tid, entry] of Object.entries(state.threadsById)) {
            if (
              entry.isStreaming ||
              Object.keys(entry.historyViewports ?? {}).length ||
              entry.isPreparing ||
              entry.queuedTurns.length ||
              entry.draft ||
              entry.pendingAttachments.length ||
              entry.pendingQuotedComments.length ||
              entry.messages.some(isProtectedHistoryMessage)
            )
              pinned.add(tid);
          }
          const evictable = cached.filter((tid) => !pinned.has(tid));
          if (evictable.length === 0) return {};

          const threadsById = { ...state.threadsById };
          for (const tid of evictable) {
            const thread = threadsById[tid];
            if (thread?.historyPages?.length) {
              threadsById[tid] = {
                ...thread,
                records: new Map(),
                messages: [],
                ...invalidatedHistory(thread),
                historyPages: thread.historyPages.map((page) => ({
                  ...page,
                  loaded: false,
                })),
              };
            } else {
              delete threadsById[tid];
            }
          }
          return { threadsById };
        }),
    }),
    {
      name: 'huabu-chat',
      storage: createJSONStorage(desktopSpaceStorage),
      version: 5,
      migrate: (persisted) => {
        const state = persisted as Partial<ChatState> & {
          lastAction?: AgentMode;
          threadId?: string;
        };
        const legacyThreadId = state.threadId;
        const threadMap = state.threadMap ?? {};
        const bindingMap = state.bindingMap ?? {};
        const bindingByThread = { ...(state.bindingByThread ?? {}) };
        for (const [canvasId, threadId] of Object.entries(threadMap)) {
          const binding = bindingMap[canvasId];
          if (threadId && binding && !bindingByThread[threadId]) {
            bindingByThread[threadId] = binding;
          }
        }
        const settingsByThread = Object.fromEntries(
          Object.entries(state.settingsByThread ?? {}).map(
            ([threadId, settings]) => [
              threadId,
              normalizeThreadSettings(settings),
            ],
          ),
        );
        return {
          threadMap,
          lastActionByThread:
            state.lastActionByThread ??
            (state.lastAction && legacyThreadId
              ? { [legacyThreadId]: state.lastAction }
              : {}),
          bindingByThread,
          settingsByThread,
          bindingMap,
        };
      },
      partialize: (state) => ({
        threadMap: state.threadMap,
        lastActionByThread: state.lastActionByThread,
        bindingByThread: state.bindingByThread,
        settingsByThread: state.settingsByThread,
        bindingMap: state.bindingMap,
      }),
    },
  ),
);

// ─── Thread-scoped reads ──────────────────────────────────────────────────
//
// Every read of a thread's cached state goes through one of these. They are
// the seam the Preview Workspace migration needs: once two Chat renderers can
// be mounted at once there is no "current thread" to read from, and callers
// must name the thread they mean.

/**
 * A thread's message list. Returns a stable empty array reference when the
 * thread has not been hydrated yet.
 */
export const selectThreadMessages = (
  state: ChatState,
  threadId: string,
): ChatMessage[] => threadOf(state, threadId).messages;

/** A thread's composer draft ('' when none). */
export const selectThreadDraft = (state: ChatState, threadId: string): string =>
  threadOf(state, threadId).draft;

export const selectThreadQueuedTurns = (state: ChatState, threadId: string) =>
  threadOf(state, threadId).queuedTurns;

export function selectThreadQueuePaused(
  state: ChatState,
  threadId: string,
  submissionId?: string,
): boolean {
  const thread = threadOf(state, threadId);
  if (!thread.queuePaused) return false;
  // The poll may see the deletion before the replacement finishes saving.
  // Keep the snapshot intact; a later Stop changes the control token.
  return !thread.queuedTurns.some(
    (turn) =>
      turn.retryResume &&
      (submissionId === undefined || turn.id === submissionId) &&
      !turn.serverOwned &&
      !turn.inboxError &&
      turn.retryResume.control === thread.queueControlToken &&
      (thread.serverInboxPollRevision ?? 0) <= turn.retryResume.revision,
  );
}

export const selectThreadExcludeCanvasSelection = (
  state: ChatState,
  threadId: string,
): boolean => threadOf(state, threadId).excludeCanvasSelection;

export const selectThreadQuotedComments = (
  state: ChatState,
  threadId: string,
): DraftQuotedComment[] => threadOf(state, threadId).pendingQuotedComments;

/** True if a thread has been hydrated from the server. */
export const selectThreadHistoryLoaded = (
  state: ChatState,
  threadId: string,
): boolean => threadOf(state, threadId).historyLoaded;

export const selectThreadHistoryPageState = (
  state: ChatState,
  threadId: string,
): Pick<
  ChatThreadState,
  | 'historyBefore'
  | 'hasOlderHistory'
  | 'isLoadingOlderHistory'
  | 'olderHistoryError'
> => {
  const thread = threadOf(state, threadId);
  return {
    historyBefore: thread.historyBefore,
    hasOlderHistory: thread.hasOlderHistory,
    isLoadingOlderHistory: thread.isLoadingOlderHistory,
    olderHistoryError: thread.olderHistoryError,
  };
};

/** True if a thread has an active streaming run. */
export const selectThreadIsLoading = (
  state: ChatState,
  threadId: string,
): boolean => threadOf(state, threadId).isStreaming;

/**
 * Where a thread's local turn is. `stopping` wins over everything: a Stop is
 * in flight and the turn is only still running until the server confirms.
 * Module-level send state (stream claims, unreconciled requests) is not part
 * of this; callers that need it check it alongside.
 */
export type ThreadTurnPhase = 'idle' | 'preparing' | 'running' | 'stopping';

/** A Stop was sent for this thread and the server has not confirmed it. */
export const selectThreadIsStopping = (
  state: ChatState,
  threadId: string,
): boolean => threadOf(state, threadId).isStopping ?? false;

export const selectThreadTurnPhase = (
  state: ChatState,
  threadId: string,
): ThreadTurnPhase => {
  const thread = threadOf(state, threadId);
  if (thread.isStopping) return 'stopping';
  if (thread.isPreparing) return 'preparing';
  return thread.isStreaming ? 'running' : 'idle';
};

/** The agent a thread is bound to. */
export const selectThreadBinding = (
  state: ChatState,
  threadId: string,
): AgentBinding => threadOf(state, threadId).binding;

/** The compose mode last selected for a thread. */
export const selectThreadLastAction = (
  state: ChatState,
  threadId: string,
): AgentMode => threadOf(state, threadId).lastAction;

/** A thread's built-in model / reasoning-effort overrides. */
export const selectThreadSettings = (
  state: ChatState,
  threadId: string,
): ChatThreadState['settings'] => threadOf(state, threadId).settings;

/** Attachments staged for a thread's next message. */
export const selectThreadPendingAttachments = (
  state: ChatState,
  threadId: string,
): DraftAttachment[] => threadOf(state, threadId).pendingAttachments;
