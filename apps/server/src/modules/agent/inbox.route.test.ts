// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import rateLimit from '@fastify/rate-limit';
import fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agenetes } from './agenetes/drivers.js';
import { createChatSubmission } from './agenetes/handle.js';
import { agentThreadResolver } from './agent-thread-resolver.js';
import { agentThreadService } from './agent-thread.service.js';
import agentRoutes from './agent.route.js';
import { inboxRoutes } from './inbox.route.js';
import rfsRoutes from '../remote_fs/rfs.route.js';
import { createApplicationRateLimitOptions } from '../security/rate-limit.js';
import {
  getStructuredStore,
  getWorkspaceRepository,
} from '../storage/index.js';
import { mountTestWorkspace } from '../storage/testing.js';
import { canvasAcpNamespace } from '../workspace/paths.js';

import type { MountedTestStorage } from '../storage/testing.js';
import type { Automation } from '@huabu/shared';

let mounted: MountedTestStorage;
const agentInbox = agentThreadService.inbox;
const app = () => fastify();
let server: ReturnType<typeof app>;
const base = '/api/agent/inbox/thread-a?canvasId=canvas-inbox';
const automationBase = '/api/agent/inbox/thread-a/automations';
const config = {
  schemaVersion: 1,
  name: 'Follow up',
  type: 'scheduled-message',
  enabled: true,
  config: {
    targetThreadId: 'thread-a',
    message: 'Check the PR',
    schedule: { kind: 'once', at: '2027-01-01T12:00:00Z' },
  },
};

beforeEach(async () => {
  mounted = await mountTestWorkspace(
    { structured: { kind: 'disk' }, blobs: { kind: 'disk' } },
    'inbox-routes-',
  );
  await getStructuredStore()
    .spaces()
    .create({ canvasId: 'canvas-inbox', title: 'Inbox' });
  vi.spyOn(agentThreadService, 'resolveExternalTarget').mockResolvedValue(null);
  vi.spyOn(agentThreadService, 'resolveFixedTarget').mockResolvedValue(null);
  vi.spyOn(agentThreadService, 'resolveBinding').mockResolvedValue({
    kind: 'internal',
  });
  vi.spyOn(agentThreadService, 'isActive').mockReturnValue(true);
  vi.spyOn(agentThreadResolver, 'resolveAgentNode').mockResolvedValue({
    canvasId: 'canvas-inbox',
    threadId: 'thread-a',
    nodeId: 'node-agent',
  });
  server = app();
  agentInbox.configure(
    { provider: 'local', challenge: '', authenticate: async () => null },
    server.log,
  );
  vi.spyOn(getWorkspaceRepository(), 'list').mockResolvedValue([]);
  await agentInbox.start();
  await server.register(inboxRoutes(), { prefix: '/api/agent' });
  await server.register(agentRoutes, { prefix: '/api/agent' });
  await server.register(inboxRoutes('/:canvasId/agent/:threadId/inbox'), {
    prefix: '/api/rfs',
  });
  await server.register(rfsRoutes, { prefix: '/api/rfs' });
});
afterEach(async () => {
  await agentInbox.close();
  await server.close();
  vi.restoreAllMocks();
  await mounted.close();
});

