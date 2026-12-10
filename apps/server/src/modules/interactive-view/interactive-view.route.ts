// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  interactiveViewActionParamsSchema,
  interactiveViewActionRequestSchema,
  interactiveViewBindingParamsSchema,
  interactiveViewInvokeRequestSchema,
  interactiveViewResourceParamsSchema,
  injectWebPageProbe,
  pageProbeQuerySchema,
  replaceInteractiveViewDataNodeRequestSchema,
  replaceInteractiveViewStateRequestSchema,
  type ApiResult,
  type InteractiveViewActionRequest,
  type InteractiveViewActionResponse,
  type InteractiveViewInvokeRequest,
  type InteractiveViewInvokeResponse,
  type InteractiveViewResource,
  type InteractiveViewRuntimeSnapshot,
  type PageProbeQuery,
  type ReplaceInteractiveViewDataNodeRequest,
  type ReplaceInteractiveViewDataNodeResponse,
  type ReplaceInteractiveViewStateRequest,
} from '@huabu/shared';

import {
  InteractiveViewServiceError,
  interactiveViewService,
  type InteractiveViewInvokeGuards,
} from './interactive-view.service.js';
import { resolveProfileSnapshot } from '../agent/acp/profile-snapshot.js';
import { agenetes, EXTERNAL_DRIVER_KIND } from '../agent/agenetes/drivers.js';
import { AgentThreadResolutionError } from '../agent/agent-thread-resolver.js';
import { agentThreadService } from '../agent/agent-thread.service.js';
import { sandboxStoredDocument, sendBlob } from '../artifact/send-blob.js';
import { requireOwnAgentlet } from '../identity/agent-credentials.js';
import {
  getRequestIdentity,
  recordRequestAuthorization,
} from '../identity/request.js';
import {
  getSpaceAccess,
  isRestrictedRequest,
} from '../security/space-access.js';
import { space } from '../storage/index.js';
import { canvasAcpNamespace } from '../workspace/paths.js';

import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

function statusFor(error: InteractiveViewServiceError): number {
  switch (error.code) {
    case 'SPACE_ACCESS_REQUIRED':
    case 'AGENT_ACCESS_REQUIRED':
      return 403;
    case 'canvas_not_found':
    case 'view_not_found':
    case 'node_not_found':
    case 'data_node_not_found':
    case 'thread_not_found':
    case 'profile_not_found':
      return 404;
    case 'view_conflict':
    case 'data_node_conflict':
    case 'thread_busy':
    case 'default_profile_unconfigured':
      return 409;
    case 'profile_registry_unavailable':
      return 503;
    case 'invalid_definition':
    case 'invalid_state':
    case 'invalid_data_value':
    case 'invalid_action_input':
    case 'invalid_owner_thread':
    case 'renderer_not_found':
    case 'action_not_granted':
    case 'action_not_available':
      return 400;
    default:
      return 500;
  }
}

function buildInvokeGuards(
  request: FastifyRequest,
  canvasId: string,
): InteractiveViewInvokeGuards {
  return {
    requireWriteAccess: async () => {
      const access = await getSpaceAccess(request, canvasId);
      if (!access.write) {
        throw new InteractiveViewServiceError(
          'SPACE_ACCESS_REQUIRED',
          'Space is read-only for this principal',
        );
      }
      recordRequestAuthorization(request, 'write', {
        type: 'space',
        id: canvasId,
      });
    },
    authorizeAgentThread: async (threadId: string) => {
      if (!getRequestIdentity(request)) return;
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
        if (record || !isRestrictedRequest(request)) return;
        const target = await agentThreadService.resolveExternalTarget(
          canvasId,
          threadId,
        );
        if (target && !(await resolveProfileSnapshot(target.binding.profileId)))
          throw new InteractiveViewServiceError(
            'AGENT_ACCESS_REQUIRED',
            'Agent is unavailable to this user',
          );
      } catch (error) {
        if (error instanceof AgentThreadResolutionError) return;
        throw error;
      }
    },
    authorizeAgentProfile: async (profileId: string) => {
      if (!isRestrictedRequest(request)) return;
      if (profileId === 'huabu:builtin') return;
      if (!(await resolveProfileSnapshot(profileId))) {
        throw new InteractiveViewServiceError(
          'AGENT_ACCESS_REQUIRED',
          'Agent is unavailable to this user',
        );
      }
    },
  };
}

