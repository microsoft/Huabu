// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  buildChatEnvelope: vi.fn(),
  prepareAgentSubmission: vi.fn(),
  beginPreparation: vi.fn(),
  resolveFixedTarget: vi.fn(),
  resolveTarget: vi.fn(),
  resolveBinding: vi.fn(),
  invoke: vi.fn(),
  stopAndWait: vi.fn(),
  resolveExternalTarget: vi.fn(),
  record: vi.fn(),
}));

vi.mock('./conversation/envelope.js', () => ({
  buildChatEnvelope: mocks.buildChatEnvelope,
  InkVisualPreparationError: class extends Error {
    readonly code = 'ink_visual_unavailable';
  },
}));

vi.mock('./agent-submission.js', () => ({
  prepareAgentSubmission: mocks.prepareAgentSubmission,
  InkModelCapabilityError: class extends Error {
    readonly code = 'ink_model_unsupported';
  },
}));

vi.mock('./agent-thread.service.js', () => {
  class AgentThreadBusyError extends Error {}
  class AgentRequestStoppedError extends Error {}

  return {
    AgentThreadBusyError,
    AgentRequestStoppedError,
    agentThreadService: {
      resolveFixedTarget: mocks.resolveFixedTarget,
      resolveTarget: mocks.resolveTarget,
      resolveBinding: mocks.resolveBinding,
      beginPreparation: mocks.beginPreparation,
      invoke: mocks.invoke,
      stopAndWait: mocks.stopAndWait,
      resolveExternalTarget: mocks.resolveExternalTarget,
    },
  };
});

vi.mock('./inbox.service.js', () => ({
  agentInbox: {
    submit: (options: unknown) => mocks.invoke(options),
    store: { pause: vi.fn(async () => {}) },
    cancelUnacceptedRequest: vi.fn(async () => {}),
    resolveStopCanvas: vi.fn(async () => undefined),
  },
}));

vi.mock('./acp/external-agent-realization.js', () => ({
  ExternalAgentRealizationError: class extends Error {
    readonly code = 'external_realization_failed';
  },
}));

vi.mock('./agenetes/drivers.js', () => ({
  INTERNAL_DRIVER_KIND: 'internal',
  EXTERNAL_DRIVER_KIND: 'external',
  agenetes: {
    logMetadata: () => ({ turnCount: 0 }),
    record: mocks.record,
  },
}));

vi.mock('./conversation/transcript/history.js', () => ({
  buildHistoryFromTurns: vi.fn(),
}));

vi.mock('./llm.js', () => ({
  getLLMModel: vi.fn(),
}));

vi.mock('../workspace/paths.js', () => ({
  canvasAcpNamespace: (canvasId: string) => `test/${canvasId}`,
}));

import { AgentThreadResolutionError } from './agent-thread-resolver.js';
import agentRoutes from './agent.route.js';
import { conversationTitleService } from './conversation-title.service.js';
import { InkAgentModeError } from './ink-response.js';
import { setRequestIdentity } from '../identity/request.js';
import { UNRESTRICTED_ACCESS } from '../identity/service.js';
import { registerSpaceAccess } from '../security/space-access.js';

import type { AgentStreamEvent, ChatEnvelope } from '@huabu/shared';

const ENVELOPE: ChatEnvelope = {
  user: { text: '', inputKind: 'ink-intent', attachments: [] },
  skills: { invokedIds: [], resolved: [] },
  focus: {
    selection: {
      refs: [],
      selectedIds: ['sketch-a'],
      imageAttachments: [],
      snapshotAttachments: [],
      strokeSubsets: [{ nodeId: 'sketch-a', strokeIds: ['stroke-a'] }],
    },
  },
};

async function* events(): AsyncGenerator<AgentStreamEvent, void> {
  yield { type: 'done', data: { message: 'Done' } };
}

async function* failsBeforeFirstEvent(): AsyncGenerator<
  AgentStreamEvent,
  void
> {
  yield* [];
  throw new Error('Agent failed before its first event');
}

afterEach(() => {
  vi.clearAllMocks();
  mocks.resolveTarget.mockResolvedValue(null);
  mocks.record.mockResolvedValue(null);
  mocks.resolveBinding.mockImplementation(
    ({ requestBinding }: { requestBinding?: unknown }) =>
      requestBinding ?? { kind: 'internal' },
  );
  mocks.prepareAgentSubmission.mockResolvedValue({
    type: 'huabu.chat',
    content: ENVELOPE,
    rendered: [{ type: 'text', text: 'Prepared' }],
  });
  mocks.beginPreparation.mockReturnValue({
    signal: new AbortController().signal,
    finish: vi.fn(),
  });
});

