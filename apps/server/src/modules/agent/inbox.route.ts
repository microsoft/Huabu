// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  automationConfigSchema,
  inboxControlSchema,
  inboxEditSchema,
  inboxParamsSchema,
  inboxQuerySchema,
} from '@huabu/shared';

import { agentThreadService } from './agent-thread.service.js';
import { personalSettingsOwner } from '../identity/personal-settings.js';

import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

export function inboxRoutes(prefix = '/inbox/:threadId'): FastifyPluginAsync {
  return async (app) => {
    const agentInbox = agentThreadService.inbox;
    function target(request: FastifyRequest) {
      const params = inboxParamsSchema.safeParse(request.params);
      const query = inboxQuerySchema.safeParse(request.query);
      if (
        !params.success ||
        !query.success ||
        !(params.data.canvasId ?? query.data.canvasId) ||
        (params.data.canvasId &&
          query.data.canvasId &&
          params.data.canvasId !== query.data.canvasId)
      ) {
        throw Object.assign(
          new Error('A valid conversation and Space are required'),
          { statusCode: 400 },
        );
      }
      const canvasId = (params.data.canvasId ?? query.data.canvasId)!;
      const threadId = params.data.threadId;
      return {
        canvasId,
        threadId,
        messageId: params.data.messageId,
        automationId: params.data.automationId,
        revision: query.data.revision,
      };
    }

    const authorized = {
      preHandler: async (request: FastifyRequest) => {
        const { canvasId, threadId } = target(request);
        await agentInbox.authorizeTarget(canvasId, threadId);
      },
    };

    app.get(prefix, authorized, async (request) => {
      const t = target(request);
      return agentInbox.store.snapshot(t.canvasId, t.threadId, t.revision);
    });
    app.get(
      `${prefix}/messages/:messageId`,
      authorized,
      async (request, reply) => {
        const t = target(request);
        if (!t.messageId)
          return reply.code(400).send({ message: 'Message id is required' });
        return agentThreadService.messageStatus(
          t.canvasId,
          t.threadId,
          t.messageId,
        );
      },
    );
    app.post(prefix, async (request, reply) => {
      const t = target(request);
      const body = inboxControlSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ message: 'Invalid Inbox operation' });
      const control = agentInbox.store.beginPauseControl(
        t.canvasId,
        t.threadId,
      );
      try {
        await agentInbox.authorizeTarget(t.canvasId, t.threadId);
        await control.pause(body.data.operation === 'pause');
        if (body.data.operation === 'resume')
          agentInbox.kick(t.canvasId, t.threadId, request.log);
        return await agentInbox.store.snapshot(t.canvasId, t.threadId);
      } finally {
        control.release();
      }
    });
    app.patch(
      `${prefix}/messages/:messageId`,
      authorized,
      async (request, reply) => {
        const t = target(request);
        const body = inboxEditSchema.safeParse(request.body);
        if (!t.messageId || !body.success)
          return reply.code(400).send({ message: 'Invalid Inbox edit' });
        await agentInbox.store.edit(
          t.canvasId,
          t.threadId,
          t.messageId,
          personalSettingsOwner(),
          body.data,
        );
        return agentInbox.store.snapshot(t.canvasId, t.threadId);
      },
    );
    app.delete(
      `${prefix}/messages/:messageId`,
      authorized,
      async (request, reply) => {
        const t = target(request);
        if (!t.messageId)
          return reply.code(400).send({ message: 'Message id is required' });
        await agentInbox.remove(t.canvasId, t.threadId, t.messageId);
        return agentInbox.store.snapshot(t.canvasId, t.threadId);
      },
    );
    app.post(`${prefix}/messages/:messageId/steer`, async (request, reply) => {
      const t = target(request);
      if (!t.messageId)
        return reply.code(400).send({ message: 'Message id is required' });
      return agentInbox.steer(t.canvasId, t.threadId, t.messageId);
    });
    const automations = `${prefix}/automations`;
    app.get(automations, authorized, async (request) => {
      const t = target(request);
      return (await agentInbox.store.automations(t.canvasId))
        .map((item) => item.automation)
        .filter((item) => item.config.targetThreadId === t.threadId);
    });
    app.post(automations, authorized, async (request, reply) => {
      const t = target(request);
      const body = automationConfigSchema.safeParse(request.body);
      if (!body.success || body.data.config.targetThreadId !== t.threadId)
        return reply.code(400).send({
          message: 'Invalid automation configuration or target conversation',
        });
      return reply
        .code(201)
        .send(await agentInbox.automations.save(t.canvasId, body.data));
    });
    app.get(
      `${automations}/:automationId`,
      authorized,
      async (request, reply) => {
        const t = target(request);
        const item = (await agentInbox.store.automations(t.canvasId)).find(
          (item) =>
            item.automation.id === t.automationId &&
            item.automation.config.targetThreadId === t.threadId,
        );
        return item
          ? item.automation
          : reply.code(404).send({ message: 'Automation not found' });
      },
    );
    app.put(
      `${automations}/:automationId`,
      authorized,
      async (request, reply) => {
        const t = target(request);
        const body = automationConfigSchema.safeParse(request.body);
        if (!body.success || body.data.config.targetThreadId !== t.threadId)
          return reply.code(400).send({
            message: 'Invalid automation configuration or target conversation',
          });
        const existing = (await agentInbox.store.automations(t.canvasId)).find(
          (item) =>
            item.automation.id === t.automationId &&
            item.automation.config.targetThreadId === t.threadId,
        );
        if (!existing)
          return reply.code(404).send({ message: 'Automation not found' });
        return reply
          .type('application/json')
          .send(
            await agentInbox.automations.save(
              t.canvasId,
              body.data,
              t.automationId,
            ),
          );
      },
    );
    app.delete(
      `${automations}/:automationId`,
      authorized,
      async (request, reply) => {
        const t = target(request);
        const existing = (await agentInbox.store.automations(t.canvasId)).find(
          (item) =>
            item.automation.id === t.automationId &&
            item.automation.config.targetThreadId === t.threadId,
        );
        if (!existing)
          return reply.code(404).send({ message: 'Automation not found' });
        await agentInbox.automations.remove(t.canvasId, existing.automation.id);
        return reply.code(204).send();
      },
    );
    app.post(
      `${automations}/:automationId`,
      authorized,
      async (request, reply) => {
        const t = target(request);
        const body = inboxControlSchema.safeParse(request.body);
        if (!body.success)
          return reply.code(400).send({ message: 'Expected pause or resume' });
        const existing = (await agentInbox.store.automations(t.canvasId)).find(
          (item) =>
            item.automation.id === t.automationId &&
            item.automation.config.targetThreadId === t.threadId,
        )?.automation;
        if (!existing)
          return reply.code(404).send({ message: 'Automation not found' });
        return agentInbox.automations.control(
          t.canvasId,
          t.threadId,
          existing.id,
          body.data.operation === 'resume',
        );
      },
    );
  };
}

export default inboxRoutes();