const interactiveViewRoutes: FastifyPluginAsync = async (app) => {
  app.get<{
    Params: { canvasId: string; nodeId: string };
    Querystring: PageProbeQuery;
  }>('/:canvasId/:nodeId/renderer', async (request, reply) => {
    const params = interactiveViewResourceParamsSchema.safeParse(
      request.params,
    );
    const query = pageProbeQuerySchema.safeParse(request.query ?? {});
    if (!params.success || !query.success) {
      return reply.code(400).send({
        message: 'Invalid Interactive View renderer identity',
        code: 'validation_failed',
      });
    }
    try {
      const artifacts = space(params.data.canvasId).artifacts;
      const resource = await interactiveViewService.get(
        params.data.canvasId,
        params.data.nodeId,
      );
      reply.header(
        'Content-Security-Policy',
        [
          "default-src 'none'",
          "script-src 'unsafe-inline'",
          "style-src 'unsafe-inline'",
          'img-src data: blob:',
          'font-src data:',
          'media-src data: blob:',
          "connect-src 'none'",
          "object-src 'none'",
          "base-uri 'none'",
          "form-action 'none'",
          "frame-src 'none'",
          "worker-src 'none'",
          "navigate-to 'none'",
          "frame-ancestors 'self'",
        ].join('; '),
      );
      // The application's frames ask for the page probe, which answers
      // for a document they cannot read. It is an inline script that talks
      // only to its parent window, so the renderer's policy admits it and
      // it gains nothing the renderer lacks.
      if (query.data.probe === '1') {
        const renderer = await artifacts.read(resource.rendererArtifact);
        if (!renderer) {
          return reply.code(404).send({
            message: 'Interactive View renderer artifact does not exist',
            code: 'renderer_not_found',
          });
        }
        sandboxStoredDocument(request, reply);
        return reply
          .header('Content-Type', 'text/html; charset=utf-8')
          .header('X-Content-Type-Options', 'nosniff')
          .send(injectWebPageProbe(renderer.toString('utf8')));
      }
      const sent = await sendBlob(
        request,
        reply,
        artifacts,
        resource.rendererArtifact,
      );
      if (!sent) {
        return reply.code(404).send({
          message: 'Interactive View renderer artifact does not exist',
          code: 'renderer_not_found',
        });
      }
      return reply;
    } catch (error) {
      if (error instanceof InteractiveViewServiceError) {
        return reply
          .code(statusFor(error))
          .send({ message: error.message, code: error.code });
      }
      throw error;
    }
  });

  app.post<{
    Params: { canvasId: string; nodeId: string; actionId: string };
    Body: InteractiveViewActionRequest;
    Reply: ApiResult<InteractiveViewActionResponse>;
  }>(
    '/:canvasId/:nodeId/actions/:actionId',
    // The action is delivered to the view's agent as a new turn.
    async (request, reply) => {
      const params = interactiveViewActionParamsSchema.safeParse(
        request.params,
      );
      const body = interactiveViewActionRequestSchema.safeParse(
        request.body ?? {},
      );
      if (!params.success || !body.success) {
        return reply.code(400).send({
          message: 'Invalid Interactive View action request',
          code: 'validation_failed',
        });
      }
      try {
        await interactiveViewService.submitAgentEvent(
          params.data.canvasId,
          params.data.nodeId,
          params.data.actionId,
          body.data.input,
          request.log,
          buildInvokeGuards(request, params.data.canvasId),
        );
        return reply.send({ accepted: true });
      } catch (error) {
        if (error instanceof InteractiveViewServiceError) {
          return reply
            .code(statusFor(error))
            .send({ message: error.message, code: error.code });
        }
        throw error;
      }
    },
  );

  app.get<{
    Params: { canvasId: string; nodeId: string };
    Reply: ApiResult<InteractiveViewResource>;
  }>('/:canvasId/:nodeId', async (request, reply) => {
    const parsed = interactiveViewResourceParamsSchema.safeParse(
      request.params,
    );
    if (!parsed.success) {
      return reply.code(400).send({
        message: parsed.error.issues[0]?.message ?? 'Invalid View identity',
        code: 'validation_failed',
      });
    }
    try {
      return reply.send(
        await interactiveViewService.get(
          parsed.data.canvasId,
          parsed.data.nodeId,
        ),
      );
    } catch (error) {
      if (error instanceof InteractiveViewServiceError) {
        return reply
          .code(statusFor(error))
          .send({ message: error.message, code: error.code });
      }
      throw error;
    }
  });

  app.put<{
    Params: { canvasId: string; nodeId: string };
    Body: ReplaceInteractiveViewStateRequest;
    Reply: ApiResult<InteractiveViewResource>;
  }>('/:canvasId/:nodeId/state', async (request, reply) => {
    const params = interactiveViewResourceParamsSchema.safeParse(
      request.params,
    );
    const body = replaceInteractiveViewStateRequestSchema.safeParse(
      request.body,
    );
    if (!params.success || !body.success) {
      return reply.code(400).send({
        message:
          (!params.success
            ? params.error.issues[0]?.message
            : body.success
              ? undefined
              : body.error.issues[0]?.message) ?? 'Invalid state replacement',
        code: 'validation_failed',
      });
    }
    try {
      return reply.send(
        await interactiveViewService.replaceState(
          params.data.canvasId,
          params.data.nodeId,
          body.data.revision,
          body.data.value,
          'host-bridge',
        ),
      );
    } catch (error) {
      if (error instanceof InteractiveViewServiceError) {
        return reply.code(statusFor(error)).send({
          message: error.message,
          code: error.code,
          ...(error.conflict
            ? {
                details: {
                  currentRevision: error.conflict.currentRevision,
                  currentState: error.conflict.currentState,
                },
              }
            : {}),
        });
      }
      throw error;
    }
  });

  app.put<{
    Params: { canvasId: string; nodeId: string; bindingId: string };
    Body: ReplaceInteractiveViewDataNodeRequest;
    Reply: ApiResult<ReplaceInteractiveViewDataNodeResponse>;
  }>('/:canvasId/:nodeId/bindings/:bindingId', async (request, reply) => {
    const params = interactiveViewBindingParamsSchema.safeParse(request.params);
    const body = replaceInteractiveViewDataNodeRequestSchema.safeParse(
      request.body,
    );
    if (!params.success || !body.success) {
      return reply.code(400).send({
        message:
          (!params.success
            ? params.error.issues[0]?.message
            : body.success
              ? undefined
              : body.error.issues[0]?.message) ??
          'Invalid Data Node binding replacement',
        code: 'validation_failed',
      });
    }
    try {
      return reply.send(
        await interactiveViewService.replaceDataNodeBinding(
          params.data.canvasId,
          params.data.nodeId,
          params.data.bindingId,
          body.data.revision,
          body.data.value,
          'host-bridge',
        ),
      );
    } catch (error) {
      if (error instanceof InteractiveViewServiceError) {
        return reply.code(statusFor(error)).send({
          message: error.message,
          code: error.code,
          ...(error.dataConflict
            ? {
                details: {
                  currentRevision: error.dataConflict.currentRevision,
                  currentValue: error.dataConflict.currentValue,
                },
              }
            : {}),
        });
      }
      throw error;
    }
  });

  app.get<{
    Params: { canvasId: string; nodeId: string };
    Reply: ApiResult<InteractiveViewRuntimeSnapshot>;
  }>('/:canvasId/:nodeId/runtime', async (request, reply) => {
    const parsed = interactiveViewResourceParamsSchema.safeParse(
      request.params,
    );
    if (!parsed.success) {
      return reply.code(400).send({
        message: parsed.error.issues[0]?.message ?? 'Invalid View identity',
        code: 'validation_failed',
      });
    }
    try {
      return reply.send(
        await interactiveViewService.runtimeSnapshot(
          parsed.data.canvasId,
          parsed.data.nodeId,
        ),
      );
    } catch (error) {
      if (error instanceof InteractiveViewServiceError) {
        return reply
          .code(statusFor(error))
          .send({ message: error.message, code: error.code });
      }
      throw error;
    }
  });

  app.post<{
    Params: { canvasId: string; nodeId: string };
    Body: InteractiveViewInvokeRequest;
    Reply: ApiResult<InteractiveViewInvokeResponse>;
  }>(
    '/:canvasId/:nodeId/invoke',
    { config: { spaceAccess: 'read' } },
    async (request, reply) => {
      const params = interactiveViewResourceParamsSchema.safeParse(
        request.params,
      );
      const body = interactiveViewInvokeRequestSchema.safeParse(
        request.body ?? {},
      );
      if (!params.success || !body.success) {
        return reply.code(400).send({
          message:
            (!params.success
              ? params.error.issues[0]?.message
              : body.success
                ? undefined
                : body.error.issues[0]?.message) ??
            'Invalid Interactive View invoke request',
          code: 'validation_failed',
        });
      }
      try {
        return reply.send(
          await interactiveViewService.invoke(
            params.data.canvasId,
            params.data.nodeId,
            body.data.actionId,
            body.data.input,
            request.log,
            buildInvokeGuards(request, params.data.canvasId),
          ),
        );
      } catch (error) {
        if (error instanceof InteractiveViewServiceError) {
          return reply.code(statusFor(error)).send({
            message: error.message,
            code: error.code,
            ...(error.conflict
              ? {
                  details: {
                    currentRevision: error.conflict.currentRevision,
                    currentState: error.conflict.currentState,
                  },
                }
              : error.dataConflict
                ? {
                    details: {
                      currentRevision: error.dataConflict.currentRevision,
                      currentValue: error.dataConflict.currentValue,
                    },
                  }
                : {}),
          });
        }
        throw error;
      }
    },
  );
};

export default interactiveViewRoutes;
