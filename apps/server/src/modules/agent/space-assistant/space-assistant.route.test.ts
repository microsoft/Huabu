// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  class SpaceAssistantDisabledError extends Error {}
  class SpaceNotFoundError extends Error {}
  class DispatchConflictError extends Error {}
  return {
    SpaceAssistantDisabledError,
    SpaceNotFoundError,
    DispatchConflictError,
    service: {
      submit: vi.fn(),
      get: vi.fn(),
      subscribe: vi.fn(),
      kick: vi.fn(),
    },
    settings: { value: { enabled: false } as { enabled: boolean } },
    pool: { ensure: vi.fn(async () => undefined) },
    canChange: vi.fn(() => true),
  };
});

vi.mock('./dispatch-service.js', () => ({
  SpaceAssistantDisabledError: mocks.SpaceAssistantDisabledError,
  SpaceNotFoundError: mocks.SpaceNotFoundError,
  DispatchConflictError: mocks.DispatchConflictError,
  spaceDispatchService: mocks.service,
}));
vi.mock('./router-pool.js', () => ({ routerPool: mocks.pool }));
vi.mock('./settings.js', () => ({
  getSpaceAssistantSettings: async () => mocks.settings.value,
  setSpaceAssistantSettings: async (v: { enabled: boolean }) => {
    mocks.settings.value = v;
    return v;
  },
  resolveRouterProfileId: async () => 'claude',
}));
vi.mock('../../security/owner.js', () => ({
  canChangeOwnSettings: mocks.canChange,
}));

import spaceAssistantRoutes from './space-assistant.route.js';
import { WorkspaceActivationInProgressError } from '../../workspace.js';

import type { SpaceDispatchView } from '@huabu/shared';

const validBody = {
  workspaceId: 'w1',
  requestId: 'req-1',
  canvasId: 'space-1',
  turn: { content: 'hello' },
  placement: { x: 1, y: 2 },
  agentBinding: { kind: 'internal' },
};

const view = (phase: SpaceDispatchView['phase']): SpaceDispatchView => ({
  requestId: 'req-1',
  canvasId: 'space-1',
  phase,
});

async function app() {
  const instance = Fastify();
  await instance.register(spaceAssistantRoutes, {
    prefix: '/api/space-assistant',
  });
  return instance;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.value = { enabled: false };
  mocks.canChange.mockReturnValue(true);
});

