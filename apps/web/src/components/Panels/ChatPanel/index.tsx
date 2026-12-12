// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Bookmark, ListIndentIncrease, PanelRightOpen } from 'lucide-react';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';

import {
  createId,
  getQuestionNodeStatus,
  MODE_SELECTION_ID,
  MODEL_SELECTION_ID,
} from '@huabu/shared';

import {
  setAcpSessionConfigOption,
  setAcpSessionMode,
  setAcpSessionModel,
} from '@/api/acp';
import { InlineEditableTitle } from '@/components/Common/InlineEditableTitle';
import { toast } from '@/components/Common/Toast';
import { PermissionTray } from '@/components/Messages/AIMessage/PermissionCard';
import { PreviewHeaderButton } from '@/components/Nodes/PreviewHeaderButton';
import { readDisplayedInitialPreferences } from '@/hooks/acpSessionMetaCache';
import { useAcpProfiles } from '@/hooks/useAcpProfiles';
import { useAcpSessionMeta } from '@/hooks/useAcpSessionMeta';
import { useAcpSlashCommands } from '@/hooks/useAcpSlashCommands';
import { useActivelyViewingQuestionNode } from '@/hooks/useActivelyViewingQuestion';
import { useBuiltinThreadSettings } from '@/hooks/useBuiltinThreadSettings';
import { ChatSessionProvider, type ChatSession } from '@/hooks/useChatSession';
import { useInternalSlashCommands } from '@/hooks/useInternalSlashCommands';
import { useAcpProfilesStore } from '@/store/acpProfilesStore';
import { useAcpThreadChangesStore } from '@/store/acpThreadChangesStore';
import useCanvasStore from '@/store/canvasStore';
import {
  selectThreadBinding,
  selectThreadIsStopping,
  selectThreadHistoryLoaded,
  selectThreadHistoryPageState,
  selectThreadLastAction,
  selectThreadMessages,
  useChatStore,
} from '@/store/chatStore';
import { findPendingPermissionRequest } from '@/store/chatTypes';
import {
  acknowledgeConversationResult,
  useConversationOwnerSource,
} from '@/store/conversationOwner';
import {
  resolveConversationPreparation,
  preparationKey,
  runConversationControl,
  saveConversationAgent,
  saveConversationWorkingDirectory,
  useConversationPreparationStore,
} from '@/store/conversationPreparation';
import {
  conversationTitleKey,
  clearPendingConversationTitle,
  getConversationTitle,
  retryConversationTitle,
  renameConversationTitle,
  useConversationTitleStore,
} from '@/store/conversationTitleStore';
import { useLLMStore } from '@/store/llmStore';
import {
  messageListViewKey,
  previewTargetKey,
} from '@/store/previewWorkspace/scrollMemory';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { useSpaceAssistantStore } from '@/store/spaceAssistantStore';
import { tryRenameSpaceNode } from '@/store/spaceDocumentStore';
import { snapshotAgentIcon } from '@/utils/agentIcon';
import { resolveConnectedDevice } from '@/utils/agentletDevice';

import {
  AcpConnectionBadge,
  type AcpConnectionInfo,
  type AcpConnectionStatus,
} from './AcpConnectionBadge';
import { AcpSessionSelectors } from './AcpSessionSelectors';
import { bindingsEqual } from './agentMenu';
import { AgentSelector, type AgentChoice } from './AgentSelector';
import { BuiltinSessionSelectors } from './BuiltinSessionSelectors';
import { ChangeReviewCard } from './ChangeReviewCard';
import { PanelAlert } from './PanelAlert';
import { parseSlashInvocations } from './parseSlashInvocations';
import { saveChatAsQuestion } from './saveChatAsQuestion';
import { sendDraftToSpaceAssistant } from './sendDraftToSpaceAssistant';
import { ThreadChatInput } from './ThreadChatInput';
import { WorkingDirectoryOverride } from './WorkingDirectoryOverride';
import { holdAgentTurnQueue } from '../../../hooks/agentTurnController';
import {
  useAgentStream,
  type AgentSubmitOptions,
} from '../../../hooks/useAgentStream';
import { useChatHistory } from '../../../hooks/useChatHistory';
import { MessageList } from '../../Messages/MessageList';
import { SidebarPanel } from '../SidebarPanel';

import type { ChatMessage } from '@/store/chatTypes';
import type { AgentMode, CanvasNodeId } from '@huabu/shared';

interface ChatPanelProps {
  ownerUnavailable?: boolean;
  ownerStreamUnavailable?: boolean;
  isActive?: boolean;
  activationId?: number;
  isCollapsed?: boolean;
  onToggle?: () => void;
  /** The conversation rendered by this Preview Workspace tab. */
  session: ChatSession;
  /** Workspace tab to convert in place when an unbound Chat is saved. */
  previewTabId: string;
  /** Active node in the other Preview split group, if one is visible. */
  adjacentNodeSourceId?: string;
  /** Space canvas ID owning `adjacentNodeSourceId`. */
  adjacentNodeSourceCanvasId?: string;
  /** Reports a persistent thread mutation to the owning preview surface. */
  onCommit?: () => void;
  /** One-shot initial scroll request from Preview Workspace. */
  openPositionRequest?: {
    position: 'last-user' | 'bottom';
    /** A turn to open on instead, by its history id. */
    turn?: string;
    nonce: number;
  };
  onOpenPositionHandled?: (nonce: number) => void;
  /** Preview tabs own the display title; retain the editor and status tools. */
  hideDuplicateTitle?: boolean;
  titleEditorHost?: HTMLElement | null;
  onConnectionChange?: (connection: AcpConnectionInfo | null) => void;
  renameRequestNonce?: number;
  onRenameRequestHandled?: (nonce: number) => void;
  onRenameKeyboardEnd?: () => void;
}