describe('POST /agent', () => {
  it('refuses unavailable external bindings for members and administrators before stopping', async () => {
    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      setRequestIdentity(request, {
        principal: { principalId: 'carol', kind: 'user' },
        member: true,
        owner: request.headers['x-owner'] === 'yes',
        access: {
          can: async (_level, resource) => resource.id === 'mine',
          claim: async () => {},
          workspaces: async () => 'all',
        },
      });
    });
    registerSpaceAccess(app);
    await app.register(agentRoutes, { prefix: '/api/agent' });
    mocks.resolveExternalTarget.mockResolvedValue({
      binding: { kind: 'external' },
    });
    mocks.stopAndWait.mockResolvedValue({ status: 'stopped' });
    try {
      const request = {
        method: 'POST' as const,
        url: '/api/agent/stop/thread-a?canvasId=mine',
        payload: {},
      };
      expect((await app.inject(request)).statusCode).toBe(403);
      expect(mocks.stopAndWait).not.toHaveBeenCalled();
      expect(
        (await app.inject({ ...request, headers: { 'x-owner': 'yes' } }))
          .statusCode,
      ).toBe(403);
      expect(mocks.stopAndWait).not.toHaveBeenCalled();
      mocks.resolveExternalTarget.mockResolvedValue(null);
      mocks.record.mockResolvedValue({
        spec: { kind: 'external', spec: { agentletId: 'device-a' } },
      });
      expect((await app.inject(request)).statusCode).toBe(200);
      expect(mocks.stopAndWait).toHaveBeenCalledOnce();
      mocks.record.mockResolvedValue(null);
      expect((await app.inject(request)).statusCode).toBe(200);
      expect(mocks.stopAndWait).toHaveBeenCalledTimes(2);
      // A steer that falls back to interrupting names its reason.
      expect(
        (
          await app.inject({
            ...request,
            payload: { reason: 'steer' },
          })
        ).statusCode,
      ).toBe(200);
      expect(mocks.stopAndWait).toHaveBeenLastCalledWith(
        'thread-a',
        expect.anything(),
        undefined,
        'steer',
      );
      expect(
        (
          await app.inject({
            ...request,
            payload: { reason: 'other' },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/agent/stop/thread-a',
            payload: { canvasId: 'mine' },
          })
        ).statusCode,
      ).toBe(400);
      // An administrator's own Space in the body does not stop another
      // user's run of the same thread elsewhere.
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/agent/stop/thread-a',
            payload: { canvasId: 'mine' },
            headers: { 'x-owner': 'yes' },
          })
        ).statusCode,
      ).toBe(400);
      expect(mocks.stopAndWait).toHaveBeenCalledTimes(3);
    } finally {
      await app.close();
    }
  });
  it('stops a turn whose Question node no longer resolves', async () => {
    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      setRequestIdentity(request, {
        principal: { principalId: 'carol', kind: 'user' },
        member: true,
        owner: false,
        access: {
          can: async (_level, resource) => resource.id === 'mine',
          claim: async () => {},
          workspaces: async () => 'all',
        },
      });
    });
    registerSpaceAccess(app);
    await app.register(agentRoutes, { prefix: '/api/agent' });
    mocks.resolveExternalTarget.mockRejectedValue(
      new AgentThreadResolutionError('duplicate_thread', 'Duplicated'),
    );
    mocks.stopAndWait.mockResolvedValue({ stopped: true, acceptance: null });
    try {
      const stop = await app.inject({
        method: 'POST',
        url: '/api/agent/stop/thread-a?canvasId=mine',
        payload: {},
      });
      expect(stop.statusCode).toBe(200);
      expect(mocks.stopAndWait).toHaveBeenCalledWith(
        'thread-a',
        'mine',
        undefined,
        undefined,
      );
      // Starting a run is what the unresolved Question refuses.
      mocks.resolveFixedTarget.mockRejectedValue(
        new AgentThreadResolutionError('duplicate_thread', 'Duplicated'),
      );
      const start = await app.inject({
        method: 'POST',
        url: '/api/agent',
        payload: { canvasId: 'mine', threadId: 'thread-a', content: 'Go' },
      });
      expect(start.statusCode).toBe(409);
      expect(start.json()).toMatchObject({ code: 'duplicate_thread' });
    } finally {
      await app.close();
    }
  });
  it("leaves the local owner's conversation controls to their routes", async () => {
    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      setRequestIdentity(request, {
        principal: { principalId: 'local', kind: 'user' },
        member: true,
        owner: true,
        access: UNRESTRICTED_ACCESS,
      });
    });
    registerSpaceAccess(app);
    await app.register(agentRoutes, { prefix: '/api/agent' });
    const setUserTitle = vi
      .spyOn(conversationTitleService, 'setUserTitle')
      .mockResolvedValue({ title: 'Renamed', source: 'user' } as never);
    mocks.stopAndWait.mockResolvedValue({ stopped: true, acceptance: null });
    try {
      // Two Question nodes share the conversation: renaming it starts
      // nothing, so it is not refused.
      mocks.resolveExternalTarget.mockRejectedValue(
        new AgentThreadResolutionError('duplicate_thread', 'Duplicated'),
      );
      const renamed = await app.inject({
        method: 'PUT',
        url: '/api/agent/threads/thread-a/title?canvasId=space-a',
        payload: { title: 'Renamed' },
      });
      expect(renamed.statusCode).toBe(200);
      expect(setUserTitle).toHaveBeenCalledWith(
        'space-a',
        'thread-a',
        'Renamed',
      );

      // A Question bound to a Profile that was since removed: the local
      // owner may still stop it; realization reports the missing Profile.
      mocks.resolveExternalTarget.mockResolvedValue({
        binding: { kind: 'external', profileId: 'removed-profile' },
      });
      const stop = await app.inject({
        method: 'POST',
        url: '/api/agent/stop/thread-a?canvasId=space-a',
        payload: {},
      });
      expect(stop.statusCode).toBe(200);
      expect(mocks.stopAndWait).toHaveBeenCalledWith(
        'thread-a',
        'space-a',
        undefined,
        undefined,
      );
      expect(mocks.resolveExternalTarget).not.toHaveBeenCalled();
    } finally {
      setUserTitle.mockRestore();
      await app.close();
    }
  });
  it('carries the request identity through preparation, dispatch and the durable envelope', async () => {
    mocks.beginPreparation.mockReturnValue({
      signal: new AbortController().signal,
      finish: vi.fn(),
    });
    mocks.resolveFixedTarget.mockResolvedValue(null);
    mocks.resolveTarget.mockResolvedValue(null);
    mocks.resolveBinding.mockResolvedValue({ kind: 'internal' });
    mocks.buildChatEnvelope.mockResolvedValue(ENVELOPE);
    mocks.invoke.mockImplementationOnce(async (options) => {
      expect(await options.envelope()).toEqual({
        ...ENVELOPE,
        requestId: 'request-a',
      });
      return {
        binding: { kind: 'internal' },
        fixedTarget: null,
        signal: new AbortController().signal,
        acceptance: Promise.resolve({
          threadId: 'thread-a',
          turnStartSeq: 1,
          requestId: 'request-a',
        }),
        events: events(),
        dispose: vi.fn().mockResolvedValue(undefined),
      };
    });
    const app = Fastify();
    await app.register(agentRoutes, { prefix: '/agent' });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/agent',
        payload: {
          content: 'Hello',
          threadId: 'thread-a',
          canvasId: 'canvas-a',
          requestId: 'request-a',
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(mocks.beginPreparation).toHaveBeenCalledWith(
        'thread-a',
        'canvas-a',
        'request-a',
      );
      expect(mocks.invoke).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: 'request-a' }),
      );
      expect(response.body).toContain('"requestId":"request-a"');
    } finally {
      await app.close();
    }
  });

  it('validates and forwards request-scoped Stop reconciliation', async () => {
    mocks.stopAndWait.mockResolvedValue({
      stopped: false,
      acceptance: null,
      request: { id: 'request-a', accepted: true },
    });
    const app = Fastify();
    await app.register(agentRoutes, { prefix: '/agent' });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/agent/stop/thread-a?canvasId=canvas-a',
        payload: { requestId: 'request-a' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().request).toEqual({
        id: 'request-a',
        accepted: true,
      });
      expect(mocks.stopAndWait).toHaveBeenCalledWith(
        'thread-a',
        'canvas-a',
        'request-a',
        undefined,
      );
      const invalid = await app.inject({
        method: 'POST',
        url: '/agent/stop/thread-a?canvasId=canvas-a',
        payload: { requestId: '' },
      });
      expect(invalid.statusCode).toBe(400);
      expect(mocks.stopAndWait).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it('passes external Chat directory intent to the prompt realization path', async () => {
    const binding = {
      kind: 'external' as const,
      profileId: 'profile-1',
      alias: 'Agent',
    };
    mocks.beginPreparation.mockReturnValue({
      signal: new AbortController().signal,
      finish: vi.fn(),
    });
    mocks.resolveFixedTarget.mockResolvedValue(null);
    mocks.resolveTarget.mockResolvedValue(null);
    mocks.resolveBinding.mockResolvedValueOnce(binding);
    mocks.invoke.mockResolvedValueOnce({
      binding,
      fixedTarget: null,
      signal: new AbortController().signal,
      acceptance: Promise.resolve({ threadId: 'thread-a', turnStartSeq: 1 }),
      events: events(),
      dispose: vi.fn().mockResolvedValue(undefined),
    });
    const app = Fastify();
    await app.register(agentRoutes, { prefix: '/agent' });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/agent',
        payload: {
          content: 'Hello',
          threadId: 'thread-a',
          canvasId: 'canvas-a',
          agentBinding: binding,
          cwd: '/chat/project',
        },
      });
      expect(response.statusCode).toBe(200);
      expect(mocks.invoke).toHaveBeenCalledWith(
        expect.objectContaining({
          requestedCwd: '/chat/project',
        }),
      );
    } finally {
      await app.close();
    }
  });
  it.each(['ink-intent', 'selection-intent'] as const)(
    'admits %s in Operate mode and streams acceptance',
    async (inputKind) => {
      mocks.beginPreparation.mockReturnValue({
        signal: new AbortController().signal,
        finish: vi.fn(),
      });
      mocks.resolveFixedTarget.mockResolvedValue(null);
      mocks.resolveTarget.mockResolvedValue(null);
      mocks.buildChatEnvelope.mockResolvedValue({
        ...ENVELOPE,
        user: { ...ENVELOPE.user, inputKind },
      });
      mocks.invoke.mockImplementationOnce(async (options) => {
        await options.envelope();
        return {
          binding: { kind: 'internal' },
          fixedTarget: null,
          signal: new AbortController().signal,
          acceptance: Promise.resolve({
            threadId: 'thread-a',
            turnStartSeq: 1,
          }),
          events: events(),
          dispose: vi.fn().mockResolvedValue(undefined),
        };
      });
      const app = Fastify();
      await app.register(agentRoutes, { prefix: '/agent' });
      try {
        const response = await app.inject({
          method: 'POST',
          url: '/agent',
          payload: {
            inputKind,
            content: '',
            threadId: 'thread-a',
            canvasId: 'canvas-a',
            mode: 'operate',
            canvasContext: {
              selectedNodes:
                inputKind === 'selection-intent'
                  ? [
                      {
                        id: 'text-a',
                        type: 'text',
                        content: 'Use the whole Text',
                      },
                      { id: 'note-a', type: 'note' },
                    ]
                  : [
                      {
                        id: 'sketch-a',
                        type: 'sketch',
                        strokeIds: ['stroke-a'],
                      },
                    ],
            },
          },
        });
        expect(response.statusCode, response.body).toBe(200);
        expect(mocks.invoke).toHaveBeenCalledWith(
          expect.objectContaining({ mode: 'operate' }),
        );
        expect(mocks.buildChatEnvelope).toHaveBeenCalledWith(
          expect.objectContaining({ inputKind, content: '' }),
        );
        expect(response.headers['content-type']).toContain('text/event-stream');
        expect(response.body).toContain('event: accepted');
        expect(response.body).toContain('event: done');
      } finally {
        await app.close();
      }
    },
  );

  it('returns an explicit conflict when Ink admission rejects built-in Chat', async () => {
    mocks.beginPreparation.mockReturnValue({
      signal: new AbortController().signal,
      finish: vi.fn(),
    });
    mocks.resolveFixedTarget.mockResolvedValue(null);
    mocks.resolveTarget.mockResolvedValue(null);
    mocks.invoke.mockRejectedValueOnce(new InkAgentModeError());
    const app = Fastify();
    await app.register(agentRoutes, { prefix: '/agent' });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/agent',
        payload: {
          content: '',
          inputKind: 'ink-intent',
          threadId: 'thread-a',
          canvasId: 'canvas-a',
          mode: 'ask',
          canvasContext: {
            selectedNodes: [
              { id: 'sketch-a', type: 'sketch', strokeIds: ['stroke-a'] },
            ],
          },
        },
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({
        code: 'ink_agent_read_only',
        message: expect.stringContaining('Choose Agent instead of Chat'),
      });
      expect(response.body).not.toContain('event: accepted');
    } finally {
      await app.close();
    }
  });

  it('returns durable acceptance from the shared stop path', async () => {
    mocks.stopAndWait.mockResolvedValue({
      stopped: true,
      acceptance: { threadId: 'thread-a', turnStartSeq: 2 },
    });
    const app = Fastify();
    await app.register(agentRoutes, { prefix: '/agent' });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/agent/stop/thread-a',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        stopped: true,
        acceptance: { threadId: 'thread-a', turnStartSeq: 2 },
      });
    } finally {
      await app.close();
    }
  });

  it('passes Ink semantics into the envelope and emits durable acceptance first', async () => {
    mocks.resolveFixedTarget.mockResolvedValue(null);
    mocks.buildChatEnvelope.mockResolvedValue(ENVELOPE);
    mocks.invoke.mockImplementation(async (options) => {
      await options.envelope();
      return {
        binding: { kind: 'internal' },
        fixedTarget: null,
        signal: new AbortController().signal,
        acceptance: Promise.resolve({
          threadId: 'thread-a',
          turnStartSeq: 1,
        }),
        events: events(),
        dispose: vi.fn().mockResolvedValue(undefined),
      };
    });

    const app = Fastify();
    await app.register(agentRoutes, { prefix: '/agent' });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/agent',
        payload: {
          inputKind: 'ink-intent',
          content: '',
          threadId: 'thread-a',
          mode: 'operate',
          canvasId: 'canvas-a',
          canvasContext: {
            selectedNodes: [
              {
                id: 'sketch-a',
                type: 'sketch',
                strokeIds: ['stroke-a'],
              },
            ],
          },
          agentBinding: { kind: 'internal' },
        },
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(mocks.buildChatEnvelope).toHaveBeenCalledWith(
        expect.objectContaining({ inputKind: 'ink-intent', content: '' }),
      );
      expect(mocks.invoke).toHaveBeenCalledWith(
        expect.objectContaining({
          envelope: expect.any(Function),
        }),
      );
      const eventNames = [...response.body.matchAll(/^event: (.+)$/gm)].map(
        (match) => match[1],
      );
      expect(eventNames).toEqual(['meta', 'accepted', 'done', 'end']);
      expect(response.body).toContain(
        'data: {"threadId":"thread-a","turnStartSeq":1}',
      );
    } finally {
      await app.close();
    }
  });

  it('uses the thread owner as the authoritative Question anchor', async () => {
    mocks.resolveFixedTarget.mockResolvedValue(null);
    mocks.resolveTarget.mockResolvedValue({
      canvasId: 'canvas-a',
      nodeId: 'question-a',
      threadId: 'thread-a',
      agentMode: 'operate',
    });
    mocks.buildChatEnvelope.mockResolvedValue(ENVELOPE);
    mocks.invoke.mockImplementation(async (options) => {
      await options.envelope();
      return {
        binding: { kind: 'internal' },
        fixedTarget: null,
        signal: new AbortController().signal,
        acceptance: Promise.resolve(null),
        events: events(),
        dispose: vi.fn().mockResolvedValue(undefined),
      };
    });

    const app = Fastify();
    await app.register(agentRoutes, { prefix: '/agent' });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/agent',
        payload: {
          content: 'Continue',
          threadId: 'thread-a',
          mode: 'ask',
          canvasId: 'canvas-a',
          anchorNodeId: 'question-a',
        },
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(mocks.buildChatEnvelope).toHaveBeenCalledWith(
        expect.objectContaining({ anchorNodeId: 'question-a' }),
      );
      expect(mocks.invoke).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'operate',
          agentTarget: expect.objectContaining({ nodeId: 'question-a' }),
        }),
      );
    } finally {
      await app.close();
    }
  });

  it('rejects an anchor that does not own the thread', async () => {
    mocks.resolveFixedTarget.mockResolvedValue(null);
    mocks.resolveTarget.mockResolvedValue({
      canvasId: 'canvas-a',
      nodeId: 'question-a',
      threadId: 'thread-a',
      agentMode: 'ask',
    });

    const app = Fastify();
    await app.register(agentRoutes, { prefix: '/agent' });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/agent',
        payload: {
          content: 'Continue',
          threadId: 'thread-a',
          canvasId: 'canvas-a',
          anchorNodeId: 'question-b',
        },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        code: 'conversation_owner_mismatch',
      });
      expect(mocks.buildChatEnvelope).not.toHaveBeenCalled();
      expect(mocks.invoke).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('rejects an anchor when the thread has no Question owner', async () => {
    mocks.resolveFixedTarget.mockResolvedValue(null);
    mocks.resolveTarget.mockResolvedValue(null);

    const app = Fastify();
    await app.register(agentRoutes, { prefix: '/agent' });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/agent',
        payload: {
          content: 'Continue',
          threadId: 'thread-a',
          canvasId: 'canvas-a',
          anchorNodeId: 'question-a',
        },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        code: 'conversation_owner_mismatch',
      });
      expect(mocks.buildChatEnvelope).not.toHaveBeenCalled();
      expect(mocks.invoke).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('emits durable acceptance before an error raised ahead of the first event', async () => {
    mocks.resolveFixedTarget.mockResolvedValue(null);
    mocks.buildChatEnvelope.mockResolvedValue(ENVELOPE);
    mocks.invoke.mockResolvedValue({
      binding: { kind: 'internal' },
      fixedTarget: null,
      signal: new AbortController().signal,
      acceptance: Promise.resolve({
        threadId: 'thread-a',
        turnStartSeq: 1,
      }),
      events: failsBeforeFirstEvent(),
      dispose: vi.fn().mockResolvedValue(undefined),
    });

    const app = Fastify();
    await app.register(agentRoutes, { prefix: '/agent' });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/agent',
        payload: {
          inputKind: 'ink-intent',
          content: '',
          threadId: 'thread-a',
          mode: 'operate',
          canvasId: 'canvas-a',
          canvasContext: {
            selectedNodes: [
              {
                id: 'sketch-a',
                type: 'sketch',
                strokeIds: ['stroke-a'],
              },
            ],
          },
          agentBinding: { kind: 'internal' },
        },
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(
        [...response.body.matchAll(/^event: (.+)$/gm)].map((match) => match[1]),
      ).toEqual(['meta', 'accepted', 'error']);
    } finally {
      await app.close();
    }
  });

  it('rejects unavailable required Ink before starting a thread', async () => {
    const failure = Object.assign(new Error('Select the strokes again.'), {
      name: 'InkVisualPreparationError',
      code: 'ink_visual_unavailable',
    });
    const { InkVisualPreparationError } =
      await import('./conversation/envelope.js');
    Object.setPrototypeOf(failure, InkVisualPreparationError.prototype);
    mocks.resolveFixedTarget.mockResolvedValue(null);
    mocks.buildChatEnvelope.mockRejectedValue(failure);
    mocks.invoke.mockImplementation(async (options) => {
      await options.envelope();
      throw failure;
    });

    const app = Fastify();
    await app.register(agentRoutes, { prefix: '/agent' });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/agent',
        payload: {
          inputKind: 'ink-intent',
          content: '',
          threadId: 'thread-a',
          mode: 'operate',
          canvasId: 'canvas-a',
          canvasContext: {
            selectedNodes: [
              {
                id: 'sketch-a',
                type: 'sketch',
                strokeIds: ['stroke-a'],
              },
            ],
          },
        },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        message: 'Select the strokes again.',
        code: 'ink_visual_unavailable',
      });
      expect(mocks.invoke).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it('rejects a non-vision built-in model before invocation and SSE', async () => {
    const failure = Object.assign(new Error('Vision is required.'), {
      name: 'InkModelCapabilityError',
      code: 'ink_model_unsupported',
    });
    const { InkModelCapabilityError } = await import('./agent-submission.js');
    Object.setPrototypeOf(failure, InkModelCapabilityError.prototype);
    mocks.resolveFixedTarget.mockResolvedValue(null);
    mocks.buildChatEnvelope.mockResolvedValue(ENVELOPE);
    mocks.invoke.mockRejectedValue(failure);

    const app = Fastify();
    await app.register(agentRoutes, { prefix: '/agent' });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/agent',
        payload: {
          inputKind: 'ink-intent',
          content: '',
          threadId: 'thread-a',
          canvasId: 'canvas-a',
          canvasContext: {
            selectedNodes: [
              {
                id: 'sketch-a',
                type: 'sketch',
                strokeIds: ['stroke-a'],
              },
            ],
          },
        },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        code: 'ink_model_unsupported',
      });
      expect(mocks.invoke).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });
});
