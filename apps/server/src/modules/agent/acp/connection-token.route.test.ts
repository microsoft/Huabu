// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import connectionTokenRoutes from './connection-token.route.js';

const mocks = vi.hoisted(() => ({
  InvalidOriginError: class InvalidOriginError extends Error {},
  InvalidEnvFileError: class InvalidEnvFileError extends Error {},
  buildCommand: vi.fn(),
  isOwner: vi.fn(),
  getToken: vi.fn(),
  settingsOwner: vi.fn(),
  reset: vi.fn(),
  issueCode: vi.fn(),
}));
vi.mock('../../../connection-token.js', () => ({
  InvalidAgentletConnectionOriginError: mocks.InvalidOriginError,
  InvalidAgentletConnectionEnvFileError: mocks.InvalidEnvFileError,
  buildAgentletConnectionCommand: mocks.buildCommand,
  ensureConnectionTokenPersisted: async () => {},
  getConnectionToken: mocks.getToken,
}));
vi.mock('./runtime-config.js', () => ({
  getExternalAgentRuntimeConfig: () => ({ maxAgents: 7 }),
}));
vi.mock('../../identity/personal-settings.js', () => ({
  personalSettingsOwner: mocks.settingsOwner,
}));
vi.mock('../../identity/agent-credentials.js', async (original) => ({
  ...(await original<object>()),
  resetAgentCredentials: mocks.reset,
}));
vi.mock('../../security/owner.js', () => ({
  canChangeOwnSettings: mocks.isOwner,
}));
vi.mock('../../identity/request.js', () => ({
  requireRequestIdentity: () => ({ principal: { principalId: 'dana' } }),
}));

let app: FastifyInstance | undefined;
async function setup(withEnrollment = false) {
  app = Fastify({ logger: false });
  await app.register(connectionTokenRoutes, {
    prefix: '/api/acp',
    ...(withEnrollment
      ? {
          enrollments: {
            origin: 'https://public.huabu.example',
            issueCode: mocks.issueCode,
          } as never,
        }
      : {}),
  });
  return app;
}
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.resetAllMocks();
});
const payload = {
  origin: 'https://huabu.example',
  shell: 'posix',
  format: 'command',
};

describe('device credential reset', () => {
  it("revokes only the caller's own credentials, and only in Bubble mode", async () => {
    const server = await setup();
    const reset = () =>
      server.inject({
        method: 'POST',
        url: '/api/acp/connection-credentials/reset',
      });
    mocks.settingsOwner.mockReturnValue(null);
    expect((await reset()).statusCode).toBe(409);
    expect(mocks.reset).not.toHaveBeenCalled();
    mocks.settingsOwner.mockReturnValue('alice');
    expect((await reset()).statusCode).toBe(204);
    expect(mocks.reset).toHaveBeenCalledExactlyOnceWith('alice');
  });
});

describe('explicit owner-only connection copy', () => {
  it('returns no-store structured credentials only to an owner', async () => {
    const server = await setup();
    mocks.isOwner.mockReturnValue(false);
    let response = await server.inject({
      method: 'POST',
      url: '/api/acp/connection-credentials',
      payload: {},
    });
    expect(response.statusCode).toBe(403);
    expect(mocks.getToken).not.toHaveBeenCalled();
    mocks.isOwner.mockReturnValue(true);
    mocks.getToken.mockReturnValue('private-token');
    response = await server.inject({
      method: 'POST',
      url: '/api/acp/connection-credentials',
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ token: 'private-token', maxAgents: 7 });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers.pragma).toBe('no-cache');
  });
  it('rejects credential overrides in a desktop connection request', async () => {
    mocks.isOwner.mockReturnValue(true);
    const server = await setup();
    const response = await server.inject({
      method: 'POST',
      url: '/api/acp/connection-credentials',
      payload: { token: 'replacement', origin: 'https://other.test' },
    });
    expect(response.statusCode).toBe(400);
    expect(mocks.getToken).not.toHaveBeenCalled();
  });
  it('removes both token configuration endpoints', async () => {
    mocks.isOwner.mockReturnValue(true);
    const server = await setup();
    expect((await server.inject('/api/acp/connection-token')).statusCode).toBe(
      404,
    );
    expect(
      (
        await server.inject({
          method: 'PUT',
          url: '/api/acp/connection-token',
          payload: { token: 'replacement' },
        })
      ).statusCode,
    ).toBe(404);
  });
  it('rejects non-owner callers before generating credential-bearing content', async () => {
    mocks.isOwner.mockReturnValue(false);
    const server = await setup();
    const response = await server.inject({
      method: 'POST',
      url: '/api/acp/connection-command',
      payload,
    });
    expect(response.statusCode).toBe(403);
    expect(mocks.buildCommand).not.toHaveBeenCalled();
  });
  it.each(['command', 'env-file'])(
    'returns only explicit no-store %s copy content',
    async (format) => {
      mocks.isOwner.mockReturnValue(true);
      mocks.buildCommand.mockReturnValue({
        content: 'explicit secret-bearing copy text',
        source: 'managed',
        warnings: ['loopback'],
      });
      const server = await setup();
      const response = await server.inject({
        method: 'POST',
        url: '/api/acp/connection-command',
        payload: { ...payload, format },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers.pragma).toBe('no-cache');
      expect(response.json().source).toBe('managed');
      // Locally the command carries the machine token, and the builder
      // reports where that came from (environment, file or generated).
      expect(mocks.buildCommand).toHaveBeenCalledWith({ ...payload, format });
      expect(mocks.buildCommand.mock.calls.at(-1)).toHaveLength(1);
    },
  );
  it('gives a Bubble user a command with their own device credential', async () => {
    mocks.isOwner.mockReturnValue(true);
    mocks.settingsOwner.mockReturnValue('carol');
    mocks.getToken.mockReturnValue('instance-signing-key');
    vi.stubEnv(
      'HUABU_DATA_DIR',
      join(tmpdir(), `huabu-command-${process.pid}`),
    );
    mocks.buildCommand.mockReturnValue({
      content: 'explicit secret-bearing copy text',
      source: 'managed',
      warnings: [],
    });
    const server = await setup();
    const response = await server.inject({
      method: 'POST',
      url: '/api/acp/connection-command',
      payload,
    });
    expect(response.statusCode).toBe(200);
    const [, credential] = mocks.buildCommand.mock.calls.at(-1) ?? [];
    expect(credential).toMatchObject({ source: 'managed' });
    expect(credential.token).toMatch(/^huabu-agent\.v1\./);
    expect(credential.token).not.toContain('instance-signing-key');
    vi.unstubAllEnvs();
  });
  it.each([
    { origin: 'not-a-url', shell: 'posix', format: 'command' },
    { origin: 'https://huabu.example' },
    { ...payload, shell: 'cmd' },
    { ...payload, format: 'invalid' },
    { ...payload, agentletId: '' },
    { ...payload, token: 'caller-override' },
  ])('validates every body field before calling the builder', async (body) => {
    mocks.isOwner.mockReturnValue(true);
    const server = await setup();
    const response = await server.inject({
      method: 'POST',
      url: '/api/acp/connection-command',
      payload: body,
    });
    expect(response.statusCode).toBe(400);
    expect(mocks.buildCommand).not.toHaveBeenCalled();
  });
  it('rejects mismatched browser origin', async () => {
    mocks.isOwner.mockReturnValue(true);
    const server = await setup();
    const response = await server.inject({
      method: 'POST',
      url: '/api/acp/connection-command',
      headers: { origin: 'https://other.example' },
      payload,
    });
    expect(response.statusCode).toBe(400);
    expect(mocks.buildCommand).not.toHaveBeenCalled();
  });
  it('reports known input problems without disguising operational failures', async () => {
    mocks.isOwner.mockReturnValue(true);
    const server = await setup();
    for (const error of [
      new mocks.InvalidOriginError('invalid origin'),
      new mocks.InvalidEnvFileError('Use command format'),
      new Error('runtime unavailable'),
    ]) {
      mocks.buildCommand.mockImplementationOnce(() => {
        throw error;
      });
      const response = await server.inject({
        method: 'POST',
        url: '/api/acp/connection-command',
        payload,
      });
      expect(response.statusCode).toBe(error.constructor === Error ? 500 : 400);
    }
  });
});

