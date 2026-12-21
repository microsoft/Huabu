// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import { buildChatEnvelope } from './conversation/envelope.js';
import { acquireAgentSessionControl } from './turn-lease.js';
import { personalSettingsOwner } from '../identity/personal-settings.js';
import { getStructuredStore } from '../storage/index.js';
import { runInWorkspace } from '../workspace/context.js';
import { canvasAcpNamespace } from '../workspace/paths.js';

import type { AgentInboxService } from './inbox.service.js';
import type { Automation, AutomationConfig } from '@huabu/shared';
import type { FastifyBaseLogger } from 'fastify';

export class AgentAutomationService {
  constructor(private readonly inbox: AgentInboxService) {}

  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private schedule?: () => Promise<void>;
  private generation = 0;
  private retryDelay = 1000;

  async start(logger: FastifyBaseLogger) {
    // Never inherit the identity or Workspace of the request that edited a timer.
    const background = AsyncLocalStorage.snapshot();
    this.schedule = () => background(() => this.arm(logger));
    await this.fire(logger);
  }

  async close() {
    this.schedule = undefined;
    this.generation++;
    clearTimeout(this.timer);
    await this.running;
  }

  private async arm(logger: FastifyBaseLogger) {
    if (!this.schedule || this.running) return;
    const generation = ++this.generation;
    clearTimeout(this.timer);
    let deadline: number | null;
    try {
      deadline = await this.inbox.store.nextDeadline();
    } catch (err) {
      if (generation !== this.generation) return;
      logger.error({ err }, 'Automation deadline read failed; retrying');
      this.retry(logger);
      return;
    }
    if (generation !== this.generation) return;
    this.retryDelay = 1000;
    if (deadline === null) return;
    // Node turns longer delays into a 1 ms timeout.
    const delay = Math.min(2_147_483_647, Math.max(0, deadline - Date.now()));
    this.timer = setTimeout(() => {
      if (generation !== this.generation) return;
      void this.fire(logger).catch((err: unknown) =>
        logger.error({ err }, 'Automation scheduler failed'),
      );
    }, delay);
    this.timer.unref();
  }

  private async fire(logger: FastifyBaseLogger) {
    if (!this.schedule || this.running) return;
    this.running = this.deliverDue(logger);
    try {
      await this.running;
    } catch (err) {
      logger.error({ err }, 'Automation scheduler failed; retrying');
      this.retry(logger);
      return;
    } finally {
      this.running = undefined;
    }
    await this.schedule?.();
  }

  private retry(logger: FastifyBaseLogger) {
    if (!this.schedule) return;
    const generation = ++this.generation;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (generation !== this.generation) return;
      void this.fire(logger);
    }, this.retryDelay);
    this.timer.unref();
    this.retryDelay = Math.min(this.retryDelay * 2, 30_000);
  }

  private async deliverDue(logger: FastifyBaseLogger) {
    for (const target of await this.inbox.store.dueAutomations(Date.now())) {
      if (!this.schedule) break;
      const { canvasId, workspaceId, automation } = target;
      let scope;
      try {
        scope = await this.inbox.openTarget(workspaceId);
        if (
          !(await runInWorkspace(scope, () =>
            getStructuredStore().space(canvasId).read(),
          ))
        )
          throw new Error('Automation Space is unavailable');
      } catch (err) {
        logger.error(
          { err, workspaceId, canvasId, automationId: automation.id },
          'Automation target unavailable',
        );
        await this.inbox.store.finishAutomation(
          canvasId,
          automation,
          {
            ...automation,
            enabled: false,
            lastError: err instanceof Error ? err.message : String(err),
          },
          workspaceId,
        );
        continue;
      }
      await runInWorkspace(scope, () =>
        this.tickSpace(canvasId, logger, [{ automation }]),
      );
    }
  }

  async remove(canvasId: string, id: string) {
    await this.inbox.store.deleteAutomation(canvasId, id);
    await this.schedule?.();
  }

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
      const saved = await this.inbox.store.saveAutomation(
        canvasId,
        { ...config, id: id ?? randomUUID() },
        personalSettingsOwner(),
        id !== undefined,
      );
      await this.schedule?.();
      return saved;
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
      const saved = await this.inbox.store.setAutomationEnabled(
        canvasId,
        threadId,
        id,
        enabled,
        personalSettingsOwner(),
      );
      await this.schedule?.();
      return saved;
    } finally {
      release();
    }
  }

  async tickSpace(
    canvasId: string,
    logger: FastifyBaseLogger,
    due?: { automation: Automation }[],
  ) {
    for (const { automation: candidate } of due ??
      (await this.inbox.store.automations(canvasId))) {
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
          const target = await this.inbox.execution.resolveTarget(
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
            { content: automation.config.message, noWait: true },
          );
          automation.deliveries++;
          automation.lastRunAt = at;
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
