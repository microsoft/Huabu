// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  MalformedTurnCursorError,
  StaleTurnCursorError,
} from '@agenetes/agenetes';

import {
  AGENT_HOST_SSE_EVENTS,
  AGENT_SSE_EVENTS,
  agentCanvasIdQuerySchema,
  agentHistoryPageParamsSchema,
  agentHistoryPageQuerySchema,
  agentHistoryTurnParamsSchema,
  agentHistoryTurnQuerySchema,
  agentRequestSchema,
  createId,
  forkThreadBodySchema,
  inboxParamsSchema,
  setChatThreadModelRequestSchema,
  setChatThreadReasoningEffortRequestSchema,
  stopThreadBodySchema,
} from '@huabu/shared';

import { resolveProfileSnapshot } from './acp/profile-snapshot.js';
import {
  AgentNodeBindingError,
  agentNodeBinding,
} from './agent-node-binding.js';
import { agentThreadResolver } from './agent-thread-resolver.js';
import conversationOwnerRoutes from './conversation-owner.route.js';
import conversationTitleRoutes from './conversation-title.route.js';
import { historyPosition } from './history-changes.js';
import { InkAgentModeError } from './ink-response.js';
import { ExternalAgentRealizationError } from '../agent/acp/external-agent-realization.js';
import {
  agenetes,
  EXTERNAL_DRIVER_KIND,
  INTERNAL_DRIVER_KIND,
} from '../agent/agenetes/drivers.js';
import { InkModelCapabilityError } from '../agent/agent-submission.js';
import { AgentThreadResolutionError } from '../agent/agent-thread-resolver.js';
import {
  AgentThreadBusyError,
  AgentRequestStoppedError,
  agentThreadService,
} from '../agent/agent-thread.service.js';
import {
  buildChatEnvelope,
  InkVisualPreparationError,
} from '../agent/conversation/envelope.js';
import { buildHistoryFromTurns } from '../agent/conversation/transcript/history.js';
import { getLLMModel } from '../agent/llm.js';
import { requireOwnAgentlet } from '../identity/agent-credentials.js';
import { getRequestIdentity } from '../identity/request.js';
import { isRestrictedRequest } from '../security/space-access.js';
import { canvasAcpNamespace } from '../workspace/paths.js';
import { acquireWorkspaceOperationLease } from '../workspace.js';

import type { ControlMsg, Namespace } from '@agenetes/protocol';
import type {
  AgentCanvasIdQuery,
  AgentHistoryPageParams,
  AgentHistoryPageQuery,
  AgentHistoryPageResponse,
  AgentHistoryTurnParams,
  AgentHistoryTurnQuery,
  AgentHistoryTurnResponse,
  AgentHostStreamEvent,
  AgentRequest,
  AgentStreamEvent,
  ApiResult,
  ChatHistoryItem,
  ChatHistoryResponse,
  ChatThreadSettingsResponse,
  ContextTokensResponse,
  ForkThreadBody,
  ForkThreadResponse,
  SetChatThreadSettingResponse,
  StopThreadResponse,
  StopThreadBody,
} from '@huabu/shared';
import type { FastifyPluginAsync } from 'fastify';

// ==================== Helpers ====================

function getOrCreateThreadId(value: unknown): string {
  if (typeof value === 'string' && value.trim().length > 0) return value;
  return createId('thread');
}

function streamWriter(raw: NodeJS.WritableStream) {
  let sequence = 0;
  return (event: { type: string; data: unknown }) => {
    raw.write(
      `id: ${++sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`,
    );
  };
}

// ==================== Route ====================

/**
 * Dispatch a {@link ControlMsg} to a built-in (internal) chat thread's
 * durable handle. Reuses the live Deployment handle when present, otherwise
 * rehydrates from the persisted record so the selection is still applied +
 * persisted. Guards against targeting an ACP thread or a thread that does
 * not exist yet (a brand-new conversation has no record until its first
 * turn; the client holds the pending selection until then).
 */
async function dispatchBuiltinControl(
  namespace: Namespace,
  threadId: string,
  msg: ControlMsg,
): Promise<
  { ok: true } | { ok: false; status: number; message: string; code: string }
> {
  const record = await agenetes.record(namespace, threadId);
  if (namespace.name) {
    const target = await agentThreadResolver.resolveAgentNode(
      namespace.name,
      threadId,
    );
    if (target) {
      try {
        await agentNodeBinding.confirm(target, { record: record ?? null });
      } catch (error) {
        if (error instanceof AgentNodeBindingError) {
          return {
            ok: false,
            status: 409,
            message: error.message,
            code: error.code,
          };
        }
        throw error;
      }
    }
  }
  if (!record) {
    return {
      ok: false,
      status: 404,
      message: `No built-in thread '${threadId}' to configure yet`,
      code: 'thread_not_found',
    };
  }
  if (record.spec.kind !== INTERNAL_DRIVER_KIND) {
    return {
      ok: false,
      status: 409,
      message: 'Per-thread model settings apply to the built-in agent only',
      code: 'not_builtin',
    };
  }
  const handle =
    agenetes.get(threadId, record.spec.namespace) ??
    (await agenetes.create(record.spec));
  const ack = await handle.control(msg);
  if (!ack.ok) {
    return {
      ok: false,
      status: 502,
      message: ack.error,
      code: ack.code ?? 'control_failed',
    };
  }
  return { ok: true };
}

