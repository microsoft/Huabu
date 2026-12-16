// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentThreadResolver } from './agent-thread-resolver.js';
import { agentThreadService } from './agent-thread.service.js';
import agentRoutes from './agent.route.js';
import { inboxRoutes } from './inbox.route.js';
import { agentInbox } from './inbox.service.js';
import rfsRoutes from '../remote_fs/rfs.route.js';
import {
  getStructuredStore,
  getWorkspaceRepository,
} from '../storage/index.js';
import { mountTestWorkspace } from '../storage/testing.js';

import type { MountedTestStorage } from '../storage/testing.js';

let mounted: MountedTestStorage;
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
  it('admits Chat input and permanently cancels a request-scoped Stop before acceptance', async () => {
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
        queueOnly: true,
        agentBinding: { kind: 'internal' },
      },
    });
    expect(response.statusCode, response.body).toBe(202);
    expect(response.json()).toEqual({
      messageId: 'chat-request',
      status: 'queued',
    });
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/agent/stop/thread-a?canvasId=canvas-inbox',
          payload: { requestId: 'chat-request' },
        })
      ).statusCode,
    ).toBe(200);
    expect((await server.inject(base)).json().messages).toEqual([]);
    await mounted.reopen();
    expect(await agentInbox.store.recover('canvas-inbox')).toEqual([]);
  });
  it('returns a durable RFS queue receipt while the target remains busy', async () => {
    const response = await server.inject({
      method: 'POST',
      url: '/api/rfs/canvas-inbox/agent/thread-a/prompt',
      headers: {
        'content-type': 'text/plain',
        'x-huabu-agent-queue-only': 'true',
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
        'x-huabu-agent-queue-only': 'true',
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