describe('enrollment commands', () => {
  const enroll = { ...payload, credential: 'enrollment' };
  it('are refused where the Server does not enroll devices', async () => {
    mocks.isOwner.mockReturnValue(true);
    const server = await setup();
    const response = await server.inject({
      method: 'POST',
      url: '/api/acp/connection-command',
      payload: enroll,
    });
    expect(response.statusCode).toBe(409);
    expect(mocks.buildCommand).not.toHaveBeenCalled();
  });
  it("issue a one-time code for the caller's device under the public origin", async () => {
    mocks.isOwner.mockReturnValue(true);
    mocks.issueCode.mockResolvedValue({
      code: 'one-time-code',
      expiresAt: '2026-12-08T10:10:00.000Z',
      origin: 'https://public.huabu.example',
    });
    mocks.buildCommand.mockReturnValue({
      content: 'command text',
      source: 'managed',
      warnings: [],
      expiresAt: '2026-12-08T10:10:00.000Z',
    });
    const server = await setup(true);
    const response = await server.inject({
      method: 'POST',
      url: '/api/acp/connection-command',
      payload: { ...enroll, agentletId: 'device-7' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(mocks.issueCode).toHaveBeenCalledExactlyOnceWith('dana', 'device-7');
    expect(mocks.buildCommand).toHaveBeenCalledWith(
      { ...enroll, agentletId: 'device-7' },
      {
        kind: 'enrollment',
        origin: 'https://public.huabu.example',
        code: 'one-time-code',
        expiresAt: '2026-12-08T10:10:00.000Z',
      },
    );
  });
  it('never issue a code for a file meant to be kept', async () => {
    mocks.isOwner.mockReturnValue(true);
    const server = await setup(true);
    const response = await server.inject({
      method: 'POST',
      url: '/api/acp/connection-command',
      payload: { ...enroll, format: 'env-file' },
    });
    expect(response.statusCode).toBe(400);
    expect(mocks.issueCode).not.toHaveBeenCalled();
  });
  it.each([
    ['x'.repeat(256), 200],
    ['x'.repeat(257), 400],
  ])(
    'apply the redemption target rule before issuing a code (%#)',
    async (agentletId, status) => {
      mocks.isOwner.mockReturnValue(true);
      mocks.issueCode.mockResolvedValue({
        code: 'one-time-code',
        expiresAt: '2026-12-08T10:10:00.000Z',
      });
      mocks.buildCommand.mockReturnValue({
        content: 'command text',
        source: 'managed',
        warnings: [],
      });
      const server = await setup(true);
      const response = await server.inject({
        method: 'POST',
        url: '/api/acp/connection-command',
        payload: { ...enroll, agentletId },
      });
      expect(response.statusCode).toBe(status);
      expect(mocks.issueCode).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
      // A reusable token command keeps accepting any existing device ID.
      const legacy = await server.inject({
        method: 'POST',
        url: '/api/acp/connection-command',
        payload: { ...payload, agentletId },
      });
      expect(legacy.statusCode).toBe(200);
    },
  );
});
