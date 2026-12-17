// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Remote File System (RFS) API routes — `/api/rfs/:canvasId/*`.
 *
 * The curl-native reachback surface for external agents (replaces the v1
 * node-CRUD `.mjs` reachback tool). Endpoints are all Bearer-gated by the
 * global auth hook in `app.ts`, except the bundled root `GET skill`
 * bootstrap:
 *
 * - `GET    download/<id>`   — fetch a node (`<nodeId>`) or stored artifact
 *   (`<artifactKey>`) across all storage backends. Node downloads carry
 *   metadata (id/type/label/src/locked + parent/child edges) in ASCII-safe
 *   `X-Huabu-*` response headers.
 * - `POST   upload/<file>`   — store bytes directly in `space(canvasId).artifacts`
 *   and return `{ id, size }`.
 * - `DELETE upload/<file>`   — remove a legacy staged `.upload/` payload.
 * - `POST   agent`           — create a visible Agent and optionally start it.
 * - `POST   agent/:threadId/prompt` — submit a turn to an existing Agent.
 * - `POST   task/create`     — create a durable Task and static Task Note.
 * - `POST   task/:taskId/run/create` — create and start one Task Run.
 * - `POST   task/:taskId/run/:runId/complete` — complete one running Task Run.
 * - `GET    agent/profiles`  — list available Agent Profiles.
 * - `GET    skill`           — pull the HTTP/CLI root guide selected by header.
 * - `GET    skill/:skillId`  — pull one selected focused presentation.
 * - `GET    capabilities*`   — discover direct query/command contracts.
 * - `POST   query`           — run one bounded canonical SpaceQuery.
 * - `POST   execute`         — execute validated agent Space commands.
 * - `GET    execute/:operationId` — stored response of an earlier execute.
 *
 * Errors keep the repo-standard `{ message }` shape and, on `4xx`/`5xx`, fold
 * a runnable `/skill` recovery command into the message (self-healing pull).
 */

import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';

import { ZipArchive } from 'archiver';

import {
  AGENT_HOST_SSE_EVENTS,
  AGENT_SSE_EVENTS,
  HUABU_AGENT_PROFILE_ID,
  createId,
  RFS_HEARTBEAT_DEFAULT_SEC,
  RFS_HEARTBEAT_MAX_SEC,
  RFS_HEARTBEAT_MIN_SEC,
  createTaskRequestSchema,
  completeTaskRunRequestSchema,
  serviceParamsSchema,
  interactiveViewLookupQuerySchema,
  interactiveViewResourceParamsSchema,
  rfsAgentCreateHeadersSchema,
  rfsAgentCreateRequestSchema,
  rfsAgentPromptRequestSchema,
  rfsAgentPromptHeadersSchema,
  rfsAgentProfilesHeadersSchema,
  rfsAgentProfilesQuerySchema,
  rfsExecuteHeadersSchema,
  rfsExecuteEditsRequestSchema,
  rfsExecuteRequestSchema,
  recentCanvasConversationParamsSchema,
  rfsUploadParamsSchema,
  rfsInkIntentParamsSchema,
  rfsInkIntentRequestSchema,
  rfsAgentTitleParamsSchema,
  rfsSetAgentTitleRequestSchema,
  RFS_SKILL_CLIENT_HEADER,
  rfsSkillClientSchema,
  rfsSkillParamsSchema,
  type RfsSkillParams,
  type RfsInkIntentParams,
  type RfsInkIntentResponse,
  type RfsAgentTitleParams,
  type RfsGetAgentTitleResponse,
  type RfsSetAgentTitleResponse,
  type ApiResult,
  replaceInteractiveViewStateRequestSchema,
  spaceQuerySchema,
  startTaskRunRequestSchema,
  type CreateTaskResponse,
  type CompleteTaskRunResponse,
  type RfsAgentEventMode,
  type RfsAgentCreateResponse,
  type RfsAgentProfilesResponse,
  type RfsUploadParams,
  type RfsUploadResponse,
  type RecentCanvasConversationParams,
  type AgentStreamEvent,
  type StartTaskRunResponse,
  type ServiceParams,
} from '@huabu/shared';

import {
  parseRfsDownloadTarget,
  resolveRfsNodeByFilename,
  resolveRfsNodeById,
  rfsMetaHeaders,
  type RfsResolvedNode,
} from './node-meta.js';
import {
  resolveBundledRootSkill,
  resolveCanvasSkill,
  resolveFocusedSkill,
} from './skill.js';
import {
  getCommandCapability,
  getQueryCapability,
  getRfsCapabilities,
} from './space-capabilities.js';
import {
  executeRfsCommands,
  NotAnRfsExecuteResultError,
  lookupRfsExecuteResponse,
} from './space-execute.js';
import { safeJoin } from '../../utils/fs.js';
import {
  AgentNodeCreationError,
  agentNodeService,
  resolveAgentNodePosition,
} from '../agent/agent-node.service.js';
import {
  agentThreadResolver,
  AgentThreadResolutionError,
} from '../agent/agent-thread-resolver.js';
import {
  AgentThreadBusyError,
  agentThreadService,
  type AgentThreadInvocation,
} from '../agent/agent-thread.service.js';
import { buildChatEnvelope } from '../agent/conversation/envelope.js';
import { isPromptDebugEnabled } from '../agent/conversation/prompt/debug-prompt.js';
import { ConversationTitleConflictError } from '../agent/conversation-title-node-store.js';
import { conversationTitleService } from '../agent/conversation-title.service.js';
import {
  listAvailableAgentProfiles,
  SelectableAgentProfileError,
} from '../agent/selectable-agent-profile.js';
import { safeResolve } from '../agent/tools/handlers/fs-sandbox.js';
import {
  InkIntentTurnError,
  reportInkIntent,
} from '../agent/tools/handlers/report-ink-intent.js';
import { sendBlob } from '../artifact/send-blob.js';
import {
  CanvasNotFoundError,
  DataNodeValidationError,
  ExecuteBasisError,
  ExecuteOutcomeUnknownError,
  ExecuteRequestReusedError,
  InteractiveViewValidationError,
} from '../canvas/canvas-executor.js';
import { CanvasWritePolicyError } from '../canvas/canvas-write-policy.js';
import { NodeCoverError } from '../canvas/import-node-src.js';
import { executeSpaceQuery, SpaceQueryError } from '../canvas/space-query.js';
import { withCanvasMutex } from '../canvas/write-coordinator.js';
import { getRequestIdentity } from '../identity/request.js';
import {
  InteractiveViewServiceError,
  interactiveViewService,
} from '../interactive-view/interactive-view.service.js';
import {
  serviceProvisioner,
  ServiceProvisionError,
  getBundledServicePackage,
  isAgentFacingService,
  readServicePackageFile,
} from '../services/index.js';
import { space, storageServes } from '../storage/index.js';
import { BlobNameError } from '../storage/ports/blob.js';
import {
  RunCompletionError,
  runCompletionService,
} from '../task/run-completion.service.js';
import { RunLaunchError, runLauncher } from '../task/run-launcher.js';
import { TaskCreationError, taskService } from '../task/task.service.js';
import { acquireWorkspaceOperationLease } from '../workspace.js';

import type { ChatSenderAgent } from '@huabu/shared';
import type {
  FastifyBaseLogger,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
} from 'fastify';

// ── Error helper: fold a runnable /skill recovery command into { message } ──

/**
 * Build the repo-standard error body. On any RFS failure the message embeds a
 * copy-pasteable command that fetches the full access guide, so an agent that
 * skipped the bootstrap or mis-formed a request is handed the fix on its first
 * fumble. `$HUABU_RFS_URL` / `$HUABU_RFS_TOKEN` are the agent's own env vars.
 */
/**
 * The Agent a prompt came from: the caller's own conversation, when it names
 * one that runs as an Agent Node on this Space and is not the conversation
 * being prompted. An unnamed or unresolvable sender leaves the prompt as it
 * was before senders were recorded, so it is never a reason to refuse one.
 * A sender that reads the answer from this response is marked as waiting: it
 * cannot take a prompt until the turn ends.
 */
async function resolveSendingAgent(
  canvasId: string,
  senderThreadId: string | undefined,
  targetThreadId: string,
  awaitsAnswer: boolean,
  log: FastifyBaseLogger,
): Promise<ChatSenderAgent | undefined> {
  if (!senderThreadId || senderThreadId === targetThreadId) return undefined;
  try {
    const sender = await agentThreadResolver.describeAgentNode(
      canvasId,
      senderThreadId,
    );
    if (!sender) return undefined;
    return awaitsAnswer ? { ...sender, waiting: true } : sender;
  } catch (error) {
    log.warn(
      { err: error, canvasId, senderThreadId },
      'Could not resolve the Agent that sent a prompt',
    );
    return undefined;
  }
}

