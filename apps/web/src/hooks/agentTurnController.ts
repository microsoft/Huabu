// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { isCanvasIntent } from '@huabu/shared';
import {
  createId,
  variantForInternalTool,
  type AssistantToolPart,
  type AssistantToolVariant,
  type ImageGenerationData,
  type SnapshotNodesData,
  type ToolResponse,
  type WebSearchToolResponse,
} from '@huabu/shared';
import {
  inkResourceAttachments,
  inkSelectionNodeIds,
} from '@huabu/shared/canvas-engine';

import { AgentTurnFailedError, ApiError } from '@/api/_client';
import { steerAcpThread } from '@/api/acp';
import { agentApi } from '@/api/agent';
import { agentInboxApi } from '@/api/agentInbox';
import { toast } from '@/components/Common/Toast';
import { i18n } from '@/i18n';
import { useAcpThreadChangesStore } from '@/store/acpThreadChangesStore';
import useCanvasStore, { type AgentSourceSelection } from '@/store/canvasStore';
import {
  selectThreadBinding,
  selectThreadIsLoading,
  selectThreadTurnPhase,
  selectThreadMessages,
  selectThreadQueuePaused,
  selectThreadQueuedTurns,
  selectThreadSettings,
  useChatStore,
} from '@/store/chatStore';
import {
  awaitConversationDraft,
  conversationRequestScope,
  ConversationIntegrityError,
  resolveConversationAgentBinding,
  resolveConversationOwnerSource,
  shouldComposeConversationOwner,
  validateConversationView,
} from '@/store/conversationOwner';
import {
  beginConversationRealization,
  conversationControlTarget,
  resolveConversationPreparation,
} from '@/store/conversationPreparation';
import {
  invalidateConversationTitle,
  refreshConversationTitleAfterStream,
} from '@/store/conversationTitleStore';
import { useGesturePreviewStore } from '@/store/gesturePreviewStore';
import { usePanelStore } from '@/store/panelStore';
import {
  getSpaceAgentChatContext,
  getSpaceSnapshot,
  saveSpaceForSubmission,
  useSpaceDocumentStore,
} from '@/store/spaceDocumentStore';
import { isPageUnloading, pageLifecycle } from '@/utils/pageLifecycle';

import { readDisplayedInitialPreferences } from './acpSessionMetaCache';
import { dispatchAcpSessionMetaEvent } from './acpSessionMetaSink';
import {
  abortAgentStreamClaim,
  claimAgentStream,
} from './agentStreamCoordinator';
import {
  normalizeInternalToolResultData,
  parseToolResponse,
} from './agentToolResults';
import {
  clearHiddenIntentCalls,
  inkTurnOutcome,
  rememberHiddenInkIntentCall,
  resetHiddenInkIntentCallsForTests,
  settleTurnInkInterpretation,
  updateHiddenInkReport,
} from './agentTurnInk';
import {
  agentTurnFailed,
  forgetExplicitStop,
  holdAgentTurnQueue,
  isThreadBusyError,
  noteExplicitStop,
  pauseAgentTurnQueueAfterFailure,
  resetQueueStateForTests,
  sendNotReady,
  setQueueTurnRunner,
  setQueueSubmitter,
  settleAgentTurnQueue,
  waitForQueueChange,
} from './agentTurnQueue';
import {
  applyTurnAcceptance,
  deleteAcceptanceSink,
  deleteActiveRequest,
  deletePreparingCancel,
  getAcceptanceSink,
  getActiveRequest,
  getPreparingCancel,
  hasAcceptanceSink,
  hasPreparingCancel,
  latestAcceptanceSeq,
  observeAgentTurnAcceptance,
  rejectAgentTurnAcceptance,
  resetTurnRegistryForTests,
  setAcceptanceSink,
  setActiveRequest,
  setPreparingCancel,
  turnKey,
  type AgentTurnAcceptance,
  type TurnAcceptanceSink,
} from './agentTurnRegistry';
import {
  beginSteering,
  awaitStopForSteer,
  beginSteerAttempt,
  cancelSteerAttempts,
  claimSteerFromResponse,
  claimSteerFromStream,
  clearSteerEchoes,
  endSteerAttempt,
  endSteering,
  isPlainSteerTurn,
  resetSteerStateForTests,
  streamShowedSteer,
  takeSteersAwaitingStop,
} from './agentTurnSteer';
import { hasServerInbox, refreshServerInbox } from './serverInbox';

import type { AssistantSegment, ChatMessage } from '../store/chatTypes';
import type { ChatSession } from '@/hooks/useChatSession';
import type {
  AgentBinding,
  AgentChatContext,
  AgentMode,
  AgentRequest,
  AgentStreamEvent,
  ChatAttachment,
  VisibleCanvasGrounding,
  SelectedStrokeSubset,
} from '@huabu/shared';

// ==================== SSE Event Handler ====================

interface StreamEventContext {
  /**
   * The thread that owns this stream. Captured at send time; all
   * message reads / writes inside the SSE handler key off this explicit
   * session address, so events keep landing on the originating
   * thread even after the user navigates away.
   */
  threadId: string;
  assistantId: string;
  /** Captured at dispatch or attach; never inferred from the visible thread. */
  userMessageId?: string;
  /** Only unbound chats mirror ACP title metadata; Questions use node labels. */
  titleCanvasId?: string;
}

// The delivery-confirmation API lives in agentTurnRegistry; the controller stays
// the public surface callers and tests already import it from.
export {
  hasUnreconciledAgentTurn,
  observeAgentTurnAcceptance,
  reconcileAgentTurnAfterReconnect,
} from './agentTurnRegistry';
export type { AgentTurnAccepted } from './agentTurnRegistry';
export { isTurnInFlight, mustQueueNewSend } from './agentTurnRegistry';
export {
  holdAgentTurnQueue,
  pauseAgentTurnQueueAfterFailure,
  resumeAgentTurnQueue,
  settleAgentTurnQueue,
} from './agentTurnQueue';

export function resetAgentTurnAcceptanceObserversForTests(): void {
  resetTurnRegistryForTests();
  resetHiddenInkIntentCallsForTests();
  resetQueueStateForTests();
  resetSteerStateForTests();
  toolOwners.clear();
}

/**
 * Ensure an assistant message exists for `ctx.assistantId`. Used by
 * the tool-call / plan handlers which may fire before any text_delta.
 */
function ensureAssistantMessage(ctx: StreamEventContext): void {
  const state = useChatStore.getState();
  const list = selectThreadMessages(state, ctx.threadId);
  const existing = list.find((m) => m.id === ctx.assistantId);
  if (!existing) {
    state.addMessage(ctx.threadId, {
      id: ctx.assistantId,
      role: 'assistant',
      segments: [],
    });
  }
}

/**
 * Merge a tool_call / tool_call_update payload onto an existing tool
 * part, preserving the variant tag.
 *
 * The `variant` is fixed by the FIRST observation (the producer
 * always knows it): external ACP `tool_call` events arrive as
 * `generic`; internal-agent turns set `internalToolName` and the
 * variant is computed from it via {@link variantForInternalTool}.
 * Subsequent updates never change the variant — only enrich its
 * fields.
 */
