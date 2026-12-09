// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  live: undefined as unknown,
  record: undefined as unknown,
  profileCache: undefined as unknown,
  realize: vi.fn(),
  ensureSession: vi.fn(),
  control: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  rememberModel: vi.fn(),
  preferences: {} as { model?: string; thoughtLevel?: string },
  resolveSelections: vi.fn((): Record<string, string> => ({})),
}));

vi.mock('@agenetes/acp-driver', () => ({
  acpSessionRegistry: { get: () => mocks.live },
  resolveInitialPreferenceSelections: mocks.resolveSelections,
}));

vi.mock('@agenetes/agentlet-host', () => ({
  getAgentProfileRegistry: () => ({ getProfile: (id: string) => ({ id }) }),
  resolveConnectedAgentletId: (id: string) => id,
}));

vi.mock('./external-agent-realization.js', () => ({
  externalAgentRealization: {
    realize: mocks.realize,
    ensureSession: mocks.ensureSession,
  },
  realizationHttpError: (error: unknown) => ({
    status: 503,
    body: { message: String(error), code: 'internal' },
  }),
}));

vi.mock('./profile-schema-cache.js', () => ({
  getProfileSchemaCache: () => mocks.profileCache,
}));

vi.mock('./profile-session-preferences.js', () => ({
  getProfileSessionPreferences: async () => mocks.preferences,
  profileSessionPreferences: () => mocks.preferences,
  rememberProfileConfigPreference: vi.fn(),
  rememberProfileSessionPreference: mocks.rememberModel,
}));

vi.mock('../../workspace/paths.js', () => ({
  canvasAcpNamespace: (canvasId: string) => ({ name: canvasId }),
}));

vi.mock('../agent-thread.service.js', () => ({
  agentThreadService: { permissionAnswered: vi.fn(async () => {}) },
}));
vi.mock('../agenetes/index.js', () => ({
  agenetes: {
    record: () => mocks.record,
    get: (...args: unknown[]) => mocks.get(...args),
    create: mocks.create,
  },
}));

import { acquireAgentTurn } from '../turn-lease.js';
import acpThreadsRoutes from './threads.route.js';
import { registerTurnHostEvents } from './turn-host-events.js';

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  mocks.live = undefined;
  mocks.record = undefined;
  mocks.profileCache = undefined;
  mocks.realize.mockReset();
  mocks.ensureSession.mockReset();
  mocks.control.mockReset();
  mocks.get.mockReset();
  mocks.create.mockReset();
  mocks.rememberModel.mockReset();
  mocks.preferences = {};
  mocks.resolveSelections.mockReset().mockReturnValue({});
});

async function createApp(): Promise<FastifyInstance> {
  app = Fastify({ logger: false });
  await app.register(acpThreadsRoutes, { prefix: '/api/acp' });
  return app;
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, resolve: release };
}

