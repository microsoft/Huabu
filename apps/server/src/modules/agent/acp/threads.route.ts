// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { acpSessionRegistry } from '@agenetes/acp-driver';
import {
  getAgentProfileRegistry,
  resolveConnectedAgentletId,
} from '@agenetes/agentlet-host';

import {
  acpPermissionDecisionQuerySchema,
  acpPermissionDecisionSchema,
  acpSteerRequestSchema,
  acpThreadCachedMetaQuerySchema,
  setAcpSessionConfigOptionRequestSchema,
  setAcpSessionModeRequestSchema,
  setAcpSessionModelRequestSchema,
} from '@huabu/shared';

import {
  externalAgentRealization,
  realizationHttpError,
} from './external-agent-realization.js';
import {
  profileSessionMetaSnapshot,
  readProfileObservation,
} from './profile-capabilities.js';
import {
  rememberProfileConfigPreference,
  rememberProfileSessionPreference,
} from './profile-session-preferences.js';
import { beginTurnSteer } from './turn-host-events.js';
import { requireOwnAgentlet } from '../../identity/agent-credentials.js';
import { personalSettingsOwner } from '../../identity/personal-settings.js';
import { canvasAcpNamespace } from '../../workspace/paths.js';
import { agenetes } from '../agenetes/index.js';
import { agentThreadResolver } from '../agent-thread-resolver.js';
import { agentThreadService } from '../agent-thread.service.js';
import { acquireAgentSessionControl } from '../turn-lease.js';

import type { RealizedExternalAgentThread } from './external-agent-realization.js';
import type { AcpWorkloadSpec } from '../agenetes/drivers.js';
import type { AcpSessionEntry } from '@agenetes/acp-driver';
import type { AgentMetadata, ControlMsg } from '@agenetes/protocol';
import type {
  AcpPermissionDecisionResponse,
  AcpSessionMetaSnapshot,
  AcpSteerResponse,
  AcpThreadCachedMetaQuery,
  AcpThreadCachedMetaResponse,
  SetAcpSessionConfigOptionResponse,
  SetAcpSessionModelResponse,
  SetAcpSessionModeResponse,
  AgentInitialPreferences,
} from '@huabu/shared';
import type { FastifyBaseLogger, FastifyPluginAsync } from 'fastify';

interface ThreadParams {
  threadId: string;
}

interface SessionControlTarget {
  binding: { kind: 'external'; alias: string; profileId: string };
  canvasId?: string;
  cwd?: string;
  initialPreferences?: AgentInitialPreferences;
}

function controlFailureStatus(code?: string): 409 | 502 {
  return code === 'session_suspended' ? 409 : 502;
}

function controlFailureCode(operation: string, code?: string): string {
  return code === 'session_suspended' ? code : `acp_${operation}_failed`;
}

async function dispatchSessionControl(
  threadId: string,
  target: SessionControlTarget,
  control: ControlMsg,
  logger: FastifyBaseLogger,
) {
  let release: (() => void) | null = null;
  try {
    let realized: RealizedExternalAgentThread;
    let entry: AcpSessionEntry;
    try {
      release = acquireAgentSessionControl(
        threadId,
        canvasAcpNamespace(target.canvasId ?? ''),
      );
      if (!release) {
        return {
          ok: false as const,
          status: 409,
          body: {
            message:
              'The conversation is moving to another Space. Try again after it finishes.',
            code: 'agent_draft_busy',
          },
        };
      }
      realized = await externalAgentRealization.realize({
        threadId,
        canvasId: target.canvasId,
        requestedBinding: target.binding,
        requestedCwd: target.cwd,
        requestedPreferences: target.initialPreferences,
        logger,
      });
      entry = await externalAgentRealization.ensureSession(realized, logger);
    } catch (error) {
      const failure = realizationHttpError(error);
      logger.warn(
        { threadId, code: failure.body.code, err: failure.body.message },
        '[acp/threads] canonical realization for set-RPC failed',
      );
      return { ok: false as const, ...failure };
    }
    const ack = await realized.handle.control(control);
    return { ok: true as const, realized, entry, ack };
  } finally {
    release?.();
  }
}