function mergeToolPart(
  existing: AssistantToolPart | undefined,
  toolCallId: string,
  patch: {
    variant?: AssistantToolVariant;
    toolName?: string;
    title?: string;
    command?: string;
    toolKind?: AssistantToolPart['toolKind'];
    status?: AssistantToolPart['status'];
    locations?: AssistantToolPart['locations'];
    content?: AssistantToolPart['content'];
    rawOutput?: unknown;
    /** Variant-specific `data` envelope; caller is responsible for shape. */
    data?: ToolResponse<string, unknown>;
  },
): AssistantToolPart {
  const variant: AssistantToolVariant =
    patch.variant ?? existing?.variant ?? 'generic';

  // Shared ToolPartBase fields — identical assembly for every variant.
  const title = patch.title ?? existing?.title ?? toolCallId;
  const command = patch.command ?? existing?.command;
  const toolKind = patch.toolKind ?? existing?.toolKind;
  const status = patch.status ?? existing?.status;
  // Locations/content are append-only per ACP §session/update spec.
  const mergedLocations = [
    ...(existing?.locations ?? []),
    ...(patch.locations ?? []),
  ];
  const mergedContent = [
    ...(existing?.content ?? []),
    ...(patch.content ?? []),
  ];
  const rawOutput = patch.rawOutput ?? existing?.rawOutput;
  const permission = existing?.permission;

  const base = {
    kind: 'tool' as const,
    toolCallId,
    title,
    ...(command !== undefined ? { command } : {}),
    ...(toolKind !== undefined ? { toolKind } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(mergedLocations.length > 0 ? { locations: mergedLocations } : {}),
    ...(mergedContent.length > 0 ? { content: mergedContent } : {}),
    ...(rawOutput !== undefined ? { rawOutput } : {}),
    ...(permission !== undefined ? { permission } : {}),
  };

  switch (variant) {
    case 'agent_tool': {
      const toolName =
        patch.toolName ??
        (existing?.variant === 'agent_tool' ? existing.toolName : title);
      const data =
        patch.data ??
        (existing?.variant === 'agent_tool' ? existing.data : undefined);
      return {
        ...base,
        variant: 'agent_tool',
        toolName,
        ...(data ? { data } : {}),
      };
    }
    case 'space_commands': {
      const data = (patch.data ??
        (existing?.variant === 'space_commands'
          ? existing.data
          : undefined)) as
        | ToolResponse<'space_commands', Record<string, unknown>>
        | undefined;
      return {
        ...base,
        variant: 'space_commands',
        ...(data ? { data } : {}),
      };
    }
    case 'web_search': {
      const data = (patch.data ??
        (existing?.variant === 'web_search' ? existing.data : undefined)) as
        | WebSearchToolResponse
        | undefined;
      return {
        ...base,
        variant: 'web_search',
        ...(data ? { data } : {}),
      };
    }
    case 'image_generation': {
      const data = (patch.data ??
        (existing?.variant === 'image_generation'
          ? existing.data
          : undefined)) as
        | ToolResponse<'generate_image', ImageGenerationData>
        | undefined;
      return {
        ...base,
        variant: 'image_generation',
        ...(data ? { data } : {}),
      };
    }
    case 'snapshot_nodes': {
      const data = (patch.data ??
        (existing?.variant === 'snapshot_nodes'
          ? existing.data
          : undefined)) as
        | ToolResponse<'snapshot_nodes', SnapshotNodesData>
        | undefined;
      return {
        ...base,
        variant: 'snapshot_nodes',
        ...(data ? { data } : {}),
      };
    }
    case 'generic':
      return { ...base, variant: 'generic' };
  }
}

/**
 * Fold an internal pi-ai tool *invocation* into the owning assistant
 * message: resolve its render variant from the tool name and stash a
 * provisional `ToolResponse` (the call args) so rich renderers have
 * something to show while the call is in flight. The eventual result
 * (via {@link applyInternalToolResult}) replaces the provisional data.
 *
 * Driven by the ACP-shaped `tool_call` event carrying an
 * `internalToolName`.
 */
function applyInternalToolStart(
  ctx: StreamEventContext,
  toolCallId: string,
  toolName: string,
  args: unknown,
): void {
  const { upsertAssistantToolPart } = useChatStore.getState();
  const variant = variantForInternalTool(toolName);
  const canonicalToolName =
    variant === 'space_commands' ? 'space_commands' : toolName;
  const provisional: ToolResponse<string, unknown> = {
    tool: canonicalToolName,
    status: 'success',
    data: args,
  };
  ensureAssistantMessage(ctx);
  upsertAssistantToolPart(
    ctx.threadId,
    ctx.assistantId,
    toolCallId,
    (existing) =>
      mergeToolPart(existing, toolCallId, {
        variant,
        toolName,
        title: toolName,
        status: 'pending',
        data: provisional,
      }),
  );
}

/**
 * Fold an internal pi-ai tool *result* into the owning assistant
 * message: parse the `ToolResponse` envelope, merge it over the
 * provisional args recorded by {@link applyInternalToolStart}, and
 * mark the part completed. Space state (for `space_commands`) is
 * applied separately via the sync broadcast, not here.
 *
 * Driven by the ACP-shaped `tool_call_update` event for an internal
 * tool. `rawText` is the JSON-stringified tool result payload.
 */
function applyInternalToolResult(
  ctx: StreamEventContext,
  toolCallId: string,
  toolName: string,
  rawText: string,
): void {
  const { upsertAssistantToolPart } = useChatStore.getState();
  const toolResponse = parseToolResponse(toolName, rawText);
  if (!toolResponse) return;

  const variant = variantForInternalTool(toolName);
  const assistantMsg = selectThreadMessages(
    useChatStore.getState(),
    ctx.threadId,
  ).find((m) => m.id === ctx.assistantId);
  let existingArgs: Record<string, unknown> = {};
  if (assistantMsg?.role === 'assistant') {
    const priorPart = assistantMsg.segments.find(
      (s): s is AssistantToolPart =>
        s.kind === 'tool' && s.toolCallId === toolCallId,
    );
    // Every rich variant carries the same `ToolResponse<…>`
    // envelope on `data`; only `generic` skips it. Reading via
    // the variant narrowing keeps the code honest — no cast.
    const priorData =
      priorPart && priorPart.variant !== 'generic' ? priorPart.data : undefined;
    if (priorData && priorData.status === 'success') {
      existingArgs =
        (priorData.data as Record<string, unknown> | undefined) ?? {};
    }
  }
  const mergedResponse: ToolResponse<string, unknown> = {
    ...toolResponse,
    tool: variant === 'space_commands' ? 'space_commands' : toolResponse.tool,
    data: {
      ...existingArgs,
      ...(toolResponse.status === 'success'
        ? normalizeInternalToolResultData(toolName, toolResponse.data)
        : {}),
    },
  } as ToolResponse<string, unknown>;

  ensureAssistantMessage(ctx);
  upsertAssistantToolPart(
    ctx.threadId,
    ctx.assistantId,
    toolCallId,
    (existing) =>
      mergeToolPart(existing, toolCallId, {
        variant,
        toolName,
        title: existing?.title ?? toolName,
        status: 'completed',
        data: mergedResponse,
      }),
  );
  if (
    toolName === 'set_conversation_title' &&
    toolResponse.status === 'success' &&
    ctx.titleCanvasId
  ) {
    invalidateConversationTitle(ctx.titleCanvasId, ctx.threadId);
  }
}

/**
 * The assistant message each tool call started in. A steer moves the stream on
 * to a new message, so an update for an earlier call is routed back by this
 * rather than by the message new output goes to.
 */
const toolOwners = new Map<string, string>();

function toolOwnerKey(threadId: string, toolCallId: string): string {
  return `${threadId}\0${toolCallId}`;
}

function rememberToolOwner(ctx: StreamEventContext, toolCallId: string): void {
  toolOwners.set(toolOwnerKey(ctx.threadId, toolCallId), ctx.assistantId);
}

function toolContext(
  ctx: StreamEventContext,
  toolCallId: string,
): StreamEventContext {
  const owner = toolOwners.get(toolOwnerKey(ctx.threadId, toolCallId));
  return owner && owner !== ctx.assistantId
    ? { ...ctx, assistantId: owner }
    : ctx;
}

function clearToolOwners(threadId: string): void {
  const prefix = `${threadId}\0`;
  for (const key of toolOwners.keys())
    if (key.startsWith(prefix)) toolOwners.delete(key);
}

/**
 * Shared SSE event handler used by both reconnect and normal streaming.
 * Processes text_delta / thinking_delta / tool_call / tool_call_update /
 * plan, by updating chat messages and executing canvas commands.
 */
export function handleStreamEvent(
  event: AgentStreamEvent,
  ctx: StreamEventContext,
): void {
  const state = useChatStore.getState();
  const { addMessage, updateMessage, upsertAssistantToolPart } = state;
  // All reads / writes below key off the owner thread captured on
  // `ctx`, never the currently-visible thread. This is what makes
  // mid-stream thread switches safe — events keep landing on the
  // thread that issued the request.
  const ownerMessages = selectThreadMessages(state, ctx.threadId);

  if (event.type === 'done') {
    clearToolOwners(ctx.threadId);
    settleTurnInkInterpretation(
      ctx,
      inkTurnOutcome(event.data.meta?.stopReason),
    );
    state.markTurnCompleted(ctx.threadId, ctx.assistantId);
  } else if (event.type === 'error') {
    settleTurnInkInterpretation(ctx, 'error');
  } else if (event.type === 'user_steer') {
    // A steer whose response never came back and is still queued: it was taken.
    const unanswered = selectThreadQueuedTurns(state, ctx.threadId).find(
      (turn) =>
        turn.steerAmbiguous && turn.prepared.content === event.data.content,
    );
    if (unanswered) state.removeQueuedTurn(ctx.threadId, unanswered.id);
    if (claimSteerFromStream(ctx.threadId, event.data.content)) {
      addMessage(ctx.threadId, {
        id: createId('message'),
        role: 'user',
        content: event.data.content,
      });
    }
    // What the agent does next answers the steer, so it reads after it. The
    // message is created by that output, not here, so no empty block shows.
    ctx.assistantId = createId('message');
  } else if (event.type === 'text_delta' || event.type === 'thinking_delta') {
    const delta = event.data.content;
    if (!delta) return;
    const kind: AssistantSegment['kind'] =
      event.type === 'text_delta' ? 'text' : 'thinking';
    const existing = ownerMessages.find((m) => m.id === ctx.assistantId);
    if (existing) {
      updateMessage(ctx.threadId, ctx.assistantId, (m) => {
        if (m.role !== 'assistant') return m;
        const segs = m.segments;
        const last = segs[segs.length - 1];
        // Same kind as trailing segment → extend in place. Different
        // kind (or empty) → push a new segment so time order survives
        // think/text/think interleaving from extended-thinking models.
        if (last && last.kind === kind) {
          return {
            ...m,
            segments: [
              ...segs.slice(0, -1),
              { ...last, text: last.text + delta },
            ],
          };
        }
        return { ...m, segments: [...segs, { kind, text: delta }] };
      });
    } else {
      addMessage(ctx.threadId, {
        id: ctx.assistantId,
        role: 'assistant',
        segments: [{ kind, text: delta }],
      });
    }
  } else if (event.type === 'tool_call') {
    const data = event.data;
    rememberToolOwner(ctx, data.toolCallId);
    if (data.internalToolName === 'report_ink_intent') {
      rememberHiddenInkIntentCall(ctx, data.toolCallId, data.rawInput);
      updateHiddenInkReport(ctx, data.toolCallId, data);
      return;
    }
    // Internal pi-ai tools carry `internalToolName` → resolve the rich
    // variant + stash provisional args. External ACP tools leave it
    // undefined → render as `generic` from ACP-spec fields only.
    if (data.internalToolName) {
      applyInternalToolStart(
        ctx,
        data.toolCallId,
        data.internalToolName,
        data.rawInput,
      );
    } else {
      ensureAssistantMessage(ctx);
      upsertAssistantToolPart(
        ctx.threadId,
        ctx.assistantId,
        data.toolCallId,
        (existing) =>
          mergeToolPart(existing, data.toolCallId, {
            // ACP `tool_call` events always materialise as `generic`;
            // the wire shape carries only ACP-spec fields.
            variant: 'generic',
            title: data.title,
            command: data.command,
            toolKind: data.toolKind,
            status: data.status,
            locations: data.locations,
            content: data.content,
          }),
      );
    }
  } else if (event.type === 'tool_call_update') {
    const data = event.data;
    if (updateHiddenInkReport(ctx, data.toolCallId, data)) return;
    // The update belongs to the message the call started in, which a steer
    // since may have left behind.
    const toolCtx = toolContext(ctx, data.toolCallId);
    ensureAssistantMessage(toolCtx);
    // An internal tool's completion arrives as a `tool_call_update`
    // carrying `rawOutput` (the JSON-stringified `ToolResponse`). The
    // update event itself has no tool name — recover it from the part
    // the originating `tool_call` already created (variant fixes it).
    const assistantMsg = ownerMessages.find(
      (m) => m.id === toolCtx.assistantId,
    );
    const priorPart =
      assistantMsg?.role === 'assistant'
        ? assistantMsg.segments.find(
            (s): s is AssistantToolPart =>
              s.kind === 'tool' && s.toolCallId === data.toolCallId,
          )
        : undefined;
    const internalToolName =
      priorPart?.variant === 'agent_tool'
        ? priorPart.toolName
        : priorPart?.variant === 'space_commands'
          ? 'space_commands'
          : priorPart?.variant === 'web_search'
            ? priorPart.variant
            : priorPart?.variant === 'image_generation'
              ? 'generate_image'
              : priorPart?.variant === 'snapshot_nodes'
                ? 'snapshot_nodes'
                : undefined;

    if (internalToolName && data.rawOutput !== undefined) {
      const rawText =
        typeof data.rawOutput === 'string'
          ? data.rawOutput
          : JSON.stringify(data.rawOutput);
      applyInternalToolResult(
        toolCtx,
        data.toolCallId,
        internalToolName,
        rawText,
      );
    } else {
      upsertAssistantToolPart(
        toolCtx.threadId,
        toolCtx.assistantId,
        data.toolCallId,
        (existing) =>
          mergeToolPart(existing, data.toolCallId, {
            title: data.title,
            status: data.status,
            locations: data.locations,
            content: data.content,
            rawOutput: data.rawOutput,
          }),
      );
    }
  } else if (event.type === 'plan') {
    const entries = event.data.entries;
    ensureAssistantMessage(ctx);
    updateMessage(ctx.threadId, ctx.assistantId, (m) => {
      if (m.role !== 'assistant') return m;
      // Plan uses REPLACE-semantics per ACP §session/update.
      const planIdx = m.segments.findIndex((s) => s.kind === 'plan');
      if (planIdx === -1) {
        return { ...m, segments: [...m.segments, { kind: 'plan', entries }] };
      }
      const next = [...m.segments];
      next[planIdx] = { kind: 'plan', entries };
      return { ...m, segments: next };
    });
  } else if (event.type === 'permission_request') {
    const { requestId, toolCall, options } = event.data;
    ensureAssistantMessage(ctx);
    updateMessage(ctx.threadId, ctx.assistantId, (m) => {
      if (m.role !== 'assistant') return m;
      // Idempotent on reconnect: the SSE event buffer replays the
      // request, so de-dupe by requestId rather than appending twice.
      const existingIdx = m.segments.findIndex(
        (s) => s.kind === 'permission' && s.requestId === requestId,
      );
      if (existingIdx !== -1) return m;
      return {
        ...m,
        segments: [
          ...m.segments,
          { kind: 'permission', requestId, toolCall, options },
        ],
      };
    });
  } else if (
    event.type === 'session_mode_update' ||
    event.type === 'config_options_update' ||
    event.type === 'session_info_update' ||
    event.type === 'session_usage_update'
  ) {
    // Session-meta updates have no message-list impact — they drive
    // the owning ChatPanel's mode/model/config selector dropdowns. If
    // that thread has no mounted panel (e.g. headless reconnect), drop.
    dispatchAcpSessionMetaEvent(ctx.threadId, event);
    if (
      event.type === 'session_info_update' &&
      event.data.title !== undefined &&
      ctx.titleCanvasId
    ) {
      invalidateConversationTitle(ctx.titleCanvasId, ctx.threadId);
    }
  }
}

// ==================== Hook ====================

export interface CapturedAgentTurnSources {
  canvasId: string;
  canvasContext: AgentChatContext;
}

export interface AgentTurnInput {
  session: ChatSession;
  inputKind: NonNullable<AgentRequest['inputKind']>;
  content: string;
  mode: AgentMode;
  sources: CapturedAgentTurnSources;
  attachments?: ChatAttachment[];
  groundingVisual?: VisibleCanvasGrounding;
  inkResources?: AgentRequest['inkResources'];
  invokedSkills?: string[];
  quotedComments?: AgentRequest['quotedComments'];
}

export interface PreparedAgentTurn extends AgentTurnInput {
  agentBinding: AgentBinding;
  settings: { modelId: string | null; reasoningEffort: string | null };
}

export interface AgentTurnCallbacks {
  queuedTurnId?: string;
  retryOf?: Extract<ChatMessage, { role: 'user' }>;
  /**
   * The composer reported a transient state (Agent warm-up, a save in flight).
   * Show the message as sent and dispatch it once that state clears, rather
   * than making the user wait in the queue behind nothing.
   */
  waitUntilReady?: boolean;
  /** Read built-in settings again after waiting, once their save has settled. */
  settingsPending?: boolean;
  canDispatch?: () => boolean;
  onStarted?: () => void;
  onAccepted?: (accepted: AgentTurnAcceptance) => void;
  onAcceptanceRejected?: () => void;
}

export interface AgentTurnResult {
  /**
   * `unknown`: no answer arrived while the browser was online, so the server
   * may have the request; it is confirmed before anything else is sent.
   * `undelivered`: the browser was offline, so the request never left.
   */
  status:
    | 'completed'
    | 'failed'
    | 'stopped'
    | 'rejected'
    | 'unknown'
    | 'undelivered'
    | 'busy';
  accepted?: AgentTurnAcceptance;
  received?: true;
  error?: Error;
  /** True only after a successful done event, never just a transport close. */
  completedNormally?: boolean;
  /** The connection dropped mid-turn; the turn may still be running. */
  connectionLost?: boolean;
}

export function captureAgentTurnSources(
  session: ChatSession,
  selection?: AgentSourceSelection,
): CapturedAgentTurnSources {
  const scope = conversationRequestScope(
    session.conversationView,
    session.canvasId,
  );
  const canvas = useCanvasStore.getState();
  if (!scope.includeCanvasSelection) {
    return { canvasId: scope.canvasId, canvasContext: { selectedNodes: [] } };
  }
  const isStudio = usePanelStore.getState().isStudio;
  const pooledDoc = useSpaceDocumentStore.getState().documents[scope.canvasId];
  const isPooledSpace = Boolean(
    canvas.canvasId !== scope.canvasId &&
    (isStudio || (pooledDoc && !pooledDoc.notFound)),
  );
  if (canvas.canvasId !== scope.canvasId && !isPooledSpace) {
    throw new ConversationIntegrityError('Source Canvas is no longer active');
  }
  if (isPooledSpace && getSpaceSnapshot(scope.canvasId).notFound) {
    throw new ConversationIntegrityError('Source Canvas is no longer active');
  }
  const captured =
    selection ??
    (isStudio || isPooledSpace
      ? { nodeIds: [], strokeSelection: {} }
      : {
          nodeIds: canvas.nodes
            .filter((node) => node.selected)
            .map((node) => node.id),
          strokeSelection:
            useGesturePreviewStore.getState().sketchStrokeSelection,
        });
  return {
    canvasId: scope.canvasId,
    canvasContext: getSpaceAgentChatContext(scope.canvasId, {
      ...captured,
      excludeNodeIds: [
        ...(captured.excludeNodeIds ?? []),
        ...(scope.anchorNodeId ? [scope.anchorNodeId] : []),
      ],
    }),
  };
}

export function prepareAgentTurn(input: AgentTurnInput): PreparedAgentTurn {
  const canvas = useCanvasStore.getState();
  const source = resolveConversationOwnerSource(
    canvas.canvasId,
    canvas.nodes,
    input.session.conversationView,
  );
  const chat = useChatStore.getState();
  return structuredClone({
    ...input,
    mode: source?.agentMode ?? input.mode,
    agentBinding: resolveConversationAgentBinding(
      source,
      selectThreadBinding(chat, input.session.threadId),
    ),
    settings: selectThreadSettings(chat, input.session.threadId),
  });
}

export function prepareAgentTurnRetry(
  session: ChatSession,
  message: Extract<ChatMessage, { role: 'user' }>,
  mode: AgentMode,
): PreparedAgentTurn {
  if (
    session.canvasId !== session.ownerCanvasId &&
    (message.selectedNodeIds?.length || message.selectedStrokeIds?.length)
  ) {
    throw new ConversationIntegrityError(
      'Open the source Space to retry a turn with Canvas references',
    );
  }
  const sources = captureAgentTurnSources(session, {
    nodeIds: message.selectedNodeIds ?? [],
    strokeSelection: Object.fromEntries(
      (message.selectedStrokeIds ?? []).map((subset) => [
        subset.nodeId,
        subset.strokeIds,
      ]),
    ),
    lasso: message.inputKind === 'ink-intent',
  });
  const present = new Set(
    sourceMessageMetadata(sources.canvasContext).selectedNodeIds,
  );
  if ((message.selectedNodeIds ?? []).some((nodeId) => !present.has(nodeId))) {
    throw new ConversationIntegrityError(
      'An original retry source is no longer available',
    );
  }
  const presentStrokeIds = new Map(
    sourceMessageMetadata(sources.canvasContext).selectedStrokeIds.map(
      (subset) => [subset.nodeId, new Set(subset.strokeIds)],
    ),
  );
  if (
    (message.selectedStrokeIds ?? []).some((subset) => {
      const strokes = presentStrokeIds.get(subset.nodeId);
      return (
        !strokes || subset.strokeIds.some((strokeId) => !strokes.has(strokeId))
      );
    })
  ) {
    throw new ConversationIntegrityError(
      'An original Ink retry source is no longer available',
    );
  }
  return prepareAgentTurn({
    session,
    mode,
    sources,
    content: message.content,
    inputKind: message.inputKind ?? 'text',
    attachments: message.inkResources?.length
      ? message.attachments?.filter(
          (attachment) =>
            attachment.source !== 'selection' ||
            !attachment.originNodeId ||
            !message.inkResources?.some(
              (reference) => reference.targetNodeId === attachment.originNodeId,
            ),
        )
      : message.attachments,
    invokedSkills: message.invokedSkills,
    quotedComments: message.quotedComments,
    groundingVisual: message.groundingVisual,
    inkResources: message.inkResources,
  });
}

function sourceMessageMetadata(context: AgentChatContext): {
  selectedNodeIds: string[];
  selectedStrokeIds: SelectedStrokeSubset[];
} {
  const selectedStrokeIds = new Map<string, SelectedStrokeSubset>();
  const visit = (nodes: AgentChatContext['selectedNodes']) => {
    for (const node of nodes) {
      if (node.strokeIds?.length)
        selectedStrokeIds.set(node.id, {
          nodeId: node.id,
          strokeIds: [...node.strokeIds],
        });
      if (node.children) visit(node.children);
    }
  };
  visit(context.selectedNodes);
  return {
    selectedNodeIds: context.selectedNodes.map((node) => node.id),
    selectedStrokeIds: [...selectedStrokeIds.values()],
  };
}

export function createAgentTurnUserMessage(
  prepared: PreparedAgentTurn,
): Extract<ChatMessage, { role: 'user' }> {
  const { selectedNodeIds, selectedStrokeIds } = sourceMessageMetadata(
    prepared.sources.canvasContext,
  );
  return {
    id: createId('message'),
    role: 'user',
    content: prepared.content,
    ...(prepared.quotedComments?.length
      ? { quotedComments: prepared.quotedComments }
      : {}),
    inputKind: prepared.inputKind,
    ...(isCanvasIntent(prepared.inputKind)
      ? { inkInterpretation: { state: 'pending' as const } }
      : {}),
    groundingVisual: prepared.groundingVisual,
    inkResources: prepared.inkResources,
    attachments: prepared.inkResources?.length
      ? [
          ...(prepared.attachments ?? []),
          ...inkResourceAttachments(prepared.inkResources, [
            ...inkSelectionNodeIds(
              prepared.sources.canvasContext.selectedNodes,
            ),
            ...(prepared.attachments ?? []).flatMap((attachment) =>
              attachment.originNodeId ? [attachment.originNodeId] : [],
            ),
          ]),
        ]
      : prepared.attachments,
    ...(selectedNodeIds.length > 0 ? { selectedNodeIds } : {}),
    ...(selectedStrokeIds.length > 0 ? { selectedStrokeIds } : {}),
    ...(prepared.invokedSkills?.length
      ? { invokedSkills: prepared.invokedSkills }
      : {}),
  };
}

function executeAgentTurn(
  input: PreparedAgentTurn,
  callbacks: AgentTurnCallbacks = {},
): Promise<AgentTurnResult> {
  let accepted!: () => void;
  const acceptance = new Promise<null>((resolve) => {
    accepted = () => resolve(null);
  });
  const result = executePreparedAgentTurn(input, {
    ...callbacks,
    onAccepted: (turn) => {
      accepted();
      callbacks.onAccepted?.(turn);
    },
  });
  void pageLifecycle
    .run('updating', async () => {
      const outcome = await Promise.race([acceptance, result]);
      if (outcome?.error) throw outcome.error;
    })
    .catch((error: unknown) => {
      console.error('[agent] Local turn preparation failed:', error);
    });
  return result;
}

setQueueTurnRunner(executeAgentTurn);
setQueueSubmitter(submitQueuedAgentTurn);

const inboxSubmissions = new Map<string, Promise<void>>();

export async function submitQueuedAgentTurn(
  prepared: PreparedAgentTurn,
  id: string,
  resumeInbox = true,
): Promise<void> {
  const { session } = prepared;
  const key = `${turnKey(session.ownerCanvasId, session.threadId)}\0${id}`;
  const existing = inboxSubmissions.get(key);
  if (existing) return existing;
  const operation = (async () => {
    const chat = useChatStore.getState();
    const turn = selectThreadQueuedTurns(chat, session.threadId).find(
      (item) => item.id === id,
    );
    if (!turn || turn.serverOwned) return;
    chat.setQueuedTurnStatus(session.threadId, id, 'sending');
    try {
      const scope = conversationRequestScope(
        session.conversationView,
        session.canvasId,
      );
      if (
        scope.canvasId !== session.ownerCanvasId ||
        scope.canvasId !== prepared.sources.canvasId
      )
        throw new ConversationIntegrityError(
          'Submission owner does not match its sources',
        );
      if (session.conversationView) {
        await awaitConversationDraft(session.conversationView);
        await validateConversationView(session.conversationView);
      }
      if (scope.includeCanvasSelection) {
        await saveSpaceForSubmission(scope.canvasId);
        await useCanvasStore.getState().flushCanvasEvents(scope.canvasId);
      }
      const external = prepared.agentBinding.kind === 'external';
      const receipt = await agentInboxApi.submit({
        requestId: id,
        threadId: session.threadId,
        canvasId: scope.canvasId,
        content: prepared.content,
        inputKind: prepared.inputKind,
        mode: prepared.mode,
        canvasContext: prepared.sources.canvasContext,
        agentBinding: prepared.agentBinding,
        attachments: prepared.attachments,
        quotedComments: prepared.quotedComments,
        invokedSkills: prepared.invokedSkills,
        groundingVisual: prepared.groundingVisual,
        inkResources: prepared.inkResources,
        anchorNodeId: scope.anchorNodeId,
        cwd: external ? conversationControlTarget(session).cwd : undefined,
        initialPreferences: external
          ? readDisplayedInitialPreferences(
              session.ownerCanvasId,
              session.threadId,
              prepared.agentBinding.kind === 'external'
                ? prepared.agentBinding.profileId
                : '',
            )
          : undefined,
        modelId: prepared.settings.modelId ?? undefined,
        reasoningEffort: (prepared.settings.modelId !== null
          ? prepared.settings.reasoningEffort
          : (prepared.settings.reasoningEffort ??
            undefined)) as AgentRequest['reasoningEffort'],
        resumeInbox:
          resumeInbox &&
          !turn.steer &&
          !selectThreadQueuePaused(
            useChatStore.getState(),
            session.threadId,
            id,
          ),
      });
      useChatStore.setState((state) => {
        const thread = state.threadsById[session.threadId];
        if (!thread) return state;
        return {
          threadsById: {
            ...state.threadsById,
            [session.threadId]: {
              ...thread,
              queuedTurns: thread.queuedTurns.map((item) =>
                item.id === id
                  ? {
                      ...item,
                      id: receipt.messageId,
                      status: 'pending',
                      serverOwned: true,
                      inboxError: undefined,
                    }
                  : item,
              ),
            },
          },
        };
      });
      await refreshServerInbox(session, true);
    } catch (error) {
      useChatStore.setState((state) => {
        const thread = state.threadsById[session.threadId];
        if (!thread) return state;
        return {
          threadsById: {
            ...state.threadsById,
            [session.threadId]: {
              ...thread,
              queuedTurns: thread.queuedTurns.map((item) =>
                item.id === id
                  ? {
                      ...item,
                      status: 'pending',
                      steer: false,
                      inboxError:
                        error instanceof Error ? error.message : String(error),
                    }
                  : item,
              ),
            },
          },
        };
      });
      throw error;
    }
  })();
  inboxSubmissions.set(key, operation);
  try {
    await operation;
  } finally {
    inboxSubmissions.delete(key);
  }
}

export async function dispatchAgentTurn(
  input: PreparedAgentTurn,
  callbacks: AgentTurnCallbacks = {},
): Promise<AgentTurnResult> {
  try {
    const result = await executeAgentTurn(input, callbacks);
    settleAgentTurnQueue(input.session);
    return result;
  } catch (error) {
    pauseAgentTurnQueueAfterFailure(input.session.threadId);
    throw error;
  }
}

function waitForPreparation<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  // Stop waiting without cancelling persistence shared with other callers.
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
    if (signal.aborted) {
      signal.removeEventListener('abort', onAbort);
      onAbort();
    }
  });
}

