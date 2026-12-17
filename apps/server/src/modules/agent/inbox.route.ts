// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  automationConfigSchema,
  inboxControlSchema,
  inboxParamsSchema,
  inboxQuerySchema,
} from '@huabu/shared';

import { resolveProfileSnapshot } from './acp/profile-snapshot.js';
import { agentThreadService } from './agent-thread.service.js';
import { agentInbox } from './inbox.service.js';
import { isRestrictedRequest } from '../security/space-access.js';

import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

export function inboxRoutes(prefix = '/inbox/:threadId'): FastifyPluginAsync {
  return async (app) => {
    async function target(request: FastifyRequest) {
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
      const external = await agentThreadService.resolveExternalTarget(
        canvasId,
        threadId,
      );
      if (external) {
        const { agenetes } = await import('./agenetes/drivers.js');
        const { canvasAcpNamespace } = await import('../workspace/paths.js');
        const { resolveThreadAgentletId } =
          await import('./acp/thread-agentlet.js');
        const { requireOwnAgentlet } =
          await import('../identity/agent-credentials.js');
        const record = await agenetes.record(
          canvasAcpNamespace(canvasId),
          threadId,
        );
        const id = resolveThreadAgentletId(record);
        if (id) await requireOwnAgentlet(id);
        if (
          !record &&
          isRestrictedRequest(request) &&
          !(await resolveProfileSnapshot(external.binding.profileId))
        )
          throw Object.assign(new Error('Agent is unavailable to this user'), {
            statusCode: 403,
          });
      }
      return {
        canvasId,
        threadId,
        messageId: params.data.messageId,
        automationId: params.data.automationId,
        revision: query.data.revision,
      };
    }

    app.get(prefix, async (request) => {
      const t = await target(request);
      return agentInbox.store.snapshot(t.canvasId, t.threadId, t.revision);
    });
    app.post(prefix, async (request, reply) => {
      const t = await target(request);
      const body = inboxControlSchema.safeParse(request.body);
      if (!body.success)
        return reply.code(400).send({ message: 'Invalid Inbox operation' });
      await agentInbox.store.pause(
        t.canvasId,
        t.threadId,
        body.data.operation === 'pause',
      );
      if (body.data.operation === 'resume')
        agentInbox.kick(t.canvasId, t.threadId, request.log);
      return agentInbox.store.snapshot(t.canvasId, t.threadId);
    });
    app.delete(`${prefix}/messages/:messageId`, async (request, reply) => {
      const t = await target(request);
      if (!t.messageId)
        return reply.code(400).send({ message: 'Message id is required' });
      await agentInbox.remove(t.canvasId, t.threadId, t.messageId);
      return agentInbox.store.snapshot(t.canvasId, t.threadId);
    });
    app.post(`${prefix}/messages/:messageId/steer`, async (request, reply) => {
      const t = await target(request);
      if (!t.messageId)
        return reply.code(400).send({ message: 'Message id is required' });
      return agentInbox.steer(t.canvasId, t.threadId, t.messageId);
    });
    const automations = `${prefix}/automations`;
    app.get(automations, async (request) => {
      const t = await target(request);
      return (await agentInbox.store.automations(t.canvasId))
        .map((item) => item.automation)
        .filter((item) => item.config.targetThreadId === t.threadId);
    });
    app.post(automations, async (request, reply) => {
      const t = await target(request);
      const body = automationConfigSchema.safeParse(request.body);
      if (!body.success || body.data.config.targetThreadId !== t.threadId)
        return reply.code(400).send({
          message: 'Invalid automation configuration or target conversation',
        });
      return reply
        .code(201)
        .send(await agentInbox.automations.save(t.canvasId, body.data));
    });
    app.get(`${automations}/:automationId`, async (request, reply) => {
      const t = await target(request);
      const item = (await agentInbox.store.automations(t.canvasId)).find(
        (item) =>
          item.automation.id === t.automationId &&
          item.automation.config.targetThreadId === t.threadId,
      );
      return item
        ? item.automation
        : reply.code(404).send({ message: 'Automation not found' });
    });
    app.put(`${automations}/:automationId`, async (request, reply) => {
      const t = await target(request);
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
    });
    app.delete(`${automations}/:automationId`, async (request, reply) => {
      const t = await target(request);
      const existing = (await agentInbox.store.automations(t.canvasId)).find(
        (item) =>
          item.automation.id === t.automationId &&
          item.automation.config.targetThreadId === t.threadId,
      );
      if (!existing)
        return reply.code(404).send({ message: 'Automation not found' });
      await agentInbox.store.deleteAutomation(
        t.canvasId,
        existing.automation.id,
      );
      return reply.code(204).send();
    });
    app.post(`${automations}/:automationId`, async (request, reply) => {
      const t = await target(request);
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
      if (body.data.operation === 'resume' && existing.nextRunAt === null)
        return reply.code(409).send({
          message: 'A completed one-shot automation needs a new scheduled time',
        });
      return agentInbox.automations.save(
        t.canvasId,
        {
          schemaVersion: existing.schemaVersion,
          type: existing.type,
          name: existing.name,
          enabled: body.data.operation === 'resume',
          config: existing.config,
        },
        existing.id,
      );
    });
  };
}

export default inboxRoutes();