describe('Inbox HTTP surface', () => {
  it('updates pending Chat input in place and dispatches the edited envelope', async () => {
    const url = '/api/agent/inbox/thread-a/messages/edit?canvasId=canvas-inbox';
    const quotedComments = ['one', 'two'].map((comment) => ({
      comment,
      quote: `quote ${comment}`,
      contextBefore: 'before',
      contextAfter: 'after',
      source: {
        kind: 'note',
        canvasId: 'canvas-inbox',
        nodeId: comment,
        snapshotRevision: 'rev',
      },
    }));
    const attachments = [{ type: 'text', source: 'upload', content: 'keep' }];
    const request = {
      threadId: 'thread-a',
      requestId: 'edit',
      canvasId: 'canvas-inbox',
      content: 'before',
      quotedComments,
      attachments,
      noWait: true,
      resumeInbox: false,
    };
    await agentInbox.store.pause('canvas-inbox', 'thread-a', true);
    const submitted = await server.inject({
      method: 'POST',
      url: '/api/agent',
      payload: request,
    });
    expect(submitted.statusCode, submitted.body).toBe(202);
    const before = await agentInbox.store.snapshot('canvas-inbox', 'thread-a');
    const payload = {
      expectedContent: 'before',
      expectedComments: ['one', 'two'],
      content: 'after',
      comments: [{ index: 1, comment: 'revised' }],
    };
    const edited = await server.inject({ method: 'PATCH', url, payload });
    expect(edited.statusCode, edited.body).toBe(200);
    const retained = [{ ...quotedComments[1], comment: 'revised' }];
    expect(edited.json()).toEqual({
      paused: true,
      revision: before.revision + 1,
      messages: [
        {
          ...before.messages[0],
          edited: true,
          content: 'after',
          request: { ...request, content: 'after', quotedComments: retained },
        },
      ],
    });
    const stale = await server.inject({ method: 'PATCH', url, payload });
    expect(stale.statusCode).toBe(409);
    await agentInbox.store.pause('canvas-inbox', 'thread-a', false);
    const claimed = await agentInbox.store.head('canvas-inbox', 'thread-a');
    expect(claimed?.payload.edited).toBe(true);
    expect(claimed?.payload.envelope.user).toMatchObject({
      text: 'after',
      quotedComments: retained,
      attachments,
    });
    const late = await server.inject({
      method: 'PATCH',
      url,
      payload: {
        ...payload,
        expectedContent: 'after',
        expectedComments: ['revised'],
        comments: [],
      },
    });
    expect(late.statusCode).toBe(409);
  });

  it('validates edit scope, authorization, and quote indices before writing', async () => {
    const url = '/api/agent/inbox/thread-a/messages/edit?canvasId=canvas-inbox';
    const comment = { index: 0, comment: 'revised' };
    const edit = {
      expectedContent: 'before',
      expectedComments: ['one'],
      content: '',
      comments: [comment],
    };
    for (const comments of [
      [{ ...comment, comment: ' ' }],
      [comment, comment],
      [{ ...comment, index: 1 }],
      [{ ...comment, quote: 'forged' }],
    ]) {
      const invalid = await server.inject({
        method: 'PATCH',
        url,
        payload: { ...edit, comments },
      });
      expect(invalid.statusCode).toBe(400);
    }
    const authorize = vi
      .spyOn(agentInbox, 'authorizeTarget')
      .mockRejectedValueOnce(
        Object.assign(new Error('Forbidden'), { statusCode: 403 }),
      );
    const denied = await server.inject({ method: 'PATCH', url, payload: edit });
    expect(denied.statusCode).toBe(403);
    expect(authorize).toHaveBeenCalledWith('canvas-inbox', 'thread-a');
  });

  it('confirms receipt without resuming, cancelling, or stopping a waiting message', async () => {
    await agentInbox.store.pause('canvas-inbox', 'thread-a', true);
    const stop = vi.spyOn(agentThreadService, 'stopConversation');
    const submitted = await server.inject({
      method: 'POST',
      url: '/api/agent',
      payload: {
        threadId: 'thread-a',
        canvasId: 'canvas-inbox',
        requestId: 'read-only',
        content: 'Wait here',
        noWait: true,
        resumeInbox: false,
      },
    });
    expect(submitted.statusCode, submitted.body).toBe(202);
    expect(submitted.json()).toMatchObject({
      received: true,
      threadId: 'thread-a',
      messageId: 'read-only',
    });
    const before = await agentInbox.store.snapshot('canvas-inbox', 'thread-a');
    for (const url of [
      '/api/agent/messages/thread-a/read-only?canvasId=canvas-inbox',
      '/api/rfs/canvas-inbox/agent/thread-a/inbox/messages/read-only',
    ]) {
      const read = await server.inject(url);
      expect(read.statusCode, read.body).toBe(200);
      expect(read.json()).toMatchObject({ received: true, status: 'queued' });
    }
    expect(await agentInbox.store.snapshot('canvas-inbox', 'thread-a')).toEqual(
      before,
    );
    expect(stop).not.toHaveBeenCalled();
  });

  it('keeps absent message identities unknown, including Space-less conversations', async () => {
    for (const query of ['?canvasId=canvas-inbox', '']) {
      const response = await server.inject(
        `/api/agent/messages/thread-a/absent${query}`,
      );
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        received: null,
        status: 'unknown',
      });
    }
  });

  it.each([
    ['end_turn', 'completed'],
    ['error', 'failed'],
    ['cancelled', 'cancelled'],
  ])(
    'reads %s execution outcome from History without changing accepted delivery',
    async (stopReason, status) => {
      await server.inject({
        method: 'POST',
        url: '/api/agent',
        payload: {
          threadId: 'thread-a',
          canvasId: 'canvas-inbox',
          requestId: 'native-result',
          content: 'Run this',
          noWait: true,
        },
      });
      const acceptance = {
        threadId: 'thread-a',
        requestId: 'native-result',
        turnStartSeq: 7,
      };
      await agentInbox.store.state(
        'canvas-inbox',
        'native-result',
        'accepted',
        undefined,
        acceptance,
      );
      const message = await agentInbox.store.get(
        'canvas-inbox',
        'thread-a',
        'native-result',
      );
      if (!message) throw new Error('Missing admitted message');
      const history = await agenetes.history(
        canvasAcpNamespace('canvas-inbox'),
        'thread-a',
        {
          withTail: true,
        },
      );
      vi.spyOn(agenetes, 'history').mockResolvedValue({
        ...history,
        turns: [
          {
            request: createChatSubmission(message.payload.envelope),
            transcript: [],
            meta: { stopReason },
          },
        ],
      });
      const response = await server.inject(
        '/api/agent/messages/thread-a/native-result?canvasId=canvas-inbox',
      );
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        received: true,
        status,
        acceptance,
        turnAccepted: true,
      });
      expect(
        (
          await agentInbox.store.get(
            'canvas-inbox',
            'thread-a',
            'native-result',
          )
        )?.status,
      ).toBe('accepted');
    },
  );

  it.each([
    base,
    `${automationBase}?canvasId=canvas-inbox`,
    '/api/agent/messages/thread-a/message-a?canvasId=canvas-inbox',
    '/api/agent/messages/thread-a/message-a',
    '/api/agent/inbox/thread-a/messages/message-a?canvasId=canvas-inbox',
    '/api/rfs/canvas-inbox/agent/thread-a/inbox/messages/message-a',
  ])(
    'rate-limits %s before target authorization and storage reads',
    async (url) => {
      const limited = app();
      await limited.register(
        rateLimit,
        createApplicationRateLimitOptions({ max: 1 }),
      );
      await limited.register(inboxRoutes(), { prefix: '/api/agent' });
      await limited.register(agentRoutes, { prefix: '/api/agent' });
      await limited.register(inboxRoutes('/:canvasId/agent/:threadId/inbox'), {
        prefix: '/api/rfs',
      });
      try {
        expect((await limited.inject(url)).statusCode).toBe(200);
        const authorize = vi.spyOn(agentInbox, 'authorizeTarget');
        const snapshot = vi.spyOn(agentInbox.store, 'snapshot');
        const automations = vi.spyOn(agentInbox.store, 'automations');
        const status = vi.spyOn(agentThreadService, 'messageStatus');
        const record = vi.spyOn(agenetes, 'record');
        const response = await limited.inject(url);
        expect(response.statusCode).toBe(429);
        expect(response.json()).toMatchObject({ code: 'RATE_LIMITED' });
        expect(authorize).not.toHaveBeenCalled();
        expect(snapshot).not.toHaveBeenCalled();
        expect(automations).not.toHaveBeenCalled();
        expect(status).not.toHaveBeenCalled();
        expect(record).not.toHaveBeenCalled();
      } finally {
        await limited.close();
      }
    },
  );

  it.each([
    {
      name: 'Steer',
      url: '/api/agent/inbox/thread-a/messages/rate-limited/steer?canvasId=canvas-inbox',
      payload: undefined,
    },
    { name: 'Inbox control', url: base, payload: { operation: 'resume' } },
  ])(
    'rate-limits $name before authorization or control registration',
    async ({ url, payload }) => {
      const limited = app();
      await limited.register(
        rateLimit,
        createApplicationRateLimitOptions({ max: 1 }),
      );
      await limited.register(inboxRoutes(), { prefix: '/api/agent' });
      try {
        expect((await limited.inject(base)).statusCode).toBe(200);
        const authorize = vi.spyOn(agentInbox, 'authorizeTarget');
        const steer = vi.spyOn(agentInbox, 'steer');
        const control = vi.spyOn(agentInbox.store, 'beginPauseControl');
        const response = await limited.inject({
          method: 'POST',
          url,
          payload,
        });
        expect(response.statusCode).toBe(429);
        expect(response.json()).toMatchObject({ code: 'RATE_LIMITED' });
        expect(authorize).not.toHaveBeenCalled();
        expect(steer).not.toHaveBeenCalled();
        expect(control).not.toHaveBeenCalled();
      } finally {
        await limited.close();
      }
    },
  );

  it.each(['PUT', 'POST'] as const)(
    'does not recreate a cancelled Automation through a concurrent %s',
    async (method) => {
      const created = await server.inject({
        method: 'POST',
        url: `${automationBase}?canvasId=canvas-inbox`,
        payload: { ...config, enabled: false },
      });
      expect(created.statusCode).toBe(201);
      const url = `${automationBase}/${created.json().id}?canvasId=canvas-inbox`;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const read = agentInbox.store.automations.bind(agentInbox.store);
      vi.spyOn(agentInbox.store, 'automations').mockImplementationOnce(
        async (...args) => {
          const snapshot = await read(...args);
          entered();
          await gate;
          return snapshot;
        },
      );
      const editing = server
        .inject({
          method,
          url,
          payload: method === 'PUT' ? config : { operation: 'resume' },
        })
        .then((response) => response);
      await started;
      expect((await server.inject({ method: 'DELETE', url })).statusCode).toBe(
        204,
      );
      release();
      expect((await editing).statusCode).toBe(404);
      expect(await agentInbox.store.automations('canvas-inbox')).toEqual([]);
    },
  );

  it.each([
    { operation: 'pause', completed: false },
    { operation: 'resume', completed: false },
    { operation: 'resume', completed: true },
  ])(
    'preserves concurrent configuration edits during $operation (previously completed: $completed)',
    async ({ operation, completed }) => {
      const created = await server.inject({
        method: 'POST',
        url: `${automationBase}?canvasId=canvas-inbox`,
        payload: { ...config, enabled: operation === 'pause' },
      });
      expect(created.statusCode).toBe(201);
      const automation = created.json<Automation>();
      const url = `${automationBase}/${automation.id}?canvasId=canvas-inbox`;
      if (completed)
        await agentInbox.store.finishAutomation('canvas-inbox', automation, {
          ...automation,
          enabled: false,
          nextRunAt: null,
          deliveries: 1,
        });
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const read = agentInbox.store.automations.bind(agentInbox.store);
      vi.spyOn(agentInbox.store, 'automations').mockImplementationOnce(
        async (...args) => {
          const snapshot = await read(...args);
          entered();
          await gate;
          return snapshot;
        },
      );
      const controlling = server
        .inject({ method: 'POST', url, payload: { operation } })
        .then((response) => response);
      await started;
      const edited = await server.inject({
        method: 'PUT',
        url,
        payload: {
          ...config,
          name: 'Edited name',
          enabled: operation === 'pause',
          config: {
            ...config.config,
            message: 'Edited message',
            schedule: { kind: 'once', at: '2027-01-02T12:00:00Z' },
          },
        },
      });
      expect(edited.statusCode).toBe(200);
      release();
      const response = await controlling;
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        ...edited.json<Automation>(),
        enabled: operation === 'resume',
      });
      expect((await server.inject(url)).json()).toEqual(response.json());
    },
  );

  it.each([
    { rfs: false, initiallyPaused: false },
    { rfs: true, initiallyPaused: false },
    { rfs: false, initiallyPaused: true },
    { rfs: true, initiallyPaused: true },
  ])(
    'preserves Stop over HTTP Resume awaiting authorization (RFS: $rfs, already paused: $initiallyPaused)',
    async ({ rfs, initiallyPaused }) => {
      const admitted = await server.inject({
        method: 'POST',
        url: '/api/agent',
        payload: {
          threadId: 'thread-a',
          requestId: 'authorization-resume',
          canvasId: 'canvas-inbox',
          content: 'Keep waiting',
          noWait: true,
          resumeInbox: false,
        },
      });
      expect(admitted.statusCode, admitted.body).toBe(202);
      await agentInbox.store.pause('canvas-inbox', 'thread-a', initiallyPaused);
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(agentInbox, 'authorizeTarget').mockImplementationOnce(
        async () => {
          enter();
          await gate;
        },
      );
      vi.spyOn(agentThreadService, 'stopAndWait').mockResolvedValue({
        stopped: true,
        acceptance: null,
      });
      const url = rfs ? '/api/rfs/canvas-inbox/agent/thread-a/inbox' : base;
      const resuming = server
        .inject({
          method: 'POST',
          url,
          payload: { operation: 'resume' },
        })
        .then((response) => response);
      await entered;
      const stopped = await server.inject({
        method: 'POST',
        url: '/api/agent/stop/thread-a?canvasId=canvas-inbox',
        payload: {},
      });
      expect(stopped.statusCode, stopped.body).toBe(200);
      release();
      const resumed = await resuming;
      expect(resumed.statusCode, resumed.body).toBe(200);
      expect(resumed.json()).toMatchObject({
        paused: true,
        messages: [{ id: 'authorization-resume', status: 'pending' }],
      });
      expect(
        await agentInbox.store.head('canvas-inbox', 'thread-a'),
      ).toBeNull();
      const later = await server.inject({
        method: 'POST',
        url,
        payload: { operation: 'resume' },
      });
      expect(later.statusCode, later.body).toBe(200);
      expect(later.json()).toMatchObject({ paused: false });
    },
  );

  it.each([false, true])(
    'refuses unauthorized Inbox controls without mutating pause state (RFS: %s)',
    async (rfs) => {
      await agentInbox.store.pause('canvas-inbox', 'thread-a', true);
      const before = await agentInbox.store.snapshot(
        'canvas-inbox',
        'thread-a',
      );
      const begin = agentInbox.store.beginPauseControl.bind(agentInbox.store);
      const release = vi.fn();
      vi.spyOn(agentInbox.store, 'beginPauseControl').mockImplementationOnce(
        (...args) => {
          const control = begin(...args);
          return {
            pause: control.pause,
            release: () => {
              release();
              control.release();
            },
          };
        },
      );
      vi.spyOn(agentInbox, 'authorizeTarget').mockRejectedValueOnce(
        Object.assign(new Error('Agent is unavailable to this user'), {
          statusCode: 403,
        }),
      );
      const url = rfs ? '/api/rfs/canvas-inbox/agent/thread-a/inbox' : base;
      const refused = await server.inject({
        method: 'POST',
        url,
        payload: { operation: 'resume' },
      });
      expect(refused.statusCode, refused.body).toBe(403);
      expect(
        await agentInbox.store.snapshot('canvas-inbox', 'thread-a'),
      ).toEqual(before);
      expect(release).toHaveBeenCalledOnce();
      const allowed = await server.inject({
        method: 'POST',
        url,
        payload: { operation: 'resume' },
      });
      expect(allowed.statusCode, allowed.body).toBe(200);
      expect(allowed.json()).toMatchObject({ paused: false });
    },
  );

  it.each([
    { rfs: false, resume: false },
    { rfs: true, resume: false },
    { rfs: false, resume: true },
    { rfs: true, resume: true },
  ])(
    'cancels HTTP Steer awaiting authorization before Stop (RFS: $rfs, later Resume: $resume)',
    async ({ rfs, resume }) => {
      const admitted = await server.inject({
        method: 'POST',
        url: '/api/agent',
        payload: {
          threadId: 'thread-a',
          requestId: 'authorization-steer',
          canvasId: 'canvas-inbox',
          content: 'Change course',
          noWait: true,
        },
      });
      expect(admitted.statusCode, admitted.body).toBe(202);
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.spyOn(agentInbox, 'authorizeTarget').mockImplementationOnce(
        async () => {
          enter();
          await gate;
        },
      );
      const stop = vi
        .spyOn(agentThreadService, 'stopAndWait')
        .mockResolvedValue({ stopped: true, acceptance: null });
      const promote = vi.spyOn(agentInbox.store, 'promote');
      const url = rfs
        ? '/api/rfs/canvas-inbox/agent/thread-a/inbox/messages/authorization-steer/steer'
        : '/api/agent/inbox/thread-a/messages/authorization-steer/steer?canvasId=canvas-inbox';
      const deciding = server
        .inject({ method: 'POST', url })
        .then((response) => response);
      await entered;
      const stopped = await server.inject({
        method: 'POST',
        url: '/api/agent/stop/thread-a?canvasId=canvas-inbox',
        payload: {},
      });
      expect(stopped.statusCode, stopped.body).toBe(200);
      if (resume) {
        const resumed = await server.inject({
          method: 'POST',
          url: base,
          payload: { operation: 'resume' },
        });
        expect(resumed.statusCode, resumed.body).toBe(200);
      }
      release();
      const response = await deciding;
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toMatchObject({
        message: 'Steer was interrupted by Stop',
      });
      expect(
        await agentInbox.store.snapshot('canvas-inbox', 'thread-a'),
      ).toMatchObject({
        paused: !resume,
        messages: [{ id: 'authorization-steer', status: 'pending' }],
      });
      expect(stop).toHaveBeenCalledOnce();
      expect(promote).not.toHaveBeenCalled();
      const retried = await server.inject({ method: 'POST', url });
      expect(retried.statusCode, retried.body).toBe(200);
      expect(retried.json()).toEqual({ outcome: 'queued' });
    },
  );

  it('refuses unauthorized Steer without changing the Inbox and releases its guard', async () => {
    await server.inject({
      method: 'POST',
      url: '/api/agent',
      payload: {
        threadId: 'thread-a',
        requestId: 'private-steer',
        canvasId: 'canvas-inbox',
        content: 'Private input',
        noWait: true,
      },
    });
    await agentInbox.store.pause('canvas-inbox', 'thread-a', true);
    const before = await agentInbox.store.snapshot('canvas-inbox', 'thread-a');
    const stop = vi
      .spyOn(agentThreadService, 'stopAndWait')
      .mockResolvedValue({ stopped: true, acceptance: null });
    const status = () =>
      agentThreadService.messageStatus(
        'canvas-inbox',
        'thread-a',
        'private-steer',
      );
    vi.spyOn(agentInbox, 'authorizeTarget').mockImplementationOnce(async () => {
      expect(await status()).toMatchObject({
        status: 'queued',
        steerPending: true,
      });
      expect(agentInbox.isSteering('canvas-inbox', 'thread-a', 'other')).toBe(
        false,
      );
      throw Object.assign(new Error('Agent is unavailable to this user'), {
        statusCode: 403,
      });
    });
    const url =
      '/api/agent/inbox/thread-a/messages/private-steer/steer?canvasId=canvas-inbox';
    const refused = await server.inject({ method: 'POST', url });
    expect(refused.statusCode, refused.body).toBe(403);
    expect(await status()).not.toHaveProperty('steerPending');
    expect(await agentInbox.store.snapshot('canvas-inbox', 'thread-a')).toEqual(
      before,
    );
    expect(stop).not.toHaveBeenCalled();
    const allowed = await server.inject({ method: 'POST', url });
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(allowed.json()).toEqual({ outcome: 'queued' });
  });

  it('cancels an asynchronous Steer before explicit HTTP Stop returns without undoing its pause', async () => {
    const admitted = await server.inject({
      method: 'POST',
      url: '/api/agent',
      payload: {
        threadId: 'thread-a',
        requestId: 'stale-steer',
        canvasId: 'canvas-inbox',
        content: 'Change course',
        noWait: true,
        agentBinding: { kind: 'internal' },
      },
    });
    expect(admitted.statusCode, admitted.body).toBe(202);
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(agentThreadService.resolveExternalTarget).mockImplementationOnce(
      async () => {
        enter();
        await gate;
        return null;
      },
    );
    const deciding = agentInbox.steer(
      'canvas-inbox',
      'thread-a',
      'stale-steer',
    );
    const rejected = expect(deciding).rejects.toThrow('interrupted by Stop');
    await entered;
    const stopped = await server.inject({
      method: 'POST',
      url: '/api/agent/stop/thread-a?canvasId=canvas-inbox',
      payload: {},
    });
    expect(stopped.statusCode, stopped.body).toBe(200);
    release();
    await rejected;
    expect(
      await agentInbox.store.snapshot('canvas-inbox', 'thread-a'),
    ).toMatchObject({
      paused: true,
      messages: [{ id: 'stale-steer', status: 'pending' }],
    });
  });

  it.each(['?canvasId=canvas-inbox', ''])(
    'durably cancels request-scoped Stop with query %s before acceptance',
    async (query) => {
      vi.spyOn(agentThreadService, 'stopAndWait').mockResolvedValue({
        stopped: false,
        acceptance: null,
        request: { id: 'chat-request', accepted: false },
      });
      const response = await server.inject({
        method: 'POST',
        url: '/api/agent',
        payload: {
          threadId: 'thread-a',
          requestId: 'chat-request',
          canvasId: 'canvas-inbox',
          content: 'Keep my context',
          noWait: true,
          agentBinding: { kind: 'internal' },
        },
      });
      expect(response.statusCode, response.body).toBe(202);
      expect(response.json()).toEqual({
        threadId: 'thread-a',
        messageId: 'chat-request',
        requestId: 'chat-request',
        received: true,
        status: 'queued',
      });
      expect(
        (
          await server.inject({
            method: 'POST',
            url: `/api/agent/stop/thread-a${query}`,
            payload: { requestId: 'chat-request' },
          })
        ).statusCode,
      ).toBe(200);
      expect((await server.inject(base)).json().messages).toEqual([]);
      await mounted.reopen();
      expect(await agentInbox.store.recover()).toEqual([]);
    },
  );

  it('rejects an unqualified Stop when multiple Spaces hold waiting work for the thread', async () => {
    await getStructuredStore()
      .spaces()
      .create({ canvasId: 'canvas-other', title: 'Other' });
    for (const canvasId of ['canvas-inbox', 'canvas-other']) {
      await agentInbox.store.enqueue(
        canvasId,
        'ambiguous',
        {
          schemaVersion: 1,
          principalId: null,
          requestId: 'ambiguous',
          canvasId,
          threadId: 'thread-a',
          content: 'Waiting',
          mode: 'operate',
          envelope: {
            user: { text: 'Waiting', attachments: [] },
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
    }
    const stop = vi.spyOn(agentThreadService, 'stopAndWait');
    const response = await server.inject({
      method: 'POST',
      url: '/api/agent/stop/thread-a',
      payload: { requestId: 'ambiguous' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('SPACE_ACCESS_AMBIGUOUS');
    expect(stop).not.toHaveBeenCalled();
    for (const canvasId of ['canvas-inbox', 'canvas-other'])
      expect(
        (await agentInbox.store.snapshot(canvasId, 'thread-a')).messages,
      ).toHaveLength(1);
  });

  it.each([
    { accepted: true, paused: false },
    { accepted: true, paused: true },
    { accepted: false, paused: false },
  ])(
    'reconciles an older request without pausing successful work (accepted=$accepted, paused=$paused)',
    async ({ accepted, paused }) => {
      vi.spyOn(agentThreadService, 'stopAndWait').mockResolvedValue({
        stopped: false,
        acceptance: null,
        request: { id: 'older-request', accepted },
      });
      if (paused)
        await agentInbox.store.pause('canvas-inbox', 'thread-a', true);
      for (const id of accepted
        ? ['following']
        : ['older-request', 'following']) {
        const admitted = await server.inject({
          method: 'POST',
          url: '/api/agent',
          payload: {
            threadId: 'thread-a',
            canvasId: 'canvas-inbox',
            requestId: id,
            content: id,
            noWait: true,
            resumeInbox: false,
            agentBinding: { kind: 'internal' },
          },
        });
        expect(admitted.statusCode, admitted.body).toBe(202);
      }
      const response = await server.inject({
        method: 'POST',
        url: '/api/agent/stop/thread-a?canvasId=canvas-inbox',
        payload: { requestId: 'older-request', reason: 'reconcile' },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().request).toEqual({
        id: 'older-request',
        accepted,
      });
      const snapshot = await agentInbox.store.snapshot(
        'canvas-inbox',
        'thread-a',
      );
      expect(snapshot.paused).toBe(paused || !accepted);
      expect(snapshot.messages.map((message) => message.content)).toEqual([
        'following',
      ]);
      const explicit = await server.inject({
        method: 'POST',
        url: '/api/agent/stop/thread-a?canvasId=canvas-inbox',
        payload: {},
      });
      expect(explicit.statusCode, explicit.body).toBe(200);
      expect(
        (await agentInbox.store.snapshot('canvas-inbox', 'thread-a')).paused,
      ).toBe(true);
    },
  );

  it('does not re-pause a later Resume while rejecting an old request during reconciliation', async () => {
    await agentInbox.store.pause('canvas-inbox', 'thread-a', true);
    let enter = () => {};
    let release = () => {};
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(agentThreadService, 'stopAndWait').mockImplementationOnce(
      async () => {
        enter();
        await gate;
        return {
          stopped: false,
          acceptance: null,
          request: { id: 'older-request', accepted: false },
        };
      },
    );
    const reconciling = server
      .inject({
        method: 'POST',
        url: '/api/agent/stop/thread-a?canvasId=canvas-inbox',
        payload: { requestId: 'older-request', reason: 'reconcile' },
      })
      .then((response) => response);
    await entered;
    await agentInbox.store.pause('canvas-inbox', 'thread-a', false);
    release();
    const response = await reconciling;
    expect(response.statusCode, response.body).toBe(200);
    expect(
      (await agentInbox.store.snapshot('canvas-inbox', 'thread-a')).paused,
    ).toBe(false);
  });

  it('rejects an unqualified Stop before mutating a Space Inbox when unnamed preparation shares its thread', async () => {
    const admitted = await server.inject({
      method: 'POST',
      url: '/api/agent',
      payload: {
        threadId: 'thread-a',
        canvasId: 'canvas-inbox',
        content: 'Keep waiting',
        noWait: true,
        agentBinding: { kind: 'internal' },
      },
    });
    expect(admitted.statusCode, admitted.body).toBe(202);
    const preparation = agentThreadService.beginPreparation('thread-a');
    const stop = vi.spyOn(agentThreadService, 'stopAndWait');
    const pause = vi.spyOn(agentInbox, 'pauseForStop');
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/api/agent/stop/thread-a',
        payload: {},
      });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().code).toBe('SPACE_ACCESS_AMBIGUOUS');
      expect(stop).not.toHaveBeenCalled();
      expect(pause).not.toHaveBeenCalled();
      expect(preparation.signal.aborted).toBe(false);
      expect(
        await agentInbox.store.snapshot('canvas-inbox', 'thread-a'),
      ).toMatchObject({
        paused: false,
        messages: [{ content: 'Keep waiting' }],
      });
      const qualified = await server.inject({
        method: 'POST',
        url: '/api/agent/stop/thread-a?canvasId=canvas-inbox',
        payload: {},
      });
      expect(qualified.statusCode, qualified.body).toBe(200);
      expect(preparation.signal.aborted).toBe(false);
      expect(
        (await agentInbox.store.snapshot('canvas-inbox', 'thread-a')).paused,
      ).toBe(true);
    } finally {
      preparation.finish();
    }
  });

  it('still stops a unique unnamed preparation without creating or pausing a Space Inbox', async () => {
    const preparation = agentThreadService.beginPreparation('thread-a');
    const pause = vi.spyOn(agentInbox, 'pauseForStop');
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/api/agent/stop/thread-a',
        payload: {},
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().stopped).toBe(true);
      expect(preparation.signal.aborted).toBe(true);
      expect(pause).not.toHaveBeenCalled();
    } finally {
      preparation.finish();
    }
  });

  it('omits large captured requests on unchanged polls and returns changes after pause/removal', async () => {
    const response = await server.inject({
      method: 'POST',
      url: '/api/agent',
      payload: {
        threadId: 'thread-a',
        requestId: 'large-request',
        canvasId: 'canvas-inbox',
        content: 'Rich context',
        noWait: true,
        agentBinding: { kind: 'internal' },
        attachments: [
          { type: 'text', source: 'upload', content: 'x'.repeat(256 * 1024) },
        ],
      },
    });
    expect(response.statusCode, response.body).toBe(202);
    const snapshot = await server.inject(base);
    expect(snapshot.body.length).toBeGreaterThan(256 * 1024);
    const revision: number = snapshot.json().revision;
    const unchanged = await server.inject(`${base}&revision=${revision}`);
    expect(unchanged.statusCode).toBe(200);
    expect(unchanged.body).toBe('null');
    expect((await server.inject(`${base}&revision=-1`)).statusCode).toBe(400);
    await server.inject({
      method: 'POST',
      url: base,
      payload: { operation: 'pause' },
    });
    const paused = await server.inject(`${base}&revision=${revision}`);
    expect(paused.json().paused).toBe(true);
    await server.inject({
      method: 'DELETE',
      url: '/api/agent/inbox/thread-a/messages/large-request?canvasId=canvas-inbox',
    });
    expect(
      (await server.inject(`${base}&revision=${paused.json().revision}`)).json()
        .messages,
    ).toEqual([]);
  });
  it('returns a durable RFS queue receipt while the target remains busy', async () => {
    const response = await server.inject({
      method: 'POST',
      url: '/api/rfs/canvas-inbox/agent/thread-a/prompt',
      headers: {
        'content-type': 'text/plain',
        'x-huabu-no-wait': 'true',
      },
      payload: 'Follow up while busy',
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      status: 'queued',
      messageId: expect.any(String),
    });
    const queued = await server.inject(base);
    expect(queued.json().messages).toEqual([
      expect.objectContaining({
        content: 'Follow up while busy',
        source: 'rfs',
      }),
    ]);
  });

  it('rejects conflicting Space inputs and unsupported control operations', async () => {
    expect(
      (
        await server.inject(
          '/api/rfs/canvas-inbox/agent/thread-a/inbox?canvasId=other',
        )
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: base,
          payload: { operation: 'drop-all' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: base,
          payload: { operation: 'pause' },
        })
      ).json().paused,
    ).toBe(true);
  });

  it('manages only this conversation’s scheduled messages and preserves queued work on cancellation', async () => {
    await server.inject({
      method: 'POST',
      url: '/api/rfs/canvas-inbox/agent/thread-a/prompt',
      headers: {
        'content-type': 'text/plain',
        'x-huabu-no-wait': 'true',
      },
      payload: 'Already queued',
    });
    const url = `${automationBase}?canvasId=canvas-inbox`;
    const invalid = await server.inject({
      method: 'POST',
      url,
      payload: {
        ...config,
        config: { ...config.config, targetThreadId: 'other' },
      },
    });
    expect(invalid.statusCode).toBe(400);
    const created = await server.inject({
      method: 'POST',
      url,
      payload: config,
    });
    expect(created.statusCode).toBe(201);
    const id: string = created.json().id;
    const item = `${automationBase}/${id}?canvasId=canvas-inbox`;
    const updated = await server.inject({
      method: 'PUT',
      url: item,
      payload: { ...config, name: '<script>alert(1)</script>' },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.headers['content-type']).toMatch(/^application\/json\b/);
    expect(updated.json().name).toBe('<script>alert(1)</script>');
    expect(
      (
        await server.inject({
          method: 'POST',
          url: item,
          payload: { operation: 'pause' },
        })
      ).json().enabled,
    ).toBe(false);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: item,
          payload: { operation: 'resume' },
        })
      ).json().enabled,
    ).toBe(true);
    expect(
      (
        await server.inject(
          `${automationBase.replace('thread-a', 'other')}/${id}?canvasId=canvas-inbox`,
        )
      ).statusCode,
    ).toBe(404);
    const before = (await server.inject(base)).json().messages;
    expect(before).toHaveLength(1);
    expect(
      (await server.inject({ method: 'DELETE', url: item })).statusCode,
    ).toBe(204);
    expect((await server.inject(base)).json().messages).toEqual(before);
    expect((await server.inject(item)).statusCode).toBe(404);
  });
});