async function executePreparedAgentTurn(
  input: PreparedAgentTurn,
  callbacks: AgentTurnCallbacks = {},
): Promise<AgentTurnResult> {
  const prepared = structuredClone(input);
  // A new turn: what the previous one showed can no longer be echoed, and an
  // old Stop no longer speaks for this one.
  clearSteerEchoes(prepared.session.threadId);
  forgetExplicitStop(prepared.session.threadId);
  const {
    session,
    content: prompt,
    mode: agentMode,
    invokedSkills,
    quotedComments,
    attachments,
    inputKind,
  } = prepared;
  const { threadId, conversationView } = session;
  const { addMessage, setThreadLastAction, setThreadLoading } =
    useChatStore.getState();
  const result: AgentTurnResult = { status: 'rejected' };
  let requestedCwd: string | undefined;
  let requestedPreferences: AgentRequest['initialPreferences'];
  let requestDispatched = false;
  let releasePreparation: ((attempted?: boolean) => void) | undefined;
  const requestId = createId('request');
  const userMessage = {
    ...createAgentTurnUserMessage(prepared),
    requestId,
    queuedTurnId: callbacks.queuedTurnId,
    delivery: 'confirming' as const,
    sendingSince: Date.now(),
  };
  const userMessageId = userMessage.id;
  let shown = false;
  let adopted = false;
  const showMessage = () => {
    if (shown) return;
    shown = true;
    if (callbacks.retryOf) removeThreadMessage(threadId, callbacks.retryOf.id);
    addMessage(threadId, userMessage);
  };
  const markDelivery = (
    delivery?: 'confirming' | 'undelivered',
    deliveryError?: string,
    failedInboxCanvasId?: string,
  ) =>
    useChatStore.getState().updateMessage(threadId, userMessageId, (message) =>
      message.role === 'user'
        ? {
            ...message,
            delivery,
            deliveryError,
            failedInboxCanvasId,
            sendingSince:
              delivery === 'confirming' ? message.sendingSince : undefined,
          }
        : message,
    );
  const rejectMessage = (error: Error) => {
    if (callbacks.queuedTurnId) {
      if (shown) removeThreadMessage(threadId, userMessageId);
    } else markDelivery('undelivered', error.message);
  };
  const run = async (): Promise<void> => {
    // Per-thread guard: this thread's own loading flag, not any other
    // thread's. The user may already have a stream running in a
    // different chat (canvas chat + question node both active).
    if (
      (inputKind === 'text' && !prompt.trim() && !quotedComments?.length) ||
      selectThreadIsLoading(useChatStore.getState(), threadId)
    ) {
      result.status = selectThreadIsLoading(useChatStore.getState(), threadId)
        ? 'busy'
        : 'rejected';
      return;
    }

    // The anchored question node (when composing/replaying a question
    // thread) is the conversation's spatial anchor — the server already
    // injects its neighbourhood via `anchorNodeId`. Exclude it from the
    // selected-node context so the node isn't also attached to itself as
    // a "source".
    const requestScope = conversationRequestScope(
      conversationView,
      session.canvasId,
    );
    // Selected node ids are still recorded on the persisted user
    // message so the UI can re-render the selection chip after a
    // reload, even though we no longer derive any attachments from
    // them client-side. Include sketch nodes carrying a Stage-2
    // partial stroke selection (which live outside ReactFlow node
    // selection, in gesturePreviewStore) so the chip matches what was
    // actually sent as context.
    const canvasContext = prepared.sources.canvasContext;
    const { selectedStrokeIds: sentSelectedStrokeIds } =
      sourceMessageMetadata(canvasContext);
    const acceptanceKey = turnKey(requestScope.canvasId, threadId);
    if (hasAcceptanceSink(acceptanceKey)) {
      result.status = 'busy';
      result.error = new Error(
        'The previous Agent turn is still awaiting acceptance reconciliation',
      );
      return;
    }
    const streamClaim = claimAgentStream(
      requestScope.canvasId,
      threadId,
      'post',
      { holdUntilRelease: true },
    );
    if (!streamClaim) {
      result.status = 'busy';
      return;
    }
    // Every exit gives up the claim here. A known failure pauses the queue
    // first, so a drain waiting for the thread to go idle cannot send the next
    // turn in between.
    const releaseTurn = () => {
      if (agentTurnFailed(result)) pauseAgentTurnQueueAfterFailure(threadId);
      streamClaim.release();
    };
    setPreparingCancel(acceptanceKey, () =>
      abortAgentStreamClaim(requestScope.canvasId, threadId),
    );
    setActiveRequest(acceptanceKey, requestId);
    useChatStore.getState().setThreadPreparing(threadId, true);
    if (!callbacks.queuedTurnId) showMessage();
    try {
      if (
        prepared.sources.canvasId !== requestScope.canvasId ||
        session.ownerCanvasId !== requestScope.canvasId ||
        (conversationView &&
          conversationView.conversationOwner.threadId !== threadId)
      ) {
        throw new ConversationIntegrityError(
          'Submission owner does not match its sources',
        );
      }
      if (inputKind === 'ink-intent' && sentSelectedStrokeIds.length === 0) {
        throw new Error('Ink requests require selected Sketch strokes');
      }
      if (
        inputKind === 'selection-intent' &&
        !prepared.sources.canvasContext.selectedNodes.some(
          (node) => node.type !== 'question',
        )
      ) {
        throw new Error('Selection requests require selected Canvas nodes');
      }
      if (conversationView) {
        await waitForPreparation(
          awaitConversationDraft(conversationView),
          streamClaim.signal,
        );
        await waitForPreparation(
          validateConversationView(conversationView),
          streamClaim.signal,
        );
      }
      if (streamClaim.signal.aborted) {
        result.status = 'stopped';
        return;
      }
      if (callbacks.canDispatch?.() === false) return;
      if (requestScope.includeCanvasSelection && requestScope.canvasId) {
        await waitForPreparation(
          saveSpaceForSubmission(requestScope.canvasId),
          streamClaim.signal,
        );
      }
      if (streamClaim.signal.aborted) {
        result.status = 'stopped';
        return;
      }
      if (callbacks.canDispatch?.() === false) return;
    } catch (error) {
      if (streamClaim.signal.aborted) {
        result.status = 'stopped';
        return;
      }
      result.error = error instanceof Error ? error : new Error(String(error));
      adopted = true;
      rejectMessage(result.error);
      return;
    } finally {
      if (
        result.error ||
        streamClaim.signal.aborted ||
        callbacks.canDispatch?.() === false
      ) {
        deletePreparingCancel(acceptanceKey);
        useChatStore.getState().setThreadPreparing(threadId, false);
        deleteActiveRequest(acceptanceKey);
        releaseTurn();
      }
    }
    setThreadLastAction(threadId, agentMode);
    callbacks.onStarted?.();

    adopted = true;

    setThreadLoading(threadId, true);

    const assistantId = createId('message');
    const streamContext = { threadId, assistantId, userMessageId };
    let eventContext: StreamEventContext | undefined;
    let receivedOutput = false;

    // Guard: ensure only one of onError / catch adds an error status
    let errorHandled = false;

    // Canvas Sync owns all Question lifecycle projection. This controller
    // maintains request feedback, durable acceptance, and the transcript.
    let serverSettingsConfirmed = false;
    let titleCreationConfirmed = false;
    const canvasState = useCanvasStore.getState();
    const ownerSource = conversationView
      ? resolveConversationOwnerSource(
          canvasState.canvasId,
          canvasState.nodes,
          conversationView,
        )
      : undefined;
    const isComposingQuestion =
      !!conversationView && shouldComposeConversationOwner(ownerSource);

    // Set once this send has ended. A sink that outlives it belongs to a send
    // whose delivery is being confirmed.
    let ended = false;
    const acceptTurn = (accepted: AgentTurnAcceptance) => {
      if (result.accepted) return;
      result.accepted = accepted;
      // Confirmed after the send ended: history holds the turn, so the local
      // copy gives way to it.
      if (ended) removeThreadMessage(threadId, userMessageId);
      else {
        showMessage();
        applyTurnAcceptance(session, accepted, requestId);
      }
      if (isComposingQuestion && !serverSettingsConfirmed) {
        serverSettingsConfirmed = true;
        useChatStore.getState().makeThreadMetadataEphemeral(threadId);
      }
      try {
        callbacks.onAccepted?.(accepted);
      } catch (error) {
        console.error('Agent acceptance callback failed', error);
      }
    };
    const receiveTurn = (disconnected = false) => {
      result.received = true;
      if (ended) {
        const chat = useChatStore.getState();
        if (disconnected && hasServerInbox(session)) {
          // Let the first successful Inbox read invalidate history, not the outage.
          chat.updateMessage(threadId, userMessageId, (message) =>
            message.role === 'user'
              ? { ...message, receivedInboxCanvasId: session.ownerCanvasId }
              : message,
          );
        } else {
          if (
            result.error instanceof AgentTurnFailedError &&
            hasServerInbox(session)
          ) {
            markDelivery('confirming', undefined, session.ownerCanvasId);
          } else removeThreadMessage(threadId, userMessageId);
          chat.setHistoryLoaded(threadId, false);
        }
        void refreshServerInbox(session, true).catch((error) =>
          console.error('Failed to refresh received Agent message', error),
        );
      }
    };
    const acceptanceSink: TurnAcceptanceSink = {
      receive: receiveTurn,
      requestId,
      afterTurnStartSeq: latestAcceptanceSeq(acceptanceKey),
      accept: acceptTurn,
      reject: () => {
        result.status = 'rejected';
        if (ended) {
          // Confirmed as never received: it stays where it is, marked for the
          // user to resend, and the queue waits for that decision.
          useChatStore.getState().setQueuePaused(threadId, true);
          markDelivery('undelivered');
        }
        callbacks.onAcceptanceRejected?.();
      },
    };
    setAcceptanceSink(acceptanceKey, acceptanceSink);
    // Make sure any buffered behavioural events have hit the server
    // before the agent builds its request context. Failures are
    // swallowed inside the flush helper — we never want a transient
    // network blip to block the agent call.
    try {
      if (requestScope.includeCanvasSelection && requestScope.canvasId) {
        await waitForPreparation(
          useCanvasStore.getState().flushCanvasEvents(requestScope.canvasId),
          streamClaim.signal,
        );
      }
      if (streamClaim.signal.aborted) {
        result.status = 'stopped';
        return;
      }

      // Snapshot the current thread's picker binding at send time. The server
      // uses it for selectable threads but replaces it with the persisted
      // binding when the thread resolves to a fixed Agent Node.
      const agentBinding = resolveConversationAgentBinding(
        ownerSource,
        prepared.agentBinding,
      );

      if (!navigator.onLine) {
        // Nothing is sent, so there is nothing to confirm. Checked before the
        // request rather than after it fails: one that left and then lost the
        // network may have arrived.
        result.status = 'undelivered';
        // A queued item returns to pending; leave no second copy of it.
        if (callbacks.queuedTurnId)
          removeThreadMessage(threadId, userMessageId);
        else markDelivery('undelivered');
        return;
      }

      // Build the canvas context, dropping the anchored question node
      // from `selectedNodes` for the same reason as `selectedNodeIds`
      // above — it is the conversation anchor, not a separate source.
      result.status = 'unknown';
      requestDispatched = true;
      deletePreparingCancel(acceptanceKey);
      useChatStore.getState().setThreadPreparing(threadId, false);
      releasePreparation?.();
      releasePreparation = undefined;
      await agentApi.streamMessage(
        prompt,
        threadId,
        agentMode,
        {
          onReceived: (receipt) => {
            if (
              receipt.threadId !== threadId ||
              receipt.messageId !== requestId
            )
              throw new Error(
                'Agent receipt does not match the submitted message',
              );
            receiveTurn();
          },
          onAccepted: (accepted) => {
            observeAgentTurnAcceptance(requestScope.canvasId, accepted);
          },
          onEvent: (event: AgentStreamEvent) => {
            if (streamClaim.signal.aborted) return;
            // Older transports may stream without an acceptance envelope.
            if (!receivedOutput && event.type !== 'meta') {
              receivedOutput = true;
              if (!result.accepted) {
                showMessage();
                markDelivery();
              }
            }
            if (event.type === 'done') {
              result.completedNormally =
                inkTurnOutcome(event.data.meta?.stopReason) === 'done';
            }
            if (!conversationView && !titleCreationConfirmed) {
              titleCreationConfirmed = true;
              refreshConversationTitleAfterStream(
                session.ownerCanvasId,
                threadId,
              );
            }
            // One context for the whole stream: a steer moves it on to a new
            // assistant message, and later events must follow it there.
            eventContext ??= {
              ...streamContext,
              titleCanvasId: conversationView
                ? undefined
                : session.ownerCanvasId,
            };
            handleStreamEvent(event, eventContext);
          },
          onError: (err) => {
            if (isPageUnloading() || errorHandled || streamClaim.signal.aborted)
              return;
            errorHandled = true;
            settleTurnInkInterpretation(streamContext, 'error');
            result.error = err;
            result.connectionLost =
              !(err instanceof ApiError) &&
              !(err instanceof AgentTurnFailedError);
            result.status = result.accepted
              ? 'failed'
              : err instanceof ApiError && err.status < 500
                ? 'rejected'
                : 'unknown';
            if (callbacks.queuedTurnId && isThreadBusyError(err)) {
              // The queue retries once the server-side turn ends; leave no
              // trace of this attempt in the transcript.
              removeThreadMessage(threadId, userMessageId);
              return;
            }
            console.error(`${agentMode} error:`, err);
            // The server keeps running an accepted turn; it is re-attached on
            // release instead of being reported as failed.
            if (result.accepted && result.connectionLost) return;
            // No answer either way: it is marked for confirmation as it ends.
            if (!result.accepted && result.status === 'unknown') return;
            if (!result.accepted && !result.received) {
              rejectMessage(err);
              return;
            }
            addMessage(threadId, {
              id: createId('status'),
              role: 'status',
              status: 'error',
              detail: err.message,
            });
          },
          onComplete: () => {
            if (errorHandled) return;
            result.status = streamClaim.signal.aborted
              ? 'stopped'
              : !result.accepted && result.completedNormally === undefined
                ? 'unknown'
                : 'completed';
            settleTurnInkInterpretation(
              streamContext,
              result.status === 'completed' ? 'done' : 'interrupted',
            );
          },
        },
        {
          requestId: acceptanceSink.requestId,
          inputKind,
          groundingVisual: prepared.groundingVisual,
          inkResources: prepared.inkResources,
          canvasContext,
          canvasId: requestScope.canvasId || undefined,
          attachments,
          agentBinding,
          cwd: requestedCwd,
          initialPreferences: requestedPreferences,
          anchorNodeId: requestScope.anchorNodeId,
          invokedSkills,
          quotedComments,
          // Carry this thread's built-in selection so a model /
          // reasoning effort picked before the first message is applied
          // when the thread is created. Ignored server-side for external
          // bindings.
          modelId: prepared.settings.modelId ?? undefined,
          // A selected model owns its effort, including an incompatible
          // effort reset to null. Only untouched settings inherit launch defaults.
          reasoningEffort:
            prepared.settings.modelId !== null
              ? prepared.settings.reasoningEffort
              : (prepared.settings.reasoningEffort ?? undefined),
          signal: streamClaim.signal,
        },
      );
    } catch (err) {
      // Abort is not an error — stream was intentionally stopped.
      if (streamClaim.signal.aborted) {
        result.status = 'stopped';
        return;
      }
      // Page unloading — don't persist error
      if (isPageUnloading()) return;
      // Skip if onError callback already handled this
      if (errorHandled) return;
      errorHandled = true;
      result.error = err instanceof Error ? err : new Error(String(err));
      console.error(`${agentMode} failed:`, err);
      // Sent without an answer either way: marked for confirmation as it ends.
      if (requestDispatched && !result.accepted && result.status === 'unknown')
        return;
      if (!result.accepted && !result.received) {
        rejectMessage(result.error);
        return;
      }
      addMessage(threadId, {
        id: createId('status'),
        role: 'status',
        status: 'error',
        detail: err instanceof Error ? err.message : 'Unknown error',
      });
    } finally {
      settleTurnInkInterpretation(
        streamContext,
        streamClaim.signal.aborted
          ? 'interrupted'
          : errorHandled
            ? 'error'
            : result.status === 'completed'
              ? 'done'
              : 'interrupted',
      );
      try {
        if (!conversationView) {
          refreshConversationTitleAfterStream(session.ownerCanvasId, threadId);
        } else if (requestDispatched) {
          // Review records can arrive after the turn releases its stream claim.
          void useAcpThreadChangesStore
            .getState()
            .load(
              conversationView.conversationOwner.canvasId,
              conversationView.conversationOwner.threadId,
            );
        }
      } catch (error) {
        console.error('Failed to refresh Agent turn presentation', error);
        result.error ??=
          error instanceof Error ? error : new Error(String(error));
      } finally {
        deletePreparingCancel(acceptanceKey);
        useChatStore.getState().setThreadPreparing(threadId, false);
        deleteActiveRequest(acceptanceKey);
        clearHiddenIntentCalls(threadId);
        ended = true;
        const retainForReconciliation =
          result.status === 'unknown' && !result.accepted && !result.received;
        if (retainForReconciliation) {
          showMessage();
          markDelivery('confirming');
        } else if (getAcceptanceSink(acceptanceKey) === acceptanceSink)
          deleteAcceptanceSink(acceptanceKey);
        setThreadLoading(threadId, false);
        releaseTurn();
        if (result.received && !result.accepted)
          receiveTurn(result.connectionLost);
        if (result.accepted && result.connectionLost) {
          // Reloading history rediscovers the still-running turn and resumes
          // its stream, the same path a page refresh takes.
          useChatStore.getState().setHistoryLoaded(threadId, false);
        }
      }
    }
  };
  const dispatch = async (): Promise<AgentTurnResult> => {
    const preparation = resolveConversationPreparation(session);
    if (preparation.pending) {
      return { status: 'busy' };
    }
    if (
      preparation.binding.kind === 'external' &&
      (prompt.trim() || quotedComments?.length || isCanvasIntent(inputKind))
    ) {
      requestedCwd = conversationControlTarget(session).cwd;
      requestedPreferences = readDisplayedInitialPreferences(
        session.ownerCanvasId,
        session.threadId,
        preparation.binding.profileId,
      );
      try {
        releasePreparation = beginConversationRealization(session);
      } catch (error) {
        return {
          status: 'busy',
          error: error instanceof Error ? error : new Error(String(error)),
        };
      }
      try {
        await run();
      } finally {
        releasePreparation?.(requestDispatched);
      }
    } else {
      await run();
    }
    return result;
  };
  if (callbacks.waitUntilReady && sendNotReady(session)) {
    const key = turnKey(
      conversationRequestScope(conversationView, session.canvasId).canvasId,
      threadId,
    );
    if (
      selectThreadTurnPhase(useChatStore.getState(), threadId) !== 'idle' ||
      hasPreparingCancel(key)
    ) {
      return { status: 'busy' };
    }
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      // The store change also wakes the wait below.
      useChatStore.getState().setThreadPreparing(threadId, false);
    };
    setPreparingCancel(key, cancel);
    useChatStore.getState().setThreadPreparing(threadId, true);
    showMessage();
    try {
      while (!cancelled && sendNotReady(session)) {
        await waitForQueueChange(session);
      }
    } finally {
      if (getPreparingCancel(key) === cancel) {
        deletePreparingCancel(key);
      }
    }
    if (cancelled) {
      removeThreadMessage(threadId, userMessageId);
      return { status: 'stopped' };
    }
    if (callbacks.settingsPending) {
      prepared.settings = selectThreadSettings(
        useChatStore.getState(),
        threadId,
      );
    }
  }
  try {
    return await dispatch();
  } finally {
    // The turn ended before adopting the message it showed early; the caller
    // restores the draft, so the transcript must not keep a second copy.
    if (shown && !adopted) {
      removeThreadMessage(threadId, userMessageId);
      if (callbacks.retryOf) addMessage(threadId, callbacks.retryOf);
      useChatStore.getState().setThreadPreparing(threadId, false);
    }
    if (
      requestDispatched &&
      !result.accepted &&
      !result.received &&
      (result.status === 'stopped' || result.status === 'completed')
    )
      markDelivery();
  }
}

