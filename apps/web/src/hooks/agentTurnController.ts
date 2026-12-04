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
import {
  readInkInterpretation,
  settleInkInterpretation,
} from '@huabu/shared/ink-interpretation';

import { AgentTurnFailedError, ApiError } from '@/api/_client';
import { steerAcpThread } from '@/api/acp';
import { agentApi, type AgentStreamCallbacks } from '@/api/agent';
import { useAcpThreadChangesStore } from '@/store/acpThreadChangesStore';
import useCanvasStore, {
  saveCanvasForSubmission,
  type AgentSourceSelection,
} from '@/store/canvasStore';
import {
  selectThreadBinding,
  selectThreadIsLoading,
  selectThreadMessages,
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
  useConversationPreparationStore,
} from '@/store/conversationPreparation';
import {
  invalidateConversationTitle,
  refreshConversationTitleAfterStream,
} from '@/store/conversationTitleStore';
import { useGesturePreviewStore } from '@/store/gesturePreviewStore';
import { isPageUnloading, pageLifecycle } from '@/utils/pageLifecycle';

import { readDisplayedInitialPreferences } from './acpSessionMetaCache';
import {
  abortAgentStreamClaim,
  claimAgentStream,
  hasAgentStreamClaim,
  subscribeAgentStreamRelease,
} from './agentStreamCoordinator';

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

// ==================== Pure Utility Functions ====================

/**
 * Parse a tool result string into a proper ToolResponse.
 *
 * The server already wraps every tool result in a
 * `{ tool, status, ... }` envelope (see
 * apps/server/src/modules/agent/agent.service.ts). We accept that
 * envelope verbatim, accept bare JSON values as `{ status: 'success',
 * data }`, and treat parse failures as an error envelope so a
 * malformed payload can never masquerade as a successful tool result
 * (which would mislead canvas-write style tools that downstream code
 * applies blind).
 */
function parseToolResponse(
  toolName: string,
  raw: string | undefined,
): ToolResponse<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      'tool' in parsed &&
      'status' in parsed
    ) {
      return parsed as ToolResponse<string, unknown>;
    }
    // Valid JSON but not the standard envelope — treat as a successful
    // result whose payload IS the parsed value.
    return { tool: toolName, status: 'success', data: parsed };
  } catch (err) {
    // Truncate the raw text in the error message to keep the chat
    // bubble readable; the full raw value is preserved on `data.raw`
    // for debugging.
    const preview = raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
    console.error(
      '[useAgentStream] tool result was not valid JSON',
      toolName,
      err,
    );
    return {
      tool: toolName,
      status: 'error',
      error: `Tool returned non-JSON output: ${preview}`,
      data: { raw },
    } as ToolResponse<string, unknown>;
  }
}

/**
 * Normalize an internal tool's success payload before it gets
 * shallow-merged with the call args on `data.data`.
 *
 * Most tools return an object payload that merges cleanly, but
 * `snapshot_nodes` returns a bare array (`SnapshotEntry[]`) — spreading
 * that into the args object would corrupt the merge with numeric keys.
 * Wrap it under `snapshots` so the rich renderer (`SnapshotNodesCard`)
 * can read a stable shape.
 */