function resolveThreadAgentletId(
  record: Awaited<ReturnType<typeof agenetes.record>> | undefined,
): string | undefined {
  const driverSpec = record?.spec.spec;
  if (
    driverSpec &&
    typeof driverSpec === 'object' &&
    typeof (driverSpec as { agentletId?: unknown }).agentletId === 'string'
  ) {
    const agentletId = (driverSpec as { agentletId: string }).agentletId;
    return resolveConnectedAgentletId(agentletId) ?? agentletId;
  }
  return undefined;
}

/**
 * Project the mutable session-meta fields cached on the entry into the
 * wire-shape clients consume. Pure; safe to call on every response.
 */
function snapshotSessionMeta(entry: AcpSessionEntry): AcpSessionMetaSnapshot {
  return {
    availableModes: entry.availableModes,
    currentModeId: entry.currentModeId,
    availableModels: entry.availableModels,
    currentModelId: entry.currentModelId,
    configOptions: entry.configOptions,
    selections: entry.selections,
    sessionInfo: entry.sessionInfo,
    usage: entry.usage,
    tokenUsage: entry.tokenUsage,
    updatedAt: entry.metaUpdatedAt,
  };
}

/** Empty wire-shape snapshot returned when no cache exists. */
function emptySessionMetaSnapshot(): AcpSessionMetaSnapshot {
  return {
    availableModes: [],
    currentModeId: null,
    availableModels: [],
    currentModelId: null,
    configOptions: [],
    selections: {},
    sessionInfo: null,
    usage: null,
    updatedAt: 0,
  };
}

/**
 * Project the persisted on-disk meta blob (which has every field
 * optional) into the wire-shape clients consume (which has concrete
 * defaults for every field). Used only by the read-only cached-meta
 * endpoint — the live registry's `snapshotSessionMeta` is preferred
 * whenever an in-memory entry exists.
 */
function snapshotMetaFromPersisted(
  meta: AgentMetadata,
): AcpSessionMetaSnapshot {
  return {
    availableModes: meta.availableModes ?? [],
    currentModeId: meta.currentModeId ?? null,
    availableModels: meta.availableModels ?? [],
    currentModelId: meta.currentModelId ?? null,
    configOptions: meta.configOptions ?? [],
    selections: meta.selections ?? {},
    sessionInfo: meta.sessionInfo ?? null,
    usage: meta.usage ?? null,
    tokenUsage: meta.tokenUsage,
    updatedAt: meta.metaUpdatedAt ?? 0,
  };
}

/**
 * Project the per-profile schema cache entry into the wire snapshot.
 * Used by `/cached-meta` when no per-thread record exists. Schema fields and
 * last-known observations (`current*`) are preserved, but the response is
 * marked `source: 'profile'`; clients must open a real session before
 * presenting those observations as active values. Per-session fields
 * (`sessionInfo`, `usage`) default to neutral values.
 *
 * `selections` stays empty for the same reason: a user choice belongs to
 * one thread and must never leak across threads of the same profile.
 */