function removeThreadMessage(threadId: string, messageId: string): void {
  const chat = useChatStore.getState();
  chat.setMessages(
    threadId,
    selectThreadMessages(chat, threadId).filter(
      (message) => message.id !== messageId,
    ),
  );
}

/**
 * Send the queued turn `turnId` as a steer. An agent that takes input
 * mid-turn gets the message in place and the turn carries on. Otherwise the
 * running turn is interrupted and the message, which sits at the queue head,
 * goes out as the next turn.
 */
export async function steerAgentTurn(
  session: ChatSession,
  turnId: string,
): Promise<void> {
  // A second click while the first is being decided must not steer twice.
  const attempt = beginSteerAttempt(
    turnId,
    turnKey(session.ownerCanvasId, session.threadId),
  );
  if (!attempt) return;
  if (hasServerInbox(session)) {
    const turn = selectThreadQueuedTurns(
      useChatStore.getState(),
      session.threadId,
    ).find(
      (item) =>
        item.id === turnId &&
        item.prepared.session.ownerCanvasId === session.ownerCanvasId,
    );
    let queued = false;
    try {
      if (!turn) return;
      if (!turn.serverOwned)
        await submitQueuedAgentTurn(turn.prepared, turnId, false);
      if (attempt.aborted) return;
      const result = await agentInboxApi.steer(
        session.ownerCanvasId,
        session.threadId,
        turnId,
      );
      queued = result.outcome === 'queued' && !attempt.aborted;
      await refreshServerInbox(session);
    } catch (error) {
      console.error('Inbox steer failed', error);
      toast(error instanceof Error ? error.message : String(error), {
        tone: 'danger',
      });
    } finally {
      if (turn && !queued)
        useChatStore.getState().clearQueuedTurnSteer(session.threadId, turnId);
      endSteerAttempt(turnId);
    }
    return;
  }
  const { threadId, ownerCanvasId, conversationView } = session;
  // Nothing may go out as an ordinary turn while the steer is being decided.
  const release = holdAgentTurnQueue(session);
  try {
    const turn = selectThreadQueuedTurns(
      useChatStore.getState(),
      threadId,
    ).find((item) => item.id === turnId);
    if (turn?.status === 'pending' && isPlainSteerTurn(turn.prepared)) {
      const outcome = await steerAcpThread(
        threadId,
        { text: turn.prepared.content },
        conversationRequestScope(conversationView, ownerCanvasId).canvasId,
      ).then(
        (response) => response.outcome,
        () => 'failed' as const,
      );
      if (outcome === 'injected') {
        const chat = useChatStore.getState();
        chat.removeQueuedTurn(threadId, turnId);
        // The stream's echo usually arrives first and has shown it already.
        if (claimSteerFromResponse(threadId, turn.prepared.content))
          chat.addMessage(threadId, createAgentTurnUserMessage(turn.prepared));
        return;
      }
      if (outcome === 'failed') {
        // No answer: the agent may well have taken it, so it is neither sent
        // again nor interrupted for. The stream tells which happened.
        const chat = useChatStore.getState();
        if (streamShowedSteer(threadId, turn.prepared.content))
          chat.removeQueuedTurn(threadId, turnId);
        else chat.markQueuedTurnSteerAmbiguous(threadId, turnId);
        return;
      }
    }
    if (attempt.aborted) return;
    beginSteering(threadId);
    useChatStore.getState().setQueuePaused(threadId, false);
    stopAgentTurn(session, { steerTurnId: turnId });
  } finally {
    endSteerAttempt(turnId);
    release();
  }
}

