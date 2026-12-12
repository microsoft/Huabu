import { AgentletRequestError } from '@agenetes/agentlet-host';
import { afterEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({
  gateway: undefined as unknown,
}));

vi.mock('@agenetes/agentlet-host', async (importOriginal) => {
  const actual = await importOriginal<typeof AgentletHostModule>();
  return {
    ...actual,
    getAgentletGateway: () => host.gateway,
    resolveConnectedAgentletId: (target: string) => {
      const gateway = host.gateway as
        | {
            getAgentlet?: (
              agentletId: string,
            ) => { agentletId?: string; status?: string } | undefined;
          }
        | undefined;
      const exact = gateway?.getAgentlet?.(target);
      return exact?.status === 'connected'
        ? (exact.agentletId ?? target)
        : undefined;
    },
  };
});

import {
  _resetSpawnOrchestratorForTests,
  ensureAgentForThread,
  isRetryableSessionPreferenceBootstrapError,
  isSessionResumeUnavailableError,
} from './spawn-orchestrator.js';

import type { AcpBindingRecipe } from './binding-recipe.js';
import type * as AgentletHostModule from '@agenetes/agentlet-host';

afterEach(() => {
  _resetSpawnOrchestratorForTests();
  host.gateway = undefined;
});

describe('agentlet resume error classification', () => {
  it('accepts only the structured agentlet code', () => {
    expect(
      isSessionResumeUnavailableError(
        new AgentletRequestError({
          code: -32000,
          message: 'bootstrap failed',
          data: { code: 'session_resume_unavailable' },
        }),
      ),
    ).toBe(true);
    expect(
      isSessionResumeUnavailableError(
        new AgentletRequestError({
          code: -32000,
          message: 'bootstrap failed',
        }),
      ),
    ).toBe(false);
    expect(
      isSessionResumeUnavailableError(new Error('session_resume_unavailable')),
    ).toBe(false);
  });
});

describe('spawn sessionPreferences negotiation and fallback', () => {
  const structuredRecipe: AcpBindingRecipe = {
    alias: 'copilot',
    launch: {
      kind: 'acp-harness',
      harnessId: 'copilot',
      options: { autoApprove: true },
    },
    cwd: '/repo',
    autoRestart: true,
  };

  it('classifies only non-missing-binary bootstrap failures without structured error codes as retryable', () => {
    expect(
      isRetryableSessionPreferenceBootstrapError(
        new AgentletRequestError({
          code: -32000,
          message:
            'Session bootstrap failed: session/new failed: [-32603] session construction failed: Model not available',
        }),
      ),
    ).toBe(true);
    expect(
      isRetryableSessionPreferenceBootstrapError(
        new AgentletRequestError({
          code: -32000,
          message:
            "Session bootstrap failed: Agent exited during 'initialize' (code 127)",
        }),
      ),
    ).toBe(false);
    expect(
      isRetryableSessionPreferenceBootstrapError(
        new AgentletRequestError({
          code: -32000,
          message: 'Session bootstrap failed: resume missing',
          data: { code: 'session_resume_unavailable' },
        }),
      ),
    ).toBe(false);
  });

  it('degrades from model+thoughtLevel to model-only and then unoverridden spawn on bootstrap rejection', async () => {
    const sessions = new Map<string, { status: 'connected' }>();
    const spawnOnAgentlet = vi.fn(
      async (
        agentletId: string,
        params: {
          sessionSpec: {
            sessionPreferences?: { model?: string; thoughtLevel?: string };
          };
        },
      ) => {
        const prefs = params.sessionSpec.sessionPreferences;
        if (prefs?.thoughtLevel === 'xhigh') {
          throw new AgentletRequestError({
            code: -32000,
            message:
              'Session bootstrap failed: session/new failed: [-32603] session construction failed: Unsupported reasoning effort',
          });
        }
        const sessionId = 'session-ok';
        sessions.set(JSON.stringify([agentletId, sessionId]), {
          status: 'connected',
        });
        return {
          sessionId,
          pid: 4242,
          ...(prefs ? { appliedSessionPreferences: prefs } : {}),
        };
      },
    );

    host.gateway = {
      getAgentlet: (agentletId: string) =>
        agentletId === 'device-1'
          ? {
              agentletId,
              status: 'connected',
              agentletProfile: {
                capabilities: {
                  harnessLaunch: { version: 2 },
                  sessionPreferences: true,
                },
              },
            }
          : undefined,
      getSession: (agentletId: string, sessionId: string) =>
        sessions.get(JSON.stringify([agentletId, sessionId])),
      spawnOnAgentlet,
    };

    const result = await ensureAgentForThread(
      'device-1',
      'thread-1',
      structuredRecipe,
      undefined,
      undefined,
      600,
      'Deployment',
      { name: 'canvas-1' },
      { model: 'gemini-3.8-flash', thoughtLevel: 'xhigh' },
    );

    expect(spawnOnAgentlet).toHaveBeenCalledTimes(2);
    expect(spawnOnAgentlet.mock.calls[0]?.[1]).toMatchObject({
      sessionSpec: {
        sessionPreferences: {
          model: 'gemini-3.8-flash',
          thoughtLevel: 'xhigh',
        },
      },
    });
    expect(spawnOnAgentlet.mock.calls[1]?.[1]).toMatchObject({
      sessionSpec: {
        sessionPreferences: {
          model: 'gemini-3.8-flash',
        },
      },
    });
    expect(result).toEqual({
      agentletId: 'device-1',
      sessionId: 'session-ok',
      pid: 4242,
      appliedSessionPreferences: { model: 'gemini-3.8-flash' },
    });
  });

  it('forwards a launch policy as the reserved flag and the session metadata', async () => {
    const sessions = new Map<string, { status: 'connected' }>();
    const spawnOnAgentlet = vi.fn(async (agentletId: string) => {
      sessions.set(JSON.stringify([agentletId, 'session-reserved']), {
        status: 'connected',
      });
      return { sessionId: 'session-reserved', pid: 7 };
    });
    host.gateway = {
      getAgentlet: (agentletId: string) =>
        agentletId === 'device-1'
          ? {
              agentletId,
              status: 'connected',
              agentletProfile: {
                capabilities: { harnessLaunch: { version: 2 } },
              },
            }
          : undefined,
      getSession: (agentletId: string, sessionId: string) =>
        sessions.get(JSON.stringify([agentletId, sessionId])),
      spawnOnAgentlet,
    };

    await ensureAgentForThread(
      'device-1',
      'router-thread',
      structuredRecipe,
      undefined,
      undefined,
      0,
      'Deployment',
      { name: 'canvas-1' },
      undefined,
      {
        launchPolicy: {
          reserved: true,
          sessionNewMeta: { systemPrompt: 'route' },
        },
      },
    );

    const params = spawnOnAgentlet.mock.calls[0]?.[1] as unknown as {
      reserved?: boolean;
      sessionSpec: { idleTimeoutSecs: number; sessionNewMeta?: unknown };
    };
    expect(params.reserved).toBe(true);
    expect(params.sessionSpec).toMatchObject({
      idleTimeoutSecs: 0,
      sessionNewMeta: { systemPrompt: 'route' },
    });
  });
});