export const ChatPanel = ({
  ownerUnavailable = false,
  ownerStreamUnavailable = ownerUnavailable,
  isActive = true,
  activationId,
  isCollapsed,
  onToggle,
  session,
  previewTabId,
  adjacentNodeSourceId,
  adjacentNodeSourceCanvasId,
  onCommit,
  openPositionRequest,
  onOpenPositionHandled,
  hideDuplicateTitle = false,
  titleEditorHost,
  onConnectionChange,
  renameRequestNonce,
  onRenameRequestHandled,
  onRenameKeyboardEnd,
}: ChatPanelProps) => {
  const { t } = useTranslation();
  const canvasId = useCanvasStore((state) => state.canvasId);
  const spaceAssistantEnabled = useSpaceAssistantStore(
    (state) => state.enabled,
  );
  // The Space Assistant is chosen like an Agent, for a conversation that has not started.
  const [toSpace, setToSpace] = useState(false);
  const spaceSend = useRef({ busy: false, prompt: '', requestId: '' });

  // When the panel is replaying a question node's thread, the mode is a
  // property of that NODE (`data.agentMode`), not the thread's mutable
  // compose mode (the replay view hides the mode selector). We derive it
  // straight from the node, so the composer + every follow-up turn stay
  // structurally consistent with how the question itself runs: an
  // `@Agent` (operate) question keeps emitting operate turns, an `@Chat`
  // question stays in ask. External bindings have no ask/operate split
  // (their mode is ACP-managed), so they pin to ask. Falls back to ask
  // for legacy nodes that pre-date the `@` picker.
  const { threadId, ownerCanvasId } = session;
  const remote = session.canvasId !== ownerCanvasId;
  const lastAction = useChatStore((state) =>
    selectThreadLastAction(state, threadId),
  );
  const activeConversationView = session.conversationView;

  const viewingQuestionNodeId =
    activeConversationView?.conversationOwner.nodeId;
  const conversationOwnerSource = useConversationOwnerSource(
    activeConversationView,
  );
  const ownerScopeReady =
    !ownerUnavailable &&
    (!activeConversationView || conversationOwnerSource !== undefined);
  // "Composing" = the viewed question node has never been authored/run yet
  // (its status is still `idle`). Its binding remains mutable unless creation
  // explicitly fixed it; the mode follows this thread's inline pick rather
  // than the node's
  // not-yet-written `agentMode`. Derived from the node itself — the single
  // source of truth — rather than a stored `compose` flag. Replay (already-run
  // node) keeps deriving from the node.
  const isComposingQuestion =
    !!viewingQuestionNodeId &&
    getQuestionNodeStatus(conversationOwnerSource) === 'idle';
  const questionReplayMode = (() => {
    if (!viewingQuestionNodeId || !conversationOwnerSource) return undefined;
    const d = conversationOwnerSource;
    return d.agentBinding?.kind === 'external' ? 'ask' : (d.agentMode ?? 'ask');
  })();
  const [savingAgentDraft, setSavingAgentDraft] = useState(false);
  const [savingWorkingDirectory, setSavingWorkingDirectory] = useState(false);
  const activelyViewingOwner = useActivelyViewingQuestionNode(
    activeConversationView?.presentationAnchor.nodeId ?? '',
  );
  const observedToken = conversationOwnerSource?.invocationToken;
  const observedStatus = conversationOwnerSource?.status;
  const observedViewed = conversationOwnerSource?.viewed;
  // Bind-time avatar snapshot of the viewing question node, used as the
  // fallback icon in the agent chip when the bound external Profile no
  // longer exists — mirrors how the canvas node preserves its identity.
  const viewingQuestionAgentIcon = conversationOwnerSource?.agentIcon;

  // The viewing question node's authored label, used as the panel title
  // when replaying so the header reflects *which* question is open rather
  // than a generic "Question Replay". Empty while composing a brand-new
  // node (no content authored yet) — the title falls back accordingly.
  const canRenameQuestion = ownerScopeReady;
  const titleKey = conversationTitleKey(ownerCanvasId, threadId);
  const titleValue = useConversationTitleStore(
    useShallow((state) => getConversationTitle(ownerCanvasId, threadId, state)),
  );
  const cachedTitle = titleValue.title;
  const viewingQuestionLabel = remote
    ? (cachedTitle ?? undefined)
    : typeof conversationOwnerSource?.label === 'string'
      ? conversationOwnerSource.label.trim() || undefined
      : undefined;
  const isViewingUserNamedQuestion = remote
    ? titleValue.source === 'user'
    : conversationOwnerSource?.labelSource === 'user';
  const titleError = useConversationTitleStore(
    (state) => state.entries[titleKey]?.error,
  );
  const editableTitle = viewingQuestionNodeId
    ? viewingQuestionLabel
    : cachedTitle;
  const renameTitleLabel = t(
    viewingQuestionNodeId ? 'node.rename' : 'chat.renameTitle',
  );
  const [isEditingQuestionTitle, setIsEditingQuestionTitle] = useState(false);
  const [draftQuestionTitle, setDraftQuestionTitle] = useState(
    editableTitle ?? '',
  );
  const titleEditActive = useRef(false);
  const titleIdentity = `${titleKey}:${viewingQuestionNodeId ?? ''}`;
  const currentTitleIdentity = useRef(titleIdentity);
  currentTitleIdentity.current = titleIdentity;
  const [savingTitleIdentity, setSavingTitleIdentity] = useState<string | null>(
    null,
  );
  const isSavingTitle = savingTitleIdentity === titleIdentity;

  useEffect(() => {
    if (isEditingQuestionTitle) return;
    setDraftQuestionTitle(editableTitle ?? '');
  }, [isEditingQuestionTitle, editableTitle]);

  useEffect(() => {
    setIsEditingQuestionTitle(false);
    titleEditActive.current = false;
    currentTitleIdentity.current = titleIdentity;
    return () => {
      if (currentTitleIdentity.current === titleIdentity) {
        currentTitleIdentity.current = '';
      }
    };
  }, [titleIdentity]);

  const mode: AgentMode =
    activeConversationView && !isComposingQuestion
      ? (questionReplayMode ?? 'ask')
      : lastAction;

  // Agent stream hook — manages streaming and loading state
  const { isLoading, setIsLoading, startStream, retryStream, stopStream } =
    useAgentStream(session, previewTabId);
  const stopping = useChatStore((state) =>
    selectThreadIsStopping(state, threadId),
  );

  // Chat history hook — loads history and handles reconnection
  const historyWindow = useChatHistory(
    session,
    setIsLoading,
    previewTabId,
    ownerStreamUnavailable,
  );
  const loadOlderHistory = historyWindow?.loadOlderHistory;
  const isCurrentOwnerHistory = historyWindow?.isCurrentOwnerHistory;
  const [isLatestVisible, setIsLatestVisible] = useState(false);
  const hasReadIntent = usePreviewWorkspaceStore((state) => {
    const tab = state.workspace.tabs[previewTabId];
    return (
      !!tab &&
      state.readIntentByTab[previewTabId] === previewTargetKey(tab.target)
    );
  });
  useEffect(() => {
    if (
      !activeConversationView ||
      !activelyViewingOwner ||
      !isActive ||
      !hasReadIntent ||
      !isCurrentOwnerHistory ||
      !ownerScopeReady ||
      !isLatestVisible
    )
      return;
    const acknowledge = () => {
      if (document.visibilityState !== 'visible' || !document.hasFocus())
        return;
      void acknowledgeConversationResult(activeConversationView, {
        invocationToken: observedToken,
        status: observedStatus,
        viewed: observedViewed,
      }).catch((error) =>
        console.error('Failed to acknowledge Agent result', error),
      );
    };
    const frame = requestAnimationFrame(acknowledge);
    window.addEventListener('focus', acknowledge);
    document.addEventListener('visibilitychange', acknowledge);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('focus', acknowledge);
      document.removeEventListener('visibilitychange', acknowledge);
    };
  }, [
    activeConversationView,
    activelyViewingOwner,
    isActive,
    hasReadIntent,
    isCurrentOwnerHistory,
    ownerScopeReady,
    observedToken,
    observedStatus,
    observedViewed,
    isLatestVisible,
  ]);

  // Persistent chat state. Messages are per-thread (see chatStore.ts);
  // every read names this session's thread, so a stream running in another
  // thread (e.g. a question node) does not paint into this list.
  const messages = useChatStore((state) =>
    selectThreadMessages(state, threadId),
  );
  const historyPages = useChatStore(
    (state) => state.threadsById[threadId]?.historyPages,
  );
  const pendingPermission = useMemo(
    () => findPendingPermissionRequest(messages),
    [messages],
  );
  const isHistoryLoaded = useChatStore((state) =>
    selectThreadHistoryLoaded(state, threadId),
  );
  const historyError = useChatStore(
    (state) => state.threadsById[threadId]?.historyError,
  );
  const historyPage = useChatStore(
    useShallow((state) => selectThreadHistoryPageState(state, threadId)),
  );
  const addNode = useCanvasStore((state) => state.addNode);
  const llmConfig = useLLMStore((state) => state.config);
  const llmLoading = useLLMStore((state) => state.loading);
  const llmInit = useLLMStore((state) => state.init);

  // Thread → agent binding. The binding is locked for the lifetime of
  // a thread; the only way to change it is to open a new workspace Chat.
  const cachedAgentBinding = useChatStore((state) =>
    selectThreadBinding(state, threadId),
  );
  // Established Question conversations keep binding identity on their owner
  // node, while the thread cache deliberately stops persisting that mirror.
  // Resolve the owner synchronously so refresh never renders or dispatches a
  // follow-up through the built-in fallback before the cache is rehydrated.
  const preparationAddress = preparationKey(session);
  useConversationPreparationStore(
    useShallow((state) => [
      state.directories[preparationAddress],
      state.executions[preparationAddress],
      state.pending[preparationAddress],
      state.queuedControls[preparationAddress],
      state.locked[preparationAddress],
    ]),
  );
  const preparation = resolveConversationPreparation(session);
  const agentBinding = preparation.binding;
  const setAgentBinding = useChatStore((state) => state.setAgentBinding);
  const makeThreadMetadataEphemeral = useChatStore(
    (state) => state.makeThreadMetadataEphemeral,
  );
  const { profiles: acpProfiles, refresh: refreshAcpProfiles } =
    useAcpProfiles();
  const connectedDevices = useAcpProfilesStore(
    (state) => state.connectedDevices,
  );

  useEffect(() => {
    if (bindingsEqual(cachedAgentBinding, agentBinding)) {
      return;
    }
    if (activeConversationView) makeThreadMetadataEphemeral(threadId);
    setAgentBinding(threadId, agentBinding);
  }, [
    agentBinding,
    cachedAgentBinding,
    makeThreadMetadataEphemeral,
    setAgentBinding,
    threadId,
    activeConversationView,
  ]);

  // Load the persisted change-review records when a thread opens so the
  // change card survives reload / a canvas that was previously closed.
  // Applies to both ACP threads and the built-in chat agent (C2), which
  // now also broadcasts its changes to the per-thread card.
  const loadThreadChanges = useAcpThreadChangesStore((s) => s.load);
  useEffect(() => {
    if (!ownerScopeReady || !ownerCanvasId || !threadId) return;
    void loadThreadChanges(ownerCanvasId, threadId);
  }, [ownerScopeReady, ownerCanvasId, threadId, loadThreadChanges]);

  // Whether the per-thread change card is currently showing, so the
  // chat input can merge with it into one connected box.
  const hasThreadChanges = useAcpThreadChangesStore((s) =>
    threadId ? (s.byThread[threadId]?.length ?? 0) > 0 : false,
  );

  // Gate the ACP per-thread hooks on the binding being external. We
  // intentionally do NOT also gate on the profile still existing in
  // the profile list: post-snapshot-refactor each thread carries its
  // own binding recipe (see server's session-store `bindingRecipe`),
  // so a deleted-profile thread still has a usable transport. If the
  // server can't resolve a recipe (orphan v2 record with no profile)
  // the first explicit interaction surfaces a clear error.
  const acpExternalReachable = agentBinding.kind === 'external';

  // Slash commands have two independent sources depending on the
  // thread binding:
  //
  //   • external → the bound ACP agent's `available_commands_update`
  //     push (via `useAcpSlashCommands`).
  //   • internal + operate mode → the workspace's user-authored skill
  //     catalogue (via `useInternalSlashCommands`), filtered to
  //     `user` / `merged` skills only. System skills stay in the
  //     agent's catalogue but are not user-invokable here — see
  //     `apps/server/src/modules/agent/skills.route.ts` for the
  //     server-side rationale.
  //
  // **Why operate-only for internal?** Ask mode is a Q&A surface
  // where skill invocation is semantically out of place — the user
  // is asking a question, not commissioning an action. Restricting
  // `/` to operate mode keeps the menu out of the ask experience
  // entirely (no popover, no parser pass on submit) so a leading
  // `/foo` in a question prompt is never silently reinterpreted.
  //
  // Each hook is also gated on its binding being active so we never
  // fire a doomed request (ACP unreachable, internal binding
  // switching to external mid-render, etc.). The selected
  // `{commands, refreshSlashCommands}` pair is the one ChatInput
  // consumes — the typeahead component itself is binding-agnostic.
  const acpSlash = useAcpSlashCommands({
    threadId,
    binding: agentBinding,
    canvasId: ownerCanvasId,
    enabled: ownerScopeReady && acpExternalReachable,
  });
  const internalSlash = useInternalSlashCommands({
    binding: agentBinding,
    scope: mode,
    enabled: agentBinding.kind === 'internal' && mode === 'operate',
  });
  const slashCommands = acpExternalReachable
    ? acpSlash.commands
    : internalSlash.commands;
  const slashLoading = acpExternalReachable
    ? acpSlash.loading
    : internalSlash.loading;
  const refreshSlashCommands = acpExternalReachable
    ? acpSlash.refreshIfStale
    : internalSlash.refreshIfStale;

  // Stable Set of currently-known slash ids — used by the submit
  // parser to decide which leading `/<id>` tokens count as skill
  // invocations vs. literal message text. Recomputed only when the
  // active source's commands list changes.
  const knownSlashIds = useMemo(
    () => new Set(slashCommands.map((c) => c.name)),
    [slashCommands],
  );

  // ACP session-meta (mode / model / config options / info / usage).
  // Drives the dropdown trio in ChatInput's toolbar. Empty when the
  // binding is internal — selectors then render nothing.
  // `loading` is plumbed into `AcpSessionSelectors` so the toolbar
  // can show a placeholder pill while the initial fetch is in-flight
  // instead of looking inert.
  const {
    meta: acpSessionMeta,
    source: acpSessionMetaSource,
    loading: acpSessionMetaLoading,
    error: acpSessionMetaError,
    refresh: refreshAcpSessionMeta,
    applyOptimistic: applyAcpSessionMetaOptimistic,
  } = useAcpSessionMeta({
    threadId,
    binding: agentBinding,
    canvasId: ownerCanvasId,
    enabled: ownerScopeReady && acpExternalReachable,
  });

  // Keep a ref to the latest snapshot so the optimistic handlers can
  // read prior values for revert without re-creating themselves (and
  // their downstream consumers) on every meta tick.
  const acpSessionMetaRef = useRef(acpSessionMeta);
  const acpControlAddressRef = useRef(preparationAddress);
  useEffect(() => {
    acpSessionMetaRef.current = acpSessionMeta;
    acpControlAddressRef.current = preparationAddress;
  }, [acpSessionMeta, preparationAddress]);

  // Built-in agent per-thread selectors (model + reasoning effort). Data
  // source is Huabu's own model capability, not an ACP agent's
  // configOptions; only active for internal bindings.
  const builtinThreadSettings = useBuiltinThreadSettings({
    threadId,
    canvasId: ownerCanvasId,
    provider: llmConfig?.provider,
    defaultModelId: llmConfig?.model,
    enabled:
      agentBinding.kind !== 'external' &&
      (!activeConversationView || conversationOwnerSource !== undefined),
    threadHasMessages: activeConversationView
      ? conversationOwnerSource?.bindingState === 'bound'
      : messages.length > 0,
    ...(conversationOwnerSource?.agentLaunchOverrides
      ? {
          initialLaunchOverrides: conversationOwnerSource.agentLaunchOverrides,
        }
      : {}),
  });

  const handleBuiltinSelection = async (select: () => Promise<void>) => {
    try {
      if (!ownerScopeReady) throw new Error(t('chat.settingsUnavailable'));
      await select();
      onCommit?.();
    } catch (error) {
      toast(
        error instanceof Error
          ? t('chat.failedUpdateOptionWithMessage', { message: error.message })
          : t('chat.failedUpdateOption'),
        { tone: 'danger' },
      );
    }
  };

  // Legacy status names describe cache reads, not live transport health.
  // A failed refresh with a usable snapshot keeps the optimistic green state.
  const acpConnectionStatus: AcpConnectionStatus | null =
    agentBinding.kind !== 'external'
      ? null
      : acpSessionMetaLoading
        ? 'connecting'
        : acpSessionMetaError && acpSessionMeta.updatedAt === 0
          ? 'failed'
          : 'connected';
  const agentAlias = agentBinding.kind === 'external' ? agentBinding.alias : '';
  const connectionError = acpSessionMetaError?.message ?? null;
  useEffect(() => {
    onConnectionChange?.(
      isActive && acpConnectionStatus
        ? {
            status: acpConnectionStatus,
            alias: agentAlias,
            errorMessage: connectionError,
          }
        : null,
    );
    return () => onConnectionChange?.(null);
  }, [
    onConnectionChange,
    isActive,
    acpConnectionStatus,
    agentAlias,
    connectionError,
  ]);
  const connectionInTab = hideDuplicateTitle && !!onConnectionChange;

  // Apply optimism when the queued RPC starts, and revert before refreshing
  // on failure so an older operation cannot overwrite a later selection.
  //
  // Spawn context threaded into every set-RPC: the selector dropdowns
  // are seeded from the no-spawn cached-meta snapshot, so the user can
  // switch a value before the session has ever been opened. Passing
  // `{ binding, canvasId }` lets the server realize the complete workload
  // and open its session
  // on-demand instead of rejecting the switch with `session_not_found`.
  const runAcpControl = useCallback(
    (control: Parameters<typeof runConversationControl>[1]) =>
      runConversationControl(
        session,
        (target) => {
          // A control on a draft realizes its session, which must start on
          // what the other selectors are showing.
          const initialPreferences = readDisplayedInitialPreferences(
            target.canvasId,
            session.threadId,
            target.binding.profileId,
          );
          return control(
            initialPreferences ? { ...target, initialPreferences } : target,
          );
        },
        async () => {
          if (acpControlAddressRef.current === preparationAddress) {
            await refreshAcpSessionMeta();
          }
        },
      ),
    [session, refreshAcpSessionMeta, preparationAddress],
  );
  const runAcpSelectionControl = useCallback(
    (
      id: string,
      value: string | boolean,
      control: Parameters<typeof runConversationControl>[1],
    ) =>
      runAcpControl(async (target) => {
        const isCurrent = () =>
          acpControlAddressRef.current === preparationAddress;
        const previous = acpSessionMetaRef.current.selections[id] ?? null;
        if (isCurrent()) {
          applyAcpSessionMetaOptimistic({ selection: { id, value } });
        }
        try {
          await control(target);
        } catch (error) {
          if (isCurrent()) {
            applyAcpSessionMetaOptimistic({
              selection: { id, value: previous },
            });
          }
          throw error;
        }
      }),
    [runAcpControl, applyAcpSessionMetaOptimistic, preparationAddress],
  );

  // Set-RPC handlers.
  //
  // Each one records the choice in the snapshot's `selections` map before
  // the round-trip so the pill updates immediately, and drops it again on
  // failure so the pill falls back to whatever the agent reports. That map
  // is also what the server persists as this thread's intent, so the
  // optimistic write mirrors the durable one instead of inventing a
  // second, UI-only notion of "current".
  const handleAcpSelectMode = useCallback(
    async (modeId: string) => {
      if (!threadId) return;
      try {
        await runAcpSelectionControl(MODE_SELECTION_ID, modeId, (target) =>
          setAcpSessionMode(threadId, { ...target, modeId }),
        );
        onCommit?.();
      } catch (err) {
        toast(
          err instanceof Error
            ? t('chat.failedSwitchModeWithMessage', { message: err.message })
            : t('chat.failedSwitchMode'),
          { tone: 'danger' },
        );
      }
    },
    [threadId, runAcpSelectionControl, onCommit, t],
  );

  const handleAcpSelectModel = useCallback(
    async (modelId: string) => {
      if (!threadId) return;
      try {
        await runAcpSelectionControl(MODEL_SELECTION_ID, modelId, (target) =>
          setAcpSessionModel(threadId, { ...target, modelId }),
        );
        onCommit?.();
      } catch (err) {
        toast(
          err instanceof Error
            ? t('chat.failedSwitchModelWithMessage', { message: err.message })
            : t('chat.failedSwitchModel'),
          { tone: 'danger' },
        );
      }
    },
    [threadId, runAcpSelectionControl, onCommit, t],
  );

  const handleAcpSelectConfigOption = useCallback(
    async (optionId: string, value: string | boolean) => {
      if (!threadId) return;
      try {
        await runAcpSelectionControl(optionId, value, (target) =>
          setAcpSessionConfigOption(threadId, {
            ...target,
            configOptionId: optionId,
            value,
          }),
        );
        onCommit?.();
      } catch (err) {
        toast(
          err instanceof Error
            ? t('chat.failedUpdateOptionWithMessage', { message: err.message })
            : t('chat.failedUpdateOption'),
          { tone: 'danger' },
        );
      }
    },
    [threadId, runAcpSelectionControl, onCommit, t],
  );

  useEffect(() => {
    if (agentBinding.kind === 'internal' && !llmConfig && !llmLoading) {
      void llmInit();
    }
  }, [agentBinding.kind, llmConfig, llmLoading, llmInit]);

  const panelTitle = useMemo(() => {
    if (activeConversationView) {
      if (isComposingQuestion && !isViewingUserNamedQuestion) {
        return t('chat.newQuestion');
      }
      return viewingQuestionLabel ?? t('chat.question');
    }
    return cachedTitle || t('chat.newConversation');
  }, [
    cachedTitle,
    t,
    activeConversationView,
    isComposingQuestion,
    isViewingUserNamedQuestion,
    viewingQuestionLabel,
  ]);

  const commitQuestionTitle = useCallback(() => {
    // Enter unmounts the field and may also deliver blur before React commits.
    if (!titleEditActive.current) return;
    titleEditActive.current = false;
    const next = draftQuestionTitle.trim();
    setIsEditingQuestionTitle(false);
    if (!next || next === (editableTitle ?? '').trim()) {
      setDraftQuestionTitle(editableTitle ?? '');
      return;
    }
    if (next.length > 120) return;
    setSavingTitleIdentity(titleIdentity);
    const save =
      viewingQuestionNodeId && !remote
        ? tryRenameSpaceNode(ownerCanvasId, viewingQuestionNodeId, next)
        : renameConversationTitle(
            ownerCanvasId,
            threadId,
            next,
            isHistoryLoaded &&
              !isLoading &&
              !messages.some((message) => message.role === 'user'),
          ).then(() => true);
    void save
      .then((accepted) => {
        if (currentTitleIdentity.current !== titleIdentity) return;
        if (accepted) onCommit?.();
        else setDraftQuestionTitle(editableTitle ?? '');
      })
      .catch((error: unknown) => {
        if (currentTitleIdentity.current !== titleIdentity) return;
        setDraftQuestionTitle(editableTitle ?? '');
        toast(
          error instanceof Error ? error.message : t('chat.titleSaveFailed'),
          { tone: 'danger' },
        );
      })
      .finally(() => {
        setSavingTitleIdentity((current) =>
          current === titleIdentity ? null : current,
        );
      });
  }, [
    draftQuestionTitle,
    editableTitle,
    titleIdentity,
    ownerCanvasId,
    threadId,
    isHistoryLoaded,
    isLoading,
    messages,
    t,
    onCommit,
    viewingQuestionNodeId,
    remote,
  ]);

  const handledRenameNonce = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (
      renameRequestNonce === undefined ||
      handledRenameNonce.current === renameRequestNonce ||
      !isActive ||
      !canRenameQuestion ||
      isSavingTitle ||
      !isHistoryLoaded
    )
      return;
    handledRenameNonce.current = renameRequestNonce;
    setDraftQuestionTitle(editableTitle ?? '');
    titleEditActive.current = true;
    setIsEditingQuestionTitle(true);
    onRenameRequestHandled?.(renameRequestNonce);
  }, [
    renameRequestNonce,
    isActive,
    canRenameQuestion,
    isSavingTitle,
    isHistoryLoaded,
    editableTitle,
    onRenameRequestHandled,
  ]);

  // Never block Send on a transient state. While history is loading the turn
  // waits in the queue, since hydration replaces the transcript. For Agent
  // warm-up or a save in flight it is shown as sent and dispatched once ready:
  // nothing is ahead of it, so a queue would only raise the question why.
  const awaitingReadiness =
    builtinThreadSettings.saving ||
    preparation.pending ||
    savingAgentDraft ||
    savingWorkingDirectory;
  const notReady = !isHistoryLoaded
    ? 'queue'
    : awaitingReadiness
      ? 'wait'
      : undefined;
  const holdQueue = notReady !== undefined;
  const sendingWhenReady = useChatStore((state) => {
    const thread = state.threadsById[threadId];
    const last = thread?.messages.at(-1);
    return !!thread?.isPreparing && last?.role === 'user';
  });
  // A send whose delivery is still being confirmed reads as one in flight.
  const confirmingDelivery = useChatStore((state) => {
    const last = state.threadsById[threadId]?.messages.at(-1);
    return last?.role === 'user' && last.delivery === 'confirming';
  });
  useEffect(
    () =>
      holdQueue ? holdAgentTurnQueue({ threadId, ownerCanvasId }) : undefined,
    [holdQueue, threadId, ownerCanvasId],
  );
  // Another conversation, or one that has begun, is no longer a draft for the Space Assistant.
  useEffect(() => setToSpace(false), [threadId]);
  useEffect(() => {
    void useSpaceAssistantStore.getState().load();
  }, []);
  const handleSubmit = useCallback(
    async (
      e: React.FormEvent,
      agentMode: AgentMode,
      draft: string,
      steer?: boolean,
    ) => {
      e.preventDefault();
      if (!ownerScopeReady) return;
      if (toSpace && spaceAssistantEnabled) {
        // One send at a time, and a draft that is sent again keeps its request
        // id: an answer that was lost does not make a second dispatch.
        if (spaceSend.current.busy) return;
        const prompt = draft.trim();
        const requestId =
          spaceSend.current.prompt === prompt && spaceSend.current.requestId
            ? spaceSend.current.requestId
            : createId('request');
        spaceSend.current = { busy: true, prompt, requestId };
        onCommit?.();
        try {
          const accepted = await sendDraftToSpaceAssistant(
            session,
            prompt,
            requestId,
          );
          if (accepted)
            spaceSend.current = { busy: false, prompt: '', requestId: '' };
        } finally {
          spaceSend.current.busy = false;
        }
        return;
      }
      const options: AgentSubmitOptions = {
        notReady,
        settingsPending: builtinThreadSettings.saving,
        ...(steer ? { steer: true } : {}),
      };
      // Strip leading `/<id>` tokens that match a known slash command
      // and forward them as `invokedSkills`. Skill invocation is gated
      // to **internal + operate mode** only:
      //
      //  - External (ACP) bindings: skip parsing entirely. ACP agents
      //    handle their own slash dispatch inside the prompt body, so
      //    re-splitting here would double-strip the leading token.
      //  - Internal + ask mode: skip parsing too. Ask is a Q&A surface
      //    where a leading `/foo` is just literal text (e.g. a path or
      //    a typo); the menu is suppressed upstream and submit must
      //    mirror that or the two halves of the UX would disagree.
      //  - Internal + operate mode: parse, dedup, forward.
      //
      // Unknown `/foo` tokens in operate mode pass through as literal
      // message text — matches the typeahead UX (no menu hit → no
      // recognition).
      const raw = draft;
      const isSkillInvocationAllowed =
        agentBinding.kind === 'internal' && agentMode === 'operate';
      if (!isSkillInvocationAllowed) {
        const prompt = raw.trim();
        onCommit?.();
        await startStream(prompt, agentMode, undefined, options);
        return;
      }
      const { invokedSkills, message } = parseSlashInvocations(
        raw,
        knownSlashIds,
      );
      const prompt = message.trim();
      onCommit?.();
      await startStream(
        prompt,
        agentMode,
        invokedSkills.length > 0 ? invokedSkills : undefined,
        options,
      );
    },
    [
      agentBinding.kind,
      knownSlashIds,
      onCommit,
      startStream,
      ownerScopeReady,
      notReady,
      builtinThreadSettings.saving,
      toSpace,
      spaceAssistantEnabled,
      session,
    ],
  );

  const handleRetry = useCallback(
    (message: Extract<ChatMessage, { role: 'user' }>) => {
      if (!ownerScopeReady || builtinThreadSettings.saving) return;
      void retryStream(message, mode);
    },
    [mode, retryStream, ownerScopeReady, builtinThreadSettings.saving],
  );

  // Both presentations share preparation admission and frozen execution identity.
  const preparationEditable =
    ownerScopeReady &&
    preparation.editable &&
    isHistoryLoaded &&
    !savingAgentDraft &&
    !savingWorkingDirectory;
  const agentSelectorEditable = preparationEditable;
  const selectedExternalProfile =
    agentBinding.kind === 'external'
      ? acpProfiles.find((profile) => profile.id === agentBinding.profileId)
      : undefined;
  const directoryAgentletId = preparation.realized
    ? preparation.agentletId
    : selectedExternalProfile?.agentletId;
  const selectedExternalDevice = directoryAgentletId
    ? resolveConnectedDevice(directoryAgentletId, connectedDevices)
    : undefined;
  const workingDirectoryOverride = preparation.workingDirectoryOverride;
  const showWorkingDirectoryOverride =
    agentBinding.kind === 'external' &&
    (!!selectedExternalProfile || !!preparation.workingDirPath);
  const handleSaveWorkingDirectory = useCallback(
    async (workingDirPath: string | null) => {
      setSavingWorkingDirectory(true);
      try {
        await saveConversationWorkingDirectory(session, workingDirPath);
        onCommit?.();
      } finally {
        setSavingWorkingDirectory(false);
      }
    },
    [session, onCommit],
  );
  const handleSelectAgent = useCallback(
    async (choice: AgentChoice) => {
      // Agent binding is immutable once a turn starts (1 thread = 1 binding).
      // The selector is already read-only then; keep this guard as defense in
      // depth in case a stale menu event arrives during the transition.
      if (
        !resolveConversationPreparation(session).editable ||
        savingAgentDraft ||
        savingWorkingDirectory
      )
        return;
      setToSpace(false);
      setSavingAgentDraft(true);
      try {
        await saveConversationAgent(session, {
          binding: choice.binding,
          mode: choice.mode,
          icon: snapshotAgentIcon(
            choice.binding,
            useAcpProfilesStore.getState().profiles,
          ),
        });
        onCommit?.();
      } catch (error) {
        toast(
          error instanceof Error
            ? error.message
            : 'Failed to save Agent selection',
          { tone: 'danger' },
        );
      } finally {
        setSavingAgentDraft(false);
      }
    },
    [savingAgentDraft, onCommit, session, savingWorkingDirectory],
  );

  const canSave =
    !activeConversationView &&
    preparation.ready &&
    !isLoading &&
    messages.some((m) => m.role === 'user' && m.content.trim().length > 0);
  const handleSaveChat = useCallback(() => {
    if (isLoading || preparation.pending || !preparation.ready) return;
    const firstUser = messages.find(
      (m): m is Extract<typeof m, { role: 'user' }> => m.role === 'user',
    );
    if (!firstUser) return;
    const content = firstUser.content.trim();
    if (!content) return;

    const questionNodeId = createId('node') as CanvasNodeId;
    const saved = saveChatAsQuestion(
      {
        id: questionNodeId,
        nodeType: 'question',
        data: {
          type: 'question',
          content,
          threadId,
          agentBinding,
          agentIcon: snapshotAgentIcon(
            agentBinding,
            useAcpProfilesStore.getState().profiles,
          ),
          agentMode: mode,
          ...(workingDirectoryOverride
            ? {
                agentLaunchOverrides: {
                  ...conversationOwnerSource?.agentLaunchOverrides,
                  workingDirPath: workingDirectoryOverride,
                },
              }
            : conversationOwnerSource?.agentLaunchOverrides
              ? {
                  agentLaunchOverrides:
                    conversationOwnerSource.agentLaunchOverrides,
                }
              : {}),
        },
      },
      {
        canvasId,
        previewTabId,
        conversationTitle: getConversationTitle(ownerCanvasId, threadId),
        addNode,
        nodeExists: (nodeId) =>
          useCanvasStore.getState().nodes.some((node) => node.id === nodeId),
        replaceTabTarget: (tabId, target) =>
          usePreviewWorkspaceStore.getState().replaceTabTarget(tabId, target),
      },
    );
    if (saved) clearPendingConversationTitle(ownerCanvasId, threadId);
  }, [
    isLoading,
    messages,
    threadId,
    agentBinding,
    mode,
    canvasId,
    addNode,
    previewTabId,
    ownerCanvasId,
    workingDirectoryOverride,
    preparation.pending,
    preparation.ready,
  ]);

  const titleControl = (
    <InlineEditableTitle
      editorContainer={
        hideDuplicateTitle ? (titleEditorHost ?? null) : undefined
      }
      width={hideDuplicateTitle ? 'fill' : 'content'}
      className={hideDuplicateTitle ? 'h-6 py-0 text-sm not-italic' : undefined}
      key={titleIdentity}
      title={panelTitle}
      ariaLabel={renameTitleLabel}
      placeholder={t('node.untitled')}
      editor={
        canRenameQuestion
          ? {
              active: isEditingQuestionTitle,
              draft: draftQuestionTitle,
              maxLength: 120,
              disabled: isSavingTitle || !isHistoryLoaded,
              onChange: setDraftQuestionTitle,
              onCommit: commitQuestionTitle,
              onKeyboardEditEnd: onRenameKeyboardEnd,
              onStart: () => {
                titleEditActive.current = true;
                setIsEditingQuestionTitle(true);
              },
              onCancel: () => {
                titleEditActive.current = false;
                setDraftQuestionTitle(editableTitle ?? '');
                setIsEditingQuestionTitle(false);
              },
            }
          : undefined
      }
    />
  );

  const hidePanelHeader =
    hideDuplicateTitle &&
    (!acpConnectionStatus || connectionInTab) &&
    !!activeConversationView &&
    !onToggle;

  return (
    <ChatSessionProvider value={session}>
      {hideDuplicateTitle && isEditingQuestionTitle && titleControl}
      <SidebarPanel
        title={panelTitle}
        hideHeader={hidePanelHeader}
        tabs={
          <span className="flex max-w-full min-w-0 flex-1 items-center gap-1">
            {!hideDuplicateTitle && titleControl}
            {!connectionInTab &&
              acpConnectionStatus &&
              agentBinding.kind === 'external' && (
                <AcpConnectionBadge
                  status={acpConnectionStatus}
                  alias={agentBinding.alias}
                  errorMessage={acpSessionMetaError?.message ?? null}
                />
              )}
          </span>
        }
        isCollapsed={isCollapsed}
        onToggle={onToggle}
        iconCollapsed={<PanelRightOpen size={16} />}
        iconExpanded={<ListIndentIncrease size={16} />}
        compactHeader
        tools={
          activeConversationView ? null : (
            <PreviewHeaderButton
              onClick={handleSaveChat}
              disabled={
                !isHistoryLoaded ||
                isLoading ||
                preparation.pending ||
                isSavingTitle ||
                !canSave
              }
              title={t('chat.saveAsQuestion')}
            >
              <Bookmark />
            </PreviewHeaderButton>
          )
        }
      >
        <div
          className={`flex h-full min-w-0 flex-col gap-2 overflow-visible ${remote ? 'pt-0' : hidePanelHeader ? 'pt-3' : 'pt-1'}`}
        >
          {acpConnectionStatus === 'failed' && (
            <PanelAlert
              message={t('chat.agentSessionLoadFailed', { agent: agentAlias })}
              detail={connectionError}
              onRetry={() => void refreshAcpSessionMeta()}
            />
          )}
          {!activeConversationView && titleError && (
            <PanelAlert
              message={t('chat.titleSaveFailed')}
              detail={titleError}
              onRetry={() => {
                void retryConversationTitle(ownerCanvasId, threadId);
              }}
            />
          )}
          <MessageList
            onLatestVisibleChange={setIsLatestVisible}
            messages={messages}
            historyPages={historyPages}
            onLoadHistoryPage={historyWindow?.loadHistoryPage}
            onVisibleMessagesChange={historyWindow?.updateHistoryViewport}
            historyPageError={
              historyError && !ownerUnavailable
                ? t('chat.historyLoadFailed')
                : historyWindow?.historyPageError
            }
            onRetryHistory={historyWindow?.retryHistory}
            activationId={activationId}
            threadId={threadId}
            isLoading={isLoading || sendingWhenReady || confirmingDelivery}
            stopping={stopping}
            isHistoryLoading={
              !ownerUnavailable && !isHistoryLoaded && !historyError
            }
            isHistoryReady={isHistoryLoaded}
            hasOlderHistory={historyPage.hasOlderHistory}
            isLoadingOlderHistory={historyPage.isLoadingOlderHistory}
            olderHistoryError={historyPage.olderHistoryError ?? undefined}
            onLoadOlderHistory={loadOlderHistory}
            viewKey={messageListViewKey(ownerCanvasId, threadId)}
            isActive={isActive && !isCollapsed}
            openPosition={
              pendingPermission
                ? 'bottom'
                : (openPositionRequest?.position ?? 'bottom')
            }
            openTurn={pendingPermission ? undefined : openPositionRequest?.turn}
            openPositionRequestNonce={openPositionRequest?.nonce}
            onOpenPositionHandled={onOpenPositionHandled}
            onRetry={handleRetry}
          />

          <div className="min-w-0 px-3 pb-2">
            {pendingPermission ? (
              <div className="mb-2" inert={ownerUnavailable}>
                <PermissionTray
                  threadId={threadId}
                  canvasId={ownerCanvasId}
                  messageId={pendingPermission.messageId}
                  part={pendingPermission.part}
                />
              </div>
            ) : null}
            <ThreadChatInput
              onSubmit={handleSubmit}
              onCommit={onCommit}
              onStop={stopStream}
              adjacentNodeSourceId={adjacentNodeSourceId}
              adjacentNodeSourceCanvasId={adjacentNodeSourceCanvasId}
              isStreaming={isLoading}
              mode={mode}
              connectedTop={!remote && hasThreadChanges}
              slashCommands={slashCommands}
              slashLoading={slashLoading}
              onSlashMenuIntent={refreshSlashCommands}
              agentSelectorSlot={
                <div
                  className="flex min-w-0 items-center"
                  inert={ownerUnavailable}
                >
                  <AgentSelector
                    currentBinding={agentBinding}
                    currentMode={mode}
                    profiles={acpProfiles}
                    editable={agentSelectorEditable}
                    onSelect={handleSelectAgent}
                    onRefreshProfiles={refreshAcpProfiles}
                    disabled={!isHistoryLoaded}
                    fallbackIcon={viewingQuestionAgentIcon}
                    spaceAssistant={
                      spaceAssistantEnabled && agentSelectorEditable && !remote
                        ? {
                            selected: toSpace,
                            onSelect: () => setToSpace(true),
                          }
                        : undefined
                    }
                  />
                  {showWorkingDirectoryOverride && !toSpace ? (
                    <WorkingDirectoryOverride
                      agentletId={selectedExternalDevice?.agentletId}
                      deviceName={selectedExternalDevice?.displayName}
                      profileWorkingDirPath={
                        selectedExternalProfile?.workingDirPath ?? ''
                      }
                      workingDirPath={preparation.workingDirectoryOverride}
                      effectiveWorkingDirPath={
                        preparation.realized
                          ? (preparation.workingDirPath ?? null)
                          : undefined
                      }
                      directorySource={preparation.workingDirectorySource}
                      editable={
                        preparationEditable && !!selectedExternalProfile
                      }
                      saving={savingWorkingDirectory}
                      onSave={handleSaveWorkingDirectory}
                    />
                  ) : null}
                </div>
              }
              acpSelectorsSlot={
                <div className="contents" inert={ownerUnavailable}>
                  {agentBinding.kind === 'external' && !toSpace ? (
                    <AcpSessionSelectors
                      meta={acpSessionMeta}
                      source={acpSessionMetaSource}
                      loading={acpSessionMetaLoading}
                      // With no cached options the panel alert already
                      // reports this failure and offers the same retry.
                      error={
                        acpConnectionStatus === 'failed'
                          ? null
                          : acpSessionMetaError
                      }
                      onRetry={refreshAcpSessionMeta}
                      onSelectMode={handleAcpSelectMode}
                      onSelectModel={handleAcpSelectModel}
                      onSelectConfigOption={handleAcpSelectConfigOption}
                    />
                  ) : (
                    <BuiltinSessionSelectors
                      models={builtinThreadSettings.models}
                      currentModelId={builtinThreadSettings.effectiveModelId}
                      currentReasoningEffort={
                        builtinThreadSettings.settings.reasoningEffort
                      }
                      loading={builtinThreadSettings.loading}
                      disabled={builtinThreadSettings.saving}
                      onSelectModel={(modelId) =>
                        handleBuiltinSelection(() =>
                          builtinThreadSettings.selectModel(modelId),
                        )
                      }
                      onSelectReasoningEffort={(effort) =>
                        handleBuiltinSelection(() =>
                          builtinThreadSettings.selectReasoningEffort(effort),
                        )
                      }
                    />
                  )}
                </div>
              }
              sessionUsage={
                agentBinding.kind === 'external'
                  ? {
                      usage:
                        acpSessionMetaSource === 'thread'
                          ? acpSessionMeta.usage
                          : null,
                      tokenUsage:
                        acpSessionMetaSource === 'thread'
                          ? acpSessionMeta.tokenUsage
                          : null,
                      loading: acpSessionMetaLoading,
                      unavailable:
                        !!acpSessionMetaError ||
                        !acpExternalReachable ||
                        !ownerScopeReady,
                    }
                  : undefined
              }
              // Profile deletion no longer blocks Send: the thread carries
              // its own binding recipe and continues running off the
              // snapshot. Transport-health gating is now expressed via the
              // connection badge above; we keep the input enabled so the
              // user can retry / trigger a re-ensure on the next send.
              submitDisabled={!ownerScopeReady}
              deferSubmission={notReady === 'queue'}
            >
              {!remote && ownerCanvasId && threadId ? (
                <ChangeReviewCard
                  canvasId={ownerCanvasId}
                  threadId={threadId}
                />
              ) : null}
            </ThreadChatInput>
          </div>
        </div>
      </SidebarPanel>
    </ChatSessionProvider>
  );
};
