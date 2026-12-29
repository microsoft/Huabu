// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as profiles from './acp/profile-snapshot.js';
import { agenetes } from './agenetes/drivers.js';
import {
  agentThreadService,
  AgentThreadBusyError,
} from './agent-thread.service.js';
import { AgentInboxService } from './inbox.service.js';
import { acquireAgentTurn } from './turn-lease.js';
import * as credentials from '../identity/agent-credentials.js';
import * as personalSettings from '../identity/personal-settings.js';
import { UNRESTRICTED_ACCESS } from '../identity/service.js';
import {
  getStructuredStore,
  getWorkspaceRepository,
  openWorkspace,
} from '../storage/index.js';
import { mountTestWorkspace } from '../storage/testing.js';
import { runInWorkspace } from '../workspace/context.js';
import { canvasAcpNamespace } from '../workspace/paths.js';
import { getWorkspaceHandle } from '../workspace.js';

import type { AgentThreadInvocationOptions } from './agent-thread.service.js';
import type { MountedTestStorage } from '../storage/testing.js';
import type * as HostEventsModule from './acp/turn-host-events.js';
import type * as DriversModule from './agenetes/drivers.js';
import type { AgentStreamEvent } from '@huabu/shared';

const steering = vi.hoisted(() => ({ control: vi.fn(), begin: vi.fn() }));
vi.mock('./agenetes/drivers.js', async (original) => {
  const actual = await original<typeof DriversModule>();
  return {
    ...actual,
    agenetes: Object.assign(actual.agenetes, {
      get: () => ({ control: steering.control }),
      record: async () => null,
    }),
  };
});
vi.mock('./acp/turn-host-events.js', async (original) => ({
  ...(await original<typeof HostEventsModule>()),
  beginTurnSteer: steering.begin,
}));

const log = fastify().log;
let mounted: MountedTestStorage;
let inbox: AgentInboxService;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function options(id: string): AgentThreadInvocationOptions {
  return {
    threadId: 'thread-a',
    canvasId: 'canvas-inbox',
    requestId: id,
    content: id,
    mode: 'operate',
    logger: log,
    envelope: {
      user: { text: id, attachments: [] },
      skills: { invokedIds: [], resolved: [] },
      focus: {
        selection: {
          refs: [],
          selectedIds: [],
          imageAttachments: [],
          snapshotAttachments: [],
        },
      },
    },
  };
}

beforeEach(async () => {
  mounted = await mountTestWorkspace(
    { structured: { kind: 'disk' }, blobs: { kind: 'disk' } },
    'inbox-service-',
  );
  await getStructuredStore()
    .spaces()
    .create({ canvasId: 'canvas-inbox', title: 'Inbox' });
  vi.spyOn(getWorkspaceRepository(), 'list').mockResolvedValue([
    getWorkspaceHandle()!,
  ]);
  vi.spyOn(agentThreadService, 'resolveBinding').mockResolvedValue({
    kind: 'internal',
  });
  vi.spyOn(agentThreadService, 'resolveExternalTarget').mockResolvedValue(null);
  vi.spyOn(agentThreadService, 'resolveTarget').mockResolvedValue(null);
  inbox = new AgentInboxService(agentThreadService);
  inbox.configure(
    { provider: 'local', challenge: '', authenticate: async () => null },
    log,
  );
  steering.control.mockReset();
  steering.begin.mockReset();
});
afterEach(async () => {
  await inbox.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await mounted.close();
});

function execution(gate?: Promise<void>, fail = false, signal?: AbortSignal) {
  return vi
    .spyOn(agentThreadService, 'invoke')
    .mockImplementation(async (input) => ({
      binding: { kind: 'internal' },
      fixedTarget: null,
      signal: signal ?? new AbortController().signal,
      acceptance: Promise.resolve({
        threadId: input.threadId,
        turnStartSeq: 1,
      }),
      dispose: async () => {},
      events: (async function* (): AsyncGenerator<AgentStreamEvent, void> {
        if (gate) await gate;
        yield fail
          ? { type: 'error', data: { error: 'Agent failed' } }
          : {
              type: 'done',
              data: {
                message: 'Done',
                ...(signal?.aborted
                  ? { meta: { stopReason: 'cancelled' } }
                  : {}),
              },
            };
      })(),
    }));
}

