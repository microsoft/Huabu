// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import { resolveProfileSnapshot } from './acp/profile-snapshot.js';
import { resolveThreadAgentletId } from './acp/thread-agentlet.js';
import { beginTurnSteer } from './acp/turn-host-events.js';
import { agenetes } from './agenetes/drivers.js';
import { AgentAutomationService } from './automation.service.js';
import { InboxStore } from './inbox-store.js';
import {
  acquireAgentSessionControl,
  AgentThreadBusyError,
} from './turn-lease.js';
import { requireOwnAgentlet } from '../identity/agent-credentials.js';
import {
  callerAccess,
  openPersonalSettings,
  personalSettingsOwner,
  useCaller,
} from '../identity/personal-settings.js';
import { UNRESTRICTED_ACCESS } from '../identity/service.js';
import {
  getStructuredStore,
  getWorkspaceRepository,
  openWorkspace,
} from '../storage/index.js';
import { currentWorkspaceScope, runInWorkspace } from '../workspace/context.js';
import { canvasAcpNamespace } from '../workspace/paths.js';
import { getWorkspaceHandle, getWorkspaceDirectory } from '../workspace.js';

import type {
  AgentThreadInvocation,
  AgentThreadInvocationOptions,
  AgentThreadService,
} from './agent-thread.service.js';
import type { PersistedInvocation, StoredMessage } from './inbox-store.js';
import type { IdentityService } from '../identity/service.js';
import type {
  AgentRequest,
  AgentBinding,
  AgentStreamEvent,
  AgentTurnAccepted,
  InboxMessage,
  InboxReceipt,
  InboxSteerResponse,
} from '@huabu/shared';
import type { FastifyBaseLogger } from 'fastify';