const acpThreadsRoutes: FastifyPluginAsync = async (app) => {
  /**
   * Read-only **no-spawn** meta snapshot for a thread.
   *
   * This route never contacts the agentlet. It returns cached commands and
   * selector metadata in priority order:
   *
   *   1. Live entry in `acpSessionRegistry` (some prior call already
   *      opened the session this lifetime) → freshest state.
   *   2. Per-thread Agenetes record → last known
   *      state of THIS thread (includes per-thread `current*` choices
   *      and per-session `sessionInfo` / `usage`).
   *   3. Per-profile schema cache (`profile-schema-cache`) → schema
   *      (model / mode / config option catalogues) shared across all
   *      threads of the same profile, marked `source: 'profile'` because
   *      its `current*` values belong to another thread.
   *   4. Cache miss (truly first use of this profile on this server)
   *      → empty snapshot with `updatedAt === 0`. UI treats as
   *      "neutral / no data yet", NOT a failure.
   *
   * Designed for the web's `useAcpSessionMeta` hydrate-on-mount path:
   * opening an existing thread can populate dropdowns from its own cache
   * without paying the agentlet cold-start tax. A profile-only hit is
   * observational: mode/model may be displayed as last observed, while
   * generic config values remain unconfirmed until this thread reports or
   * records an explicit selection.
   *
   * Always responds 200 — absence of cache is a normal state.
   */
  app.get<{
    Params: ThreadParams;
    Querystring: AcpThreadCachedMetaQuery;
    Reply: AcpThreadCachedMetaResponse | { message: string; code?: string };
  }>('/threads/:threadId/cached-meta', async (request, reply) => {
    const { threadId } = request.params;
    const parsed = acpThreadCachedMetaQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send({
        message: 'Invalid query',
        code: 'validation_failed',
      });
    }
    const { canvasId, profileId } = parsed.data;
    // Persistence and live metadata must address the same captured scope,
    // even if the process-active local Workspace switches during this read.
    const namespace = canvasId ? canvasAcpNamespace(canvasId) : undefined;
    const record = namespace
      ? await agenetes.record(namespace, threadId)
      : undefined;
    const spec =
      record?.spec.kind === 'external'
        ? (record.spec as AcpWorkloadSpec).spec
        : undefined;
    const execution = spec
      ? {
          binding: {
            kind: 'external' as const,
            alias: spec.binding.alias,
            profileId: spec.binding.profileId,
          },
          ...(spec.cwd !== undefined ? { workingDirPath: spec.cwd } : {}),
          ...(resolveThreadAgentletId(record)
            ? { agentletId: resolveThreadAgentletId(record) }
            : {}),
          ...(spec.workingDirectoryOverride !== undefined
            ? { workingDirectoryOverride: spec.workingDirectoryOverride }
            : {}),
        }
      : undefined;
    const agentletId = resolveThreadAgentletId(record);
    if (agentletId) await requireOwnAgentlet(agentletId);
    const live = agentletId
      ? acpSessionRegistry.get(agentletId, threadId, namespace)
      : undefined;
    if (live) {
      return {
        source: 'thread',
        availableCommands: live.availableCommands,
        commandsUpdatedAt: live.commandsUpdatedAt,
        sessionMeta: snapshotSessionMeta(live),
        execution,
      };
    }
    if (record) {
      const persistedMeta = record.state?.metadata ?? {};
      return {
        source: 'thread',
        availableCommands: persistedMeta.availableCommands ?? [],
        commandsUpdatedAt: persistedMeta.commandsUpdatedAt ?? 0,
        sessionMeta: snapshotMetaFromPersisted(persistedMeta),
        execution,
      };
    }
    if (profileId) {
      const profile = await getAgentProfileRegistry()?.getProfile(profileId);
      if (!profile)
        return reply
          .code(404)
          .send({ message: 'Agent Profile is unavailable' });
      const profileCache = readProfileObservation(profile);
      if (
        profileCache &&
        ((profileCache.metaUpdatedAt ?? 0) > 0 ||
          (profileCache.commandsUpdatedAt ?? 0) > 0)
      ) {
        const target = canvasId
          ? await agentThreadResolver
              .resolveAgentNode(canvasId, threadId)
              .catch(() => null)
          : null;
        return {
          source: 'profile',
          availableCommands: profileCache.availableCommands ?? [],
          commandsUpdatedAt: profileCache.commandsUpdatedAt ?? 0,
          sessionMeta: profileSessionMetaSnapshot(
            profile,
            profileCache,
            target?.launchOverrides,
          ),
        };
      }
    }
    return {
      source: 'none',
      availableCommands: [],
      commandsUpdatedAt: 0,
      sessionMeta: emptySessionMetaSnapshot(),
    };
  });

  /**
   * Answer an outstanding `session/request_permission` for this thread.
   *
   * SSE is one-way, so the user's approve/deny choice (surfaced via a
   * `permission_request` event) comes back over this POST. The body
   * carries the originating `requestId` plus either an `optionId`
   * (selected) or `cancelled: true`. `resolved: false` means no
   * suspended request matched — already answered, timed out, or the
   * session ended; the client can safely ignore it.
   */
  app.post<{
    Params: ThreadParams;
    Reply: AcpPermissionDecisionResponse | { message: string; code?: string };
  }>('/threads/:threadId/permission', async (request, reply) => {
    const { threadId } = request.params;
    // A permission answer only ever arrives mid-turn (correlated with a
    // `permission_request` emitted during an in-flight `session/prompt`),
    // so a live handle for this thread is the precondition. `get` never
    // spawns one (I9.3): a missing handle is a dead-session 404.
    const query = acpPermissionDecisionQuerySchema.safeParse(request.query);
    const personal = personalSettingsOwner() !== null;
    if (!query.success || (personal && !query.data.canvasId)) {
      return reply.status(400).send({
        message: 'A valid Space query is required',
        code: 'validation_failed',
      });
    }
    const { canvasId } = query.data;
    const namespace = canvasId ? canvasAcpNamespace(canvasId) : undefined;
    const record = namespace
      ? await agenetes.record(namespace, threadId)
      : undefined;
    const agentletId = resolveThreadAgentletId(record);
    if (personal && !agentletId) {
      return reply.status(404).send({
        message: 'No ACP session for this thread',
        code: 'session_not_found',
      });
    }
    if (agentletId) await requireOwnAgentlet(agentletId);
    const handle = agenetes.get(threadId, namespace);
    if (!handle) {
      return reply.status(404).send({
        message: 'No ACP session for this thread',
        code: 'session_not_found',
      });
    }

    const parsed = acpPermissionDecisionSchema.safeParse(request.body);
    if (!parsed.success) {
      request.log.warn(
        { threadId, issues: parsed.error.issues },
        '[acp/threads] invalid permission decision body',
      );
      return reply.status(400).send({
        message: 'Invalid request body',
        code: 'validation_failed',
      });
    }

    const { requestId, optionId, cancelled } = parsed.data;
    // Fold onto the long-lived handle's control plane (M3): the reverse
    // permission is a duplex correlated by `requestId` — `answer_permission`
    // control ⟂ `permission_request` event. The 404 above enforces the live
    // session precondition (L1); `control()` resolves the same entry by
    // threadId. `ok:false` here means no suspended request matched (already
    // answered / timed out / session ended) — surfaced as `resolved:false`.
    const ack = await handle.control({
      type: 'answer_permission',
      data: {
        requestId,
        decision: cancelled || !optionId ? { cancelled: true } : { optionId },
      },
    });
    // The node stops saying it waits for the person; the turn's next event
    // may be a long way off.
    if (ack.ok)
      await agentThreadService
        .permissionAnswered(threadId, canvasId)
        .catch((err: unknown) =>
          request.log.warn(
            { err, threadId },
            '[acp/threads] approval projection after an answer failed',
          ),
        );
    return { resolved: ack.ok };
  });

  /**
   * Deliver a user message into the turn running on this thread.
   *
   * `injected` means the agent took the message into the running turn, and the
   * message is recorded in that turn's stream at the point it was sent. Any
   * other outcome means nothing was sent: the agent cannot take input mid-turn
   * (`unsupported`, including a thread with no external session) or no turn is
   * running (`not_running`). The caller then interrupts the turn instead.
   */
  app.post<{
    Params: ThreadParams;
    Reply: AcpSteerResponse | { message: string; code?: string };
  }>('/threads/:threadId/steer', async (request, reply) => {
    const { threadId } = request.params;
    const query = acpPermissionDecisionQuerySchema.safeParse(request.query);
    const personal = personalSettingsOwner() !== null;
    if (!query.success || (personal && !query.data.canvasId)) {
      return reply.status(400).send({
        message: 'A valid Space query is required',
        code: 'validation_failed',
      });
    }
    const body = acpSteerRequestSchema.safeParse(request.body);
    if (!body.success) {
      return reply.status(400).send({
        message: 'Invalid request body',
        code: 'validation_failed',
      });
    }
    const { canvasId } = query.data;
    const namespace = canvasId ? canvasAcpNamespace(canvasId) : undefined;
    const record = namespace
      ? await agenetes.record(namespace, threadId)
      : undefined;
    const agentletId = resolveThreadAgentletId(record);
    if (agentletId) await requireOwnAgentlet(agentletId);
    const handle = agenetes.get(threadId, namespace);
    if (!handle) return { outcome: 'unsupported' as const };
    const text = body.data.text;
    // Bound to the turn running now: it waits for this acknowledgement before
    // it closes, so an accepted message is recorded in it and in no other.
    const lease = beginTurnSteer(namespace, threadId);
    if (!lease) return { outcome: 'not_running' as const };
    try {
      const ack = await handle.control({
        type: 'steer',
        data: { blocks: [{ type: 'text', text }] },
      });
      if (!ack.ok) {
        if (ack.code === 'unsupported')
          return { outcome: 'unsupported' as const };
        // These mean the message was never handed to the agent. Any other
        // failure (a transport error or timeout) may have come after the
        // agent took it, so it is not reported as "nothing to join": the web
        // would interrupt and send the message again.
        if (
          ack.code === 'not_running' ||
          ack.code === 'not_found' ||
          ack.code === 'session_suspended'
        )
          return { outcome: 'not_running' as const };
        request.log.warn(
          { threadId, err: ack.error },
          '[acp/threads] steer outcome unknown',
        );
        return reply.status(502).send({
          message: 'The agent did not confirm the steered message',
          code: 'steer_unconfirmed',
        });
      }
      // The turn's driver drains this into the stream ahead of its next event.
      if (!lease.record({ type: 'user_steer', data: { content: text } }))
        request.log.warn(
          { threadId },
          '[acp/threads] steered message was accepted after its turn closed',
        );
      return { outcome: 'injected' as const };
    } finally {
      lease.release();
    }
  });

  // ── Session-meta set-RPCs ─────────────────────────────────────────
  //
  // Three POSTs surface the corresponding ACP `session/set_*` calls.
  // They mutate session-meta state on the agent; the agent confirms
  // by pushing a `session/update` notification that flows back into
  // the session entry through `handleSessionMetaUpdate`. The HTTP
  // response is therefore best treated as "request accepted" — the
  // authoritative state is the one carried by the next SSE event.
  //
  // The first request realizes the complete canonical workload, ensures its
  // ACP session from that same spec, and then applies the control. Later
  // requests reuse the persisted workload.
  //
  // Failure modes:
  //   • 400 — body failed `safeParse`.
  //   • 409 — Move owns the thread, or binding/cwd conflicts with it.
  //   • 503 — workload realization or session creation failed.
  //   • 502 — agent rejected the RPC (unknown id, capability missing,
  //     transport error). The user-visible message comes from the
  //     agent's rejection.

  app.post<{
    Params: ThreadParams;
    Reply: SetAcpSessionModeResponse | { message: string; code?: string };
  }>('/threads/:threadId/mode', async (request, reply) => {
    const { threadId } = request.params;
    const parsed = setAcpSessionModeRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      request.log.warn(
        { threadId, issues: parsed.error.issues },
        '[acp/threads] invalid set-mode body',
      );
      return reply.status(400).send({
        message: 'Invalid request body',
        code: 'validation_failed',
      });
    }
    const resolved = await dispatchSessionControl(
      threadId,
      parsed.data,
      { type: 'set_mode', data: { modeId: parsed.data.modeId } },
      request.log,
    );
    if (!resolved.ok) {
      return reply.status(resolved.status).send(resolved.body);
    }
    const { ack } = resolved;
    if (!ack.ok) {
      request.log.warn(
        { threadId, modeId: parsed.data.modeId, err: ack.error },
        '[acp/threads] setSessionMode failed',
      );
      return reply.status(controlFailureStatus(ack.code)).send({
        message: ack.error,
        code: controlFailureCode('set_mode', ack.code),
      });
    }
    return { ok: true as const, modeId: parsed.data.modeId };
  });

  app.post<{
    Params: ThreadParams;
    Reply: SetAcpSessionModelResponse | { message: string; code?: string };
  }>('/threads/:threadId/model', async (request, reply) => {
    const { threadId } = request.params;
    const parsed = setAcpSessionModelRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      request.log.warn(
        { threadId, issues: parsed.error.issues },
        '[acp/threads] invalid set-model body',
      );
      return reply.status(400).send({
        message: 'Invalid request body',
        code: 'validation_failed',
      });
    }
    const resolved = await dispatchSessionControl(
      threadId,
      parsed.data,
      { type: 'set_model', data: { modelId: parsed.data.modelId } },
      request.log,
    );
    if (!resolved.ok) {
      return reply.status(resolved.status).send(resolved.body);
    }
    const { ack } = resolved;
    if (!ack.ok) {
      request.log.warn(
        { threadId, modelId: parsed.data.modelId, err: ack.error },
        '[acp/threads] setSessionModel failed',
      );
      return reply.status(controlFailureStatus(ack.code)).send({
        message: ack.error,
        code: controlFailureCode('set_model', ack.code),
      });
    }
    await rememberProfileSessionPreference(
      resolved.entry.profileId,
      'model',
      parsed.data.modelId,
      resolved.realized.spec.spec.profileExecutionRevision ?? 0,
    );
    return { ok: true as const, modelId: parsed.data.modelId };
  });

  app.post<{
    Params: ThreadParams;
    Reply:
      | SetAcpSessionConfigOptionResponse
      | { message: string; code?: string };
  }>('/threads/:threadId/config-option', async (request, reply) => {
    const { threadId } = request.params;
    const parsed = setAcpSessionConfigOptionRequestSchema.safeParse(
      request.body,
    );
    if (!parsed.success) {
      request.log.warn(
        { threadId, issues: parsed.error.issues },
        '[acp/threads] invalid set-config-option body',
      );
      return reply.status(400).send({
        message: 'Invalid request body',
        code: 'validation_failed',
      });
    }
    const resolved = await dispatchSessionControl(
      threadId,
      parsed.data,
      {
        type: 'set_config_option',
        data: {
          optionId: parsed.data.configOptionId,
          value: parsed.data.value,
        },
      },
      request.log,
    );
    if (!resolved.ok) {
      return reply.status(resolved.status).send(resolved.body);
    }
    const { ack } = resolved;
    if (!ack.ok) {
      request.log.warn(
        {
          threadId,
          configOptionId: parsed.data.configOptionId,
          err: ack.error,
        },
        '[acp/threads] setSessionConfigOption failed',
      );
      return reply.status(controlFailureStatus(ack.code)).send({
        message: ack.error,
        code: controlFailureCode('set_config_option', ack.code),
      });
    }
    await rememberProfileConfigPreference(
      resolved.entry.profileId,
      resolved.entry.configOptions,
      parsed.data.configOptionId,
      parsed.data.value,
      resolved.realized.spec.spec.profileExecutionRevision ?? 0,
    );
    return {
      ok: true as const,
      configOptionId: parsed.data.configOptionId,
      value: parsed.data.value,
    };
  });
};

export default acpThreadsRoutes;