describe('space assistant routes', () => {
  it('is off until it is turned on, and keeps a saved Profile when toggled', async () => {
    const server = await app();
    expect(
      (await server.inject('/api/space-assistant/settings')).json(),
    ).toEqual({ enabled: false });
    mocks.settings.value = { enabled: false, routerProfileId: 'p' } as never;
    const saved = await server.inject({
      method: 'PUT',
      url: '/api/space-assistant/settings',
      payload: { enabled: true },
    });
    expect(saved.json()).toEqual({ enabled: true, routerProfileId: 'p' });
  });

  it('refuses to change settings without authorization or with a bad body', async () => {
    const server = await app();
    mocks.canChange.mockReturnValue(false);
    expect(
      (
        await server.inject({
          method: 'PUT',
          url: '/api/space-assistant/settings',
          payload: { enabled: true },
        })
      ).statusCode,
    ).toBe(403);
    mocks.canChange.mockReturnValue(true);
    expect(
      (
        await server.inject({
          method: 'PUT',
          url: '/api/space-assistant/settings',
          payload: { enabled: 'yes' },
        })
      ).statusCode,
    ).toBe(400);
  });

  it('accepts a dispatch with 202', async () => {
    const server = await app();
    mocks.service.submit.mockResolvedValue(view('queued'));
    const response = await server.inject({
      method: 'POST',
      url: '/api/space-assistant/dispatches',
      payload: validBody,
    });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ phase: 'queued' });
    expect(mocks.service.submit).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'req-1', sourceNodeIds: [] }),
    );
  });

  it.each([
    ['a body that does not fit', { ...validBody, extra: 1 }],
    ['no request id', { ...validBody, requestId: '' }],
    ['no Workspace', { ...validBody, workspaceId: undefined }],
    ['a missing Agent', { ...validBody, agentBinding: undefined }],
    [
      'an empty message',
      { ...validBody, turn: { ...validBody.turn, content: '  ' } },
    ],
    [
      'a selection request with nothing selected',
      {
        ...validBody,
        turn: { content: '', inputKind: 'selection-intent' },
      },
    ],
    [
      'ink resources on a plain message',
      {
        ...validBody,
        turn: {
          ...validBody.turn,
          inkResources: [{ id: 'sigil', sources: [] }],
        },
      },
    ],
  ])('rejects %s', async (_name, payload) => {
    const server = await app();
    const response = await server.inject({
      method: 'POST',
      url: '/api/space-assistant/dispatches',
      payload,
    });
    expect(response.statusCode).toBe(400);
    expect(mocks.service.submit).not.toHaveBeenCalled();
  });

  it('says so when the feature is off or the Space is missing', async () => {
    const server = await app();
    mocks.service.submit.mockRejectedValueOnce(
      new mocks.SpaceAssistantDisabledError(),
    );
    const off = await server.inject({
      method: 'POST',
      url: '/api/space-assistant/dispatches',
      payload: validBody,
    });
    expect(off.statusCode).toBe(409);
    expect(off.json().code).toBe('space_assistant_disabled');
    mocks.service.submit.mockRejectedValueOnce(new mocks.SpaceNotFoundError());
    const missing = await server.inject({
      method: 'POST',
      url: '/api/space-assistant/dispatches',
      payload: validBody,
    });
    expect(missing.statusCode).toBe(404);
  });

  it('answers a dispatch only for the Space it was asked about', async () => {
    const server = await app();
    mocks.service.get.mockImplementation(
      async ({
        canvasId,
        workspaceId,
      }: Pick<typeof validBody, 'canvasId' | 'workspaceId'>) =>
        canvasId === 'space-1' && workspaceId === 'w1'
          ? view('done')
          : undefined,
    );
    const ok = await server.inject(
      '/api/space-assistant/dispatches/req-1?canvasId=space-1&workspaceId=w1',
    );
    expect(ok.statusCode).toBe(200);
    const other = await server.inject(
      '/api/space-assistant/dispatches/req-1?canvasId=space-2&workspaceId=w1',
    );
    expect(other.statusCode).toBe(404);
    for (const suffix of ['', '/events']) {
      const response = await server.inject(
        `/api/space-assistant/dispatches/req-1${suffix}?canvasId=space-1`,
      );
      expect(response.statusCode).toBe(400);
    }
    expect(
      (await server.inject('/api/space-assistant/dispatches/req-1')).statusCode,
    ).toBe(400);
  });

  it('refuses a request id that belongs to another dispatch', async () => {
    const server = await app();
    mocks.service.submit.mockRejectedValue(new mocks.DispatchConflictError());
    const response = await server.inject({
      method: 'POST',
      url: '/api/space-assistant/dispatches',
      payload: validBody,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('dispatch_conflict');
  });

  it('says so when the Workspace is being switched, so the page may send again', async () => {
    const server = await app();
    mocks.service.submit.mockRejectedValue(
      new WorkspaceActivationInProgressError(),
    );
    const response = await server.inject({
      method: 'POST',
      url: '/api/space-assistant/dispatches',
      payload: validBody,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('workspace_switching');
  });

  it('does not lose a dispatch that settles while the stream is being set up', async () => {
    const server = await app();
    mocks.service.subscribe.mockImplementation(
      (_id: string, listener: (v: SpaceDispatchView) => void) => {
        // It settles after the subscription, before the snapshot is read.
        listener(view('done'));
        return () => undefined;
      },
    );
    mocks.service.get.mockResolvedValue(view('thinking'));
    const response = await server.inject(
      '/api/space-assistant/dispatches/req-1/events?canvasId=space-1&workspaceId=w1',
    );
    const key = { workspaceId: 'w1', canvasId: 'space-1', requestId: 'req-1' };
    expect(mocks.service.subscribe).toHaveBeenCalledWith(
      key,
      expect.any(Function),
    );
    expect(mocks.service.get).toHaveBeenCalledWith(key);
    const phases = response.body
      .split('\n\n')
      .filter(Boolean)
      .map((chunk) => JSON.parse(chunk.split('data: ')[1] ?? '{}').phase);
    expect(phases.at(-1)).toBe('done');
  });

  it('stops listening when the dispatch cannot be looked up', async () => {
    const server = await app();
    const unsubscribe = vi.fn();
    mocks.service.subscribe.mockReturnValue(unsubscribe);
    mocks.service.get.mockRejectedValue(new Error('storage down'));
    const response = await server.inject(
      '/api/space-assistant/dispatches/req-1/events?canvasId=space-1&workspaceId=w1',
    );
    expect(response.statusCode).toBe(500);
    expect(unsubscribe).toHaveBeenCalled();
  });

  it.each(['waiting', 'delivering'] as const)(
    'ends the stream at admission while %s, not at receipt',
    async (phase) => {
      const server = await app();
      const unsubscribe = vi.fn();
      mocks.service.get.mockResolvedValue({ ...view(phase), admitted: true });
      mocks.service.subscribe.mockImplementation(
        (_key: unknown, listener: (v: SpaceDispatchView) => void) => {
          const timer = setTimeout(() => listener(view('done')), 50);
          return () => {
            clearTimeout(timer);
            unsubscribe();
          };
        },
      );
      const response = await server.inject(
        '/api/space-assistant/dispatches/req-1/events?canvasId=space-1&workspaceId=w1',
      );
      expect(response.body).toContain('"admitted":true');
      expect(response.body).not.toContain('"done"');
      expect(unsubscribe).toHaveBeenCalled();
    },
  );

  it('streams the current view and ends once the dispatch settles', async () => {
    const server = await app();
    mocks.service.get.mockResolvedValue(view('thinking'));
    mocks.service.subscribe.mockImplementation(
      (_id: string, listener: (v: SpaceDispatchView) => void) => {
        setTimeout(() => listener(view('done')), 5);
        return () => undefined;
      },
    );
    const response = await server.inject(
      '/api/space-assistant/dispatches/req-1/events?canvasId=space-1&workspaceId=w1',
    );
    expect(response.headers['content-type']).toBe('text/event-stream');
    const events = response.body
      .split('\n\n')
      .filter(Boolean)
      .map((chunk) => JSON.parse(chunk.split('data: ')[1] ?? '{}'));
    expect(events.map((e: SpaceDispatchView) => e.phase)).toEqual([
      'thinking',
      'done',
    ]);
  });

  it('warms a router only when the feature is on', async () => {
    const server = await app();
    const off = await server.inject({
      method: 'POST',
      url: '/api/space-assistant/preheat',
      payload: { canvasId: 'space-1' },
    });
    expect(off.json()).toEqual({ started: false });
    expect(mocks.pool.ensure).not.toHaveBeenCalled();
    expect(mocks.service.kick).not.toHaveBeenCalled();
    mocks.settings.value = { enabled: true };
    const on = await server.inject({
      method: 'POST',
      url: '/api/space-assistant/preheat',
      payload: { canvasId: 'space-1' },
    });
    expect(on.json()).toEqual({ started: true });
    expect(mocks.pool.ensure).toHaveBeenCalledWith('space-1', 'claude');
    // Opening a Space resumes what this Workspace's queue holds, router or not.
    expect(mocks.service.kick).toHaveBeenCalled();
  });
});