describe('ACP session control admission', () => {
  const threadId = 'thread-1';
  const canvasId = 'canvas-1';
  const namespace = { name: canvasId };
  const binding = { kind: 'external', profileId: 'profile-1', alias: 'Agent' };
  const realized = {
    binding,
    spec: { spec: {} },
    handle: { control: mocks.control },
  };
  const session = { profileId: binding.profileId, configOptions: [] };
  const acquireMove = () =>
    acquireAgentTurn(threadId, namespace, { excludeControls: true });

  it.each([
    ['mode', { modeId: 'plan' }],
    ['model', { modelId: 'model-1' }],
    ['config-option', { configOptionId: 'effort', value: 'high' }],
  ])(
    'excludes a Space move throughout the %s control',
    async (operation, settings) => {
      const resolvingOwner = deferred();
      const allowOwnerResolution = deferred();
      const preparing = deferred();
      const allowPreparation = deferred();
      const controlling = deferred();
      const allowControl = deferred();
      const spaceMoveAdmitted = () => {
        const release = acquireMove();
        release?.();
        return release !== null;
      };
      mocks.realize.mockImplementation(async () => {
        resolvingOwner.resolve();
        await allowOwnerResolution.promise;
        return realized;
      });
      mocks.ensureSession.mockImplementation(async () => {
        preparing.resolve();
        await allowPreparation.promise;
        return session;
      });
      mocks.control.mockImplementation(async () => {
        controlling.resolve();
        await allowControl.promise;
        return { ok: true };
      });
      const server = await createApp();
      const pending = server.inject({
        method: 'POST',
        url: `/api/acp/threads/${threadId}/${operation}`,
        payload: { ...settings, binding, canvasId },
      });
      const response = pending.then((result) => result);

      let moveDuringRealization = false;
      let moveDuringPreparation = false;
      let moveDuringControl = false;
      let turnDuringControl = false;
      try {
        await resolvingOwner.promise;
        moveDuringRealization = spaceMoveAdmitted();
        allowOwnerResolution.resolve();
        await preparing.promise;
        moveDuringPreparation = spaceMoveAdmitted();
        allowPreparation.resolve();
        await controlling.promise;
        moveDuringControl = spaceMoveAdmitted();
        const releaseTurn = acquireAgentTurn(threadId, namespace);
        turnDuringControl = releaseTurn !== null;
        releaseTurn?.();
      } finally {
        allowOwnerResolution.resolve();
        allowPreparation.resolve();
        allowControl.resolve();
        await response;
      }

      expect((await response).statusCode).toBe(200);
      expect({
        moveDuringRealization,
        moveDuringPreparation,
        moveDuringControl,
      }).toEqual({
        moveDuringRealization: false,
        moveDuringPreparation: false,
        moveDuringControl: false,
      });
      expect(turnDuringControl).toBe(true);
      expect(spaceMoveAdmitted()).toBe(true);
    },
  );

  it('declines a control before realization while a Space move owns admission', async () => {
    mocks.realize.mockResolvedValue(realized);
    mocks.ensureSession.mockResolvedValue(session);
    mocks.control.mockResolvedValue({ ok: true });
    const server = await createApp();
    const release = acquireMove();
    expect(release).not.toBeNull();
    try {
      const response = await server.inject({
        method: 'POST',
        url: `/api/acp/threads/${threadId}/mode`,
        payload: { modeId: 'plan', binding, canvasId },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'agent_draft_busy' });
      expect(mocks.realize).not.toHaveBeenCalled();
    } finally {
      release?.();
    }
  });

  it.each([
    ['ensureSession', 503],
    ['control', 500],
  ] as const)(
    'releases Move admission after %s rejects',
    async (stage, status) => {
      mocks.realize.mockResolvedValue(realized);
      mocks.ensureSession.mockResolvedValue(session);
      mocks.control.mockResolvedValue({ ok: true });
      mocks[stage].mockRejectedValueOnce(new Error('Test control failure'));
      const server = await createApp();
      const response = await server.inject({
        method: 'POST',
        url: `/api/acp/threads/${threadId}/mode`,
        payload: { modeId: 'plan', binding, canvasId },
      });
      const release = acquireMove();
      release?.();

      expect(response.statusCode).toBe(status);
      expect(release).not.toBeNull();
    },
  );
});