function mailbox() {
  const buffer: AgentStreamEvent[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let failure: unknown;
  return {
    push(event: AgentStreamEvent) {
      if (!ended) {
        buffer.push(event);
        wake?.();
      }
    },
    end(error?: unknown) {
      if (!ended) {
        ended = true;
        failure = error;
        wake?.();
      }
    },
    async *events(): AsyncGenerator<AgentStreamEvent, void> {
      while (true) {
        while (buffer.length) yield buffer.shift()!;
        if (ended) {
          if (failure) throw failure;
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}

interface Observer {
  stream: ReturnType<typeof mailbox>;
  accept(value: AgentTurnAccepted | null): void;
}

export class AgentInboxService {
  constructor(readonly execution: AgentThreadService) {}

  readonly store = new InboxStore();
  readonly automations = new AgentAutomationService(this);
  private readonly draining = new Set<string>();
  private readonly steering = new Map<string, AbortController>();
  private readonly observers = new Map<string, Observer>();
  private readonly contexts = new Map<
    string,
    ReturnType<typeof AsyncLocalStorage.snapshot>
  >();
  private identity?: IdentityService;
  private logger?: FastifyBaseLogger;
  private timer?: ReturnType<typeof setInterval>;
  private poll?: Promise<void>;
  private readonly workers = new Set<Promise<void>>();
  private readonly controllers = new Set<AbortController>();
  private readonly recovered = new Set<string>();
  private readonly recoveries = new Map<string, Promise<void>>();
  private ticking = false;
  private closed = false;

  configure(identity: IdentityService, logger: FastifyBaseLogger) {
    this.identity = identity;
    this.logger = logger;
  }

  private key(canvasId: string, id: string) {
    return JSON.stringify([getWorkspaceHandle()?.workspaceId, canvasId, id]);
  }

  async authorizeTarget(
    canvasId: string,
    threadId: string,
    binding?: AgentBinding,
  ): Promise<void> {
    const external =
      (await this.execution.resolveExternalTarget(canvasId, threadId))
        ?.binding ?? (binding?.kind === 'external' ? binding : null);
    if (!external) return;
    const record = await agenetes.record(
      canvasAcpNamespace(canvasId),
      threadId,
    );
    const id = resolveThreadAgentletId(record);
    if (id) await requireOwnAgentlet(id);
    const access = callerAccess();
    if (
      !record &&
      access &&
      access !== UNRESTRICTED_ACCESS &&
      !(await resolveProfileSnapshot(external.profileId))
    )
      throw Object.assign(new Error('Agent is unavailable to this user'), {
        statusCode: 403,
      });
  }

  async submit(
    options: AgentThreadInvocationOptions,
    source: InboxMessage['source'],
    request?: AgentRequest,
  ): Promise<AgentThreadInvocation & { inboxReceipt?: InboxReceipt }> {
    if (!options.canvasId) return this.execution.invoke(options);
    if (options.submission)
      throw new Error('Inbox does not accept a prebuilt execution submission');
    const release = acquireAgentSessionControl(
      options.threadId,
      canvasAcpNamespace(options.canvasId),
    );
    if (!release)
      throw Object.assign(new Error('Agent conversation is being moved'), {
        statusCode: 409,
      });
    const control = this.store.beginPauseControl(
      options.canvasId,
      options.threadId,
    );
    try {
      return await this.admit(
        options,
        options.canvasId,
        source,
        control,
        request,
      );
    } finally {
      control.release();
      release();
    }
  }

  private async admit(
    options: AgentThreadInvocationOptions,
    canvasId: string,
    source: InboxMessage['source'],
    control: ReturnType<InboxStore['beginPauseControl']>,
    request?: AgentRequest,
  ): Promise<AgentThreadInvocation & { inboxReceipt?: InboxReceipt }> {
    options.signal?.throwIfAborted();
    const envelope =
      typeof options.envelope === 'function'
        ? await options.envelope()
        : options.envelope;
    options.signal?.throwIfAborted();
    const id = options.requestId ?? randomUUID();
    const payload: PersistedInvocation = {
      schemaVersion: 1,
      principalId: personalSettingsOwner(),
      threadId: options.threadId,
      canvasId,
      requestId: id,
      content: options.content,
      mode: options.mode,
      envelope: { ...envelope, requestId: id },
      requestBinding: options.requestBinding,
      requestedCwd: options.requestedCwd,
      requestedPreferences: options.requestedPreferences,
      modelId: options.modelId,
      reasoningEffort: options.reasoningEffort,
      request,
    };
    const stream = mailbox();
    let accept!: Observer['accept'];
    const acceptance = new Promise<AgentTurnAccepted | null>((resolve) => {
      accept = resolve;
    });
    const key = this.key(canvasId, id);
    const binding = await this.execution.resolveBinding(options);
    await this.authorizeTarget(canvasId, options.threadId, binding);
    options.signal?.throwIfAborted();
    let registered = false;
    let inserted: boolean;
    try {
      inserted = await this.store.enqueue(canvasId, id, payload, source, () => {
        this.contexts.set(key, AsyncLocalStorage.snapshot());
        if (!request?.noWait) this.observers.set(key, { stream, accept });
        registered = true;
      });
      if (!inserted && !request?.noWait)
        throw Object.assign(
          new Error(
            'This request was already submitted; inspect Inbox or conversation history',
          ),
          { statusCode: 409 },
        );
      if (
        !options.signal?.aborted &&
        source === 'chat' &&
        inserted &&
        (request?.resumeInbox ?? true)
      )
        await control.pause(false);
      if (options.signal?.aborted) {
        if (inserted) await this.store.state(canvasId, id, 'cancelled');
        await control.pause(true);
        options.signal.throwIfAborted();
      }
    } catch (error) {
      if (registered)
        this.finishObserver(
          canvasId,
          id,
          error instanceof Error ? error : new Error(String(error)),
        );
      throw error;
    }
    // Receipt-only callers do not retain an unused execution stream.
    if (request?.noWait) {
      accept(null);
      stream.end();
    }
    this.kick(canvasId, options.threadId, options.logger);
    return {
      binding,
      fixedTarget: options.fixedTarget ?? null,
      signal: new AbortController().signal,
      acceptance,
      events: stream.events(),
      dispose: async () => {
        this.observers.delete(key);
        stream.end();
      },
      inboxReceipt: {
        threadId: options.threadId,
        messageId: id,
        requestId: id,
        received: true,
        status: 'queued',
      },
    };
  }

  kick(canvasId: string, threadId: string, logger = this.logger) {
    if (!logger || this.closed) return;
    const key = this.key(canvasId, threadId);
    if (this.draining.has(key) || this.steering.has(key)) return;
    this.draining.add(key);
    const scope = currentWorkspaceScope() ?? {
      handle: getWorkspaceHandle()!,
      path: getWorkspaceDirectory(),
    };
    const worker = runInWorkspace(scope, async () => {
      try {
        await this.ensureRecovered(canvasId);
        while (!this.closed && !this.steering.has(key)) {
          if (this.execution.isActive(threadId, canvasId)) break;
          const message = await this.store.head(canvasId, threadId);
          if (!message) break;
          if (this.steering.has(key)) {
            await this.store.state(canvasId, message.id, 'pending');
            break;
          }

          if ((await this.runMessage(message, logger)) === 'busy') break;
        }
      } catch (error) {
        logger.error(
          { err: error, canvasId, threadId },
          'Inbox consumer failed',
        );
      } finally {
        this.draining.delete(key);
      }
    });
    this.workers.add(worker);
    void worker.finally(() => this.workers.delete(worker));
  }

  private async ensureRecovered(canvasId: string): Promise<void> {
    const key = this.key(canvasId, 'recovery');
    if (this.recovered.has(key)) return;
    let recovery = this.recoveries.get(key);
    if (!recovery) {
      recovery = this.store
        .recover(canvasId)
        .then(() => {
          this.recovered.add(key);
        })
        .finally(() => this.recoveries.delete(key));
      this.recoveries.set(key, recovery);
    }
    await recovery;
  }

  async withAuthor<T>(
    principalId: string | null,
    canvasId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return openPersonalSettings(async () => {
      if (principalId) {
        const identity = await this.identity?.resolvePrincipal?.(principalId);
        if (!identity?.member)
          throw new Error('Inbox author no longer has access');
        useCaller(identity);
        if (
          !(await identity.access.can('write', { type: 'space', id: canvasId }))
        )
          throw new Error(
            'Inbox author no longer has write access to this Space',
          );
      }
      return fn();
    });
  }

  private async runMessage(message: StoredMessage, logger: FastifyBaseLogger) {
    const { payload } = message;
    const key = this.key(payload.canvasId, message.id);
    const observer = this.observers.get(key);
    const controller = new AbortController();
    const preparation = this.execution.beginPreparation(
      payload.threadId,
      payload.canvasId,
      payload.requestId,
    );
    const signal = AbortSignal.any([controller.signal, preparation.signal]);
    this.controllers.add(controller);
    let accepted = false;
    let retry = false;
    let invocationSignal: AbortSignal | undefined;
    const run = async () => {
      signal.throwIfAborted();
      const access = callerAccess();
      if (
        access &&
        !(await access.can('write', { type: 'space', id: payload.canvasId }))
      )
        throw new Error(
          'Inbox author no longer has write access to this Space',
        );
      if (this.closed) {
        await this.store.state(payload.canvasId, message.id, 'pending');
        return;
      }
      signal.throwIfAborted();
      const invocation = await this.execution.invoke({
        ...payload,
        logger,
        signal,
      });
      invocationSignal = invocation.signal;
      preparation.finish();
      const acceptance = invocation.acceptance.then(async (value) => {
        accepted = value !== null;
        if (accepted)
          await this.store.state(
            payload.canvasId,
            message.id,
            'accepted',
            undefined,
            value ?? undefined,
          );
        observer?.accept(value);
      });
      void acceptance.catch((error: unknown) =>
        logger.error(
          { err: error, messageId: message.id },
          'Inbox acceptance could not be persisted',
        ),
      );
      let failed = false;
      try {
        for await (const event of invocation.events) {
          if (event.type === 'error') failed = true;
          if (
            event.type === 'done' &&
            ['cancelled', 'aborted', 'error'].includes(
              String(event.data.meta?.stopReason),
            )
          )
            failed = true;
          observer?.stream.push(event);
        }
        await acceptance;
        if (failed && !invocation.signal.aborted)
          await this.store.pause(payload.canvasId, payload.threadId, true);
        if (!accepted) {
          const aborted = signal.aborted || invocation.signal.aborted;
          await this.store.state(
            payload.canvasId,
            message.id,
            aborted ? 'pending' : 'failed',
            aborted ? undefined : 'Agent did not accept the message',
          );
        }
      } finally {
        await invocation.dispose();
      }
    };
    try {
      const context = this.contexts.get(key);
      if (context) {
        const scope = currentWorkspaceScope();
        if (!scope)
          throw new Error('Inbox consumer requires a Workspace scope');
        await context(() => runInWorkspace(scope, run));
      } else await this.withAuthor(payload.principalId, payload.canvasId, run);
      observer?.stream.end();
    } catch (error) {
      if (error instanceof AgentThreadBusyError && !accepted) {
        await this.store.state(payload.canvasId, message.id, 'pending');
        retry = true;
        logger.debug(
          { messageId: message.id },
          'Inbox claim deferred while another turn holds the conversation',
        );
        return 'busy';
      }
      const detail = error instanceof Error ? error.message : String(error);
      const aborted = signal.aborted || invocationSignal?.aborted;
      logger.error(
        { err: error, messageId: message.id },
        'Inbox message failed',
      );
      try {
        const current = await this.store.get(
          payload.canvasId,
          payload.threadId,
          message.id,
        );
        if (!accepted && current?.status !== 'cancelled')
          await this.store.state(
            payload.canvasId,
            message.id,
            aborted ? 'pending' : 'failed',
            aborted ? undefined : detail,
          );
        if (!aborted)
          await this.store.pause(payload.canvasId, payload.threadId, true);
      } finally {
        observer?.stream.end(error);
      }
    } finally {
      preparation.finish();
      this.controllers.delete(controller);
      if (!retry) {
        observer?.accept(null);
        this.contexts.delete(key);
        this.observers.delete(key);
      }
    }
  }

  async resolveStopCanvas(threadId: string): Promise<string | undefined> {
    const candidates = this.execution.activeCanvasScopes(threadId);
    for (const { canvasId } of await getStructuredStore().spaces().list()) {
      const { space } = await import('../storage/index.js');
      if (!(await space(canvasId).extension('huabu.agentexecution', true)))
        continue;
      if ((await this.store.snapshot(canvasId, threadId)).messages.length)
        candidates.add(canvasId);
    }
    if (candidates.size > 1)
      throw Object.assign(
        new Error('A conversation is addressed through its query Space'),
        {
          statusCode: 409,
          code: 'SPACE_ACCESS_AMBIGUOUS',
        },
      );
    return candidates.values().next().value;
  }

  async reconcileRequest(
    canvasId: string | undefined,
    threadId: string,
    requestId: string,
  ) {
    const control = canvasId
      ? this.store.beginPauseControl(canvasId, threadId)
      : undefined;
    try {
      const response = await this.execution.stopAndWait(
        threadId,
        canvasId,
        requestId,
      );
      if (canvasId && response.request?.accepted === false) {
        await control?.pause(true);
        await this.cancelUnacceptedRequest(canvasId, threadId, requestId);
      }
      return response;
    } finally {
      control?.release();
    }
  }

  async remove(canvasId: string, threadId: string, id: string) {
    await this.store.cancel(canvasId, threadId, id);
    this.finishObserver(canvasId, id, new Error('Queued message was removed'));
  }

  async cancelUnacceptedRequest(
    canvasId: string,
    threadId: string,
    id: string,
  ) {
    const message = await this.store.get(canvasId, threadId, id);
    if (
      !message ||
      ['accepted', 'completed', 'cancelled'].includes(message.status)
    )
      return;
    await this.store.state(canvasId, id, 'cancelled');
    this.finishObserver(
      canvasId,
      id,
      new Error('Queued request was stopped before acceptance'),
    );
  }

  private finishObserver(canvasId: string, id: string, error?: Error) {
    const key = this.key(canvasId, id);
    const observer = this.observers.get(key);
    observer?.accept(null);
    observer?.stream.end(error);
    this.observers.delete(key);
    this.contexts.delete(key);
  }

  async pauseForStop(canvasId: string, threadId: string): Promise<void> {
    this.steering.get(this.key(canvasId, threadId))?.abort(
      Object.assign(new Error('Steer was interrupted by Stop'), {
        statusCode: 409,
      }),
    );
    await this.store.pause(canvasId, threadId, true);
  }

  async steer(
    canvasId: string,
    threadId: string,
    id: string,
  ): Promise<InboxSteerResponse> {
    const key = this.key(canvasId, threadId);
    if (this.steering.has(key))
      throw Object.assign(new Error('A steer is already being decided'), {
        statusCode: 409,
      });
    const controller = new AbortController();
    const { signal } = controller;
    this.steering.set(key, controller);
    this.controllers.add(controller);
    let authorized = false;
    let claimed = false;
    let mayHaveInjected = false;
    const settle = (error?: Error) => this.finishObserver(canvasId, id, error);
    try {
      await this.authorizeTarget(canvasId, threadId);
      authorized = true;
      signal.throwIfAborted();
      const message = await this.store.get(canvasId, threadId, id);
      if (!message || message.status !== 'pending')
        throw Object.assign(new Error('Message is no longer waiting'), {
          statusCode: 409,
        });
      await this.store.promote(canvasId, threadId, id);
      claimed = true;
      signal.throwIfAborted();
      const envelope = message.payload.envelope;
      const plain =
        !envelope.user.fromAgent &&
        !envelope.user.attachments.length &&
        !envelope.user.quotedComments?.length &&
        !envelope.skills.invokedIds.length &&
        !envelope.focus.selection.selectedIds.length &&
        !envelope.focus.resources &&
        (!envelope.user.inputKind || envelope.user.inputKind === 'text');
      const namespace = canvasAcpNamespace(canvasId);
      const target = await this.execution.resolveExternalTarget(
        canvasId,
        threadId,
      );
      signal.throwIfAborted();
      if (plain && target) {
        const record = await agenetes.record(namespace, threadId);
        const agentletId = resolveThreadAgentletId(record);
        if (agentletId) await requireOwnAgentlet(agentletId);
        signal.throwIfAborted();
        const handle = agenetes.get(threadId, namespace);
        const lease = handle ? beginTurnSteer(namespace, threadId) : null;
        if (handle && lease) {
          try {
            mayHaveInjected = true;
            const acceptance = this.execution.activeAcceptance(
              threadId,
              canvasId,
            );
            const ack = await handle.control({
              type: 'steer',
              data: {
                blocks: [{ type: 'text', text: message.payload.content }],
              },
            });
            if (ack.ok) {
              lease.record({
                type: 'user_steer',
                data: { content: message.payload.content },
              });
              await this.store.state(
                canvasId,
                id,
                'accepted',
                undefined,
                acceptance,
              );
              settle();
              return { outcome: 'injected' };
            }
            if (
              ![
                'unsupported',
                'not_running',
                'not_found',
                'session_suspended',
              ].includes(ack.code ?? '')
            ) {
              await this.store.state(
                canvasId,
                id,
                'uncertain',
                'Agent did not confirm the steer; check the conversation before resubmitting',
              );
              settle(
                new Error(
                  'Agent did not confirm the steer; check the conversation before resubmitting',
                ),
              );
              return { outcome: 'uncertain' };
            }
            mayHaveInjected = false;
          } finally {
            lease.release();
          }
        }
      }
      await this.store.pause(canvasId, threadId, false, signal);
      signal.throwIfAborted();
      await this.execution.stopAndWait(threadId, canvasId, undefined, 'steer');
      signal.throwIfAborted();
      await this.store.state(canvasId, id, 'pending');
      return { outcome: 'queued' };
    } catch (error) {
      if (claimed) {
        await this.store.state(
          canvasId,
          id,
          mayHaveInjected ? 'uncertain' : 'pending',
          error instanceof Error ? error.message : String(error),
        );
        if (!signal.aborted)
          await this.store.pause(canvasId, threadId, true, signal);
        if (mayHaveInjected)
          settle(error instanceof Error ? error : new Error(String(error)));
      }
      throw error;
    } finally {
      this.steering.delete(key);
      this.controllers.delete(controller);
      if (authorized) this.kick(canvasId, threadId);
    }
  }

  async start() {
    this.closed = false;
    this.recovered.clear();
    this.poll = this.tick();
    await this.poll;
    this.timer = setInterval(() => {
      if (!this.ticking) this.poll = this.tick();
    }, 1000);
    this.timer.unref();
  }

  async close() {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    await this.poll;
    for (const controller of this.controllers)
      controller.abort(new Error('Server shutting down'));
    await Promise.all(this.workers);
    for (const observer of this.observers.values()) {
      observer.accept(null);
      observer.stream.end(
        new Error(
          'Server shutting down; inspect the Inbox before resubmitting',
        ),
      );
    }
    this.observers.clear();
    this.contexts.clear();
  }

  private async tick() {
    const logger = this.logger;
    if (this.ticking || this.closed || !logger) return;
    this.ticking = true;
    try {
      for (const workspace of await getWorkspaceRepository().list(undefined, {
        onUnavailable: (error, workspaceId) =>
          logger.warn(
            { errorType: error.name, workspaceId },
            'Workspace catalogue is incomplete during Inbox polling',
          ),
      })) {
        if (this.closed) break;
        try {
          const scope = await openWorkspace(workspace);
          await runInWorkspace(scope, async () => {
            for (const item of await getStructuredStore()
              .spaces()
              .list({
                onUnavailable: (error) =>
                  logger.warn(
                    { errorType: error.name },
                    'Space catalogue is incomplete during Inbox polling',
                  ),
              })) {
              const canvasId = item.canvasId;
              if (this.closed) break;
              try {
                // Read-only discovery must not install execution storage into every Space.
                const { space } = await import('../storage/index.js');
                if (
                  !(await space(canvasId).extension(
                    'huabu.agentexecution',
                    true,
                  ))
                )
                  continue;
                await this.ensureRecovered(canvasId);
                for (const threadId of await this.store.pendingThreads(
                  canvasId,
                ))
                  this.kick(canvasId, threadId);
                await this.automations.tickSpace(canvasId, logger);
              } catch (error) {
                logger.error(
                  { err: error, canvasId },
                  'Space Inbox polling failed',
                );
              }
            }
          });
        } catch (error) {
          logger.error(
            { err: error, workspaceId: workspace.workspaceId },
            'Workspace Inbox polling failed',
          );
        }
      }
    } catch (error) {
      logger.error({ err: error }, 'Automation discovery failed');
    } finally {
      this.ticking = false;
    }
  }
}
