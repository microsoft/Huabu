// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { z } from 'zod';

import {
  SPACE_ASSISTANT_SSE_EVENTS,
  spaceAssistantSettingsSchema,
  spaceDispatchBodySchema,
} from '@huabu/shared';

import {
  DispatchConflictError,
  SpaceAssistantDisabledError,
  spaceDispatchService,
  SpaceNotFoundError,
} from './dispatch-service.js';
import { routerPool } from './router-pool.js';
import {
  getSpaceAssistantSettings,
  resolveRouterProfileId,
  setSpaceAssistantSettings,
} from './settings.js';
import { canChangeOwnSettings } from '../../security/owner.js';
import { WorkspaceActivationInProgressError } from '../../workspace.js';

import type {
  ApiResult,
  SpaceAssistantSettings,
  SpaceDispatchView,
} from '@huabu/shared';
import type { FastifyPluginAsync } from 'fastify';

const dispatchParamsSchema = z.object({ requestId: z.string().min(1) });
const canvasQuerySchema = z.object({ canvasId: z.string().min(1) });
const preheatBodySchema = z.strictObject({ canvasId: z.string().min(1) });

const TERMINAL = new Set(['done', 'failed']);

const spaceAssistantRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Reply: ApiResult<SpaceAssistantSettings> }>(
    '/settings',
    async () => {
      const settings = await getSpaceAssistantSettings();
      // Resume what a restart left open, for a person who has the feature on; with it off nothing is read.
      if (settings.enabled) spaceDispatchService.kick();
      return settings;
    },
  );

  app.put<{ Reply: ApiResult<SpaceAssistantSettings> }>(
    '/settings',
    async (request, reply) => {
      if (!canChangeOwnSettings(request)) {
        return reply.status(403).send({
          message: 'Forbidden: Space Assistant settings require authorization',
        });
      }
      const parsed = spaceAssistantSettingsSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          message: parsed.error.issues[0]?.message ?? 'Invalid settings',
          code: 'validation_failed',
        });
      }
      // A field the page does not send keeps its saved value.
      await setSpaceAssistantSettings({
        ...(await getSpaceAssistantSettings()),
        ...parsed.data,
      });
      // The answer is what was stored, read back, not what the request said.
      return getSpaceAssistantSettings();
    },
  );

  // Accept a message. The answer is the dispatch's first view; its progress
  // comes from the events route, and it finishes whether or not anyone listens.
  app.post<{ Reply: ApiResult<SpaceDispatchView> }>(
    '/dispatches',
    async (request, reply) => {
      const parsed = spaceDispatchBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          message: parsed.error.issues[0]?.message ?? 'Invalid body',
          code: 'validation_failed',
        });
      }
      try {
        return reply
          .code(202)
          .send(await spaceDispatchService.submit(parsed.data));
      } catch (error) {
        if (error instanceof SpaceAssistantDisabledError)
          return reply
            .code(409)
            .send({ message: error.message, code: 'space_assistant_disabled' });
        if (error instanceof DispatchConflictError)
          return reply
            .code(409)
            .send({ message: error.message, code: 'dispatch_conflict' });
        if (error instanceof SpaceNotFoundError)
          return reply.code(404).send({ message: 'Canvas not found' });
        // The Workspace is being switched: nothing was queued, so sending again is safe.
        if (error instanceof WorkspaceActivationInProgressError)
          return reply
            .code(409)
            .send({ message: error.message, code: 'workspace_switching' });
        throw error;
      }
    },
  );

  app.get<{ Reply: ApiResult<SpaceDispatchView> }>(
    '/dispatches/:requestId',
    async (request, reply) => {
      const params = dispatchParamsSchema.safeParse(request.params);
      const query = canvasQuerySchema.safeParse(request.query);
      if (!params.success || !query.success)
        return reply.code(400).send({ message: 'Invalid request' });
      const view = await spaceDispatchService.get(
        params.data.requestId,
        query.data.canvasId,
      );
      if (!view) return reply.code(404).send({ message: 'Dispatch not found' });
      return view;
    },
  );

  // Progress of one dispatch: its current view, then each change, until it settles.
  app.get('/dispatches/:requestId/events', async (request, reply) => {
    const params = dispatchParamsSchema.safeParse(request.params);
    const query = canvasQuerySchema.safeParse(request.query);
    if (!params.success || !query.success)
      return reply.code(400).send({ message: 'Invalid request' });
    const { requestId } = params.data;
    // Listen before reading the current view, so a change in between is not lost.
    const early: SpaceDispatchView[] = [];
    const stream: { live?: (view: SpaceDispatchView) => void } = {};
    const stop = spaceDispatchService.subscribe(
      { canvasId: query.data.canvasId, requestId },
      (view) => (stream.live ? stream.live(view) : early.push(view)),
    );
    // A client that leaves while the dispatch is looked up must not leave the listener behind.
    request.raw.once('close', stop);
    let first: SpaceDispatchView | undefined;
    try {
      first = await spaceDispatchService.get(requestId, query.data.canvasId);
    } catch (error) {
      stop();
      throw error;
    }
    if (!first) {
      stop();
      return reply.code(404).send({ message: 'Dispatch not found' });
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const finish = () => {
      stop();
      if (!reply.raw.writableEnded) reply.raw.end();
    };
    const send = (view: SpaceDispatchView) => {
      if (reply.raw.writableEnded) return;
      reply.raw.write(
        `event: ${SPACE_ASSISTANT_SSE_EVENTS.View}\ndata: ${JSON.stringify(view)}\n\n`,
      );
      if (TERMINAL.has(view.phase)) finish();
    };
    reply.raw.once('close', finish);
    // What came in while reading, then the view read, unless a newer one settled it already.
    const last = early.at(-1);
    const views =
      last && !(TERMINAL.has(first.phase) && !TERMINAL.has(last.phase))
        ? early
        : [...early, first];
    for (const view of views) send(view);
    stream.live = send;
  });

  // Start the Space's router ahead of its first message. Best effort: a
  // router that cannot start only means the first message waits for one.
  app.post('/preheat', async (request, reply) => {
    const body = preheatBodySchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ message: 'Invalid body' });
    const settings = await getSpaceAssistantSettings();
    if (!settings.enabled) return reply.code(202).send({ started: false });
    // Opening or switching to a Space is a call into this Workspace: what a restart left open resumes.
    spaceDispatchService.kick();
    const profileId = await resolveRouterProfileId(settings);
    if (!profileId) return reply.code(202).send({ started: false });
    void routerPool
      .ensure(body.data.canvasId, profileId)
      .catch((error: unknown) =>
        request.log.warn({ error }, 'Space router preheat failed'),
      );
    return reply.code(202).send({ started: true });
  });
};

export default spaceAssistantRoutes;
