// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomUUID } from 'node:crypto';

import { agentThreadService } from './agent-thread.service.js';
import { buildChatEnvelope } from './conversation/envelope.js';
import { acquireAgentSessionControl } from './turn-lease.js';
import { personalSettingsOwner } from '../identity/personal-settings.js';
import { canvasAcpNamespace } from '../workspace/paths.js';

import type { AgentInboxService } from './inbox.service.js';
import type { AutomationConfig } from '@huabu/shared';
import type { FastifyBaseLogger } from 'fastify';

export class AgentAutomationService {
  constructor(private readonly inbox: AgentInboxService) {}

  async save(canvasId: string, config: AutomationConfig, id?: string) {
    const release = acquireAgentSessionControl(
      config.config.targetThreadId,
      canvasAcpNamespace(canvasId),
    );
    if (!release)
      throw Object.assign(new Error('Agent conversation is being moved'), {
        statusCode: 409,
      });
    try {
      return await this.inbox.store.saveAutomation(
        canvasId,
        { ...config, id: id ?? randomUUID() },
        personalSettingsOwner(),
        id !== undefined,
      );
    } finally {
      release();
    }
  }

  async control(
    canvasId: string,
    threadId: string,
    id: string,
    enabled: boolean,
  ) {
    const release = acquireAgentSessionControl(
      threadId,
      canvasAcpNamespace(canvasId),
    );
    if (!release)
      throw Object.assign(new Error('Agent conversation is being moved'), {
        statusCode: 409,
      });
    try {
      return await this.inbox.store.setAutomationEnabled(
        canvasId,
        threadId,
        id,
        enabled,
        personalSettingsOwner(),
      );
    } finally {
      release();
    }
  }

  async tickSpace(canvasId: string, logger: FastifyBaseLogger) {
    for (const { automation: candidate } of await this.inbox.store.automations(
      canvasId,
    )) {
      if (
        !candidate.enabled ||
        candidate.nextRunAt === null ||
        candidate.nextRunAt > Date.now()
      )
        continue;
      const current = (
        await this.inbox.store.automations(canvasId, candidate.id)
      )[0];
      if (!current) continue;
      const { automation, principalId } = current;
      const now = Date.now();
      const dueAt = automation.nextRunAt;
      if (!automation.enabled || dueAt === null || dueAt > now) continue;
      const previous = structuredClone(automation);
      try {
        await this.inbox.withAuthor(principalId, canvasId, async () => {
          const schedule = automation.config.schedule;
          const at =
            schedule.kind === 'once'
              ? dueAt
              : Date.parse(schedule.startsAt) +
                Math.floor(
                  (now - Date.parse(schedule.startsAt)) /
                    (schedule.everySeconds * 1000),
                ) *
                  schedule.everySeconds *
                  1000;
          const target = await agentThreadService.resolveTarget(
            canvasId,
            automation.config.targetThreadId,
          );
          await this.inbox.submit(
            {
              requestId: `${automation.id}:${at}`,
              threadId: automation.config.targetThreadId,
              canvasId,
              content: automation.config.message,
              mode: 'operate',
              envelope: () =>
                buildChatEnvelope({
                  content: automation.config.message,
                  canvasId,
                  anchorNodeId: target?.nodeId,
                  logger,
                }),
              logger,
            },
            'automation',
            { content: automation.config.message, queueOnly: true },
          );
          automation.deliveries++;
          automation.lastError = null;
          automation.nextRunAt =
            schedule.kind === 'once' ? null : at + schedule.everySeconds * 1000;
          if (schedule.kind === 'once') automation.enabled = false;
        });
      } catch (error) {
        automation.lastError =
          error instanceof Error ? error.message : String(error);
        automation.enabled = false;
        logger.error(
          { err: error, automationId: automation.id },
          'Automation paused after a delivery failure',
        );
      }
      await this.inbox.store.finishAutomation(canvasId, previous, automation);
    }
  }
}