export function stopAgentTurn(
  session: ChatSession,
  options: { steerTurnId?: string } = {},
): void {
  const { threadId, ownerCanvasId, conversationView } = session;
  if (!options.steerTurnId) {
    for (const id of cancelSteerAttempts(turnKey(ownerCanvasId, threadId)))
      useChatStore.getState().clearQueuedTurnSteer(threadId, id);
  }
  // One Stop in flight per thread; the pending one decides the outcome.
  if (selectThreadTurnPhase(useChatStore.getState(), threadId) === 'stopping') {
    // A steer riding on that Stop shares its fate if it fails.
    if (options.steerTurnId) awaitStopForSteer(threadId, options.steerTurnId);
    return;
  }
  if (!options.steerTurnId) {
    noteExplicitStop(threadId);
    useChatStore.getState().setQueuePaused(threadId, true);
  }
  const { addMessage, updateMessage, setThreadLoading } =
    useChatStore.getState();
  // Stop this session's thread. Keep the local subscription and claim alive
  // until the server confirms the outcome: a transport failure is ambiguous
  // and the original stream is then the reconciliation channel.
  const tid = threadId;
  const userMessageId = [...selectThreadMessages(useChatStore.getState(), tid)]
    .reverse()
    .find((message) => message.role === 'user')?.id;
  const scopedCanvasId = conversationRequestScope(
    conversationView,
    ownerCanvasId,
  ).canvasId;
  const key = turnKey(scopedCanvasId, tid);
  const cancelPreparation = getPreparingCancel(key);
  if (cancelPreparation) {
    cancelPreparation();
    return;
  }
  const sink = getAcceptanceSink(key);
  const requestId = getActiveRequest(key) ?? sink?.requestId;
  // Answer the click at once; the server settles the turn later. Every
  // outcome below clears this, so a failed Stop falls back to running.
  useChatStore.getState().setThreadStopping(tid, true);
  void agentApi
    .stopThread(
      tid,
      scopedCanvasId,
      requestId,
      ...(options.steerTurnId ? (['steer'] as const) : []),
    )
    .then((response) => {
      takeSteersAwaitingStop(tid);
      useChatStore.getState().setThreadStopping(tid, false);
      // A late Stop response must never settle a replacement request.
      const currentRequestId =
        getActiveRequest(key) ?? getAcceptanceSink(key)?.requestId;
      if (requestId !== currentRequestId) return;
      const reconciled = !!requestId && response.request?.id === requestId;
      if (!response.stopped && !reconciled) {
        // Nothing was running any more: the steer is an ordinary next turn.
        endSteering(threadId);
        return;
      }
      if (response.acceptance) {
        observeAgentTurnAcceptance(scopedCanvasId, response.acceptance);
      } else if (reconciled && response.request?.accepted && sink) {
        deleteAcceptanceSink(key);
        sink.accept({ requestId: sink.requestId });
      } else {
        rejectAgentTurnAcceptance(scopedCanvasId, tid);
      }
      abortAgentStreamClaim(scopedCanvasId, tid);
      if (userMessageId) {
        settleTurnInkInterpretation(
          { threadId: tid, assistantId: '', userMessageId },
          'interrupted',
        );
      }
      clearHiddenIntentCalls(tid);
      setThreadLoading(tid, false);
      if (reconciled && response.request?.accepted && !response.stopped) {
        useChatStore.getState().setHistoryLoaded(tid, false);
      }

      // A steer that fell back to interrupting is not an interruption the
      // user asked for; the server records it as 'steered' and history
      // shows no status row, so neither does the live view.
      if (!options.steerTurnId) {
        addMessage(tid, {
          id: createId('status'),
          role: 'status',
          status: 'interrupted',
          localOnly: reconciled && response.request?.accepted === false,
        });
      }

      // Mark any still-pending tool parts as cancelled so the renderer
      // can drop spinners / show a definitive end state.
      const msgs = selectThreadMessages(useChatStore.getState(), tid);
      for (const msg of msgs) {
        if (msg.role !== 'assistant') continue;
        const hasInflight = msg.segments.some(
          (s) =>
            s.kind === 'tool' &&
            (s.status === 'pending' || s.status === 'in_progress'),
        );
        if (!hasInflight) continue;
        updateMessage(tid, msg.id, (m) => {
          if (m.role !== 'assistant') return m;
          return {
            ...m,
            segments: m.segments.map((s) => {
              if (s.kind !== 'tool') return s;
              if (s.status !== 'pending' && s.status !== 'in_progress')
                return s;
              return { ...s, status: 'failed' };
            }),
          };
        });
      }
    })
    .catch((error) => {
      useChatStore.getState().setThreadStopping(tid, false);
      // The turn keeps running and the steer stays queued: it must not keep
      // exempting this turn's failure from pausing the queue.
      // Only the steers that waited on this Stop: another may still be
      // awaiting its own answer.
      const failedSteers = [
        ...(options.steerTurnId ? [options.steerTurnId] : []),
        ...takeSteersAwaitingStop(tid),
      ];
      if (failedSteers.length) {
        endSteering(threadId);
        for (const id of failedSteers)
          useChatStore.getState().clearQueuedTurnSteer(threadId, id);
      }
      toast(i18n.t('chat.stopFailed'), { tone: 'danger' });
      console.error(
        `Failed to confirm stop for Agent thread ${tid}; continuing to monitor the active stream.`,
        error,
      );
    });
}