function rfsError(
  reason: string,
  code?: string,
  details?: unknown,
): { message: string; code?: string; details?: unknown } {
  return {
    message: `${reason} To see how to use this Space, run: curl -fsS "$HUABU_RFS_URL/skill"`,
    ...(code ? { code } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

async function withLegacyUploadMutation<T>(
  canvasId: string,
  mutate: () => Promise<T>,
): Promise<T> {
  const lease = acquireWorkspaceOperationLease();
  try {
    return await withCanvasMutex(canvasId, mutate);
  } finally {
    lease.release();
  }
}

function interactiveViewStatus(error: InteractiveViewServiceError): number {
  switch (error.code) {
    case 'canvas_not_found':
    case 'view_not_found':
    case 'data_node_not_found':
      return 404;
    case 'view_conflict':
    case 'data_node_conflict':
      return 409;
    case 'invalid_definition':
    case 'invalid_state':
    case 'invalid_data_value':
    case 'invalid_owner_thread':
    case 'renderer_not_found':
    case 'action_not_granted':
    case 'action_not_available':
      return 400;
    default:
      return 500;
  }
}

/**
 * Whether a request's `If-None-Match` matches the current `etag`, i.e. the
 * conditional GET should short-circuit to `304 Not Modified`. Accepts `*`
 * (match anything) or a comma-separated list of quoted ETags; a leading `W/`
 * weak-validator prefix is stripped before comparison. Node revisions are
 * strong, exact tokens, so a plain equality over the unwrapped value suffices.
 */
function ifNoneMatchSatisfied(
  header: string | string[] | undefined,
  etag: string,
): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  const unwrap = (s: string): string => s.trim().replace(/^W\//, '');
  const target = unwrap(etag);
  return raw
    .split(',')
    .map(unwrap)
    .some((candidate) => candidate === '*' || candidate === target);
}

// ── SSE helpers ──

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
} as const;

/**
 * Emit plain text as one-or-more `data:` frames (one per line) followed by the
 * frame terminator. A consumer recovers the text verbatim with
 * `sed -n 's/^data: //p'`; `:` heartbeat comments are ignored by that filter.
 */
function writeDataText(raw: NodeJS.WritableStream, text: string): void {
  for (const line of text.split(/\r?\n/)) raw.write(`data: ${line}\n`);
  raw.write('\n');
}

/** Clamp a caller-supplied heartbeat cadence into the allowed range. */
function clampHeartbeatSec(sec: number | undefined): number {
  if (sec === undefined) return RFS_HEARTBEAT_DEFAULT_SEC;
  return Math.min(RFS_HEARTBEAT_MAX_SEC, Math.max(RFS_HEARTBEAT_MIN_SEC, sec));
}

// ── Reachback ask-agent debug logging (gated by HUABU_DEBUG_PROMPT) ──

/** Truncate a value to keep a single debug log line readable. */
function truncForLog(text: string, max = 500): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}… [+${text.length - max} chars]`;
}

/**
 * Trace one reachback agent event to `server.log`. Covers the pieces useful
 * for post-mortem — which tool ran with what args, its success/failure and
 * result, and the final answer / error — while skipping the high-frequency
 * per-token `text_delta` / `thinking_delta` events. No-op unless the caller
 * has already checked {@link isPromptDebugEnabled}.
 */
function logReachbackEvent(
  request: FastifyRequest,
  threadId: string,
  event: AgentStreamEvent,
): void {
  const tag = `[reachback ${threadId}]`;
  switch (event.type) {
    case 'tool_call':
      request.log.info(
        `${tag} → tool ${event.data.internalToolName} ${truncForLog(
          JSON.stringify(event.data.rawInput ?? {}),
        )}`,
      );
      break;
    case 'tool_call_update':
      request.log.info(
        `${tag} ← tool ${event.data.status} ${truncForLog(
          String(event.data.rawOutput ?? ''),
        )}`,
      );
      break;
    case 'done':
      request.log.info(`${tag} done: ${truncForLog(event.data.message)}`);
      break;
    case 'error':
      request.log.warn(`${tag} error: ${truncForLog(event.data.error)}`);
      break;
    default:
      break;
  }
}

// ── Route plugin ──

function parseUploadFilenameHint(rawPath: string): string | null {
  if (
    !rawPath ||
    rawPath.startsWith('/') ||
    rawPath.endsWith('/') ||
    rawPath.includes('\\') ||
    rawPath.includes('\0')
  ) {
    return null;
  }
  const segments = rawPath.split('/');
  if (
    segments.some(
      (seg) =>
        seg.length === 0 || seg === '.' || seg === '..' || seg.startsWith('.'),
    )
  ) {
    return null;
  }
  return segments[segments.length - 1] ?? null;
}

const rfsRoutes: FastifyPluginAsync = async (app) => {
  // Consume every request body as raw bytes within this plugin: uploads are
  // arbitrary binary, and the `agent` endpoint accepts either a JSON body or a
  // raw text prompt. Handlers interpret the Buffer per Content-Type.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  // ── GET /:canvasId/skill ──
  app.get<{ Params: { canvasId: string } }>(
    '/:canvasId/skill',
    async (request, reply) => {
      const { canvasId } = request.params;
      reply.header('Vary', RFS_SKILL_CLIENT_HEADER);
      const client = rfsSkillClientSchema.safeParse(
        request.headers[RFS_SKILL_CLIENT_HEADER.toLowerCase()] ?? 'http',
      );
      if (!client.success)
        return reply.code(400).send(rfsError('Invalid Skill client'));
      try {
        const guide = request.headers.authorization
          ? await resolveCanvasSkill(canvasId, client.data)
          : resolveBundledRootSkill(client.data);
        return reply
          .header('Content-Type', 'text/markdown; charset=utf-8')
          .send(guide);
      } catch (err) {
        request.log.error({ err, canvasId }, 'rfs skill resolve failed');
        return reply
          .code(500)
          .send(rfsError('Failed to load the canvas access guide.'));
      }
    },
  );

  app.get<{ Params: RfsSkillParams }>(
    '/:canvasId/skill/:skillId',
    async (request, reply) => {
      const parsed = rfsSkillParamsSchema.safeParse(request.params);
      if (!parsed.success)
        return reply.code(400).send(rfsError('Invalid Skill parameters'));
      const { canvasId, skillId } = parsed.data;
      reply.header('Vary', RFS_SKILL_CLIENT_HEADER);
      const client = rfsSkillClientSchema.safeParse(
        request.headers[RFS_SKILL_CLIENT_HEADER.toLowerCase()] ?? 'http',
      );
      if (!client.success)
        return reply.code(400).send(rfsError('Invalid Skill client'));
      let guide: string | null;
      try {
        guide = resolveFocusedSkill(skillId, client.data);
      } catch (error) {
        request.log.error(
          { err: error, canvasId, skillId },
          'rfs skill resolve failed',
        );
        return reply
          .code(500)
          .send(rfsError('Failed to load the requested Skill.'));
      }
      if (!guide) {
        return reply
          .code(404)
          .send(
            rfsError(
              `Unknown advanced skill "${request.params.skillId}".`,
              'skill_not_found',
            ),
          );
      }
      return reply
        .header('Content-Type', 'text/markdown; charset=utf-8')
        .send(guide);
    },
  );

  // ── Interactive Views ──
  app.get<{
    Params: { canvasId: string };
    Querystring: { viewKey?: string };
  }>('/:canvasId/interactive-views', async (request, reply) => {
    const query = interactiveViewLookupQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply
        .code(400)
        .send(rfsError('Invalid Interactive View query.', 'validation_failed'));
    }
    try {
      return reply.send({
        views: await interactiveViewService.list(
          request.params.canvasId,
          query.data.viewKey,
        ),
      });
    } catch (error) {
      if (error instanceof InteractiveViewServiceError) {
        return reply
          .code(interactiveViewStatus(error))
          .send(rfsError(error.message, error.code));
      }
      throw error;
    }
  });

  app.get<{
    Params: { canvasId: string; nodeId: string };
  }>('/:canvasId/interactive-views/:nodeId', async (request, reply) => {
    const params = interactiveViewResourceParamsSchema.safeParse(
      request.params,
    );
    if (!params.success) {
      return reply
        .code(400)
        .send(
          rfsError('Invalid Interactive View identity.', 'validation_failed'),
        );
    }
    try {
      return reply.send(
        await interactiveViewService.get(
          params.data.canvasId,
          params.data.nodeId,
        ),
      );
    } catch (error) {
      if (error instanceof InteractiveViewServiceError) {
        return reply
          .code(interactiveViewStatus(error))
          .send(rfsError(error.message, error.code));
      }
      throw error;
    }
  });

  app.get<{
    Params: { canvasId: string; nodeId: string };
  }>('/:canvasId/interactive-views/:nodeId/runtime', async (request, reply) => {
    const params = interactiveViewResourceParamsSchema.safeParse(
      request.params,
    );
    if (!params.success) {
      return reply
        .code(400)
        .send(
          rfsError('Invalid Interactive View identity.', 'validation_failed'),
        );
    }
    try {
      return reply.send(
        await interactiveViewService.runtimeSnapshot(
          params.data.canvasId,
          params.data.nodeId,
        ),
      );
    } catch (error) {
      if (error instanceof InteractiveViewServiceError) {
        return reply
          .code(interactiveViewStatus(error))
          .send(rfsError(error.message, error.code));
      }
      throw error;
    }
  });

  app.put<{
    Params: { canvasId: string; nodeId: string };
  }>('/:canvasId/interactive-views/:nodeId/state', async (request, reply) => {
    const params = interactiveViewResourceParamsSchema.safeParse(
      request.params,
    );
    let json: unknown;
    try {
      json = JSON.parse(
        Buffer.isBuffer(request.body)
          ? request.body.toString('utf8') || '{}'
          : '{}',
      );
    } catch {
      return reply
        .code(400)
        .send(rfsError('Request body is not valid JSON.', 'invalid_json'));
    }
    const body = replaceInteractiveViewStateRequestSchema.safeParse(json);
    if (!params.success || !body.success) {
      return reply
        .code(400)
        .send(
          rfsError(
            'Invalid Interactive View state replacement.',
            'validation_failed',
          ),
        );
    }
    try {
      return reply.send(
        await interactiveViewService.replaceState(
          params.data.canvasId,
          params.data.nodeId,
          body.data.revision,
          body.data.value,
          'trusted-agent',
        ),
      );
    } catch (error) {
      if (error instanceof InteractiveViewServiceError) {
        return reply.code(interactiveViewStatus(error)).send(
          rfsError(
            error.message,
            error.code,
            error.conflict
              ? {
                  currentRevision: error.conflict.currentRevision,
                  currentState: error.conflict.currentState,
                }
              : undefined,
          ),
        );
      }
      throw error;
    }
  });

  // ── Direct Space operation discovery ──
  app.get('/:canvasId/capabilities', async (_request, reply) =>
    reply.send(getRfsCapabilities()),
  );

  // ── Service Packages ──
  //
  // `/capabilities` already owns direct Space-operation discovery. Keep the
  // configured third-party services under a separate unambiguous root.
  app.get('/:canvasId/services', async (_request, reply) =>
    reply.send({ services: await serviceProvisioner.list() }),
  );

  app.get<{
    Params: ServiceParams & { canvasId: string };
  }>('/:canvasId/services/:serviceId/manifest', async (request, reply) => {
    const parsed = serviceParamsSchema.safeParse({
      serviceId: request.params.serviceId,
    });
    if (!parsed.success) {
      return reply.code(400).send(rfsError('Invalid Service id'));
    }
    const service = getBundledServicePackage(parsed.data.serviceId);
    if (!service) {
      return reply
        .code(404)
        .send(rfsError('Service not found', 'service_not_found'));
    }
    return reply.send(service.manifest);
  });

  app.get<{
    Params: ServiceParams & { canvasId: string };
  }>('/:canvasId/services/:serviceId/skill', async (request, reply) => {
    const parsed = serviceParamsSchema.safeParse({
      serviceId: request.params.serviceId,
    });
    if (!parsed.success) {
      return reply.code(400).send(rfsError('Invalid Service id'));
    }
    const content = readServicePackageFile(parsed.data.serviceId, 'SKILL.md');
    if (!content) {
      return reply
        .code(404)
        .send(rfsError('Service Skill not found', 'skill_not_found'));
    }
    return reply.type('text/markdown; charset=utf-8').send(content);
  });

  app.get<{
    Params: ServiceParams & { canvasId: string };
  }>('/:canvasId/download/services/:serviceId.zip', async (request, reply) => {
    const parsed = serviceParamsSchema.safeParse({
      serviceId: request.params.serviceId,
    });
    if (!parsed.success) {
      return reply.code(400).send(rfsError('Invalid Service id'));
    }
    const service = getBundledServicePackage(parsed.data.serviceId);
    if (!service) {
      return reply
        .code(404)
        .send(rfsError('Service not found', 'service_not_found'));
    }
    if (!isAgentFacingService(service.manifest)) {
      return reply
        .code(403)
        .send(
          rfsError(
            'Service is not available to External Agents',
            'service_not_agent_accessible',
          ),
        );
    }
    const etag = `"${service.contentHash}"`;
    reply.header('ETag', etag);
    if (ifNoneMatchSatisfied(request.headers['if-none-match'], etag)) {
      return reply.code(304).send();
    }
    const filename = `${service.manifest.id}-${service.manifest.version}.zip`;
    reply
      .header('Cache-Control', 'private, max-age=300')
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .type('application/zip');
    const archive = new ZipArchive({ zlib: { level: 6 } });
    archive.on('warning', (error) => {
      request.log.warn(
        { err: error, serviceId: service.manifest.id },
        'Service package archive warning',
      );
    });
    archive.on('error', (error) => {
      request.log.error(
        { err: error, serviceId: service.manifest.id },
        'Service package archive failed',
      );
    });
    const archiveRoot = `${service.manifest.id}/`;
    archive.file(service.manifestPath, {
      name: `${archiveRoot}service.yaml`,
    });
    for (const file of service.files) {
      archive.file(file.absolutePath, {
        name: `${archiveRoot}${file.relativePath}`,
      });
    }
    void archive.finalize();
    return reply.send(archive);
  });

  app.post<{
    Params: ServiceParams & { canvasId: string };
  }>('/:canvasId/services/:serviceId/lease', async (request, reply) => {
    const parsed = serviceParamsSchema.safeParse({
      serviceId: request.params.serviceId,
    });
    if (!parsed.success) {
      return reply.code(400).send(rfsError('Invalid Service id'));
    }
    try {
      return reply
        .header('Cache-Control', 'no-store')
        .send(await serviceProvisioner.lease(parsed.data.serviceId));
    } catch (error) {
      if (error instanceof ServiceProvisionError) {
        const status =
          error.code === 'service_not_found'
            ? 404
            : error.code === 'service_not_agent_accessible'
              ? 403
              : 409;
        return reply.code(status).send(rfsError(error.message, error.code));
      }
      throw error;
    }
  });

  app.get<{ Params: { canvasId: string; type: string } }>(
    '/:canvasId/capabilities/queries/:type',
    async (request, reply) => {
      const capability = getQueryCapability(request.params.type);
      if (!capability) {
        return reply
          .code(404)
          .send(
            rfsError(
              `Unsupported Space query type "${request.params.type}".`,
              'unsupported_query',
            ),
          );
      }
      return reply.send(capability);
    },
  );

  app.get<{ Params: { canvasId: string; type: string } }>(
    '/:canvasId/capabilities/commands/:type',
    async (request, reply) => {
      const capability = getCommandCapability(request.params.type);
      if (!capability) {
        return reply
          .code(404)
          .send(
            rfsError(
              `Unsupported Space command type "${request.params.type}".`,
              'unsupported_command',
            ),
          );
      }
      return reply.send(capability);
    },
  );

  // ── POST /:canvasId/query ──
  app.post<{ Params: { canvasId: string } }>(
    '/:canvasId/query',
    { config: { spaceAccess: 'read' } },
    async (request, reply) => {
      const body = request.body;
      const buffer = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
      let json: unknown;
      try {
        json = JSON.parse(buffer.toString('utf8') || '{}');
      } catch {
        return reply
          .code(400)
          .send(rfsError('Request body is not valid JSON.', 'invalid_json'));
      }
      const parsed = spaceQuerySchema.safeParse(json);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(
            rfsError(
              parsed.error.issues[0]?.message ?? 'Invalid Space query.',
              'validation_failed',
            ),
          );
      }

      try {
        return reply.send(
          await executeSpaceQuery(request.params.canvasId, parsed.data),
        );
      } catch (error) {
        if (error instanceof SpaceQueryError) {
          return reply.code(404).send(rfsError(error.message, error.code));
        }
        request.log.error(
          { err: error, canvasId: request.params.canvasId },
          'rfs Space query failed',
        );
        return reply
          .code(500)
          .send(rfsError('Failed to execute the Space query.'));
      }
    },
  );

  // ── POST /:canvasId/execute ──
  app.post<{ Params: RecentCanvasConversationParams }>(
    '/:canvasId/execute',
    async (request, reply) => {
      const params = recentCanvasConversationParamsSchema.safeParse(
        request.params,
      );
      if (!params.success)
        return reply
          .code(400)
          .send(rfsError('Invalid Space identity.', 'validation_failed'));
      const body = request.body;
      const buffer = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
      let json: unknown;
      try {
        json = JSON.parse(buffer.toString('utf8') || '{}');
      } catch {
        return reply
          .code(400)
          .send(rfsError('Request body is not valid JSON.', 'invalid_json'));
      }
      // `{ commands }` is the documented form and is parsed exactly as
      // before. A body that states `edits` is the same request with the
      // edits spelled out.
      const statesEdits =
        json !== null &&
        typeof json === 'object' &&
        !Array.isArray(json) &&
        'edits' in json;
      const parsed = statesEdits
        ? rfsExecuteEditsRequestSchema.safeParse(json)
        : rfsExecuteRequestSchema.safeParse(json);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(
            rfsError(
              parsed.error.issues[0]?.message ??
                'Invalid Space execution request.',
              'validation_failed',
            ),
          );
      }

      // Best-effort change attribution: when the agent forwards its
      // injected `HUABU_THREAD_ID` via `X-Huabu-Host-Thread-Id`, tag the
      // batch to that host conversation so its change-review card fills.
      // Absent / malformed / not a thread of this Space → the write still
      // applies, just unattributed.
      const headerFields = rfsExecuteHeadersSchema.shape;
      const parsedThread = headerFields['x-huabu-host-thread-id'].safeParse(
        request.headers['x-huabu-host-thread-id'],
      );
      const claimedThreadId = parsedThread.success
        ? parsedThread.data
        : undefined;

      // The request id and read version may travel in a header so a client
      // can forward the body bytes untouched. Unlike attribution they change
      // what the request means, so a malformed or contradicting value is
      // refused rather than ignored.
      const parsedOperationId = headerFields['x-huabu-operation-id'].safeParse(
        request.headers['x-huabu-operation-id'],
      );
      const parsedBasis = headerFields['x-huabu-basis'].safeParse(
        request.headers['x-huabu-basis'],
      );
      if (!parsedOperationId.success || !parsedBasis.success) {
        return reply
          .code(400)
          .send(
            rfsError(
              `Invalid ${parsedOperationId.success ? 'X-Huabu-Basis' : 'X-Huabu-Operation-Id'} header.`,
              'validation_failed',
            ),
          );
      }
      const operationId = parsed.data.operationId ?? parsedOperationId.data;
      const bodyBasis = 'basis' in parsed.data ? parsed.data.basis : undefined;
      const basis = bodyBasis ?? parsedBasis.data;
      if (
        (parsedOperationId.data !== undefined &&
          parsedOperationId.data.toLowerCase() !==
            operationId?.toLowerCase()) ||
        (parsedBasis.data !== undefined && parsedBasis.data !== basis)
      ) {
        return reply
          .code(400)
          .send(
            rfsError(
              'The request id or basis in the headers differs from the one in the body.',
              'validation_failed',
            ),
          );
      }
      // Stored responses are kept per authenticated caller; the principal is
      // the transport's, never a value the request supplies.
      const principalId = getRequestIdentity(request)?.principal.principalId;
      if (operationId !== undefined && !principalId) {
        return reply
          .code(401)
          .send(
            rfsError(
              'A request id requires an authenticated caller.',
              'identity_required',
            ),
          );
      }

      try {
        // Known limitation: every machine-token caller is one principal, so
        // this checks the thread is in this Space, not that the caller is it.
        const hostThreadId =
          claimedThreadId !== undefined &&
          (await agentThreadService.ownsThread(
            params.data.canvasId,
            claimedThreadId,
          ))
            ? claimedThreadId
            : undefined;
        return reply.send(
          await executeRfsCommands(
            params.data.canvasId,
            'edits' in parsed.data
              ? {
                  ...parsed.data,
                  ...(operationId !== undefined ? { operationId } : {}),
                  // A read version in the header is the one of every edit
                  // that states none.
                  edits: parsed.data.edits.map((edit) => ({
                    ...edit,
                    ...(edit.basis === undefined && basis !== undefined
                      ? { basis }
                      : {}),
                  })),
                }
              : {
                  ...parsed.data,
                  ...(operationId !== undefined ? { operationId } : {}),
                  ...(basis !== undefined ? { basis } : {}),
                },
            { hostThreadId, claimedThreadId, principalId },
          ),
        );
      } catch (error) {
        if (error instanceof CanvasNotFoundError) {
          return reply
            .code(404)
            .send(rfsError('Canvas not found.', 'canvas_not_found'));
        }
        if (error instanceof CanvasWritePolicyError) {
          return reply.code(409).send(rfsError(error.message));
        }
        if (error instanceof ExecuteRequestReusedError) {
          return reply
            .code(409)
            .send(
              rfsError(
                'This operation id was already used for a different request. Use a new operation id for a new request.',
                'operation-id-reused',
              ),
            );
        }
        if (error instanceof ExecuteBasisError) {
          return reply
            .code(409)
            .send(
              rfsError(
                'The basis is not a read version of this Space. Nothing was applied; query again for a current basis.',
                'basis-unknown',
              ),
            );
        }
        if (error instanceof ExecuteOutcomeUnknownError) {
          request.log.error(
            { err: error, canvasId: request.params.canvasId },
            'rfs Space execution outcome is unknown',
          );
          return reply
            .code(503)
            .send(
              rfsError(
                'The outcome of this request is unknown. Send it again with the same operation id; do not send it under a new one.',
                'operation-outcome-unknown',
              ),
            );
        }
        if (error instanceof InteractiveViewValidationError) {
          return reply.code(400).send(rfsError(error.message, error.code));
        }
        if (
          error instanceof NodeCoverError ||
          error instanceof DataNodeValidationError
        ) {
          return reply
            .code(400)
            .send(rfsError(error.message, 'validation_failed'));
        }
        request.log.error(
          { err: error, canvasId: request.params.canvasId },
          'rfs Space execution failed',
        );
        return reply
          .code(500)
          .send(rfsError('Failed to execute the Space commands.'));
      }
    },
  );

  // ── GET /:canvasId/execute/:operationId ──
  // The stored response of an earlier execute request of this caller, shaped
  // as a repeat of that request would be answered. Never executes anything.
  app.get<{ Params: { canvasId: string; operationId: string } }>(
    '/:canvasId/execute/:operationId',
    async (request, reply) => {
      const params = recentCanvasConversationParamsSchema.safeParse({
        canvasId: request.params.canvasId,
      });
      const operationId = rfsExecuteRequestSchema.shape.operationId.safeParse(
        request.params.operationId,
      );
      if (!params.success || !operationId.success || !operationId.data) {
        return reply
          .code(400)
          .send(
            rfsError('Invalid Space or operation id.', 'validation_failed'),
          );
      }
      const notFound = () =>
        reply
          .code(404)
          .send(
            rfsError(
              'No stored result for this operation id. Either the request was never saved, it was sent by another caller, or the record has expired.',
              'operation_not_found',
            ),
          );
      const principalId = getRequestIdentity(request)?.principal.principalId;
      if (!principalId) return notFound();
      try {
        const stored = await lookupRfsExecuteResponse(params.data.canvasId, {
          principalId,
          operationId: operationId.data,
        });
        return stored ? reply.send(stored) : notFound();
      } catch (error) {
        // Stored, but not by an RFS execute (the canvas route keeps results
        // under the same principal): for this endpoint there is no result.
        if (error instanceof NotAnRfsExecuteResultError) return notFound();
        request.log.error(
          { err: error, canvasId: params.data.canvasId },
          'rfs stored execute result lookup failed',
        );
        return reply
          .code(500)
          .send(rfsError('Failed to read the stored result.'));
      }
    },
  );

  app.post<{
    Params: RfsInkIntentParams;
    Reply: ApiResult<RfsInkIntentResponse>;
  }>('/:canvasId/agent/:threadId/ink-intent', async (request, reply) => {
    const params = rfsInkIntentParamsSchema.safeParse(request.params);
    let json: unknown;
    try {
      json = JSON.parse(
        Buffer.isBuffer(request.body) ? request.body.toString('utf8') : '',
      );
    } catch {
      return reply
        .code(400)
        .send(rfsError('Request body is not valid JSON.', 'invalid_json'));
    }
    const body = rfsInkIntentRequestSchema.safeParse(json);
    if (!params.success || !body.success) {
      return reply
        .code(400)
        .send(
          rfsError('Invalid Ink report target or body.', 'validation_failed'),
        );
    }
    try {
      return await reportInkIntent(body.data.report, {
        ...params.data,
        invocationToken: body.data.invocationToken,
      });
    } catch (error) {
      if (error instanceof InkIntentTurnError) {
        return reply.code(409).send(rfsError(error.message, error.code));
      }
      request.log.error({ err: error }, 'rfs Ink intent report failed');
      return reply.code(500).send(rfsError('Failed to report Ink intent.'));
    }
  });

  app.get<{
    Params: RfsAgentTitleParams;
    Reply: ApiResult<RfsGetAgentTitleResponse>;
  }>('/:canvasId/agent/:threadId/title', async (request, reply) => {
    const params = rfsAgentTitleParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply
        .code(400)
        .send(rfsError('Invalid Agent title target.', 'validation_failed'));
    }
    const { canvasId, threadId } = params.data;
    if (!(await conversationTitleService.hasConversation(canvasId, threadId))) {
      return reply
        .code(404)
        .send(
          rfsError('Conversation not found in this Space.', 'thread_not_found'),
        );
    }
    const current = await conversationTitleService.get(canvasId, threadId);
    return reply.send({ title: current.title });
  });

  app.put<{
    Params: RfsAgentTitleParams;
    Reply: ApiResult<RfsSetAgentTitleResponse>;
  }>('/:canvasId/agent/:threadId/title', async (request, reply) => {
    const params = rfsAgentTitleParamsSchema.safeParse(request.params);
    const headers = rfsExecuteHeadersSchema.safeParse(request.headers);
    if (!params.success || !headers.success) {
      return reply
        .code(400)
        .send(
          rfsError(
            'Invalid Agent title target or headers.',
            'validation_failed',
          ),
        );
    }
    const hostThreadId = headers.data['x-huabu-host-thread-id'];
    if (!hostThreadId || hostThreadId !== params.data.threadId) {
      return reply
        .code(403)
        .send(
          rfsError(
            'Agents may only update their own conversation title.',
            'forbidden_thread',
          ),
        );
    }
    let json: unknown;
    try {
      json = JSON.parse(
        Buffer.isBuffer(request.body) ? request.body.toString('utf8') : '',
      );
    } catch {
      return reply
        .code(400)
        .send(rfsError('Request body is not valid JSON.', 'invalid_json'));
    }
    const body = rfsSetAgentTitleRequestSchema.safeParse(json);
    if (!body.success) {
      return reply
        .code(400)
        .send(
          rfsError(
            body.error.issues[0]?.message ??
              'Invalid conversation title request.',
            'validation_failed',
          ),
        );
    }
    try {
      const result = await conversationTitleService.setAgentTitle(
        params.data.canvasId,
        params.data.threadId,
        body.data.title,
      );
      if (!result.exists) {
        return reply
          .code(404)
          .send(
            rfsError(
              'Conversation not found in this Space.',
              'thread_not_found',
            ),
          );
      }
      return reply.send({
        title: result.title.title,
        updated: result.updated,
        ...(result.reason ? { reason: result.reason } : {}),
      });
    } catch (error) {
      if (error instanceof ConversationTitleConflictError) {
        return reply.code(409).send(rfsError(error.message, error.code));
      }
      request.log.error({ err: error }, 'rfs Agent title update failed');
      return reply
        .code(500)
        .send(rfsError('Failed to update conversation title.'));
    }
  });

  // ── GET /:canvasId/download/* ──
  app.get<{ Params: { canvasId: string; '*': string } }>(
    '/:canvasId/download/*',
    async (request, reply) => {
      const { canvasId } = request.params;
      const requestRel = request.params['*'];
      if (!requestRel) {
        return reply
          .code(400)
          .send(rfsError('A download target is required (download/<id>).'));
      }

      const target = parseRfsDownloadTarget(requestRel);
      if (target.kind === 'invalid') {
        return reply
          .code(400)
          .send(rfsError(`Path "${requestRel}" is not readable.`));
      }

      const sendResolvedNode = (resolved: RfsResolvedNode) => {
        if (resolved.meta.rev) {
          const etag = `"${resolved.meta.rev}"`;
          reply.header('ETag', etag);
          if (ifNoneMatchSatisfied(request.headers['if-none-match'], etag)) {
            return reply.code(304).send();
          }
        }
        reply.headers(rfsMetaHeaders(resolved));
        const bytes = Buffer.from(resolved.markdown, 'utf8');
        return reply
          .header('Content-Type', 'text/markdown; charset=utf-8')
          .header('Content-Length', String(bytes.byteLength))
          .send(bytes);
      };

      const handle = space(canvasId);
      switch (target.kind) {
        case 'id-or-artifact': {
          const node = await resolveRfsNodeById(canvasId, target.value);
          if (node) return sendResolvedNode(node);
          if (await sendBlob(request, reply, handle.artifacts, target.value)) {
            return reply;
          }
          return reply
            .code(404)
            .send(rfsError(`No node or artifact at "${requestRel}".`));
        }
        case 'artifact': {
          if (await sendBlob(request, reply, handle.artifacts, target.key)) {
            return reply;
          }
          return reply.code(404).send(rfsError(`No file at "${requestRel}".`));
        }
        case 'upload': {
          if (await sendBlob(request, reply, handle.uploads, target.name)) {
            return reply;
          }
          return reply.code(404).send(rfsError(`No file at "${requestRel}".`));
        }
        case 'legacy-node': {
          const node = await resolveRfsNodeByFilename(
            canvasId,
            target.filename,
          );
          if (node) return sendResolvedNode(node);
          return reply.code(404).send(rfsError(`No file at "${requestRel}".`));
        }
      }
    },
  );

  // ── POST /:canvasId/upload/* ──
  app.post<{ Params: RfsUploadParams }>(
    '/:canvasId/upload/*',
    async (request, reply) => {
      const params = rfsUploadParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply
          .code(400)
          .send(
            rfsError(
              'Invalid upload Space or filename (upload/<file>).',
              'validation_failed',
            ),
          );
      }
      const { canvasId, '*': filename } = params.data;
      const body = request.body;
      if (!Buffer.isBuffer(body)) {
        return reply
          .code(400)
          .send(rfsError('Upload body must be the raw file bytes.'));
      }

      const base = parseUploadFilenameHint(filename);
      if (!base) {
        return reply
          .code(400)
          .send(rfsError(`Upload path "${filename}" is not allowed.`));
      }

      const rawExt = path.extname(base).toLowerCase();
      const ext = /^\.[a-z0-9]{1,16}$/.test(rawExt) ? rawExt : '';
      const id = `${createId('artifact')}${ext}`;

      let missingSpace = false;
      try {
        await withLegacyUploadMutation(canvasId, async () => {
          const handle = space(canvasId);
          if (!(await handle.read())) {
            missingSpace = true;
            return;
          }
          await handle.artifacts.put(id, body);
        });
      } catch (err) {
        if (err instanceof BlobNameError) {
          return reply
            .code(400)
            .send(rfsError(`Upload path "${filename}" is not allowed.`));
        }
        request.log.error({ err, canvasId, filename }, 'rfs upload failed');
        return reply.code(500).send(rfsError(`Failed to store "${filename}".`));
      }
      if (missingSpace) {
        return reply
          .code(404)
          .send(rfsError('Canvas not found.', 'canvas_not_found'));
      }

      const payload: RfsUploadResponse = {
        id,
        size: body.length,
      };
      return reply.code(201).send(payload);
    },
  );

  // ── DELETE /:canvasId/upload/* ──
  app.delete<{ Params: RfsUploadParams }>(
    '/:canvasId/upload/*',
    async (request, reply) => {
      const params = rfsUploadParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply
          .code(400)
          .send(
            rfsError(
              'Invalid upload Space or filename (upload/<file>).',
              'validation_failed',
            ),
          );
      }
      const { canvasId, '*': filename } = params.data;
      try {
        return await withLegacyUploadMutation(canvasId, async () => {
          if (!storageServes('builtin-file-tools')) {
            try {
              safeJoin('/upload', filename);
            } catch {
              return reply
                .code(400)
                .send(rfsError(`Upload path "${filename}" is not allowed.`));
            }
            if (!(await space(canvasId).read())) {
              return reply
                .code(404)
                .send(rfsError('Canvas not found.', 'canvas_not_found'));
            }
            return reply
              .code(404)
              .send(rfsError(`No staged file at "upload/${filename}".`));
          }
          const uploadRoot = safeResolve(canvasId, '.upload');
          let absPath: string;
          try {
            absPath = safeJoin(uploadRoot, filename);
          } catch {
            return reply
              .code(400)
              .send(rfsError(`Upload path "${filename}" is not allowed.`));
          }
          if (!existsSync(absPath)) {
            return reply
              .code(404)
              .send(rfsError(`No staged file at "upload/${filename}".`));
          }
          await rm(absPath, { force: true });
          return reply.code(204).send();
        });
      } catch (error) {
        request.log.error(
          { err: error, canvasId, filename },
          'rfs upload deletion failed',
        );
        return reply
          .code(500)
          .send(rfsError(`Failed to delete "upload/${filename}".`));
      }
    },
  );

  // ── Task creation and Run launch ──
  app.get<{ Params: { canvasId: string } }>(
    '/:canvasId/agent/profiles',
    async (request, reply) => {
      const { canvasId } = request.params;
      const parsedQuery = rfsAgentProfilesQuerySchema.safeParse(request.query);
      if (!parsedQuery.success) {
        return reply
          .code(400)
          .send(rfsError('Invalid Profile query parameters.', 'invalid_query'));
      }
      // The caller's own Profile is a convenience mark; a caller that does
      // not name its conversation, or names one this Space cannot resolve,
      // still gets the list.
      const hostThreadId = rfsAgentProfilesHeadersSchema.safeParse(
        request.headers,
      ).data?.['x-huabu-host-thread-id'];
      let selfProfileId: string | undefined;
      if (hostThreadId) {
        try {
          const binding = (
            await agentThreadResolver.resolveAgentNode(canvasId, hostThreadId)
          )?.agentBinding;
          selfProfileId =
            binding?.kind === 'external'
              ? binding.profileId
              : binding?.kind === 'internal'
                ? HUABU_AGENT_PROFILE_ID
                : undefined;
        } catch (error) {
          request.log.warn(
            { err: error, canvasId, hostThreadId },
            'Could not resolve the calling Agent for the Profile list',
          );
        }
      }
      try {
        const response: RfsAgentProfilesResponse = {
          profiles: await listAvailableAgentProfiles(undefined, {
            selfProfileId,
            ...(parsedQuery.data.discover
              ? {
                  includeBuiltinCapabilities: true,
                  discover: true,
                  logger: request.log,
                }
              : {}),
          }),
        };
        return reply.send(response);
      } catch (error) {
        if (
          error instanceof SelectableAgentProfileError &&
          error.code === 'registry_unavailable'
        ) {
          return reply.code(503).send(rfsError(error.message, error.code));
        }
        throw error;
      }
    },
  );

  app.post<{ Params: { canvasId: string } }>(
    '/:canvasId/task/create',
    async (request, reply) => {
      const body = Buffer.isBuffer(request.body)
        ? request.body.toString('utf8')
        : '';
      let json: unknown;
      try {
        json = JSON.parse(body || '{}');
      } catch {
        return reply
          .code(400)
          .send(rfsError('Request body is not valid JSON.', 'invalid_json'));
      }
      const parsed = createTaskRequestSchema.safeParse(json);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(
            rfsError(
              parsed.error.issues[0]?.message ?? 'Invalid Task request.',
              'validation_failed',
            ),
          );
      }

      try {
        const task = await taskService.create(
          request.params.canvasId,
          parsed.data,
        );
        const response: CreateTaskResponse = { task };
        return reply.code(201).send(response);
      } catch (error) {
        if (error instanceof TaskCreationError) {
          const status =
            error.code === 'invalid_input'
              ? 400
              : error.code === 'profile_registry_unavailable'
                ? 503
                : ['canvas_not_found', 'profile_not_found'].includes(error.code)
                  ? 404
                  : 500;
          const reason = error.createdAnchorNodeId
            ? `${error.message} Created Task Note: ${error.createdAnchorNodeId}.`
            : error.message;
          return reply.code(status).send(rfsError(reason, error.code));
        }
        throw error;
      }
    },
  );

  app.post<{ Params: { canvasId: string; taskId: string } }>(
    '/:canvasId/task/:taskId/run/create',
    async (request, reply) => {
      const body = Buffer.isBuffer(request.body)
        ? request.body.toString('utf8')
        : '';
      let json: unknown;
      try {
        json = JSON.parse(body || '{}');
      } catch {
        return reply
          .code(400)
          .send(rfsError('Request body is not valid JSON.', 'invalid_json'));
      }
      const parsed = startTaskRunRequestSchema.safeParse(json);
      if (!parsed.success) {
        return reply
          .code(400)
          .send(
            rfsError(
              parsed.error.issues[0]?.message ?? 'Invalid Run request.',
              'validation_failed',
            ),
          );
      }

      try {
        const run = await runLauncher.start(
          request.params.canvasId,
          request.params.taskId,
          parsed.data,
          { logger: request.log },
        );
        const response: StartTaskRunResponse = { run };
        return reply.code(201).send(response);
      } catch (error) {
        if (error instanceof RunLaunchError) {
          const status =
            error.code === 'invalid_input'
              ? 400
              : error.code === 'profile_registry_unavailable'
                ? 503
                : ['task_not_found', 'profile_not_found'].includes(error.code)
                  ? 404
                  : error.code === 'root_position_failed'
                    ? 409
                    : 500;
          const partial = [
            error.runId ? `Run: ${error.runId}.` : '',
            error.rootNodeId ? `Root node: ${error.rootNodeId}.` : '',
            error.rootThreadId ? `Root thread: ${error.rootThreadId}.` : '',
          ]
            .filter(Boolean)
            .join(' ');
          const reason = partial
            ? `${error.message} ${partial}`
            : error.message;
          return reply.code(status).send(rfsError(reason, error.code));
        }
        throw error;
      }
    },
  );

  app.post<{
    Params: { canvasId: string; taskId: string; runId: string };
  }>('/:canvasId/task/:taskId/run/:runId/complete', async (request, reply) => {
    const body = Buffer.isBuffer(request.body)
      ? request.body.toString('utf8')
      : '';
    let json: unknown;
    try {
      json = JSON.parse(body || '{}');
    } catch {
      return reply
        .code(400)
        .send(rfsError('Request body is not valid JSON.', 'invalid_json'));
    }
    const parsed = completeTaskRunRequestSchema.safeParse(json);
    if (!parsed.success) {
      return reply
        .code(400)
        .send(
          rfsError(
            parsed.error.issues[0]?.message ??
              'Invalid Run completion request.',
            'validation_failed',
          ),
        );
    }

    try {
      const run = await runCompletionService.complete(
        request.params.canvasId,
        request.params.taskId,
        request.params.runId,
        parsed.data,
      );
      const response: CompleteTaskRunResponse = { run };
      return reply.send(response);
    } catch (error) {
      if (error instanceof RunCompletionError) {
        const status =
          error.code === 'invalid_input'
            ? 400
            : ['task_not_found', 'run_not_found'].includes(error.code)
              ? 404
              : ['run_not_running', 'completion_conflict'].includes(error.code)
                ? 409
                : 500;
        return reply.code(status).send(rfsError(error.message, error.code));
      }
      throw error;
    }
  });

  // ── POST /:canvasId/agent ──
  app.post<{ Params: { canvasId: string } }>(
    '/:canvasId/agent',
    async (request, reply) => {
      const { canvasId } = request.params;
      const parsedHeaders = rfsAgentCreateHeadersSchema.safeParse(
        request.headers,
      );
      if (!parsedHeaders.success) {
        return reply
          .code(400)
          .send(rfsError('Invalid Agent creation headers.'));
      }

      const body = Buffer.isBuffer(request.body)
        ? request.body.toString('utf8')
        : '';
      const contentType = request.headers['content-type'] ?? '';
      let creation: {
        profileId?: string;
        prompt?: string;
        position?: { x: number; y: number };
        parentThreadId?: string;
        workingDirPath?: string;
        additionalInitialPreamble?: string;
        model?: string;
        thoughtLevel?: string;
      };
      if (contentType.includes('application/json')) {
        let json: unknown;
        try {
          json = JSON.parse(body || '{}');
        } catch {
          return reply
            .code(400)
            .send(rfsError('Request body is not valid JSON.', 'invalid_json'));
        }
        const parsed = rfsAgentCreateRequestSchema.safeParse(json);
        if (!parsed.success) {
          return reply
            .code(400)
            .send(
              rfsError(
                parsed.error.issues[0]?.message ??
                  'Invalid Agent creation request.',
                'validation_failed',
              ),
            );
        }
        creation = parsed.data;
      } else {
        const prompt = body.trim();
        if (!prompt) {
          return reply
            .code(400)
            .send(rfsError('A non-empty prompt is required.'));
        }
        creation = { prompt };
      }

      const start = parsedHeaders.data['x-huabu-agent-start'] ?? true;
      if (!start && !contentType.includes('application/json')) {
        return reply
          .code(400)
          .send(
            rfsError(
              'Create-only Agent requests must use application/json.',
              'invalid_creation_mode',
            ),
          );
      }
      if (start && !creation.prompt) {
        return reply
          .code(400)
          .send(
            rfsError(
              'An initial prompt is required when X-Huabu-Agent-Start is true.',
              'prompt_required',
            ),
          );
      }
      if (!start && creation.prompt) {
        return reply
          .code(400)
          .send(
            rfsError(
              'Create-only Agent requests must omit prompt.',
              'prompt_not_allowed',
            ),
          );
      }

      const parentThreadId =
        creation.parentThreadId ?? parsedHeaders.data['x-huabu-host-thread-id'];
      let parentNodeId;
      let parentLookupFailed = false;
      if (parentThreadId) {
        try {
          parentNodeId = await agentThreadResolver.resolveAgentNodeId(
            canvasId,
            parentThreadId,
          );
        } catch (error) {
          parentLookupFailed = true;
          request.log.warn(
            { error, canvasId, parentThreadId },
            'rfs Agent parent lookup failed; creating without connection',
          );
        }
      }

      let position;
      try {
        position =
          creation.position ??
          (await resolveAgentNodePosition(canvasId, parentNodeId ?? undefined));
      } catch (error) {
        if (
          error instanceof AgentNodeCreationError &&
          error.code === 'canvas_not_found'
        ) {
          return reply.code(404).send(rfsError(error.message, error.code));
        }
        throw error;
      }

      let created;
      try {
        created = await agentNodeService.create({
          canvasId,
          profileId: creation.profileId,
          position,
          ...(parentNodeId
            ? {
                anchor: {
                  kind: 'delegated' as const,
                  parentAgentNodeId: parentNodeId,
                },
              }
            : {}),
          launchOverrides: {
            ...(creation.workingDirPath !== undefined
              ? { workingDirPath: creation.workingDirPath }
              : {}),
            ...(creation.additionalInitialPreamble !== undefined
              ? {
                  additionalInitialPreamble: creation.additionalInitialPreamble,
                }
              : {}),
            ...(creation.model !== undefined ? { model: creation.model } : {}),
            ...(creation.thoughtLevel !== undefined
              ? { thoughtLevel: creation.thoughtLevel }
              : {}),
          },
        });
      } catch (error) {
        if (error instanceof AgentNodeCreationError) {
          const status =
            error.code === 'canvas_not_found'
              ? 404
              : error.code === 'default_profile_unconfigured'
                ? 409
                : error.code === 'profile_registry_unavailable'
                  ? 503
                  : error.code === 'profile_not_selectable'
                    ? 404
                    : ['invalid_launch_overrides', 'invalid_position'].includes(
                          error.code,
                        )
                      ? 400
                      : 500;
          const code =
            error.code === 'profile_not_selectable'
              ? 'profile_not_found'
              : error.code;
          const message =
            error.code === 'profile_not_selectable' && creation.profileId
              ? `Agent Profile ${creation.profileId} is unavailable.`
              : error.message;
          return reply.code(status).send(rfsError(message, code));
        }
        throw error;
      }

      const eventMode = parsedHeaders.data['x-huabu-event-mode'] ?? 'final';
      const heartbeatSec = clampHeartbeatSec(
        parsedHeaders.data['x-huabu-heartbeat-sec'],
      );
      const warnings: RfsAgentCreateResponse['warnings'] = [];
      let parentConnection: RfsAgentCreateResponse['parentConnection'] =
        'not_requested';
      if (parentThreadId) {
        if (parentLookupFailed || created.parentConnection === 'failed') {
          parentConnection = 'failed';
          warnings.push({
            code: 'parent_connection_failed',
            message: 'The Agent was created without a parent connection.',
          });
        } else if (!parentNodeId) {
          parentConnection = 'not_found';
          warnings.push({
            code: 'parent_not_found',
            message:
              'No Agent Node was found for the requested parent thread; the Agent was created without a parent connection.',
          });
        } else {
          parentConnection = 'connected';
        }
      }

      const response: RfsAgentCreateResponse = {
        nodeId: created.nodeId,
        threadId: created.threadId,
        profileId: created.profileId,
        ...(created.model ? { model: created.model } : {}),
        ...(created.thoughtLevel ? { thoughtLevel: created.thoughtLevel } : {}),
        parentConnection,
        warnings,
      };
      if (!start) return reply.code(201).send(response);
      const initialPrompt = creation.prompt;
      if (!initialPrompt) {
        return reply
          .code(400)
          .send(rfsError('An initial prompt is required.', 'prompt_required'));
      }

      const target = await agentThreadService.resolveFixedTarget(
        canvasId,
        created.threadId,
      );
      if (!target) {
        return reply
          .code(500)
          .send(
            rfsError(
              `Agent ${created.nodeId} was created with thread ${created.threadId}, but its first turn could not resolve the new conversation.`,
              'agent_resolution_failed',
            ),
          );
      }
      let preparationFailed = false;
      const envelope = async () => {
        try {
          return await buildChatEnvelope({
            content: initialPrompt,
            fromAgent: await resolveSendingAgent(
              canvasId,
              parsedHeaders.data['x-huabu-host-thread-id'],
              created.threadId,
              parsedHeaders.data['x-huabu-awaits-answer'] ??
                eventMode === 'final',
              request.log,
            ),
            anchorNodeId: target.nodeId,
            canvasId,
            logger: request.log,
          });
        } catch (error) {
          preparationFailed = true;
          throw error;
        }
      };
      let invocation;
      try {
        invocation = await agentThreadService.submit(
          {
            threadId: created.threadId,
            canvasId,
            content: initialPrompt,
            mode: 'operate',
            envelope,
            fixedTarget: target,
            logger: request.log,
          },
          'rfs',
        );
      } catch (error) {
        if (error instanceof AgentThreadBusyError) {
          return reply.code(409).send(rfsError(error.message, 'thread_busy'));
        }
        request.log.error(
          {
            error,
            canvasId,
            nodeId: created.nodeId,
            threadId: created.threadId,
          },
          'rfs created Agent invocation failed',
        );
        return reply
          .code(500)
          .send(
            rfsError(
              preparationFailed
                ? `Agent ${created.nodeId} was created with thread ${created.threadId}, but its first prompt could not be prepared.`
                : `Agent ${created.nodeId} was created with thread ${created.threadId}, but its first turn could not start.`,
              preparationFailed
                ? 'prompt_preparation_failed'
                : 'invocation_failed',
            ),
          );
      }
      await streamAgent(reply, request, {
        canvasId,
        prompt: initialPrompt,
        threadId: created.threadId,
        eventMode,
        heartbeatSec,
        invocation,
        created: response,
        statusCode: 201,
      });
    },
  );

  // ── POST /:canvasId/agent/:threadId/prompt ──
  app.post<{ Params: { canvasId: string; threadId: string } }>(
    '/:canvasId/agent/:threadId/prompt',
    async (request, reply) => {
      const { canvasId, threadId } = request.params;
      const parsedHeaders = rfsAgentPromptHeadersSchema.safeParse(
        request.headers,
      );
      if (!parsedHeaders.success) {
        return reply
          .code(400)
          .send(rfsError('Invalid Agent prompt headers.', 'validation_failed'));
      }
      const body = Buffer.isBuffer(request.body)
        ? request.body.toString('utf8')
        : '';
      const contentType = request.headers['content-type'] ?? '';
      let prompt: string;
      let eventMode: RfsAgentEventMode =
        parsedHeaders.data['x-huabu-event-mode'] ?? 'final';
      let heartbeatSec = parsedHeaders.data['x-huabu-heartbeat-sec'];
      if (contentType.includes('application/json')) {
        let json: unknown;
        try {
          json = JSON.parse(body || '{}');
        } catch {
          return reply
            .code(400)
            .send(rfsError('Request body is not valid JSON.', 'invalid_json'));
        }
        const parsed = rfsAgentPromptRequestSchema.safeParse(json);
        if (!parsed.success) {
          return reply
            .code(400)
            .send(
              rfsError('Invalid Agent prompt request.', 'validation_failed'),
            );
        }
        prompt = parsed.data.prompt;
        eventMode =
          parsedHeaders.data['x-huabu-event-mode'] ??
          parsed.data.eventMode ??
          'final';
        heartbeatSec ??= parsed.data.heartbeatSec;
      } else {
        prompt = body.trim();
      }
      if (!prompt) {
        return reply
          .code(400)
          .send(rfsError('A non-empty prompt is required.'));
      }

      let target;
      let fixedTarget;
      try {
        fixedTarget = await agentThreadService.resolveFixedTarget(
          canvasId,
          threadId,
        );
        target =
          fixedTarget ??
          (await agentThreadResolver.resolveAgentNode(canvasId, threadId));
      } catch (error) {
        if (error instanceof AgentThreadResolutionError) {
          return reply
            .code(error.code === 'canvas_not_found' ? 404 : 409)
            .send(rfsError(error.message, 'invalid_thread_binding'));
        }
        throw error;
      }
      if (!target) {
        return reply
          .code(404)
          .send(
            rfsError(
              'No Agent Node exists for this thread in the requested Space.',
              'thread_not_found',
            ),
          );
      }

      const envelope = async () =>
        buildChatEnvelope({
          content: prompt,
          fromAgent: await resolveSendingAgent(
            canvasId,
            parsedHeaders.data['x-huabu-host-thread-id'],
            threadId,
            parsedHeaders.data['x-huabu-awaits-answer'] ??
              eventMode === 'final',
            request.log,
          ),
          anchorNodeId: target.nodeId,
          canvasId,
          logger: request.log,
        });
      let invocation;
      try {
        invocation = await agentThreadService.submit(
          {
            threadId,
            canvasId,
            content: prompt,
            mode: 'operate',
            envelope,
            fixedTarget,
            agentTarget: target,
            logger: request.log,
          },
          'rfs',
          parsedHeaders.data['x-huabu-no-wait']
            ? { content: prompt, noWait: true }
            : undefined,
        );
      } catch (error) {
        if (error instanceof AgentThreadBusyError) {
          return reply.code(409).send(rfsError(error.message, 'thread_busy'));
        }
        throw error;
      }
      if (parsedHeaders.data['x-huabu-no-wait'] && invocation.inboxReceipt)
        return reply.code(202).send(invocation.inboxReceipt);
      await streamAgent(reply, request, {
        canvasId,
        prompt,
        threadId,
        eventMode,
        heartbeatSec: clampHeartbeatSec(heartbeatSec),
        invocation,
        statusCode: 200,
      });
    },
  );
};

// ── Agent streaming ──

interface StreamAgentInput {
  canvasId: string;
  prompt: string;
  threadId: string;
  eventMode: RfsAgentEventMode;
  heartbeatSec: number;
  invocation: AgentThreadInvocation;
  statusCode: 200 | 201;
  created?: RfsAgentCreateResponse;
}

async function streamAgent(
  reply: FastifyReply,
  request: FastifyRequest,
  input: StreamAgentInput,
): Promise<void> {
  const {
    canvasId,
    prompt,
    threadId,
    eventMode,
    heartbeatSec,
    invocation,
    statusCode,
    created,
  } = input;
  const debug = isPromptDebugEnabled();
  const startedAt = Date.now();
  let toolCalls = 0;
  let outcome: 'ok' | 'error' | 'aborted' | 'incomplete' = 'incomplete';
  if (debug) {
    // BEGIN banner. Grep `ask-huabu` to list every round's boundaries, or
    // grep the `reachback-…` threadId (shown here) to pull one whole round.
    request.log.info(
      `[reachback ${threadId}] ┏━ ask-huabu BEGIN · canvas=${canvasId} · prompt: ${truncForLog(
        prompt,
      )}`,
    );
  }

  const raw = reply.raw;
  try {
    reply.hijack();
    raw.writeHead(statusCode, SSE_HEADERS);
    raw.flushHeaders?.();
    raw.write(': ok\n\n');
    raw.write(`: threadId ${threadId}\n\n`);
    if (created) {
      raw.write(`event: created\ndata: ${JSON.stringify(created)}\n\n`);
    }
    if (eventMode === 'all') {
      if (invocation.inboxReceipt)
        raw.write(
          `event: ${AGENT_HOST_SSE_EVENTS.Received}\ndata: ${JSON.stringify(invocation.inboxReceipt)}\n\n`,
        );
      raw.write(
        `event: ${AGENT_SSE_EVENTS.Meta}\ndata: ${JSON.stringify({
          threadId,
          mode: 'operate',
        })}\n\n`,
      );
    }
  } catch (error) {
    await invocation.dispose(error);
    throw error;
  }

  let clientConnected = true;
  // Timer-driven heartbeats keep proxies / client timeouts at bay during a
  // long agent turn, independent of how often the agent actually emits.
  const heartbeat = setInterval(() => {
    if (clientConnected) raw.write(': ping\n\n');
  }, heartbeatSec * 1000);

  const onClose = (): void => {
    clientConnected = false;
  };
  raw.once('close', onClose);
  request.raw.socket?.once('close', onClose);

  const acceptanceForwarded = invocation.acceptance.then((acceptance) => {
    if (acceptance && clientConnected && eventMode === 'all') {
      raw.write(
        `event: ${AGENT_HOST_SSE_EVENTS.Accepted}\ndata: ${JSON.stringify(acceptance)}\n\n`,
      );
    }
  });

  try {
    for await (const event of invocation.events) {
      if (event.type === 'tool_call') toolCalls += 1;
      else if (event.type === 'done') outcome = 'ok';
      else if (event.type === 'error') outcome = 'error';
      if (debug) logReachbackEvent(request, threadId, event);
      if (eventMode === 'final') {
        // Clean mode: only the final answer text reaches the wire, as
        // `data:` frames a `sed` one-liner can extract.
        if (event.type === 'done' && clientConnected) {
          writeDataText(raw, event.data.message);
        } else if (event.type === 'error' && clientConnected) {
          raw.write(
            `event: ${AGENT_SSE_EVENTS.Error}\ndata: ${JSON.stringify(
              event.data,
            )}\n\n`,
          );
        }
      } else if (clientConnected) {
        raw.write(
          `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`,
        );
      }
    }
    // A pre-start failure can settle acceptance only after its error is drained.
    await acceptanceForwarded;
    if (clientConnected && eventMode === 'all' && outcome !== 'error') {
      raw.write(`event: ${AGENT_SSE_EVENTS.End}\ndata: {}\n\n`);
    }
  } catch (err: unknown) {
    outcome = 'error';
    const message = err instanceof Error ? err.message : 'Internal agent error';
    if (clientConnected) {
      raw.write(
        `event: ${AGENT_SSE_EVENTS.Error}\ndata: ${JSON.stringify({
          error: message,
        })}\n\n`,
      );
    }
  } finally {
    clearInterval(heartbeat);
    raw.removeListener('close', onClose);
    request.raw.socket?.removeListener('close', onClose);
    if (clientConnected) raw.end();
    if (debug) {
      if (outcome === 'incomplete' && invocation.signal.aborted) {
        outcome = 'aborted';
      }
      const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
      // END banner mirrors BEGIN: same `ask-huabu` token + threadId, plus
      // outcome / elapsed / tool count for quick scanning.
      request.log.info(
        `[reachback ${threadId}] ┗━ ask-huabu END · ${outcome} · ${secs}s · ${toolCalls} tools · canvas=${canvasId}`,
      );
    }
  }
}

export default rfsRoutes;