describe('server Inbox consumer', () => {
  it.each(['envelope', 'enqueue'])(
    'does not let an older Chat admission awaiting %s undo a later Stop',
    async (stage) => {
      vi.spyOn(agentThreadService, 'isActive').mockReturnValue(true);
      const invoke = execution();
      const entered = deferred();
      const release = deferred();
      const input = options('older-admission');
      if (stage === 'envelope') {
        const envelope = input.envelope;
        input.envelope = async () => {
          entered.resolve();
          await release.promise;
          return typeof envelope === 'function' ? envelope() : envelope;
        };
      } else {
        const enqueue = inbox.store.enqueue.bind(inbox.store);
        vi.spyOn(inbox.store, 'enqueue').mockImplementationOnce(
          async (...args) => {
            entered.resolve();
            await release.promise;
            return enqueue(...args);
          },
        );
      }
      const admitting = inbox.submit(input, 'chat', {
        content: input.content,
        noWait: true,
        resumeInbox: true,
      });
      await entered.promise;
      await inbox.pauseForStop('canvas-inbox', 'thread-a');
      release.resolve();
      await admitting;
      expect(
        await inbox.store.snapshot('canvas-inbox', 'thread-a'),
      ).toMatchObject({
        paused: true,
        messages: [{ id: 'older-admission', status: 'pending' }],
      });
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it.each(['resume', 'send'])(
    'does not let a cancelled admission pause a later deliberate %s',
    async (operation) => {
      vi.spyOn(agentThreadService, 'isActive').mockReturnValue(true);
      const invoke = execution();
      const entered = deferred();
      const release = deferred();
      const stopped = new AbortController();
      const enqueue = inbox.store.enqueue.bind(inbox.store);
      vi.spyOn(inbox.store, 'enqueue').mockImplementationOnce(
        async (...args) => {
          entered.resolve();
          await release.promise;
          return enqueue(...args);
        },
      );
      const admitting = inbox.submit(
        { ...options('cancelled-admission'), signal: stopped.signal },
        'chat',
        {
          content: 'cancelled-admission',
          noWait: true,
          resumeInbox: true,
        },
      );
      const rejected = expect(admitting).rejects.toThrow('Stopped admission');
      await entered.promise;
      await inbox.pauseForStop('canvas-inbox', 'thread-a');
      stopped.abort(new Error('Stopped admission'));
      if (operation === 'resume')
        await inbox.store.pause('canvas-inbox', 'thread-a', false);
      else
        await inbox.submit(options('later-send'), 'chat', {
          content: 'later-send',
          noWait: true,
          resumeInbox: true,
        });
      release.resolve();
      await rejected;
      expect(
        (
          await inbox.store.get(
            'canvas-inbox',
            'thread-a',
            'cancelled-admission',
          )
        )?.status,
      ).toBe('cancelled');
      expect(
        (await inbox.store.snapshot('canvas-inbox', 'thread-a')).paused,
      ).toBe(false);
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it.each(['chat', 'rfs', 'automation'] as const)(
    'rejects %s admission to another owner before changing their Inbox',
    async (source) => {
      const invoke = execution();
      await inbox.store.pause('canvas-inbox', 'thread-a', true);
      vi.mocked(agentThreadService.resolveBinding).mockResolvedValue({
        kind: 'external',
        profileId: 'private-profile',
        alias: 'Private',
      });
      vi.spyOn(agenetes, 'record').mockResolvedValue({
        driverSchemaVersion: 1,
        spec: {
          kind: 'test',
          workloadType: 'Deployment',
          threadId: 'thread-a',
          namespace: canvasAcpNamespace('canvas-inbox'),
          spec: { agentletId: 'private-device' },
        },
        state: { driverState: {} },
      });
      const authorize = vi
        .spyOn(credentials, 'requireOwnAgentlet')
        .mockRejectedValue(
          Object.assign(new Error('Device belongs to another user'), {
            statusCode: 403,
          }),
        );
      await expect(
        inbox.submit(options('refused'), source, {
          content: 'refused',
          noWait: true,
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(authorize).toHaveBeenCalledWith('private-device');
      expect(
        await inbox.store.snapshot('canvas-inbox', 'thread-a'),
      ).toMatchObject({
        paused: true,
        messages: [],
      });
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it('rejects an unrealized private Profile before enqueue, while allowing local admission', async () => {
    execution();
    vi.spyOn(agentThreadService, 'isActive').mockReturnValue(true);
    vi.mocked(agentThreadService.resolveBinding).mockResolvedValue({
      kind: 'external',
      profileId: 'private-profile',
      alias: 'Private',
    });
    const access = vi
      .spyOn(personalSettings, 'callerAccess')
      .mockReturnValue({ ...UNRESTRICTED_ACCESS });
    const profile = vi
      .spyOn(profiles, 'resolveProfileSnapshot')
      .mockResolvedValue(null);
    await expect(
      inbox.submit(options('refused-profile'), 'rfs'),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(profile).toHaveBeenCalledWith('private-profile');
    expect(
      (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages,
    ).toEqual([]);
    access.mockReturnValue(null);
    await inbox.submit(options('local-profile'), 'rfs', {
      content: 'local-profile',
      noWait: true,
    });
    expect(
      (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages,
    ).toMatchObject([{ id: 'local-profile', status: 'pending' }]);
  });

  it.each([
    { stage: 'target resolution', resume: false },
    { stage: 'control acknowledgement', resume: false },
    { stage: 'resume write', resume: false },
    { stage: 'resume write', resume: true },
  ])(
    'fences Steer during $stage against a later Stop (subsequent Resume: $resume)',
    async ({ stage, resume }) => {
      vi.spyOn(agentThreadService, 'isActive').mockReturnValue(true);
      const invoke = execution();
      const stop = vi
        .spyOn(agentThreadService, 'stopAndWait')
        .mockResolvedValue({ stopped: true, acceptance: null });
      await inbox.submit(options('stale-steer'), 'rfs', {
        content: 'stale-steer',
        noWait: true,
      });
      const entered = deferred();
      const release = deferred();
      if (stage === 'target resolution') {
        vi.mocked(
          agentThreadService.resolveExternalTarget,
        ).mockImplementationOnce(async () => {
          entered.resolve();
          await release.promise;
          return null;
        });
      } else if (stage === 'control acknowledgement') {
        vi.mocked(agentThreadService.resolveExternalTarget).mockResolvedValue({
          binding: { kind: 'external', profileId: 'profile-a', alias: 'A' },
          fixedTarget: null,
        });
        steering.begin.mockReturnValue({ record: vi.fn(), release: vi.fn() });
        steering.control.mockImplementation(async () => {
          entered.resolve();
          await release.promise;
          return { ok: false, code: 'unsupported' };
        });
      } else {
        const pause = inbox.store.pause.bind(inbox.store);
        vi.spyOn(inbox.store, 'pause').mockImplementation(async (...args) => {
          if (!args[2] && args[3]) {
            entered.resolve();
            await release.promise;
          }
          await pause(...args);
        });
      }
      const deciding = inbox.steer('canvas-inbox', 'thread-a', 'stale-steer');
      const rejected = expect(deciding).rejects.toThrow('interrupted by Stop');
      await entered.promise;
      await inbox.pauseForStop('canvas-inbox', 'thread-a');
      await agentThreadService.stopAndWait('thread-a', 'canvas-inbox');
      if (resume) await inbox.store.pause('canvas-inbox', 'thread-a', false);
      release.resolve();
      await rejected;
      const snapshot = await inbox.store.snapshot('canvas-inbox', 'thread-a');
      expect(snapshot.paused).toBe(!resume);
      expect(snapshot.messages).toMatchObject([
        { id: 'stale-steer', status: 'pending' },
      ]);
      expect(stop).toHaveBeenCalledOnce();
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it('retries a native busy refusal without pausing or ending the waiting stream', async () => {
    const invoke = execution();
    let release: (() => void) | null = null;
    invoke.mockImplementationOnce(async () => {
      release = acquireAgentTurn(
        'thread-a',
        canvasAcpNamespace('canvas-inbox'),
      );
      throw new AgentThreadBusyError('thread-a');
    });
    const invocation = await inbox.submit(options('busy-claim'), 'rfs');
    let accepted = false;
    void invocation.acceptance.then(() => {
      accepted = true;
    });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    await vi.waitFor(async () =>
      expect(
        (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages[0]
          ?.status,
      ).toBe('pending'),
    );
    expect(accepted).toBe(false);
    expect(
      (await inbox.store.snapshot('canvas-inbox', 'thread-a')).paused,
    ).toBe(false);
    release!();
    expect(await invocation.acceptance).toMatchObject({ threadId: 'thread-a' });
    expect(await invocation.events.next()).toMatchObject({
      value: { type: 'done' },
    });
    expect((await invocation.events.next()).done).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it.each(['resume', 'send'])(
    'does not pause again when an explicitly stopped run drains after a deliberate %s',
    async (operation) => {
      const gate = deferred();
      const stopped = new AbortController();
      const invoke = execution(gate.promise, false, stopped.signal);
      const invocation = await inbox.submit(options('stopped-run'), 'rfs');
      await invocation.acceptance;
      await inbox.store.pause('canvas-inbox', 'thread-a', true);
      stopped.abort();
      if (operation === 'resume')
        await inbox.store.pause('canvas-inbox', 'thread-a', false);
      else
        await inbox.submit(options('new-send'), 'chat', {
          content: 'new-send',
          noWait: true,
          resumeInbox: true,
        });
      gate.resolve();
      for await (const event of invocation.events)
        expect(event.type).toBe('done');
      await vi.waitFor(async () =>
        expect(
          (await inbox.store.get('canvas-inbox', 'thread-a', 'stopped-run'))
            ?.status,
        ).toBe('accepted'),
      );
      expect(
        (await inbox.store.snapshot('canvas-inbox', 'thread-a')).paused,
      ).toBe(false);
      if (operation === 'send')
        await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    },
  );

  it.each([false, true])(
    'does not fail an aborted unaccepted invocation with an empty stream (request cancellation: %s)',
    async (cancelRequest) => {
      const entered = deferred();
      const release = deferred();
      const stopped = new AbortController();
      const invoke = execution();
      invoke.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return {
          binding: { kind: 'internal' },
          fixedTarget: null,
          signal: stopped.signal,
          acceptance: Promise.resolve(null),
          events: (async function* () {})(),
          dispose: async () => {},
        };
      });
      const invocation = await inbox.submit(options('unstarted'), 'rfs');
      await entered.promise;
      vi.spyOn(agentThreadService, 'isActive').mockReturnValue(true);
      await inbox.pauseForStop('canvas-inbox', 'thread-a');
      stopped.abort();
      if (cancelRequest)
        await inbox.cancelUnacceptedRequest(
          'canvas-inbox',
          'thread-a',
          'unstarted',
        );
      release.resolve();
      expect(await invocation.acceptance).toBeNull();
      if (cancelRequest)
        await expect(invocation.events.next()).rejects.toThrow(
          'stopped before acceptance',
        );
      else expect((await invocation.events.next()).done).toBe(true);
      await vi.waitFor(async () =>
        expect(
          (await inbox.store.get('canvas-inbox', 'thread-a', 'unstarted'))
            ?.status,
        ).toBe(cancelRequest ? 'cancelled' : 'pending'),
      );
      if (!cancelRequest) {
        await inbox.store.pause('canvas-inbox', 'thread-a', false);
        vi.mocked(agentThreadService.isActive).mockReturnValue(false);
        inbox.kick('canvas-inbox', 'thread-a', log);
        await vi.waitFor(async () =>
          expect(
            (await inbox.store.get('canvas-inbox', 'thread-a', 'unstarted'))
              ?.status,
          ).toBe('accepted'),
        );
        expect(invoke).toHaveBeenCalledTimes(2);
      }
    },
  );

  it('does not replace the original stream observer when a duplicate admission is rejected', async () => {
    execution();
    await inbox.store.pause('canvas-inbox', 'thread-a', true);
    const invocation = await inbox.submit(options('duplicate-stream'), 'rfs');
    await expect(
      inbox.submit(options('duplicate-stream'), 'rfs'),
    ).rejects.toThrow('already submitted');
    await inbox.store.pause('canvas-inbox', 'thread-a', false);
    inbox.kick('canvas-inbox', 'thread-a', log);
    expect(await invocation.acceptance).toMatchObject({ threadId: 'thread-a' });
    expect(await invocation.events.next()).toMatchObject({
      value: { type: 'done' },
    });
    expect((await invocation.events.next()).done).toBe(true);
  });
  it('rejects Inbox and Automation admission while Move reserves the conversation', async () => {
    const release = acquireAgentTurn(
      'thread-a',
      canvasAcpNamespace('canvas-inbox'),
      { excludeControls: true },
    );
    expect(release).not.toBeNull();
    try {
      await expect(inbox.submit(options('during-move'), 'rfs')).rejects.toThrow(
        'being moved',
      );
      await expect(
        inbox.automations.save('canvas-inbox', {
          schemaVersion: 1,
          name: 'During move',
          type: 'scheduled-message',
          enabled: true,
          config: {
            targetThreadId: 'thread-a',
            message: 'Continue',
            schedule: { kind: 'once', at: '2027-01-01T00:00:00Z' },
          },
        }),
      ).rejects.toThrow('being moved');
      expect(
        (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages,
      ).toEqual([]);
      expect(await inbox.store.automations('canvas-inbox')).toEqual([]);
    } finally {
      release?.();
    }
  });
  it('registers a streaming observer before a consumer can claim the admitted row', async () => {
    execution();
    const paused = deferred();
    const release = deferred();
    const enqueue = inbox.store.enqueue.bind(inbox.store);
    vi.spyOn(inbox.store, 'enqueue').mockImplementationOnce(async (...args) => {
      const inserted = await enqueue(...args);
      paused.resolve();
      await release.promise;
      return inserted;
    });
    const submitting = inbox.submit(options('admission-race'), 'chat');
    await paused.promise;
    inbox.kick('canvas-inbox', 'thread-a', log);
    await vi.waitFor(async () =>
      expect(
        (await inbox.store.get('canvas-inbox', 'thread-a', 'admission-race'))
          ?.status,
      ).toBe('accepted'),
    );
    release.resolve();
    const invocation = await submitting;
    expect(await invocation.acceptance).toMatchObject({ threadId: 'thread-a' });
    expect(await invocation.events.next()).toMatchObject({
      value: { type: 'done' },
    });
    expect((await invocation.events.next()).done).toBe(true);
  });

  it('does not invoke a claimed message after Stop aborts asynchronous author restoration', async () => {
    const invoke = execution();
    const entered = deferred();
    const release = deferred();
    await inbox.store.enqueue(
      'canvas-inbox',
      'author-race',
      {
        schemaVersion: 1,
        principalId: null,
        canvasId: 'canvas-inbox',
        threadId: 'thread-a',
        requestId: 'author-race',
        content: 'author-race',
        mode: 'operate',
        envelope: await Promise.resolve(options('author-race').envelope).then(
          (envelope) =>
            typeof envelope === 'function' ? envelope() : envelope,
        ),
      },
      'rfs',
    );
    vi.spyOn(inbox, 'withAuthor').mockImplementation(
      async (_principal, _canvas, fn) => {
        entered.resolve();
        await release.promise;
        return fn();
      },
    );
    inbox.kick('canvas-inbox', 'thread-a', log);
    await entered.promise;
    await inbox.store.pause('canvas-inbox', 'thread-a', true);
    expect(
      (await agentThreadService.stopAndWait('thread-a', 'canvas-inbox'))
        .stopped,
    ).toBe(true);
    release.resolve();
    await vi.waitFor(async () =>
      expect(
        (await inbox.store.get('canvas-inbox', 'thread-a', 'author-race'))
          ?.status,
      ).toBe('pending'),
    );
    expect(invoke).not.toHaveBeenCalled();
  });

  it('recovers once and does not reclassify a live dispatch', async () => {
    const gate = deferred();
    const invoke = execution(gate.promise);
    const recover = vi.spyOn(inbox.store, 'recover');
    await inbox.store.enqueue(
      'canvas-inbox',
      'retry-recovery',
      {
        schemaVersion: 1,
        principalId: null,
        requestId: 'retry-recovery',
        canvasId: 'canvas-inbox',
        threadId: 'thread-a',
        mode: 'operate',
        content: 'retry-recovery',
        envelope: {
          user: { text: 'retry-recovery', attachments: [] },
          skills: { invokedIds: [], resolved: [] },
          focus: {
            selection: {
              refs: [],
              selectedIds: [],
              imageAttachments: [],
              snapshotAttachments: [],
            },
          },
        },
      },
      'rfs',
    );
    await inbox.store.head('canvas-inbox', 'thread-a');
    await inbox.start();
    expect(recover).toHaveBeenCalledTimes(1);
    expect(
      (await inbox.store.get('canvas-inbox', 'thread-a', 'retry-recovery'))
        ?.status,
    ).toBe('uncertain');
    await inbox.store.state('canvas-inbox', 'retry-recovery', 'pending');
    inbox.kick('canvas-inbox', 'thread-a', log);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    expect(recover).toHaveBeenCalledOnce();
    expect(
      (await inbox.store.get('canvas-inbox', 'thread-a', 'retry-recovery'))
        ?.status,
    ).toBe('accepted');
    gate.resolve();
  });

  it('never enumerates Workspaces or Spaces and arms no idle timer', async () => {
    vi.useFakeTimers();
    const repository = getStructuredStore().spaces();
    const prototype: typeof repository = Object.getPrototypeOf(repository);
    const listing = vi.spyOn(prototype, 'list');
    const deadline = vi.spyOn(inbox.store, 'nextDeadline');
    await inbox.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getWorkspaceRepository().list).not.toHaveBeenCalled();
    expect(listing).not.toHaveBeenCalled();
    expect(deadline).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['recover', 'pause', 'close'])(
    'backs off failed consumer reads and respects %s before retry',
    async (action) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const invoke = execution();
      const head = vi
        .spyOn(inbox.store, 'head')
        .mockRejectedValueOnce(new Error('Storage temporarily unavailable'))
        .mockRejectedValueOnce(new Error('Storage still unavailable'));
      const invocation = await inbox.submit(options('retry-read'), 'rfs');
      await vi.advanceTimersByTimeAsync(0);
      expect(head).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(head).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(head).toHaveBeenCalledTimes(2);
      if (action === 'pause')
        await inbox.store.pause('canvas-inbox', 'thread-a', true);
      if (action === 'close') await inbox.close();
      await vi.advanceTimersByTimeAsync(1999);
      expect(head).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      if (action === 'recover') {
        expect(await invocation.acceptance).toMatchObject({
          threadId: 'thread-a',
        });
        expect(invoke).toHaveBeenCalledOnce();
      } else {
        expect(invoke).not.toHaveBeenCalled();
        await invocation.dispose();
      }
    },
  );

  it.each(['dueAutomations', 'nextDeadline'] as const)(
    'backs off scheduler %s failures and stops retrying after recovery or close',
    async (method) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const read = vi
        .spyOn(inbox.store, method)
        .mockRejectedValueOnce(new Error('Storage temporarily unavailable'))
        .mockRejectedValueOnce(new Error('Storage still unavailable'));
      await inbox.start();
      expect(read).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1999);
      expect(read).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
      expect(vi.getTimerCount()).toBe(0);
      read.mockRejectedValueOnce(new Error('Storage unavailable again'));
      await inbox.automations.start(log);
      expect(vi.getTimerCount()).toBe(1);
      await inbox.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(read).toHaveBeenCalledTimes(4);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('wakes once on lease release without a poll or another submission', async () => {
    const invoke = execution();
    const release = acquireAgentTurn(
      'thread-a',
      canvasAcpNamespace('canvas-inbox'),
    )!;
    const invocation = await inbox.submit(options('waiting'), 'rfs');
    inbox.kick('canvas-inbox', 'thread-a');
    expect(invoke).not.toHaveBeenCalled();
    release();
    await invocation.acceptance;
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('does not lose an admission while an empty consumer is exiting', async () => {
    const invoke = execution();
    const empty = deferred();
    vi.spyOn(inbox.store, 'head').mockImplementationOnce(async () => {
      await empty.promise;
      return null;
    });
    inbox.kick('canvas-inbox', 'thread-a');
    const invocation = await inbox.submit(options('late'), 'rfs');
    empty.resolve();
    expect(await invocation.acceptance).toMatchObject({ threadId: 'thread-a' });
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('fails a waiting message if its Workspace disappears before release', async () => {
    const invoke = execution();
    const release = acquireAgentTurn(
      'thread-a',
      canvasAcpNamespace('canvas-inbox'),
    )!;
    const invocation = await inbox.submit(options('unregistered'), 'rfs');
    vi.spyOn(getWorkspaceRepository(), 'get').mockResolvedValue(null);
    release();
    await expect(invocation.events.next()).rejects.toThrow(
      'Workspace is unavailable',
    );
    expect(
      (await inbox.store.get('canvas-inbox', 'thread-a', 'unregistered'))
        ?.status,
    ).toBe('failed');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('reschedules one timer on edits and disarms it after a one-shot', async () => {
    await openWorkspace(getWorkspaceHandle()!);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    execution();
    await inbox.store.pause('canvas-inbox', 'thread-a', true);
    await inbox.start();
    const config = {
      schemaVersion: 1,
      type: 'scheduled-message',
      name: 'once',
      enabled: true,
      config: {
        targetThreadId: 'thread-a',
        message: 'Reminder',
        schedule: {
          kind: 'once',
          at: new Date(Date.now() + 10000).toISOString(),
        },
      },
    } as const;
    const saved = await inbox.automations.save('canvas-inbox', config);
    expect(vi.getTimerCount()).toBe(1);
    await inbox.automations.control(
      'canvas-inbox',
      'thread-a',
      saved.id,
      false,
    );
    expect(vi.getTimerCount()).toBe(0);
    await inbox.automations.control('canvas-inbox', 'thread-a', saved.id, true);
    await vi.advanceTimersByTimeAsync(10000);
    await vi.waitFor(async () =>
      expect(
        (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages,
      ).toHaveLength(1),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves the reply destination by falling back to full-envelope execution for Agent messages', async () => {
    vi.spyOn(agentThreadService, 'isActive').mockReturnValue(true);
    vi.mocked(agentThreadService.resolveExternalTarget).mockResolvedValue({
      binding: { kind: 'external', profileId: 'profile-a', alias: 'Profile A' },
      fixedTarget: null,
    });
    const stop = vi
      .spyOn(agentThreadService, 'stopAndWait')
      .mockResolvedValue({ stopped: true, acceptance: null });
    const input = options('from-agent');
    const envelope =
      typeof input.envelope === 'function'
        ? await input.envelope()
        : input.envelope;
    await inbox.submit(
      {
        ...input,
        envelope: {
          ...envelope,
          user: {
            ...envelope.user,
            fromAgent: { nodeId: 'node-sender', threadId: 'thread-sender' },
          },
        },
      },
      'rfs',
      { content: 'Report back', noWait: true },
    );
    expect(await inbox.steer('canvas-inbox', 'thread-a', 'from-agent')).toEqual(
      { outcome: 'queued' },
    );
    expect(stop).toHaveBeenCalled();
    expect(steering.control).not.toHaveBeenCalled();
    expect(
      (await inbox.store.get('canvas-inbox', 'thread-a', 'from-agent'))?.payload
        .envelope.user.fromAgent?.threadId,
    ).toBe('thread-sender');
  });
  it('keeps the queued Workspace when restoring a local request context after activation changes', async () => {
    const original = getWorkspaceHandle();
    if (!original) throw new Error('Missing test Workspace');
    const head = vi.spyOn(inbox.store, 'head');
    await inbox.store.pause('canvas-inbox', 'thread-a', true);
    await inbox.submit(options('old-workspace'), 'chat', {
      content: 'old-workspace',
      noWait: true,
      resumeInbox: false,
    });
    await vi.waitFor(() => expect(head).toHaveBeenCalledOnce());
    await inbox.store.snapshot('canvas-inbox', 'thread-a');
    const other = await mountTestWorkspace(
      { structured: { kind: 'disk' }, blobs: { kind: 'disk' } },
      'other-inbox-workspace-',
    );
    try {
      let dispatchedIn: string | undefined;
      vi.spyOn(agentThreadService, 'invoke').mockImplementation(
        async (input) => {
          dispatchedIn = getWorkspaceHandle()?.workspaceId;
          return {
            binding: { kind: 'internal' },
            fixedTarget: null,
            signal: new AbortController().signal,
            dispose: async () => {},
            acceptance: Promise.resolve({
              threadId: input.threadId,
              turnStartSeq: 1,
            }),
            events: (async function* (): AsyncGenerator<
              AgentStreamEvent,
              void
            > {
              yield { type: 'done', data: { message: 'Done' } };
            })(),
          };
        },
      );
      await runInWorkspace(await openWorkspace(original), async () => {
        await inbox.store.pause('canvas-inbox', 'thread-a', false);
        inbox.kick('canvas-inbox', 'thread-a', log);
        await vi.waitFor(async () =>
          expect(
            (await inbox.store.get('canvas-inbox', 'thread-a', 'old-workspace'))
              ?.status,
          ).toBe('accepted'),
        );
      });
      expect(dispatchedIn).toBe(original.workspaceId);
    } finally {
      await other.close();
    }
  });
  it('drains independently of subscribers and starts only one turn at a time', async () => {
    const gate = deferred();
    const invoke = execution(gate.promise);
    await inbox.submit(options('first'), 'chat', {
      content: 'first',
      noWait: true,
    });
    await inbox.submit(options('second'), 'rfs', {
      content: 'second',
      noWait: true,
    });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    expect(
      (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages.map(
        (m) => m.content,
      ),
    ).toEqual(['second']);
    gate.resolve();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () =>
      expect(
        (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages,
      ).toEqual([]),
    );
  });

  it('does not equate durable queue receipt with turn acceptance', async () => {
    const invoke = execution();
    await inbox.store.pause('canvas-inbox', 'thread-a', true);
    const invocation = await inbox.submit(options('waiting'), 'rfs');
    let accepted = false;
    void invocation.acceptance.then(() => {
      accepted = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(invocation.inboxReceipt).toEqual({
      threadId: 'thread-a',
      messageId: 'waiting',
      requestId: 'waiting',
      received: true,
      status: 'queued',
    });
    expect(accepted).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
    await inbox.store.pause('canvas-inbox', 'thread-a', false);
    inbox.kick('canvas-inbox', 'thread-a', log);
    expect(await invocation.acceptance).toEqual({
      threadId: 'thread-a',
      turnStartSeq: 1,
    });
    for await (const event of invocation.events)
      expect(event.type).toBe('done');
  });

  it('preserves a paused queue when automation enqueues and pauses on a genuine turn error', async () => {
    const invoke = execution(undefined, true);
    await inbox.store.pause('canvas-inbox', 'thread-a', true);
    await inbox.submit(options('automatic'), 'automation', {
      content: 'automatic',
      noWait: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(invoke).not.toHaveBeenCalled();
    await inbox.store.pause('canvas-inbox', 'thread-a', false);
    inbox.kick('canvas-inbox', 'thread-a', log);
    await vi.waitFor(async () =>
      expect(
        (await inbox.store.snapshot('canvas-inbox', 'thread-a')).paused,
      ).toBe(true),
    );
  });

  it('returns the same receipt for a repeated occurrence without executing it twice', async () => {
    const invoke = execution();
    await inbox.submit(options('occurrence'), 'automation', {
      content: 'occurrence',
      noWait: true,
    });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    await inbox.submit(options('occurrence'), 'automation', {
      content: 'occurrence',
      noWait: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('compensates missed intervals once and keeps recurrence on the original clock', async () => {
    execution();
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-16T14:20:30Z'));
    const automation = await inbox.automations.save('canvas-inbox', {
      schemaVersion: 1,
      type: 'scheduled-message',
      name: 'Follow up',
      enabled: true,
      config: {
        targetThreadId: 'thread-a',
        message: 'Check the PR',
        schedule: {
          kind: 'interval',
          startsAt: '2026-12-16T14:00:00Z',
          everySeconds: 300,
        },
      },
    });
    const submit = vi.spyOn(inbox, 'submit').mockResolvedValue({
      binding: { kind: 'internal' },
      fixedTarget: null,
      signal: new AbortController().signal,
      acceptance: Promise.resolve(null),
      dispose: async () => {},
      events: (async function* () {})(),
    });
    await inbox.start();
    expect(submit).toHaveBeenCalledOnce();
    expect(submit.mock.calls[0]?.[0].requestId).toBe(
      `${automation.id}:${Date.parse('2026-12-16T14:20:00Z')}`,
    );
    const updated = (await inbox.store.automations('canvas-inbox'))[0]!
      .automation;
    expect(updated.nextRunAt).toBe(Date.parse('2026-12-16T14:25:00Z'));
    expect(updated.deliveries).toBe(1);
  });

  it.each([false, true])(
    'does not replay a delivered occurrence after an interval edit (message changed: %s)',
    async (changeMessage) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-16T14:10:00Z'));
      await inbox.store.pause('canvas-inbox', 'thread-a', true);
      const config = {
        schemaVersion: 1,
        type: 'scheduled-message',
        name: 'Editable interval',
        enabled: true,
        config: {
          targetThreadId: 'thread-a',
          message: 'Original',
          schedule: {
            kind: 'interval',
            startsAt: '2026-12-16T14:00:00Z',
            everySeconds: 300,
          },
        },
      } as const;
      const saved = await inbox.automations.save('canvas-inbox', config);
      await inbox.automations.tickSpace('canvas-inbox', log);
      vi.setSystemTime(new Date('2026-12-16T14:11:00Z'));
      await inbox.automations.save(
        'canvas-inbox',
        {
          ...config,
          config: {
            ...config.config,
            message: changeMessage ? 'Edited' : config.config.message,
            schedule: { ...config.config.schedule, everySeconds: 600 },
          },
        },
        saved.id,
      );
      await inbox.automations.tickSpace('canvas-inbox', log);
      expect(
        (await inbox.store.automations('canvas-inbox'))[0]?.automation,
      ).toMatchObject({
        enabled: true,
        deliveries: 1,
        nextRunAt: Date.parse('2026-12-16T14:20:00Z'),
        lastError: null,
      });
      vi.setSystemTime(new Date('2026-12-16T14:20:00Z'));
      await inbox.automations.tickSpace('canvas-inbox', log);
      expect(
        (await inbox.store.automations('canvas-inbox'))[0]?.automation,
      ).toMatchObject({
        enabled: true,
        deliveries: 2,
        nextRunAt: Date.parse('2026-12-16T14:30:00Z'),
      });
      expect(
        (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages.map(
          (message) => message.id,
        ),
      ).toEqual([
        `${saved.id}:${Date.parse('2026-12-16T14:10:00Z')}`,
        `${saved.id}:${Date.parse('2026-12-16T14:20:00Z')}`,
      ]);
    },
  );

  it('does not load paused or future Automation bodies at startup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-16T14:00:00Z'));
    for (let index = 0; index < 100; index++)
      await inbox.automations.save('canvas-inbox', {
        schemaVersion: 1,
        type: 'scheduled-message',
        name: `Idle ${index}`,
        enabled: index % 2 !== 0,
        config: {
          targetThreadId: 'thread-a',
          message: 'Not due',
          schedule: {
            kind: 'once',
            at:
              index % 2 === 0 ? '2026-12-16T13:00:00Z' : '2026-12-16T15:00:00Z',
          },
        },
      });
    const reads = vi.spyOn(inbox.store, 'automations');
    const submit = vi.spyOn(inbox, 'submit');
    await inbox.start();
    expect(reads).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('records an in-flight occurrence without losing a concurrent message edit or disabling the schedule', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-16T14:00:00Z'));
    await inbox.store.pause('canvas-inbox', 'thread-a', true);
    const config = {
      schemaVersion: 1,
      type: 'scheduled-message',
      name: 'Editable',
      enabled: true,
      config: {
        targetThreadId: 'thread-a',
        message: 'Original',
        schedule: {
          kind: 'interval',
          startsAt: '2026-12-16T14:00:00Z',
          everySeconds: 300,
        },
      },
    } as const;
    const resource = await inbox.automations.save('canvas-inbox', config);
    const admitted = deferred();
    const release = deferred();
    const submit = inbox.submit.bind(inbox);
    vi.spyOn(inbox, 'submit').mockImplementation(async (...args) => {
      const result = await submit(...args);
      admitted.resolve();
      await release.promise;
      return result;
    });
    const ticking = inbox.automations.tickSpace('canvas-inbox', log);
    await admitted.promise;
    await inbox.automations.save(
      'canvas-inbox',
      { ...config, config: { ...config.config, message: 'Edited' } },
      resource.id,
    );
    release.resolve();
    await ticking;
    await inbox.automations.tickSpace('canvas-inbox', log);
    expect(
      (await inbox.store.automations('canvas-inbox'))[0]?.automation,
    ).toMatchObject({
      enabled: true,
      config: { message: 'Edited' },
      deliveries: 1,
      nextRunAt: Date.parse('2026-12-16T14:05:00Z'),
      lastError: null,
    });
    expect(
      (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages,
    ).toMatchObject([{ content: 'Original' }]);
  });

  it.each([
    ['pause', 'authorization'],
    ['pause', 'admission'],
    ['cancel', 'authorization'],
    ['cancel', 'admission'],
    ['edit', 'admission'],
    ['reschedule', 'authorization'],
  ] as const)(
    'honors a later Automation %s while an earlier delivery awaits %s',
    async (operation, waiting) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-16T14:00:00Z'));
      await inbox.store.pause('canvas-inbox', 'thread-a', true);
      const config = {
        schemaVersion: 1,
        type: 'scheduled-message',
        name: 'Scheduled',
        enabled: true,
        config: {
          targetThreadId: 'thread-a',
          message: 'First',
          schedule: {
            kind: 'interval',
            startsAt: '2026-12-16T14:00:00Z',
            everySeconds: 300,
          },
        },
      } as const;
      await inbox.automations.save('canvas-inbox', config);
      await inbox.automations.save('canvas-inbox', {
        ...config,
        config: { ...config.config, message: 'Second' },
      });
      const [first, later] = await inbox.store.automations('canvas-inbox');
      if (!first || !later) throw new Error('Missing Automation fixtures');
      const started = deferred();
      const release = deferred();
      if (waiting === 'authorization') {
        const withAuthor = inbox.withAuthor.bind(inbox);
        vi.spyOn(inbox, 'withAuthor').mockImplementationOnce(
          async <T>(
            principalId: string | null,
            canvasId: string,
            fn: () => Promise<T>,
          ): Promise<T> => {
            started.resolve();
            await release.promise;
            return withAuthor(principalId, canvasId, fn);
          },
        );
      } else {
        const submit = inbox.submit.bind(inbox);
        vi.spyOn(inbox, 'submit').mockImplementationOnce(async (...args) => {
          started.resolve();
          await release.promise;
          return submit(...args);
        });
      }
      const ticking = inbox.automations.tickSpace('canvas-inbox', log);
      await started.promise;
      const resource = later.automation;
      if (operation === 'pause')
        await inbox.automations.control(
          'canvas-inbox',
          'thread-a',
          resource.id,
          false,
        );
      else if (operation === 'cancel')
        await inbox.store.deleteAutomation('canvas-inbox', resource.id);
      else
        await inbox.automations.save(
          'canvas-inbox',
          {
            ...resource,
            config: {
              ...resource.config,
              ...(operation === 'edit'
                ? { message: 'Edited' }
                : {
                    schedule: {
                      kind: 'once',
                      at: '2026-12-16T14:05:00Z',
                    },
                  }),
            },
          },
          resource.id,
        );
      release.resolve();
      await ticking;
      await inbox.automations.tickSpace('canvas-inbox', log);
      expect(
        (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages.map(
          (message) => message.content,
        ),
      ).toEqual([
        first.automation.config.message,
        ...(operation === 'edit' ? ['Edited'] : []),
      ]);
      const current = (await inbox.store.automations('canvas-inbox')).find(
        (item) => item.automation.id === resource.id,
      )?.automation;
      if (operation === 'cancel') expect(current).toBeUndefined();
      else
        expect(current).toMatchObject({
          enabled: operation !== 'pause',
          deliveries: operation === 'edit' ? 1 : 0,
          lastError: null,
          ...(operation === 'reschedule'
            ? { nextRunAt: Date.parse('2026-12-16T14:05:00Z') }
            : {}),
        });
    },
  );

  it.each(['pause', 'cancel'])(
    'preserves already-in-progress delivery when its own Automation receives %s',
    async (operation) => {
      await inbox.store.pause('canvas-inbox', 'thread-a', true);
      const resource = await inbox.automations.save('canvas-inbox', {
        schemaVersion: 1,
        type: 'scheduled-message',
        name: 'In progress',
        enabled: true,
        config: {
          targetThreadId: 'thread-a',
          message: 'Already in progress',
          schedule: { kind: 'once', at: '2020-01-01T12:00:00Z' },
        },
      });
      const started = deferred();
      const release = deferred();
      const submit = inbox.submit.bind(inbox);
      vi.spyOn(inbox, 'submit').mockImplementationOnce(async (...args) => {
        started.resolve();
        await release.promise;
        return submit(...args);
      });
      const ticking = inbox.automations.tickSpace('canvas-inbox', log);
      await started.promise;
      if (operation === 'pause')
        await inbox.automations.control(
          'canvas-inbox',
          'thread-a',
          resource.id,
          false,
        );
      else await inbox.store.deleteAutomation('canvas-inbox', resource.id);
      release.resolve();
      await ticking;
      await inbox.automations.tickSpace('canvas-inbox', log);
      expect(
        (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages,
      ).toMatchObject([{ content: 'Already in progress' }]);
      expect(
        (await inbox.store.automations('canvas-inbox')).map(
          (item) => item.automation,
        ),
      ).toEqual(
        operation === 'cancel'
          ? []
          : [
              expect.objectContaining({
                enabled: false,
                deliveries: 1,
                nextRunAt: null,
              }),
            ],
      );
    },
  );

  it('delivers an overdue one-shot once without unpausing its Inbox or allowing an inert resume', async () => {
    const invoke = execution();
    await inbox.store.pause('canvas-inbox', 'thread-a', true);
    const config = {
      schemaVersion: 1,
      type: 'scheduled-message',
      name: 'Once',
      enabled: true,
      config: {
        targetThreadId: 'thread-a',
        message: 'A reminder',
        schedule: { kind: 'once', at: '2020-01-01T12:00:00Z' },
      },
    } as const;
    const resource = await inbox.automations.save('canvas-inbox', config);
    await inbox.automations.tickSpace('canvas-inbox', log);
    await inbox.automations.tickSpace('canvas-inbox', log);
    const snapshot = await inbox.store.snapshot('canvas-inbox', 'thread-a');
    expect(snapshot.paused).toBe(true);
    expect(snapshot.messages).toEqual([
      expect.objectContaining({ source: 'automation', content: 'A reminder' }),
    ]);
    expect(invoke).not.toHaveBeenCalled();
    expect(
      (await inbox.store.automations('canvas-inbox'))[0]?.automation,
    ).toMatchObject({
      enabled: false,
      nextRunAt: null,
      deliveries: 1,
    });
    await expect(
      inbox.automations.save('canvas-inbox', config, resource.id),
    ).rejects.toThrow('new scheduled time');
  });

  it('settles a waiting stream when its message is injected into the active turn', async () => {
    vi.spyOn(agentThreadService, 'isActive').mockReturnValue(true);
    vi.mocked(agentThreadService.resolveExternalTarget).mockResolvedValue({
      binding: { kind: 'external', profileId: 'profile-a', alias: 'Profile A' },
      fixedTarget: null,
    });
    const record = vi.fn();
    steering.begin.mockReturnValue({ record, release: vi.fn() });
    steering.control.mockResolvedValue({ ok: true });
    const acceptance = {
      threadId: 'thread-a',
      requestId: 'parent',
      turnStartSeq: 7,
    };
    vi.spyOn(agentThreadService, 'activeAcceptance').mockReturnValue(
      acceptance,
    );
    const invocation = await inbox.submit(options('steer'), 'rfs');
    expect(await inbox.steer('canvas-inbox', 'thread-a', 'steer')).toEqual({
      outcome: 'injected',
    });
    expect(await invocation.acceptance).toBeNull();
    expect(
      (await inbox.store.get('canvas-inbox', 'thread-a', 'steer'))?.payload
        .acceptance,
    ).toEqual(acceptance);
    expect(await invocation.events.next()).toEqual({
      done: true,
      value: undefined,
    });
    expect(record).toHaveBeenCalledWith({
      type: 'user_steer',
      data: { content: 'steer' },
    });
    expect(
      (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages,
    ).toEqual([]);
  });

  it('keeps an unconfirmed injection visible and never falls back to resend', async () => {
    vi.spyOn(agentThreadService, 'isActive').mockReturnValue(true);
    vi.mocked(agentThreadService.resolveExternalTarget).mockResolvedValue({
      binding: { kind: 'external', profileId: 'profile-a', alias: 'Profile A' },
      fixedTarget: null,
    });
    steering.begin.mockReturnValue({ record: vi.fn(), release: vi.fn() });
    steering.control.mockRejectedValue(new Error('Control connection lost'));
    const stop = vi.spyOn(agentThreadService, 'stopAndWait');
    const invocation = await inbox.submit(options('uncertain'), 'rfs');
    await expect(
      inbox.steer('canvas-inbox', 'thread-a', 'uncertain'),
    ).rejects.toThrow('Control connection lost');
    expect(await invocation.acceptance).toBeNull();
    await expect(invocation.events.next()).rejects.toThrow(
      'Control connection lost',
    );
    expect(stop).not.toHaveBeenCalled();
    expect(
      (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages[0]
        ?.status,
    ).toBe('uncertain');
  });

  it('preserves a normal waiting message if the interrupting Stop fails', async () => {
    vi.spyOn(agentThreadService, 'isActive').mockReturnValue(true);
    vi.spyOn(agentThreadService, 'stopAndWait').mockRejectedValue(
      new Error('Stop failed'),
    );
    await inbox.submit(options('fallback'), 'chat', {
      content: 'fallback',
      noWait: true,
    });
    await expect(
      inbox.steer('canvas-inbox', 'thread-a', 'fallback'),
    ).rejects.toThrow('Stop failed');
    const snapshot = await inbox.store.snapshot('canvas-inbox', 'thread-a');
    expect(snapshot.paused).toBe(true);
    expect(snapshot.messages[0]?.status).toBe('pending');
  });

  it('rechecks the stored author before dispatching recovered messages', async () => {
    const invoke = execution();
    await inbox.store.enqueue(
      'canvas-inbox',
      'revoked',
      {
        schemaVersion: 1,
        principalId: 'revoked-user',
        content: 'revoked',
        mode: 'operate',
        threadId: 'thread-a',
        envelope: {
          user: { text: 'revoked', attachments: [] },
          skills: { invokedIds: [], resolved: [] },
          focus: {
            selection: {
              refs: [],
              selectedIds: [],
              imageAttachments: [],
              snapshotAttachments: [],
            },
          },
        },
        canvasId: 'canvas-inbox',
        requestId: 'revoked',
      },
      'rfs',
    );
    inbox.kick('canvas-inbox', 'thread-a', log);
    await vi.waitFor(async () =>
      expect(
        (await inbox.store.snapshot('canvas-inbox', 'thread-a')).paused,
      ).toBe(true),
    );
    expect(invoke).not.toHaveBeenCalled();
    expect(
      (await inbox.store.snapshot('canvas-inbox', 'thread-a')).messages[0]
        ?.error,
    ).toContain('no longer has access');
  });
});