/** Read a built-in thread's per-thread selection from its durable record. */
async function readBuiltinThreadSettings(
  namespace: Namespace,
  threadId: string,
): Promise<ChatThreadSettingsResponse> {
  const record = await agenetes.record(namespace, threadId);
  if (!record && namespace.name) {
    const target = await agentThreadResolver
      .resolveAgentNode(namespace.name, threadId)
      .catch(() => null);
    return {
      modelId: target?.launchOverrides?.model ?? null,
      reasoningEffort:
        (target?.launchOverrides
          ?.thoughtLevel as ChatThreadSettingsResponse['reasoningEffort']) ??
        null,
    };
  }
  const driverState = (record?.state?.driverState ?? {}) as {
    modelId?: unknown;
    reasoningEffort?: unknown;
  };
  return {
    modelId:
      typeof driverState.modelId === 'string' ? driverState.modelId : null,
    reasoningEffort:
      typeof driverState.reasoningEffort === 'string'
        ? (driverState.reasoningEffort as ChatThreadSettingsResponse['reasoningEffort'])
        : null,
  };
}

const agentRoutes: FastifyPluginAsync = async (
  fastify,
  _opts,
): Promise<void> => {
  fastify.get('/messages/:threadId/:messageId', async (request, reply) => {
    const params = inboxParamsSchema.safeParse(request.params);
    const query = agentCanvasIdQuerySchema.safeParse(request.query);
    if (!params.success || !params.data.messageId || !query.success)
      return reply.code(400).send({ message: 'Invalid message lookup' });
    const { threadId, messageId } = params.data;
    const canvasId = query.data.canvasId ?? '';
    if (canvasId)
      await agentThreadService.inbox.authorizeTarget(canvasId, threadId);
    else {
      const record = await agenetes.record(canvasAcpNamespace(''), threadId);
      if (record?.spec.kind === EXTERNAL_DRIVER_KIND) {
        const agentletId = (record.spec.spec as { agentletId?: string })
          .agentletId;
        if (agentletId) await requireOwnAgentlet(agentletId);
      }
    }
    return agentThreadService.messageStatus(canvasId, threadId, messageId);
  });
  // A Space grant permits Built-In conversations, but never control of an
  // external thread using the deployment's machine credential. Resolve both
  // the Question binding and persisted driver before any mutation runs.
  fastify.addHook('preHandler', async (request, reply) => {
    const identity = getRequestIdentity(request);
    if (!identity || request.method === 'GET' || request.method === 'HEAD')
      return;
    const params = request.params as { threadId?: string };
    const body = request.body as
      | { threadId?: string; canvasId?: string }
      | undefined;
    const query = request.query as { canvasId?: string };
    const threadId = params.threadId ?? body?.threadId;
    const canvasId = body?.canvasId ?? query.canvasId;
    if (!threadId || !canvasId) return;
    try {
      const record = await agenetes.record(
        canvasAcpNamespace(canvasId),
        threadId,
      );
      if (record?.spec.kind === EXTERNAL_DRIVER_KIND) {
        const agentletId = (record.spec.spec as { agentletId?: string })
          .agentletId;
        if (agentletId) await requireOwnAgentlet(agentletId);
      }
      // Only a Bubble user's private registry hides a bound Profile, and there
      // an unavailable one refuses Stop too: it is someone else's agent. The
      // unrestricted local caller finds a missing Profile in realization, as
      // it always has.
      if (record || !isRestrictedRequest(request)) return;
      const target = await agentThreadService.resolveExternalTarget(
        canvasId,
        threadId,
      );
      if (target && !(await resolveProfileSnapshot(target.binding.profileId)))
        return reply.code(403).send({
          message: 'Agent is unavailable to this user',
          code: 'AGENT_ACCESS_REQUIRED',
        });
    } catch (error) {
      // A Question node that no longer resolves (duplicated, emptied,
      // rebound) is the route's to report: starting a run refuses it, while
      // renaming, stopping or setting a model starts nothing external.
      if (error instanceof AgentThreadResolutionError) return;
      throw error;
    }
  });
  await fastify.register(conversationTitleRoutes);
  await fastify.register(conversationOwnerRoutes);

  fastify.get<{
    Params: AgentHistoryPageParams;
    Querystring: AgentHistoryPageQuery;
    Reply: ApiResult<AgentHistoryPageResponse>;
  }>('/history/:threadId/page', async function (request, reply) {
    const parsedParams = agentHistoryPageParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.code(400).send({
        message: parsedParams.error.issues[0]?.message ?? 'Invalid parameters',
        code: 'malformed_history_request',
      });
    }
    const parsedQuery = agentHistoryPageQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        message: parsedQuery.error.issues[0]?.message ?? 'Invalid query',
        code: 'malformed_history_request',
      });
    }

    const { threadId } = parsedParams.data;
    const { canvasId, limit, before, detailLevel } = parsedQuery.data;
    const namespace = canvasAcpNamespace(canvasId);
    if (
      before === undefined &&
      agentThreadService.isActive(threadId, canvasId)
    ) {
      await agentThreadService.waitForTurnStart(threadId, canvasId);
    }

    try {
      const readPage = () =>
        agenetes.historyPage(namespace, threadId, {
          limit,
          ...(before ? { before } : {}),
          withTail: before === undefined,
        });
      let position =
        before === undefined ? historyPosition(canvasId) : undefined;
      let running = position && agentThreadService.isActive(threadId, canvasId);
      let page = await readPage();
      // A turn can commit while the folded page and live tail are being read.
      // Never certify that mixed snapshot, even if the notification is delayed.
      for (let attempt = 0; position; attempt++) {
        const latest = historyPosition(canvasId);
        if (
          latest?.epoch === position.epoch &&
          latest.revision === position.revision
        )
          break;
        if (attempt === 2)
          throw new Error('History changed repeatedly during read');
        position = latest;
        running = position && agentThreadService.isActive(threadId, canvasId);
        page = await readPage();
      }
      const record = await agenetes.record(namespace, threadId);
      const recoverInternalToolNames =
        (record?.spec as { kind?: unknown } | undefined)?.kind === 'internal';
      const turns = page.groups.map((group) => {
        const messages: ChatHistoryItem[] = [];
        let activeMessageStart: number | undefined;
        group.turns.forEach((turn, index) => {
          if (
            detailLevel === 'summary' &&
            !turn.isIncomplete &&
            !group.turnRefs?.[index]
          ) {
            throw new Error('Persisted history turn has no detail reference');
          }
          if (index === group.activeTurnIndex) {
            activeMessageStart = messages.length;
          }
          buildHistoryFromTurns([turn], messages, {
            recoverInternalToolNames,
            ...(detailLevel === 'summary' && !turn.isIncomplete
              ? { detailLevel, turnRef: group.turnRefs?.[index] }
              : {}),
            ...(index === group.activeTurnIndex &&
            (running ?? agentThreadService.isActive(threadId, canvasId))
              ? { activeTurnIndex: 0 }
              : {}),
          });
        });
        return {
          id: group.id,
          messages,
          ...(group.isActive ? { active: true as const } : {}),
          ...(activeMessageStart !== undefined ? { activeMessageStart } : {}),
        };
      });
      reply.header('Cache-Control', 'no-store');
      return reply.send({
        threadId,
        turns,
        ...(position && { checkpoint: { ...position, running: !!running } }),
        ...(page.before ? { before: page.before } : {}),
        hasMore: page.hasMore,
      });
    } catch (error) {
      if (error instanceof MalformedTurnCursorError) {
        return reply.code(400).send({
          message: error.message,
          code: 'malformed_history_cursor',
        });
      }
      if (error instanceof StaleTurnCursorError) {
        return reply.code(409).send({
          message: error.message,
          code: 'stale_history_cursor',
        });
      }
      throw error;
    }
  });
  fastify.get<{
    Params: AgentHistoryTurnParams;
    Querystring: AgentHistoryTurnQuery;
    Reply: ApiResult<AgentHistoryTurnResponse>;
  }>('/history/:threadId/turn', async (request, reply) => {
    const params = agentHistoryTurnParamsSchema.safeParse(request.params);
    const query = agentHistoryTurnQuerySchema.safeParse(request.query);
    if (!params.success || !query.success) {
      return reply.code(400).send({
        message: 'Invalid history turn request',
        code: 'malformed_history_request',
      });
    }
    const { threadId } = params.data;
    const { turnRef } = query.data;
    const lease = acquireWorkspaceOperationLease();
    try {
      const namespace = canvasAcpNamespace(query.data.canvasId);
      const turn = await agenetes.historyTurn(namespace, threadId, turnRef);
      if (!turn)
        return reply.code(404).send({
          message: 'History turn not found',
          code: 'history_turn_not_found',
        });
      const record = await agenetes.record(namespace, threadId);
      const messages: ChatHistoryItem[] = [];
      buildHistoryFromTurns([turn], messages, {
        recoverInternalToolNames: record?.spec.kind === INTERNAL_DRIVER_KIND,
        detailLevel: 'full',
        turnRef,
      });
      return reply.send({ threadId, turnRef, messages });
    } catch (error) {
      if (error instanceof MalformedTurnCursorError) {
        return reply
          .code(400)
          .send({ message: error.message, code: 'malformed_history_cursor' });
      }
      if (error instanceof StaleTurnCursorError) {
        return reply
          .code(409)
          .send({ message: error.message, code: 'stale_history_cursor' });
      }
      throw error;
    } finally {
      lease.release();
    }
  });
  /**
   * GET /agent/history/:threadId
   * Reconstructs the UI message list from L2's folded Tier-2 turn log
   * (`agenetes.history`), the single source of truth for conversation
   * history.
   */
  fastify.get<{
    Params: { threadId: string };
    Querystring: AgentCanvasIdQuery;
    Reply: ApiResult<ChatHistoryResponse>;
  }>('/history/:threadId', async function (request, reply) {
    const { threadId } = request.params;
    const parsedQuery = agentCanvasIdQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        message: parsedQuery.error.issues[0]?.message ?? 'Invalid query',
      });
    }
    const { canvasId } = parsedQuery.data;

    if (!threadId || threadId.trim().length === 0) {
      return reply.code(400).send({ message: 'threadId is required' });
    }

    const namespace = canvasAcpNamespace(canvasId ?? '');
    if (agentThreadService.isActive(threadId, canvasId)) {
      await agentThreadService.waitForTurnStart(threadId, canvasId);
    }
    const { turns } = await agenetes.history(namespace, threadId, {
      withTail: true,
    });
    if (turns.length === 0) {
      // No folded turns → empty/new thread.
      return reply.send({ threadId, messages: [] });
    }

    const messages: ChatHistoryItem[] = [];
    const record = await agenetes.record(namespace, threadId);
    const isInternalThread =
      (record?.spec as { kind?: unknown } | undefined)?.kind === 'internal';
    buildHistoryFromTurns(turns, messages, {
      recoverInternalToolNames: isInternalThread,
      ...(turns.at(-1)?.isIncomplete &&
      agentThreadService.isActive(threadId, canvasId)
        ? { activeTurnIndex: turns.length - 1 }
        : {}),
    });

    return reply.send({ threadId, messages });
  });

  /**
   * POST /agent/history/:threadId/fork
   *
   * Temporarily unavailable while #321 defines the explicit target-agent
   * contract required to compile a complete target WorkloadSpec.
   */
  fastify.post<{
    Params: { threadId: string };
    Querystring: AgentCanvasIdQuery;
    Body: ForkThreadBody;
    Reply: ApiResult<ForkThreadResponse>;
  }>('/history/:threadId/fork', async function (request, reply) {
    const { threadId } = request.params;
    const parsedQuery = agentCanvasIdQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        message: parsedQuery.error.issues[0]?.message ?? 'Invalid query',
      });
    }
    const parsedBody = forkThreadBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({
        message: parsedBody.error.issues[0]?.message ?? 'Invalid body',
      });
    }

    const { canvasId } = parsedQuery.data;
    const { targetThreadId, targetCanvasId } = parsedBody.data;
    const dstCanvasId = targetCanvasId ?? canvasId;

    if (!threadId || threadId.trim().length === 0) {
      return reply.code(400).send({ message: 'threadId is required' });
    }
    if (!canvasId || !dstCanvasId) {
      return reply.code(400).send({ message: 'canvasId is required' });
    }
    if (targetThreadId === threadId) {
      return reply
        .code(400)
        .send({ message: 'target thread must differ from source' });
    }

    return reply.code(501).send({
      message:
        'Thread fork is temporarily unavailable until the target agent contract is explicit.',
    });
  });

  /**
   * POST /agent/stop/:threadId
   * Explicitly stop an active agent run. Only this endpoint triggers
   * the interrupted state — client disconnects (e.g. page refresh) do not.
   */
  fastify.post<{
    Params: { threadId: string };
    Querystring: AgentCanvasIdQuery;
    Body: StopThreadBody;
    Reply: ApiResult<StopThreadResponse>;
  }>('/stop/:threadId', async function (request, reply) {
    const parsedParams = agentHistoryPageParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return reply.code(400).send({ message: 'Invalid parameters' });
    }
    const { threadId } = parsedParams.data;
    const parsedBody = stopThreadBodySchema.safeParse(request.body ?? {});
    if (!parsedBody.success) {
      return reply.code(400).send({ message: 'Invalid body' });
    }
    const parsedQuery = agentCanvasIdQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({ message: 'Invalid query parameters' });
    }
    // Without a Space, Stop matches the thread wherever it runs; the guard
    // authorized whichever Space the request named, possibly only in its
    // body, so every restricted caller, administrators included, names it in
    // the query the run is matched by.
    if (!parsedQuery.data.canvasId && isRestrictedRequest(request))
      return reply.code(400).send({
        message: 'A conversation is addressed through its query Space',
        code: 'SPACE_ACCESS_AMBIGUOUS',
      });
    if (parsedBody.data.reason === 'reconcile') {
      const canvasId =
        parsedQuery.data.canvasId ??
        (await agentThreadService.inbox.resolveStopCanvas(threadId));
      return reply.send(
        await agentThreadService.inbox.reconcileRequest(
          canvasId,
          threadId,
          parsedBody.data.requestId,
        ),
      );
    }
    const stopped = await agentThreadService.stopConversation(
      threadId,
      parsedQuery.data.canvasId,
      parsedBody.data.requestId,
      parsedBody.data.reason,
    );
    return reply.send(stopped);
  });

  /**
   * GET /agent/stream/:threadId
   * Reconnect to an active agent run. Replays L2's Tier-1 event log from
   * the last folded turn (`agenetes.tail`), then follows live events until
   * the run's terminal (`done` / `error` / `end`) frame or client
   * disconnect. L2 is the single source of truth, so no host-side event
   * buffer is kept.
   */
  fastify.get<{
    Params: AgentHistoryPageParams;
    Querystring: AgentCanvasIdQuery;
  }>('/stream/:threadId', async function (request, reply) {
    const parsedParams = agentHistoryPageParamsSchema.safeParse(request.params);
    if (!parsedParams.success)
      return reply.code(400).send({ message: 'Invalid parameters' });
    const { threadId } = parsedParams.data;
    const parsedQuery = agentCanvasIdQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        message: parsedQuery.error.issues[0]?.message ?? 'Invalid query',
      });
    }
    const { canvasId } = parsedQuery.data;
    if (
      !agentThreadService.isActive(threadId, canvasId) ||
      !(await agentThreadService.waitForTurnStart(threadId, canvasId)) ||
      !agentThreadService.isActive(threadId, canvasId)
    ) {
      return reply.code(404).send({ message: 'No active run' });
    }

    // SSE setup
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      'X-Accel-Buffering': 'no',
    });
    reply.raw.flushHeaders?.();
    reply.raw.write(': ok\n\n');

    // Stop pumping if the client goes away mid-stream.
    let clientGone = false;
    const tail = agenetes.tail(canvasAcpNamespace(canvasId ?? ''), threadId);
    const iterator = tail[Symbol.asyncIterator]();
    const onClose = () => {
      if (clientGone) return;
      clientGone = true;
      void iterator
        .return?.()
        .catch((error) =>
          request.log.warn({ err: error }, 'Failed to release Agent tail'),
        );
    };
    reply.raw.once('close', onClose);
    request.raw.socket?.once('close', onClose);

    try {
      const writeSSE = streamWriter(reply.raw);
      // The host acceptance isn't part of the Agenetes event tail.
      const acceptance = agentThreadService.activeAcceptance(
        threadId,
        canvasId ?? '',
      );
      if (acceptance?.requestId)
        writeSSE({
          type: AGENT_HOST_SSE_EVENTS.Accepted,
          data: acceptance,
        });
      // Replay the in-flight turn's events (fenced to just after the last
      // folded turn) and follow live appends. The tail self-terminates on
      // the run's terminal frame; the handles emit `done` / `error` (the
      // route synthesizes `end` outside L2), so we also break on those.
      for await (const event of { [Symbol.asyncIterator]: () => iterator }) {
        if (clientGone) break;
        writeSSE(event);
        if (
          event.type === AGENT_SSE_EVENTS.Done ||
          event.type === AGENT_SSE_EVENTS.Error ||
          event.type === AGENT_SSE_EVENTS.End
        ) {
          break;
        }
      }
    } finally {
      reply.raw.removeListener('close', onClose);
      request.raw.socket?.removeListener('close', onClose);
      if (!clientGone) reply.raw.end();
    }
  });

  /**
   * GET /agent/threads/:threadId/settings
   * Read the built-in agent's per-thread capability selection (model +
   * reasoning effort) from the thread's durable driver state. `null`
   * fields mean "use the global Settings default".
   */
  fastify.get<{
    Params: { threadId: string };
    Querystring: AgentCanvasIdQuery;
    Reply: ChatThreadSettingsResponse | { message: string };
  }>('/threads/:threadId/settings', async function (request, reply) {
    const { threadId } = request.params;
    const parsedQuery = agentCanvasIdQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        message: parsedQuery.error.issues[0]?.message ?? 'Invalid query',
      });
    }
    return readBuiltinThreadSettings(
      canvasAcpNamespace(parsedQuery.data.canvasId ?? ''),
      threadId,
    );
  });

  /**
   * POST /agent/threads/:threadId/model
   * Set the built-in agent's per-thread model override. Dispatched to the
   * pi driver as a `set_model` control op; persists via the handle's
   * up-report.
   */
  fastify.post<{
    Params: { threadId: string };
    Reply: ChatThreadSettingsResponse | { message: string; code?: string };
  }>('/threads/:threadId/model', async function (request, reply) {
    const { threadId } = request.params;
    const parsed = setChatThreadModelRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        message: parsed.error.issues[0]?.message ?? 'Invalid request body',
        code: 'validation_failed',
      });
    }
    const namespace = canvasAcpNamespace(parsed.data.canvasId ?? '');
    const result = await dispatchBuiltinControl(namespace, threadId, {
      type: 'set_model',
      data: { modelId: parsed.data.modelId },
    });
    if (!result.ok) {
      return reply
        .code(result.status)
        .send({ message: result.message, code: result.code });
    }
    // Return the corrected settings: switching model may have dropped or
    // clamped a now-incompatible reasoning effort in the driver.
    return readBuiltinThreadSettings(namespace, threadId);
  });

  /**
   * POST /agent/threads/:threadId/reasoning-effort
   * Set the built-in agent's per-thread reasoning effort. Dispatched as a
   * `set_config_option` control op whose optionId matches the pi driver's
   * `reasoning_effort` selector.
   */
  fastify.post<{
    Params: { threadId: string };
    Reply: SetChatThreadSettingResponse | { message: string; code?: string };
  }>('/threads/:threadId/reasoning-effort', async function (request, reply) {
    const { threadId } = request.params;
    const parsed = setChatThreadReasoningEffortRequestSchema.safeParse(
      request.body,
    );
    if (!parsed.success) {
      return reply.code(400).send({
        message: parsed.error.issues[0]?.message ?? 'Invalid request body',
        code: 'validation_failed',
      });
    }
    const result = await dispatchBuiltinControl(
      canvasAcpNamespace(parsed.data.canvasId ?? ''),
      threadId,
      {
        type: 'set_config_option',
        // Must match REASONING_EFFORT_OPTION_ID in the pi driver.
        data: {
          optionId: 'reasoning_effort',
          value: parsed.data.reasoningEffort,
        },
      },
    );
    if (!result.ok) {
      return reply
        .code(result.status)
        .send({ message: result.message, code: result.code });
    }
    return { ok: true };
  });

  /**
   * GET /agent/context-tokens/:threadId
   * Returns the current context token count for a conversation thread.
   *
   * Prefers the provider's authoritative `usage` from the last
   * `AssistantMessage` (input + output = exact size of the context the
   * next turn will re-submit, including system prompt, tool schemas,
   * role overhead and JSON framing). Falls back to a tokenizer estimate
   * of stored message text only on cold start, before any assistant
   * turn has run.
   */
  fastify.get<{
    Params: { threadId: string };
    Querystring: AgentCanvasIdQuery;
    Reply: ApiResult<ContextTokensResponse>;
  }>('/context-tokens/:threadId', async function (request, reply) {
    const { threadId } = request.params;
    const parsedQuery = agentCanvasIdQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        message: parsedQuery.error.issues[0]?.message ?? 'Invalid query',
      });
    }
    const { canvasId } = parsedQuery.data;

    if (!threadId || threadId.trim().length === 0) {
      return reply.code(400).send({ message: 'threadId is required' });
    }

    // Resolve the real window of the currently bound model. Fall back
    // to a conservative GPT-4o-class default if model resolution fails
    // (e.g. unconfigured provider on first run).
    let contextWindow = 128_000;
    try {
      const window = (await getLLMModel()).contextWindow;
      if (typeof window === 'number' && window > 0) contextWindow = window;
    } catch {
      /* keep fallback */
    }

    const { turns } = await agenetes.history(
      canvasAcpNamespace(canvasId ?? ''),
      threadId,
    );
    if (turns.length === 0) {
      return reply.send({
        contextTokens: 0,
        contextWindow,
        cost: null,
        fromProvider: false,
      });
    }

    // Provider-reported usage is captured per turn in `meta.usage` (the
    // built-in handle folds `done.meta.usage`; the ACP path reports none).
    // It is opaque `unknown` at the protocol layer, so read it defensively.
    type TurnUsage = {
      input?: number;
      output?: number;
      cost?: { total?: number };
    };

    // ---- Preferred path: provider-reported usage ----
    let lastUsage: TurnUsage | null = null;
    let totalCost = 0;
    for (const turn of turns) {
      const usage = turn.meta?.usage as TurnUsage | undefined;
      if (!usage || typeof usage !== 'object') continue;
      lastUsage = usage;
      const c = usage.cost?.total;
      if (typeof c === 'number' && Number.isFinite(c)) {
        totalCost += c;
      }
    }
    // Only surface cost when at least one turn billed > 0. Providers
    // without per-call billing (e.g. GitHub Copilot OAuth, self-hosted
    // OSS models) report 0 across the board; hiding the field is
    // truer than showing "$0.0000".
    const hasCost = totalCost > 0;

    if (lastUsage) {
      // `input` already includes system prompt + tool schemas + every
      // prior message as the provider tokenizes them; adding `output`
      // gives the size of the assistant turn that will be re-sent on
      // the next call. This matches what the provider will bill.
      const contextTokens = (lastUsage.input ?? 0) + (lastUsage.output ?? 0);
      return reply.send({
        contextTokens,
        contextWindow,
        cost: hasCost ? { amount: totalCost, currency: 'USD' } : null,
        fromProvider: true,
      });
    }

    // Cold start (no assistant turn yet) — no authoritative number
    // exists. Return 0 with `fromProvider: false`; the UI renders an
    // empty ring rather than a misleading tokenizer estimate that
    // would ignore tool schemas, role overhead and JSON framing.
    return reply.send({
      contextTokens: 0,
      contextWindow,
      cost: null,
      fromProvider: false,
    });
  });

  /**
   * POST /agent
   * Unified streaming endpoint for all agent modes.
   */
  fastify.post<{ Body: AgentRequest }>('/', async function (request, reply) {
    const parsed = agentRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ message: parsed.error.issues[0]?.message ?? 'Invalid body' });
    }
    const {
      inputKind,
      content,
      threadId,
      requestId,
      mode = 'ask',
      canvasContext,
      canvasId,
      attachments,
      groundingVisual,
      inkResources,
      anchorNodeId,
      agentBinding,
      cwd,
      initialPreferences,
      invokedSkills,
      quotedComments,
      modelId,
      reasoningEffort,
    } = parsed.data;

    const resolvedThreadId = getOrCreateThreadId(threadId);
    const preparation = agentThreadService.beginPreparation(
      resolvedThreadId,
      canvasId,
      requestId,
    );
    let preparationFinished = false;
    const finishPreparation = () => {
      if (preparationFinished) return;
      preparationFinished = true;
      preparation.finish();
    };
    reply.raw.once('close', finishPreparation);
    let fixedTarget;
    let agentTarget;
    try {
      fixedTarget = await agentThreadService.resolveFixedTarget(
        canvasId,
        resolvedThreadId,
      );
      agentTarget =
        fixedTarget ??
        (await agentThreadService.resolveTarget(canvasId, resolvedThreadId));
    } catch (error) {
      if (error instanceof AgentThreadResolutionError) {
        return reply
          .code(error.code === 'canvas_not_found' ? 404 : 409)
          .send({ message: error.message, code: error.code });
      }
      throw error;
    }
    if (
      anchorNodeId !== undefined &&
      (!agentTarget || anchorNodeId !== agentTarget.nodeId)
    ) {
      return reply.code(409).send({
        message: agentTarget
          ? `Thread ${resolvedThreadId} belongs to Question ${agentTarget.nodeId}, not ${anchorNodeId}`
          : `Thread ${resolvedThreadId} has no Question owner for anchor ${anchorNodeId}`,
        code: 'conversation_owner_mismatch',
      });
    }
    const effectiveMode = agentTarget?.agentMode ?? mode;
    const effectiveBinding = await agentThreadService.resolveBinding({
      canvasId,
      threadId: resolvedThreadId,
      requestBinding: agentBinding,
      agentTarget,
      fixedTarget,
    });
    // Profile selection and canonical realization enforce private device ownership.
    if (effectiveBinding?.kind === 'external') {
      request.log.info(
        {
          threadId: resolvedThreadId,
          canvasId: canvasId ?? null,
          alias: effectiveBinding.alias,
          profileId: effectiveBinding.profileId,
          fixed: fixedTarget !== null,
        },
        'agent.route: external agentBinding → ACP dispatch',
      );
    }

    // Read lightweight L2 log metadata only to number the optional debug
    // prompt dump. Recovery history flows from Agenetes into the selected
    // driver through AgentCreateContext; the host does not load or replay it.
    const { turnCount } = await agenetes.logMetadata(
      canvasAcpNamespace(canvasId ?? ''),
      resolvedThreadId,
    );

    // Build this turn's structured envelope (memory pre-read, auto-
    // snapshot, skill resolution, neighbourhood render). The envelope is
    // what we persist AND dispatch; it is rendered into the per-turn user
    // message INSIDE the dispatch layer (runAgent / runAcpAgent), so both
    // backends share one render timing and it never enters the persisted
    // transcript (it is re-derived from the envelope on reload).
    const envelope = async () => ({
      ...(await buildChatEnvelope({
        inputKind,
        content,
        attachments,
        groundingVisual,
        inkResources,
        selectedNodes: canvasContext?.selectedNodes,
        anchorNodeId: agentTarget?.nodeId ?? anchorNodeId,
        invokedSkills,
        quotedComments,
        canvasId: canvasId ?? null,
        logger: request.log,
        signal: preparation.signal,
      })),
      ...(requestId ? { requestId } : {}),
    });
    // Debug-prompt metadata forwarded to the dispatch layer (it assembles
    // the final prompt). No-op unless HUABU_DEBUG_PROMPT is set.
    const debugPrompt = {
      turnNumber: turnCount + 1,
      threadId: resolvedThreadId,
      mode:
        effectiveBinding?.kind === 'external'
          ? `external:${effectiveBinding.alias}`
          : effectiveMode,
      logger: request.log,
    };

    let invocation;
    try {
      invocation = await agentThreadService.submit(
        {
          threadId: resolvedThreadId,
          requestId,
          canvasId,
          content,
          mode: effectiveMode,
          envelope,
          requestBinding: agentBinding,
          requestedCwd: cwd,
          requestedPreferences: initialPreferences,
          agentTarget,
          fixedTarget,
          modelId,
          reasoningEffort,
          signal: preparation.signal,
          logger: request.log,
          debugPrompt,
        },
        'chat',
        parsed.data,
      );
    } catch (error) {
      if (error instanceof AgentThreadBusyError) {
        return reply.code(409).send({
          message: 'Another turn is already running for this thread.',
          code: 'thread_busy',
        });
      }
      if (
        error instanceof ExternalAgentRealizationError ||
        error instanceof AgentNodeBindingError
      ) {
        return reply.code(409).send({
          message: error.message,
          code: error.code,
        });
      }
      if (
        error instanceof InkVisualPreparationError ||
        error instanceof InkModelCapabilityError ||
        error instanceof InkAgentModeError
      ) {
        return reply.code(409).send({
          message: error.message,
          code: error.code,
        });
      }
      if (
        preparation.signal.aborted ||
        error instanceof AgentRequestStoppedError
      ) {
        return reply.code(409).send({
          message: 'The Agent request was stopped before execution.',
          code: 'request_stopped',
        });
      }
      throw error;
    }
    finishPreparation();

    if (parsed.data.noWait && invocation.inboxReceipt) {
      return reply.code(202).send(invocation.inboxReceipt);
    }

    const writeSSE = streamWriter(reply.raw);
    try {
      // SSE streaming
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
        'X-Accel-Buffering': 'no',
      });
      reply.raw.flushHeaders?.();
      reply.raw.write(': ok\n\n');

      // Send thread ID
      const metaEvent: AgentStreamEvent = {
        type: AGENT_SSE_EVENTS.Meta,
        data: { threadId: resolvedThreadId, mode: effectiveMode },
      };
      writeSSE(metaEvent);
      if (invocation.inboxReceipt)
        writeSSE({
          type: AGENT_HOST_SSE_EVENTS.Received,
          data: invocation.inboxReceipt,
        });
    } catch (error) {
      await invocation.dispose(error);
      throw error;
    }

    // Emit an event to the connected client. Reconnecting clients replay
    // from L2's tail (see `/stream`), so there is no host-side buffer or
    // subscriber fan-out to maintain here.
    const emit = (event: AgentHostStreamEvent) => {
      if (clientConnected) {
        writeSSE(event);
      }
    };

    // Track whether the client is still connected so we can skip SSE writes
    // after disconnect without aborting the pipeline.
    let clientConnected = true;
    const onDisconnect = () => {
      clientConnected = false;
      request.log.info(
        '[agent] Client disconnected — pipeline continues in background',
      );
    };
    const socket = request.raw.socket;
    reply.raw.once('close', onDisconnect);
    socket?.once('close', onDisconnect);

    const acceptanceForwarded = invocation.acceptance.then((acceptance) => {
      if (acceptance) {
        emit({
          type: AGENT_HOST_SSE_EVENTS.Accepted,
          data: acceptance,
        });
      }
    });

    try {
      // Consume the dispatch stream, forwarding events to the connected
      // client. L2 tees every event into the Tier-1 log and folds the
      // Tier-2 turn on return, so the route no longer collects or persists
      // the transcript. On abort we do NOT `break` (that calls
      // `iterator.return()` and can cut the dispatch short before it emits
      // its terminal frame); we stop forwarding to the client but keep
      // draining so the dispatch settles and L2 folds a complete turn.
      const iterator = invocation.events[Symbol.asyncIterator]();
      while (true) {
        const { value, done } = await iterator.next();
        await acceptanceForwarded;
        if (done) break;
        if (invocation.signal.aborted) continue;
        emit(value);
      }

      if (!invocation.signal.aborted) {
        emit({ type: AGENT_SSE_EVENTS.End, data: {} });
      }
    } catch (error) {
      if (!invocation.signal.aborted) {
        await acceptanceForwarded;
        request.log.error(error);
        const errorMsg =
          error instanceof Error ? error.message : 'Internal Error';
        emit({ type: AGENT_SSE_EVENTS.Error, data: { error: errorMsg } });
      }
    } finally {
      reply.raw.removeListener('close', onDisconnect);
      socket?.removeListener('close', onDisconnect);
      if (clientConnected) {
        reply.raw.end();
      }
    }
  });
};

export default agentRoutes;
