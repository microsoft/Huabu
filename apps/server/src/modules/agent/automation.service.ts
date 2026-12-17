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

  async save(
    canvasId: string,
    config: AutomationConfig,
    id: string = randomUUID(),
  ) {
    const release = acquireAgentSessionControl(
      config.config.targetThreadId,
      canvasAcpNamespace(canvasId),
    );
    if (!release)
      throw Object.assign(new Error('Agent conversation is being moved'), {
        statusCode: 409,
      });
    try {
      return await this.saveConfig(canvasId, config, id);
    } finally {
      release();
    }
  }

  private async saveConfig(
    canvasId: string,
    config: AutomationConfig,
    id: string,
  ) {
    const items = await this.inbox.store.automations(canvasId);
    const previous = items.find((item) => item.automation.id === id);
    const schedule = config.config.schedule;
    const changed =
      !previous ||
      JSON.stringify(previous.automation.config.schedule) !==
        JSON.stringify(schedule);
    if (!changed && previous.automation.nextRunAt === null && config.enabled)
      throw Object.assign(
        new Error('A completed one-shot automation needs a new scheduled time'),
        { statusCode: 409 },
      );
    const automation = {
      ...config,
      id,
      nextRunAt: changed
        ? Date.parse(schedule.kind === 'once' ? schedule.at : schedule.startsAt)
        : previous.automation.nextRunAt,
      deliveries: previous?.automation.deliveries ?? 0,
      lastError: null,
    };
    await this.inbox.store.saveAutomation(
      canvasId,
      automation,
      personalSettingsOwner(),
    );
    return automation;
  }

  async tickSpace(canvasId: string, logger: FastifyBaseLogger) {
    for (const {
      automation,
      principalId,
    } of await this.inbox.store.automations(canvasId)) {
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