function normalizeInternalToolResultData(
  toolName: string,
  data: unknown,
): Record<string, unknown> {
  if (toolName === 'snapshot_nodes' && Array.isArray(data)) {
    return { snapshots: data };
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  return {};
}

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

/**
 * Subset of `AgentStreamEvent` the ACP session-meta sink consumes.
 * Kept structural (not imported from the hook file) so the sink stays
 * decoupled from this module's other concerns.
 */
export type AcpSessionMetaStreamEvent = Extract<
  AgentStreamEvent,
  {
    type:
      | 'session_mode_update'
      | 'config_options_update'
      | 'session_info_update'
      | 'session_usage_update';
  }
>;

type AcpSessionMetaSink = (event: AcpSessionMetaStreamEvent) => void;
const acpSessionMetaSinks = new Map<string, AcpSessionMetaSink>();
interface TurnAcceptanceSink {
  requestId: string;
  afterTurnStartSeq: number;
  accept: (accepted: AgentTurnAcceptance) => void;
  reject: () => void;
}
const turnAcceptanceSinks = new Map<string, TurnAcceptanceSink>();
const preparingTurnCancellations = new Map<string, () => void>();
const activeTurnRequests = new Map<string, string>();
const latestAcceptanceSeqByThread = new Map<string, number>();
const hiddenInkIntentToolCalls = new Map<
  string,
  { messageId?: string; rawInput?: unknown; rawOutput?: unknown }
>();

function hiddenToolKey(ctx: StreamEventContext, toolCallId: string): string {
  return `${ctx.threadId}\0${ctx.assistantId}\0${toolCallId}`;
}

function clearHiddenIntentCalls(threadId: string): void {
  const prefix = `${threadId}\0`;
  for (const key of hiddenInkIntentToolCalls.keys()) {
    if (key.startsWith(prefix)) hiddenInkIntentToolCalls.delete(key);
  }
}

export function clearInkInterpretationStream(ctx: StreamEventContext): void {
  const prefix = `${ctx.threadId}\0${ctx.assistantId}\0`;
  for (const key of hiddenInkIntentToolCalls.keys()) {
    if (key.startsWith(prefix)) hiddenInkIntentToolCalls.delete(key);
  }
}

function owningUserMessage(ctx: StreamEventContext) {
  const messages = selectThreadMessages(useChatStore.getState(), ctx.threadId);
  if (ctx.userMessageId) {
    return messages.find(
      (message) => message.id === ctx.userMessageId && message.role === 'user',
    );
  }
  const assistantIndex = messages.findIndex(
    (message) => message.id === ctx.assistantId,
  );
  const preceding =
    assistantIndex < 0 ? messages : messages.slice(0, assistantIndex);
  return [...preceding].reverse().find((message) => message.role === 'user');
}

export function settleTurnInkInterpretation(
  ctx: StreamEventContext,
  outcome: 'done' | 'error' | 'interrupted',
): void {
  const owner = owningUserMessage(ctx);
  if (owner?.role !== 'user' || !isCanvasIntent(owner.inputKind)) return;
  useChatStore.getState().updateMessage(ctx.threadId, owner.id, (message) => {
    if (message.role !== 'user') return message;
    const inkInterpretation = settleInkInterpretation(
      message.inkInterpretation,
      outcome,
    );
    return inkInterpretation === message.inkInterpretation
      ? message
      : { ...message, inkInterpretation };
  });
}

export function inkTurnOutcome(
  stopReason: string | undefined,
): 'done' | 'error' | 'interrupted' {
  return stopReason === 'aborted' || stopReason === 'cancelled'
    ? 'interrupted'
    : stopReason === 'error'
      ? 'error'
      : 'done';
}

function updateHiddenInkReport(
  ctx: StreamEventContext,
  toolCallId: string,
  data: { rawOutput?: unknown; status?: string },
): boolean {
  const hidden = hiddenInkIntentToolCalls.get(hiddenToolKey(ctx, toolCallId));
  if (!hidden) return false;
  hidden.rawOutput = data.rawOutput ?? hidden.rawOutput;
  if (data.status !== 'completed' && data.status !== 'failed') return true;
  const output =
    hidden.rawOutput === undefined
      ? null
      : parseToolResponse(
          'report_ink_intent',
          typeof hidden.rawOutput === 'string'
            ? hidden.rawOutput
            : JSON.stringify(hidden.rawOutput),
        );
  const report =
    readInkInterpretation(hidden.rawOutput) ??
    readInkInterpretation(hidden.rawInput);
  const interpretation =
    data.status === 'completed' && output?.status !== 'error' && report
      ? report
      : { state: 'failed' as const };
  if (hidden.messageId) {
    useChatStore
      .getState()
      .updateMessage(ctx.threadId, hidden.messageId, (message) =>
        message.role === 'user' &&
        message.inkInterpretation?.state !== 'reported' &&
        message.inkInterpretation?.state !== 'legacy'
          ? { ...message, inkInterpretation: interpretation }
          : message,
      );
  }
  // Retain the hidden identity until turn cleanup, including late output updates.
  return true;
}

function turnKey(canvasId: string, threadId: string): string {
  return `${canvasId}\0${threadId}`;
}

export function observeAgentTurnAcceptance(
  canvasId: string,
  accepted: AgentTurnAccepted,
): void {
  const key = turnKey(canvasId, accepted.threadId);
  const latestSeq = latestAcceptanceSeqByThread.get(key) ?? 0;
  if (accepted.turnStartSeq <= latestSeq) return;
  latestAcceptanceSeqByThread.set(key, accepted.turnStartSeq);
  const sink = turnAcceptanceSinks.get(key);
  if (accepted.requestId && sink?.requestId !== accepted.requestId) return;
  if (!sink || accepted.turnStartSeq <= sink.afterTurnStartSeq) return;
  sink.accept(accepted);
  if (turnAcceptanceSinks.get(key) === sink) {
    turnAcceptanceSinks.delete(key);
  }
}

function rejectAgentTurnAcceptance(canvasId: string, threadId: string): void {
  const key = turnKey(canvasId, threadId);
  const sink = turnAcceptanceSinks.get(key);
  if (!sink) return;
  turnAcceptanceSinks.delete(key);
  try {
    sink.reject();
  } catch (error) {
    console.error('Agent acceptance rejection callback failed', error);
  }
}

export function hasUnreconciledAgentTurn(
  canvasId: string,
  threadId: string,
): boolean {
  const key = turnKey(canvasId, threadId);
  return turnAcceptanceSinks.has(key) && !activeTurnRequests.has(key);
}

export async function reconcileAgentTurnAfterReconnect(
  canvasId: string,
  threadId: string,
): Promise<void> {
  const key = turnKey(canvasId, threadId);
  const sink = turnAcceptanceSinks.get(key);
  if (!sink || activeTurnRequests.has(key)) return;
  const response = await agentApi.stopThread(
    threadId,
    canvasId,
    sink.requestId,
  );
  if (turnAcceptanceSinks.get(key) !== sink) return;
  if (response.request?.id !== sink.requestId) {
    throw new Error(
      'Agent request reconciliation returned no matching request',
    );
  }
  // An accepted request is an ordinary turn: the queue follows it unless that
  // turn's own failure paused it. One the server never received pauses the
  // queue as it is rejected below.
  if (response.request.accepted) {
    turnAcceptanceSinks.delete(key);
    sink.accept({ requestId: sink.requestId });
  } else {
    rejectAgentTurnAcceptance(canvasId, threadId);
  }
}

export function resetAgentTurnAcceptanceObserversForTests(): void {
  turnAcceptanceSinks.clear();
  preparingTurnCancellations.clear();
  activeTurnRequests.clear();
  latestAcceptanceSeqByThread.clear();
  hiddenInkIntentToolCalls.clear();
  queueHolds.clear();
  steeringThreads.clear();
  pendingSteerEchoes.clear();
}

export function registerAcpSessionMetaSink(
  threadId: string,
  sink: AcpSessionMetaSink,
): () => void {
  acpSessionMetaSinks.set(threadId, sink);
  return () => {
    if (acpSessionMetaSinks.get(threadId) === sink) {
      acpSessionMetaSinks.delete(threadId);
    }
  };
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
    settleTurnInkInterpretation(
      ctx,
      inkTurnOutcome(event.data.meta?.stopReason),
    );
    state.markTurnCompleted(ctx.threadId, ctx.assistantId);
  } else if (event.type === 'error') {
    settleTurnInkInterpretation(ctx, 'error');
  } else if (event.type === 'user_steer') {
    const echoes = pendingSteerEchoes.get(ctx.threadId);
    if (echoes?.[0] === event.data.content) {
      echoes.shift();
    } else {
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
    if (data.internalToolName === 'report_ink_intent') {
      const owner = owningUserMessage(ctx);
      hiddenInkIntentToolCalls.set(hiddenToolKey(ctx, data.toolCallId), {
        rawInput: data.rawInput,
        ...(owner?.role === 'user' && isCanvasIntent(owner.inputKind)
          ? { messageId: owner.id }
          : {}),
      });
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
    ensureAssistantMessage(ctx);
    // An internal tool's completion arrives as a `tool_call_update`
    // carrying `rawOutput` (the JSON-stringified `ToolResponse`). The
    // update event itself has no tool name — recover it from the part
    // the originating `tool_call` already created (variant fixes it).
    const assistantMsg = ownerMessages.find((m) => m.id === ctx.assistantId);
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
      applyInternalToolResult(ctx, data.toolCallId, internalToolName, rawText);
    } else {
      upsertAssistantToolPart(
        ctx.threadId,
        ctx.assistantId,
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
    acpSessionMetaSinks.get(ctx.threadId)?.(event);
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

export type AgentTurnAccepted = Parameters<
  NonNullable<AgentStreamCallbacks['onAccepted']>
>[0];

type AgentTurnAcceptance = AgentTurnAccepted | { requestId: string };

export interface AgentTurnCallbacks {
  queuedTurnId?: string;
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
  if (canvas.canvasId !== scope.canvasId) {
    throw new ConversationIntegrityError('Source Canvas is no longer active');
  }
  const captured = selection ?? {
    nodeIds: canvas.nodes
      .filter((node) => node.selected)
      .map((node) => node.id),
    strokeSelection: useGesturePreviewStore.getState().sketchStrokeSelection,
  };
  return {
    canvasId: scope.canvasId,
    canvasContext: canvas.getAgentChatContext({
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
  // Set while a message is displayed ahead of dispatch; cleared once `run`
  // adopts it as the turn's user message.
  let shownMessage: Extract<ChatMessage, { role: 'user' }> | undefined;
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
    if (turnAcceptanceSinks.has(acceptanceKey)) {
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
    preparingTurnCancellations.set(acceptanceKey, () =>
      abortAgentStreamClaim(requestScope.canvasId, threadId),
    );
    const requestId = createId('request');
    activeTurnRequests.set(acceptanceKey, requestId);
    useChatStore.getState().setThreadPreparing(threadId, true);
    const userMessage = shownMessage ?? createAgentTurnUserMessage(prepared);
    userMessage.queuedTurnId = callbacks.queuedTurnId;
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
          saveCanvasForSubmission(requestScope.canvasId),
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
      if (callbacks.queuedTurnId) addMessage(threadId, userMessage);
      addMessage(threadId, {
        id: createId('status'),
        role: 'status',
        status: 'error',
        detail: result.error.message,
      });
      return;
    } finally {
      if (
        result.error ||
        streamClaim.signal.aborted ||
        callbacks.canDispatch?.() === false
      ) {
        preparingTurnCancellations.delete(acceptanceKey);
        useChatStore.getState().setThreadPreparing(threadId, false);
        activeTurnRequests.delete(acceptanceKey);
        releaseTurn();
      }
    }
    setThreadLastAction(threadId, agentMode);
    callbacks.onStarted?.();

    const userMessageId = userMessage.id;
    // A message shown while waiting for readiness is already in the transcript.
    if (shownMessage) shownMessage = undefined;
    else addMessage(threadId, userMessage);

    setThreadLoading(threadId, true);

    const assistantId = createId('message');
    const streamContext = { threadId, assistantId, userMessageId };
    let eventContext: StreamEventContext | undefined;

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
    const refreshAfterLifecycle = async () => {
      if (!conversationView) return;
      await useAcpThreadChangesStore
        .getState()
        .load(
          conversationView.conversationOwner.canvasId,
          conversationView.conversationOwner.threadId,
        );
    };

    // Set once this send has ended. A sink that outlives it belongs to a send
    // whose delivery is being confirmed.
    let ended = false;
    /** Record on the sent message what is known of its delivery. */
    const markDelivery = (delivery: 'confirming' | 'undelivered') =>
      useChatStore
        .getState()
        .updateMessage(threadId, userMessageId, (message) =>
          message.role === 'user' ? { ...message, delivery } : message,
        );
    const acceptTurn = (accepted: AgentTurnAcceptance) => {
      if (result.accepted) return;
      result.accepted = accepted;
      // Confirmed after the send ended: history holds the turn, so the local
      // copy gives way to it.
      if (ended) removeThreadMessage(threadId, userMessageId);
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
    const acceptanceSink: TurnAcceptanceSink = {
      requestId,
      afterTurnStartSeq: latestAcceptanceSeqByThread.get(acceptanceKey) ?? 0,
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
    turnAcceptanceSinks.set(acceptanceKey, acceptanceSink);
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
      preparingTurnCancellations.delete(acceptanceKey);
      useChatStore.getState().setThreadPreparing(threadId, false);
      releasePreparation?.();
      releasePreparation = undefined;
      await agentApi.streamMessage(
        prompt,
        threadId,
        agentMode,
        {
          onAccepted: (accepted) => {
            observeAgentTurnAcceptance(requestScope.canvasId, accepted);
          },
          onEvent: (event: AgentStreamEvent) => {
            if (streamClaim.signal.aborted) return;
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
          reasoningEffort: prepared.settings.reasoningEffort ?? undefined,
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
        }
        if (requestDispatched) await refreshAfterLifecycle();
      } catch (error) {
        console.error('Failed to refresh Agent turn presentation', error);
        result.error ??=
          error instanceof Error ? error : new Error(String(error));
      } finally {
        preparingTurnCancellations.delete(acceptanceKey);
        useChatStore.getState().setThreadPreparing(threadId, false);
        activeTurnRequests.delete(acceptanceKey);
        clearHiddenIntentCalls(threadId);
        ended = true;
        const retainForReconciliation =
          result.status === 'unknown' && !result.accepted;
        if (retainForReconciliation) markDelivery('confirming');
        else if (turnAcceptanceSinks.get(acceptanceKey) === acceptanceSink)
          turnAcceptanceSinks.delete(acceptanceKey);
        setThreadLoading(threadId, false);
        releaseTurn();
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
    const thread = useChatStore.getState().threadsById[threadId];
    if (
      thread?.isStreaming ||
      thread?.isPreparing ||
      preparingTurnCancellations.has(key)
    ) {
      return { status: 'busy' };
    }
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      // The store change also wakes the wait below.
      useChatStore.getState().setThreadPreparing(threadId, false);
    };
    preparingTurnCancellations.set(key, cancel);
    useChatStore.getState().setThreadPreparing(threadId, true);
    shownMessage = createAgentTurnUserMessage(prepared);
    addMessage(threadId, shownMessage);
    try {
      while (!cancelled && sendNotReady(session)) {
        await waitForQueueChange(session);
      }
    } finally {
      if (preparingTurnCancellations.get(key) === cancel) {
        preparingTurnCancellations.delete(key);
      }
    }
    if (cancelled) {
      removeThreadMessage(threadId, shownMessage.id);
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
    if (shownMessage) {
      removeThreadMessage(threadId, shownMessage.id);
      useChatStore.getState().setThreadPreparing(threadId, false);
    }
  }
}

/**
 * True while the thread cannot take a send: a mounted composer reports a
 * transient state, a control is pending, or a failed history load awaits the
 * user's retry (whether or not the panel that reported it is still mounted).
 */
function sendNotReady(session: ChatSession): boolean {
  return (
    queueHolds.has(session.threadId) ||
    !!useChatStore.getState().threadsById[session.threadId]?.historyError ||
    resolveConversationPreparation(session).pending
  );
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
 * Threads whose running turn is being interrupted to make room for a steer.
 * Unlike an explicit Stop, this interruption keeps the queue running: the
 * steer is its head and goes out the moment the thread is free.
 */
const steeringThreads = new Set<string>();

/**
 * Messages already shown after a successful in-place steer. The stream then
 * echoes the same message in its turn; the echo is matched against this list
 * instead of being shown twice.
 */
const pendingSteerEchoes = new Map<string, string[]>();

/**
 * Whether a turn is plain text the agent can take mid-turn as it is. Context
 * the user attached or selected would be lost on that path, so those turns
 * interrupt the running one instead.
 */
function isPlainSteerTurn(prepared: PreparedAgentTurn): boolean {
  return (
    prepared.agentBinding.kind === 'external' &&
    prepared.inputKind === 'text' &&
    !!prepared.content.trim() &&
    !prepared.quotedComments?.length &&
    !prepared.attachments?.length &&
    !prepared.invokedSkills?.length &&
    !prepared.inkResources?.length &&
    prepared.sources.canvasContext.selectedNodes.length === 0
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
        pendingSteerEchoes.set(threadId, [
          ...(pendingSteerEchoes.get(threadId) ?? []),
          turn.prepared.content,
        ]);
        chat.addMessage(threadId, createAgentTurnUserMessage(turn.prepared));
        return;
      }
    }
    steeringThreads.add(threadId);
    useChatStore.getState().setQueuePaused(threadId, false);
    stopAgentTurn(session, { steer: true });
  } finally {
    release();
  }
}

export function stopAgentTurn(
  session: ChatSession,
  options: { steer?: boolean } = {},
): void {
  const { threadId, ownerCanvasId, conversationView } = session;
  if (!options.steer) useChatStore.getState().setQueuePaused(threadId, true);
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
  const cancelPreparation = preparingTurnCancellations.get(key);
  if (cancelPreparation) {
    cancelPreparation();
    return;
  }
  const sink = turnAcceptanceSinks.get(key);
  const requestId = activeTurnRequests.get(key) ?? sink?.requestId;
  void agentApi
    .stopThread(tid, scopedCanvasId, requestId)
    .then((response) => {
      // A late Stop response must never settle a replacement request.
      const currentRequestId =
        activeTurnRequests.get(key) ?? turnAcceptanceSinks.get(key)?.requestId;
      if (requestId !== currentRequestId) return;
      const reconciled = !!requestId && response.request?.id === requestId;
      if (!response.stopped && !reconciled) {
        // Nothing was running any more: the steer is an ordinary next turn.
        steeringThreads.delete(threadId);
        return;
      }
      if (response.acceptance) {
        observeAgentTurnAcceptance(scopedCanvasId, response.acceptance);
      } else if (reconciled && response.request?.accepted && sink) {
        turnAcceptanceSinks.delete(key);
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

      addMessage(tid, {
        id: createId('status'),
        role: 'status',
        status: 'interrupted',
        localOnly: reconciled && response.request?.accepted === false,
      });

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
      console.error(
        `Failed to confirm stop for Agent thread ${tid}; continuing to monitor the active stream.`,
        error,
      );
    });
}

const drainingQueues = new Set<string>();
const queueHolds = new Map<string, Set<symbol>>();
const queueHoldListeners = new Set<() => void>();
const QUEUE_RECHECK_MS = 1000;
const THREAD_BUSY_RETRY_MS = 2000;

/**
 * The turn is known to have ended badly (agent error, rejection, interruption).
 * A lost connection, an unanswered send or a still-busy thread is not a
 * failure: the turn may be fine, so the queue waits instead.
 */
function agentTurnFailed(result: AgentTurnResult): boolean {
  if (result.status === 'busy' || isThreadBusyError(result.error)) return false;
  // No answer either way, a 5xx included: its delivery is being confirmed, and
  // a pause here would outlast a confirmation that it arrived.
  if (result.status === 'unknown' && !result.accepted) return false;
  if (result.completedNormally === false) return true;
  return !!result.error && !result.connectionLost;
}

/** Keep the rest of the queue back once a turn is known to have failed. */
export function pauseAgentTurnQueueAfterFailure(threadId: string): void {
  // The turn ended because a steer interrupted it, not because it failed.
  if (steeringThreads.has(threadId)) return;
  const chat = useChatStore.getState();
  if (selectThreadQueuedTurns(chat, threadId).length) {
    chat.setQueuePaused(threadId, true);
  }
}

function isThreadBusyError(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'thread_busy';
}

/**
 * Keep queued turns from being sent while the composer's surface is not ready
 * (history reloading, settings being saved). Releasing the hold sends them.
 */
export function holdAgentTurnQueue(
  session: Pick<ChatSession, 'threadId' | 'ownerCanvasId'>,
): () => void {
  const { threadId } = session;
  const token = Symbol('queue-hold');
  const holds = queueHolds.get(threadId) ?? new Set<symbol>();
  holds.add(token);
  queueHolds.set(threadId, holds);
  return () => {
    if (!holds.delete(token)) return;
    if (holds.size === 0 && queueHolds.get(threadId) === holds) {
      queueHolds.delete(threadId);
    }
    for (const listener of queueHoldListeners) listener();
    settleAgentTurnQueue(session);
  };
}

/** Resolves on the next state change that may let the queue advance. */
function waitForQueueChange(
  session: Pick<ChatSession, 'threadId' | 'ownerCanvasId'>,
): Promise<void> {
  return new Promise((resolve) => {
    const cleanups: Array<() => void> = [];
    const done = () => {
      for (const cleanup of cleanups.splice(0)) cleanup();
      resolve();
    };
    // Acceptance reconciliation has no change signal; the timer covers it.
    const timer = setTimeout(done, QUEUE_RECHECK_MS);
    cleanups.push(
      () => clearTimeout(timer),
      useChatStore.subscribe(done),
      useConversationPreparationStore.subscribe(done),
      subscribeAgentStreamRelease(
        session.ownerCanvasId,
        session.threadId,
        done,
      ),
    );
    queueHoldListeners.add(done);
    cleanups.push(() => queueHoldListeners.delete(done));
  });
}

/**
 * Called after the stream claim and preparation lease have been released.
 * Queued turns are sent as soon as the thread is idle. A turn known to have
 * failed has already paused the queue by then, as has an explicit Stop.
 */
export function settleAgentTurnQueue(
  session: Pick<ChatSession, 'threadId' | 'ownerCanvasId'>,
): void {
  const chat = useChatStore.getState();
  if (!selectThreadQueuedTurns(chat, session.threadId).length) return;
  void drainAgentTurnQueue(session);
}

export function resumeAgentTurnQueue(session: ChatSession): void {
  useChatStore.getState().setQueuePaused(session.threadId, false);
  void drainAgentTurnQueue(session);
}

async function drainAgentTurnQueue(
  session: Pick<ChatSession, 'threadId' | 'ownerCanvasId'>,
): Promise<void> {
  const { threadId, ownerCanvasId } = session;
  const key = turnKey(ownerCanvasId, threadId);
  if (drainingQueues.has(key)) return;
  drainingQueues.add(key);
  try {
    while (true) {
      const chat = useChatStore.getState();
      const thread = chat.threadsById[threadId];
      const next = thread?.queuedTurns[0];
      if (!next || thread.queuePaused) return;
      if (next.status !== 'pending') {
        // Left mid-send by a failure of the queue itself; whether it went is
        // not known, so it is never resent automatically.
        chat.setQueuePaused(threadId, true);
        return;
      }
      if (
        sendNotReady(next.prepared.session) ||
        // A turn is in progress, including a direct send waiting to go first.
        !!thread.isPreparing ||
        selectThreadIsLoading(chat, threadId) ||
        hasAgentStreamClaim(ownerCanvasId, threadId) ||
        turnAcceptanceSinks.has(key)
      ) {
        // Not ready yet: wait rather than making the user resume by hand.
        await waitForQueueChange(session);
        continue;
      }
      chat.setQueuedTurnStatus(threadId, next.id, 'sending');
      if (next.steer) steeringThreads.delete(threadId);
      const reject = () => {
        const current = useChatStore.getState();
        current.setQueuedTurnStatus(threadId, next.id, 'pending');
        current.setQueuePaused(threadId, true);
      };
      try {
        const prepared = next.settingsPending
          ? {
              ...next.prepared,
              settings: selectThreadSettings(useChatStore.getState(), threadId),
            }
          : next.prepared;
        const result = await executeAgentTurn(prepared, {
          queuedTurnId: next.id,
          onAccepted: () =>
            useChatStore.getState().removeQueuedTurn(threadId, next.id),
          onAcceptanceRejected: reject,
        });
        if (!result.accepted) {
          if (result.status === 'busy' || isThreadBusyError(result.error)) {
            // A turn is still running, here or on the server. Try again once
            // it ends.
            useChatStore
              .getState()
              .setQueuedTurnStatus(threadId, next.id, 'pending');
            // A fixed delay: unrelated store updates must not shorten it.
            await new Promise((resolve) =>
              setTimeout(resolve, THREAD_BUSY_RETRY_MS),
            );
            continue;
          }
          if (result.status === 'unknown') {
            // Sent, and now in the conversation while its delivery is
            // confirmed like any other send. The queue waits for the answer.
            useChatStore.getState().removeQueuedTurn(threadId, next.id);
            continue;
          }
          if (!result.completedNormally) {
            reject();
            return;
          }
          // Older transports can complete without an acceptance envelope.
          useChatStore.getState().removeQueuedTurn(threadId, next.id);
        }
        if (result.status === 'stopped') {
          // A steer interrupted this turn on purpose; the queue carries on.
          if (steeringThreads.has(threadId)) continue;
          useChatStore.getState().setQueuePaused(threadId, true);
          return;
        }
      } catch (error) {
        reject();
        console.error('Failed to send queued Agent turn', error);
        useChatStore.getState().addMessage(threadId, {
          id: createId('status'),
          role: 'status',
          status: 'error',
          detail: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    }
  } catch (error) {
    useChatStore.getState().setQueuePaused(threadId, true);
    console.error('Failed to advance Agent queue', error);
    useChatStore.getState().addMessage(threadId, {
      id: createId('status'),
      role: 'status',
      status: 'error',
      detail: error instanceof Error ? error.message : String(error),
    });
  } finally {
    drainingQueues.delete(key);
  }
}