describe('ACP cached capability route', () => {
  it.each([
    ['mode', { modeId: 'plan' }],
    ['model', { modelId: 'model-1' }],
    ['config-option', { configOptionId: 'effort', value: 'high' }],
  ])(
    'passes Chat directory intent through the %s realization entry point',
    async (operation, settings) => {
      mocks.realize.mockResolvedValue({
        binding: { kind: 'external', profileId: 'profile-1', alias: 'Agent' },
        spec: { spec: {} },
        handle: { control: mocks.control },
      });
      mocks.ensureSession.mockResolvedValue({
        availableModes: [],
        availableModels: [],
        configOptions: [],
        metaUpdatedAt: 0,
      });
      mocks.control.mockResolvedValue({ ok: true });
      const server = await createApp();
      const response = await server.inject({
        method: 'POST',
        url: `/api/acp/threads/thread-1/${operation}`,
        payload: {
          ...settings,
          binding: { kind: 'external', profileId: 'profile-1', alias: 'Agent' },
          canvasId: 'canvas-1',
          cwd: '/chat/project',
          initialPreferences: { model: 'opus', thoughtLevel: 'high' },
        },
      });
      expect(response.statusCode).toBe(200);
      expect(mocks.realize).toHaveBeenCalledWith(
        expect.objectContaining({
          requestedCwd: '/chat/project',
          requestedPreferences: { model: 'opus', thoughtLevel: 'high' },
        }),
      );
    },
  );

  it.each(['relative/path', ' /path', '', '/'.repeat(4097)])(
    'rejects invalid control cwd %j before realization',
    async (cwd) => {
      const server = await createApp();
      const response = await server.inject({
        method: 'POST',
        url: '/api/acp/threads/thread-1/mode',
        payload: {
          modeId: 'plan',
          binding: { kind: 'external', profileId: 'profile-1', alias: 'Agent' },
          cwd,
        },
      });
      expect(response.statusCode).toBe(400);
      expect(mocks.realize).not.toHaveBeenCalled();
    },
  );
  it('returns frozen execution identity even without live metadata or a Profile', async () => {
    mocks.record = {
      spec: {
        kind: 'external',
        spec: {
          binding: { alias: 'Removed Profile', profileId: 'profile-removed' },
          cwd: '/frozen/project',
          agentletId: 'machine',
        },
      },
      state: {},
    };
    const server = await createApp();
    const response = await server.inject({
      method: 'GET',
      url: '/api/acp/threads/thread-1/cached-meta?canvasId=canvas-1',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      source: 'thread',
      execution: {
        binding: {
          kind: 'external',
          profileId: 'profile-removed',
          alias: 'Removed Profile',
        },
        workingDirPath: '/frozen/project',
        agentletId: 'machine',
      },
    });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(response.json().execution).not.toHaveProperty(
      'workingDirectoryOverride',
    );
  });
  it.each([null, '/frozen/project'])(
    'preserves frozen directory origin %s without consulting the current Profile',
    async (workingDirectoryOverride) => {
      mocks.record = {
        spec: {
          kind: 'external',
          spec: {
            binding: { alias: 'Profile', profileId: 'profile-1' },
            cwd: '/frozen/project',
            workingDirectoryOverride,
          },
        },
        state: {},
      };
      const server = await createApp();
      const response = await server.inject({
        method: 'GET',
        url: '/api/acp/threads/thread-1/cached-meta?canvasId=canvas-1',
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().execution).toMatchObject({
        workingDirPath: '/frozen/project',
        workingDirectoryOverride,
      });
      expect(mocks.create).not.toHaveBeenCalled();
    },
  );
  it('projects commands and selector catalogues from the Profile cache', async () => {
    mocks.profileCache = {
      availableCommands: [{ name: 'review', description: 'Review changes' }],
      commandsUpdatedAt: 11,
      availableModes: [{ id: 'plan', name: 'Plan' }],
      currentModeId: 'plan',
      availableModels: [{ modelId: 'model-1', name: 'Model 1' }],
      currentModelId: 'model-1',
      configOptions: [
        {
          id: 'allow_all',
          name: 'Auto approve',
          type: 'boolean',
          currentValue: true,
        },
      ],
      metaUpdatedAt: 12,
    };
    const server = await createApp();

    const response = await server.inject({
      method: 'GET',
      url: '/api/acp/threads/thread-1/cached-meta?canvasId=canvas-1&profileId=profile-1',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      source: 'profile',
      availableCommands: [{ name: 'review' }],
      commandsUpdatedAt: 11,
      sessionMeta: {
        currentModeId: 'plan',
        currentModelId: 'model-1',
        selections: {},
        updatedAt: 12,
      },
    });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('shows a new conversation the preferences its session will start with', async () => {
    const configOptions = [
      {
        id: 'model',
        category: 'model',
        currentValue: 'sonnet',
        options: [{ value: 'sonnet' }, { value: 'opus' }],
      },
    ];
    mocks.profileCache = { configOptions, metaUpdatedAt: 12 };
    mocks.preferences = { model: 'opus' };
    mocks.resolveSelections.mockReturnValue({ model: 'opus' });
    const server = await createApp();

    const response = await server.inject({
      method: 'GET',
      url: '/api/acp/threads/thread-1/cached-meta?canvasId=canvas-1&profileId=profile-1',
    });

    expect(response.json()).toMatchObject({
      source: 'profile',
      sessionMeta: { selections: { model: 'opus' } },
    });
    expect(mocks.resolveSelections).toHaveBeenCalledWith(
      { model: 'opus' },
      { configOptions, availableModels: [] },
    );
  });

  it('ignores a Profile observation recorded before the launch was edited', async () => {
    mocks.profileCache = {
      availableModels: [{ modelId: 'model-1', name: 'Model 1' }],
      metaUpdatedAt: 12,
      executionRevision: 3,
    };
    const server = await createApp();

    const response = await server.inject({
      method: 'GET',
      url: '/api/acp/threads/thread-1/cached-meta?canvasId=canvas-1&profileId=profile-1',
    });

    expect(response.json()).toMatchObject({
      source: 'none',
      sessionMeta: { availableModels: [], updatedAt: 0 },
    });
  });

  it('returns a successful empty observation on a cold cache', async () => {
    const server = await createApp();

    const response = await server.inject({
      method: 'GET',
      url: '/api/acp/threads/thread-1/cached-meta?canvasId=canvas-1&profileId=profile-1',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      source: 'none',
      availableCommands: [],
      commandsUpdatedAt: 0,
      sessionMeta: { updatedAt: 0 },
    });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('returns Profile commands when the agent has not published session metadata', async () => {
    mocks.profileCache = {
      availableCommands: [{ name: 'review', description: 'Review changes' }],
      commandsUpdatedAt: 11,
      metaUpdatedAt: 0,
    };
    const server = await createApp();

    const response = await server.inject({
      method: 'GET',
      url: '/api/acp/threads/thread-1/cached-meta?canvasId=canvas-1&profileId=profile-1',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      source: 'profile',
      availableCommands: [{ name: 'review' }],
      commandsUpdatedAt: 11,
      sessionMeta: { updatedAt: 0 },
    });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('does not project a newer Profile cache into an already realized thread without metadata', async () => {
    mocks.record = {
      spec: { spec: { profileExecutionRevision: 0 } },
      state: {},
    };
    mocks.profileCache = {
      availableCommands: [{ name: 'new-profile-command' }],
      commandsUpdatedAt: 10,
    };
    const server = await createApp();
    const response = await server.inject(
      '/api/acp/threads/thread-1/cached-meta?canvasId=canvas-1&profileId=profile-1',
    );
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      source: 'thread',
      availableCommands: [],
    });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('realizes and ensures the canonical workload before a first control', async () => {
    const realized = {
      binding: {
        kind: 'external',
        alias: 'Fixed Agent',
        profileId: 'profile-fixed',
      },
      fixedTarget: null,
      spec: { spec: { initialPreamble: ['Bootstrap', 'Space', 'Node'] } },
      handle: { control: mocks.control },
    };
    mocks.realize.mockResolvedValue(realized);
    mocks.ensureSession.mockResolvedValue({
      profileId: 'profile-fixed',
      configOptions: [],
    });
    mocks.control.mockResolvedValue({ ok: true });
    const server = await createApp();

    const response = await server.inject({
      method: 'POST',
      url: '/api/acp/threads/thread-1/mode',
      payload: {
        modeId: 'plan',
        binding: {
          kind: 'external',
          alias: 'Fixed Agent',
          profileId: 'profile-fixed',
        },
        canvasId: 'canvas-1',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(mocks.realize).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread-1',
        canvasId: 'canvas-1',
        requestedBinding: {
          kind: 'external',
          alias: 'Fixed Agent',
          profileId: 'profile-fixed',
        },
      }),
    );
    expect(mocks.ensureSession).toHaveBeenCalledWith(
      realized,
      expect.any(Object),
    );
    expect(mocks.control).toHaveBeenCalledWith({
      type: 'set_mode',
      data: { modeId: 'plan' },
    });
  });

  it('removes the thread warm route without realizing a workload', async () => {
    const server = await createApp();

    const response = await server.inject({
      method: 'POST',
      url: '/api/acp/threads/thread-1/warm',
      payload: {},
    });

    expect(response.statusCode).toBe(404);
    expect(mocks.realize).not.toHaveBeenCalled();
  });

  it('passes the frozen execution revision when remembering a successful live model control', async () => {
    const binding = {
      kind: 'external',
      alias: 'Agent',
      profileId: 'profile-fixed',
    };
    mocks.realize.mockResolvedValue({
      binding,
      fixedTarget: null,
      spec: { spec: { profileExecutionRevision: 3 } },
      handle: { control: mocks.control },
    });
    mocks.ensureSession.mockResolvedValue({
      profileId: 'profile-fixed',
      configOptions: [],
    });
    mocks.control.mockResolvedValue({ ok: true });
    const server = await createApp();
    const response = await server.inject({
      method: 'POST',
      url: '/api/acp/threads/thread-1/model',
      payload: { modelId: 'new-model', canvasId: 'canvas-1', binding },
    });
    expect(response.statusCode).toBe(200);
    expect(mocks.rememberModel).toHaveBeenCalledWith(
      'profile-fixed',
      'model',
      'new-model',
      3,
    );
  });
});

describe('ACP steer route', () => {
  async function steer(payload: unknown = { text: 'Change course' }) {
    const server = await createApp();
    return server.inject({
      method: 'POST',
      url: '/api/acp/threads/thread-1/steer?canvasId=canvas-1',
      payload: payload as object,
    });
  }

  it('records the message in the running turn once the agent takes it in place', async () => {
    mocks.get.mockReturnValue({ control: mocks.control });
    mocks.control.mockResolvedValue({ ok: true });
    const events: unknown[] = [];
    const turn = registerTurnHostEvents(
      { name: 'canvas-1' },
      'thread-1',
      events as never,
    );
    const response = await steer();
    turn.stop();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ outcome: 'injected' });
    expect(mocks.control).toHaveBeenCalledWith({
      type: 'steer',
      data: { blocks: [{ type: 'text', text: 'Change course' }] },
    });
    expect(events).toEqual([
      { type: 'user_steer', data: { content: 'Change course' } },
    ]);
  });

  it.each([
    ['unsupported', 'unsupported'],
    ['not_running', 'not_running'],
    ['session_suspended', 'not_running'],
    ['not_found', 'not_running'],
  ])('reports %s without recording anything', async (code, outcome) => {
    mocks.get.mockReturnValue({ control: mocks.control });
    mocks.control.mockResolvedValue({ ok: false, code, error: 'no' });
    const events: unknown[] = [];
    const turn = registerTurnHostEvents(
      { name: 'canvas-1' },
      'thread-1',
      events as never,
    );
    const response = await steer();
    turn.stop();
    expect(response.json()).toEqual({ outcome });
    expect(events).toEqual([]);
  });

  it('does not call a failure without a code "no turn": the agent may have taken the message', async () => {
    mocks.get.mockReturnValue({ control: mocks.control });
    mocks.control.mockResolvedValue({ ok: false, error: 'connection lost' });
    const events: unknown[] = [];
    const turn = registerTurnHostEvents(
      { name: 'canvas-1' },
      'thread-1',
      events as never,
    );
    const response = await steer();
    turn.stop();
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ code: 'steer_unconfirmed' });
    expect(events).toEqual([]);
  });

  it('sends nothing when no turn is running to join', async () => {
    mocks.get.mockReturnValue({ control: mocks.control });
    const response = await steer();
    expect(response.json()).toEqual({ outcome: 'not_running' });
    expect(mocks.control).not.toHaveBeenCalled();
  });

  it('lets the turn wait for a steer being acknowledged, and records it before the turn closes', async () => {
    let acknowledge!: (ack: { ok: true }) => void;
    mocks.get.mockReturnValue({
      control: mocks.control.mockReturnValue(
        new Promise((resolve) => {
          acknowledge = resolve;
        }),
      ),
    });
    const events: unknown[] = [];
    const turn = registerTurnHostEvents(
      { name: 'canvas-1' },
      'thread-1',
      events as never,
    );
    const responding = steer();
    await vi.waitFor(() => expect(mocks.control).toHaveBeenCalled());
    // The turn is about to close while the agent has not answered yet.
    let settled = false;
    const closing = turn.settleSteers().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    acknowledge({ ok: true });
    const response = await responding;
    await closing;
    turn.stop();
    expect(response.json()).toEqual({ outcome: 'injected' });
    expect(events).toEqual([
      { type: 'user_steer', data: { content: 'Change course' } },
    ]);
  });

  it('refuses a steer once its turn is closing, and never records one in the next turn', async () => {
    mocks.get.mockReturnValue({ control: mocks.control });
    const first: unknown[] = [];
    const turn = registerTurnHostEvents(
      { name: 'canvas-1' },
      'thread-1',
      first as never,
    );
    await turn.settleSteers();
    const closed = await steer();
    expect(closed.json()).toEqual({ outcome: 'not_running' });
    expect(mocks.control).not.toHaveBeenCalled();
    turn.stop();
    const next: unknown[] = [];
    const replacement = registerTurnHostEvents(
      { name: 'canvas-1' },
      'thread-1',
      next as never,
    );
    mocks.control.mockResolvedValue({ ok: true });
    await steer();
    replacement.stop();
    expect(first).toEqual([]);
    expect(next).toHaveLength(1);
  });

  it('treats a thread without an external session as unable to steer', async () => {
    mocks.get.mockReturnValue(undefined);
    const response = await steer();
    expect(response.json()).toEqual({ outcome: 'unsupported' });
    expect(mocks.control).not.toHaveBeenCalled();
  });

  it.each([{}, { text: '   ' }, { text: 1 }])(
    'rejects the invalid body %j',
    async (payload) => {
      const response = await steer(payload);
      expect(response.statusCode).toBe(400);
      expect(mocks.control).not.toHaveBeenCalled();
    },
  );
});
