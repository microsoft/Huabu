// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetConnectionTokenForTests,
  buildAgentletConnectionCommand,
  ensureConnectionTokenPersisted,
  getConnectionToken,
  initializeConnectionToken,
} from './connection-token.js';
import {
  parseDaemonArgs,
  parseConnectionEnvFile,
  readConnectionConfig,
} from '../../../packages/client-runtime/src/daemon.js';

const mocks = vi.hoisted(() => ({
  persisted: 'managed-stored-token',
  getPersistedSecret: vi.fn(),
  setSecret: vi.fn(),
  setDaemonToken: vi.fn(),
  restart: vi.fn(),
  disconnect: vi.fn(),
}));
vi.mock('./security/secret-store.js', () => ({
  getPersistedSecret: mocks.getPersistedSecret,
  setSecret: mocks.setSecret,
}));
vi.mock('./modules/agent/acp/runtime-config.js', () => ({
  getExternalAgentRuntimeConfig: () => ({ idleTimeoutSecs: 600, maxAgents: 7 }),
}));
vi.mock('@agenetes/agentlet-host', () => ({
  getDaemonAuth: () => ({ setDaemonToken: mocks.setDaemonToken }),
  getDaemonSupervisor: () => ({ restart: mocks.restart }),
  getAgentletGateway: () => ({
    getAgentlets: () => [{ disconnect: mocks.disconnect }],
  }),
}));

beforeEach(() => {
  _resetConnectionTokenForTests();
  vi.clearAllMocks();
  mocks.getPersistedSecret.mockReturnValue(mocks.persisted);
  vi.stubEnv('HUABU_CONNECTION_TOKEN', '');
  vi.stubEnv('HUABU_PUBLIC_ORIGIN', '');
});
afterEach(() => vi.unstubAllEnvs());

const request = {
  origin: 'https://huabu.example.com',
  shell: 'posix' as const,
  format: 'command' as const,
};

describe('immutable connection token', () => {
  it('prefers environment overrides without persisting or deleting them', async () => {
    vi.stubEnv('HUABU_CONNECTION_TOKEN', 'environment-token');
    await initializeConnectionToken();
    expect(getConnectionToken()).toBe('environment-token');
    expect(mocks.setDaemonToken).toHaveBeenCalledWith('environment-token');
    expect(mocks.getPersistedSecret).not.toHaveBeenCalled();
    expect(mocks.setSecret).not.toHaveBeenCalled();
    expect(mocks.persisted).toBe('managed-stored-token');
  });
  it('keeps a generated token in memory and never switches during the process', async () => {
    mocks.getPersistedSecret.mockReturnValue(null);
    await initializeConnectionToken();
    const token = getConnectionToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(mocks.setDaemonToken).toHaveBeenCalledWith(token);
    // Nothing outside the process holds it yet, so nothing is stored.
    expect(mocks.setSecret).not.toHaveBeenCalled();
    vi.stubEnv('HUABU_CONNECTION_TOKEN', 'later-change');
    await initializeConnectionToken();
    await initializeConnectionToken();
    expect(getConnectionToken()).toBe(token);
    expect(mocks.setDaemonToken).toHaveBeenLastCalledWith(token);
    expect(mocks.restart).not.toHaveBeenCalled();
    expect(mocks.disconnect).not.toHaveBeenCalled();
    _resetConnectionTokenForTests();
    vi.stubEnv('HUABU_CONNECTION_TOKEN', '  ');
    mocks.getPersistedSecret.mockReturnValue(token);
    await initializeConnectionToken();
    expect(getConnectionToken()).toBe(token);
  });
  it('stores a generated token once, when it is first handed out', async () => {
    mocks.getPersistedSecret.mockReturnValue(null);
    await initializeConnectionToken();
    const token = getConnectionToken();
    await Promise.all([
      ensureConnectionTokenPersisted(),
      ensureConnectionTokenPersisted(),
    ]);
    await ensureConnectionTokenPersisted();
    expect(mocks.setSecret).toHaveBeenCalledTimes(1);
    expect(mocks.setSecret).toHaveBeenCalledWith(
      'integration:agentlet:managed-token',
      token,
    );
  });
  it('never stores a token that is already stored or set by the environment', async () => {
    await initializeConnectionToken();
    await ensureConnectionTokenPersisted();
    _resetConnectionTokenForTests();
    vi.stubEnv('HUABU_CONNECTION_TOKEN', 'environment-token');
    await initializeConnectionToken();
    await ensureConnectionTokenPersisted();
    expect(mocks.setSecret).not.toHaveBeenCalled();
  });
  it('does not give out a token whose write failed, and tries again next time', async () => {
    mocks.getPersistedSecret.mockReturnValue(null);
    mocks.setSecret.mockRejectedValueOnce(new Error('write failed'));
    await initializeConnectionToken();
    await expect(ensureConnectionTokenPersisted()).rejects.toThrow(
      'write failed',
    );
    await ensureConnectionTokenPersisted();
    expect(mocks.setSecret).toHaveBeenCalledTimes(2);
  });
  it('stores a generated token before putting it in a connection command', async () => {
    mocks.getPersistedSecret.mockReturnValue(null);
    await initializeConnectionToken();
    const response = await buildAgentletConnectionCommand(request);
    expect(mocks.setSecret).toHaveBeenCalledWith(
      'integration:agentlet:managed-token',
      getConnectionToken(),
    );
    expect(response.content).toContain(getConnectionToken());
  });
  it('keeps a captured env token when env changes, and normalizes surrounding whitespace consistently with the source daemon', async () => {
    vi.stubEnv('HUABU_CONNECTION_TOKEN', '  environment-token  ');
    expect(getConnectionToken()).toBe('environment-token');
    expect(
      readConnectionConfig({
        repoRoot: '/nonexistent-huabu-checkout',
        inherited: {
          HUABU_PUBLIC_ORIGIN: request.origin,
          HUABU_CONNECTION_TOKEN: '  environment-token  ',
        },
      }),
    ).toMatchObject({ token: getConnectionToken() });
    vi.stubEnv('HUABU_CONNECTION_TOKEN', 'changed');
    await initializeConnectionToken();
    expect(getConnectionToken()).toBe('environment-token');
  });
});

describe('source-daemon copy text', () => {
  it.skipIf(process.platform === 'win32').each([undefined, "-reconnect's lab"])(
    'preserves invocation-scoped credentials and the exact device option in a real POSIX shell (ID: %s)',
    async (agentletId) => {
      const token = 'quote\'"$HOME \\n `tick` # literal';
      vi.stubEnv('HUABU_CONNECTION_TOKEN', token);
      const result = await buildAgentletConnectionCommand({
        ...request,
        agentletId,
      });
      expect(result.source).toBe('environment');
      expect(result.warnings).toEqual([]);
      expect(result.content).toContain('pnpm start:daemon --max-agents 7');
      expect(result.content).not.toContain('--token');
      const folder = mkdtempSync(join(tmpdir(), 'huabu-command-'));
      try {
        writeFileSync(
          join(folder, 'pnpm'),
          `#!${process.execPath}
console.log(JSON.stringify({origin: process.env.HUABU_PUBLIC_ORIGIN, token: process.env.HUABU_CONNECTION_TOKEN, args: process.argv.slice(2)}));
`,
          { mode: 0o700 },
        );
        const script = join(folder, 'connection.sh');
        const parentScript = join(folder, 'parent-env.js');
        writeFileSync(
          parentScript,
          'console.log(JSON.stringify({origin: process.env.HUABU_PUBLIC_ORIGIN, token: process.env.HUABU_CONNECTION_TOKEN}));\n',
        );
        writeFileSync(
          script,
          `${result.content}\n"$HUABU_NODE_EXECUTABLE" "$HUABU_PARENT_SCRIPT"\n`,
        );
        const resultText = execFileSync('sh', [script], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${folder}:${process.env.PATH}`,
            HUABU_PUBLIC_ORIGIN: 'before-origin',
            HUABU_CONNECTION_TOKEN: 'before-token',
            HUABU_NODE_EXECUTABLE: process.execPath,
            HUABU_PARENT_SCRIPT: parentScript,
          },
        });
        const [child, parent] = resultText
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(child).toEqual({
          origin: request.origin,
          token,
          args: [
            'start:daemon',
            '--max-agents',
            '7',
            ...(agentletId ? [`--agentlet-id=${agentletId}`] : []),
          ],
        });
        expect(parseDaemonArgs(child.args.slice(1))['agentlet-id']).toBe(
          agentletId,
        );
        expect(parent).toEqual({
          origin: 'before-origin',
          token: 'before-token',
        });
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );
  it('quotes PowerShell literally and restores both previous process env values in finally', async () => {
    vi.stubEnv('HUABU_CONNECTION_TOKEN', "token'$HOME`quoted");
    const result = await buildAgentletConnectionCommand({
      ...request,
      shell: 'powershell',
      agentletId: "reconnect's lab’s PC",
    });
    expect(result.content).toContain(
      "$env:HUABU_CONNECTION_TOKEN = 'token''$HOME`quoted'",
    );
    expect(result.content).toContain(
      "pnpm start:daemon --max-agents 7 '--agentlet-id=reconnect''s lab’’s PC'",
    );
    expect(result.content).toContain('} finally {');
    expect(result.content).toContain(
      "SetEnvironmentVariable('HUABU_PUBLIC_ORIGIN', $huabuPreviousOrigin, 'Process')",
    );
    expect(result.content).toContain(
      "SetEnvironmentVariable('HUABU_CONNECTION_TOKEN', $huabuPreviousToken, 'Process')",
    );
    expect(result.content).not.toContain('--token');
  });
  it.each([
    'simple',
    "single'quote",
    'both\'"quotes # with \\n data',
    'with`backtick',
    'all\'"`quotes',
  ])(
    'round-trips private env files through the real daemon parser: %s',
    async (token) => {
      vi.stubEnv('HUABU_CONNECTION_TOKEN', token);
      const result = await buildAgentletConnectionCommand({
        ...request,
        format: 'env-file',
        agentletId: 'existing-device',
      });
      expect(parseConnectionEnvFile(result.content)).toEqual({
        HUABU_PUBLIC_ORIGIN: request.origin,
        HUABU_CONNECTION_TOKEN: token,
      });
      expect(result.content).not.toContain('--max-agents');
    },
  );
  it('rejects an unrepresentable env file explicitly without blocking the command format', async () => {
    vi.stubEnv('HUABU_CONNECTION_TOKEN', 'all\'"`quotes # with comment');
    await expect(
      buildAgentletConnectionCommand({ ...request, format: 'env-file' }),
    ).rejects.toThrow('use Copy connection command instead');
    expect((await buildAgentletConnectionCommand(request)).content).toContain(
      'pnpm start:daemon',
    );
  });
  it('reports HTTP/loopback warnings and a stable managed-token source', async () => {
    const result = await buildAgentletConnectionCommand({
      ...request,
      origin: 'http://localhost:3001',
    });
    expect(result.warnings).toEqual(['loopback', 'insecure']);
    expect(result.source).toBe('managed');
    expect(result.content).toContain(
      "HUABU_PUBLIC_ORIGIN='http://localhost:3001'",
    );
  });
  it('uses the configured public origin rather than the local browser origin', async () => {
    vi.stubEnv('HUABU_PUBLIC_ORIGIN', 'https://public.huabu.example:8443/');
    const result = await buildAgentletConnectionCommand({
      ...request,
      origin: 'http://localhost:5173',
    });
    expect(result.content).toContain(
      "HUABU_PUBLIC_ORIGIN='https://public.huabu.example:8443'",
    );
    expect(result.warnings).toEqual([]);
    await expect(
      buildAgentletConnectionCommand({
        ...request,
        origin: 'file:///tmp/huabu',
      }),
    ).rejects.toThrow('Origin must be an HTTP(S) origin without a path');
  });
  it.each([
    'https://example.com/path',
    'file:///tmp/huabu',
    'https://user:secret@example.com',
    'https://example.com/?x=1',
  ])('rejects invalid root origins: %s', async (origin) => {
    await expect(
      buildAgentletConnectionCommand({ ...request, origin }),
    ).rejects.toThrow('Origin must be an HTTP(S) origin without a path');
  });
});

describe('enrollment copy text', () => {
  const credential = {
    kind: 'enrollment' as const,
    code: "code'with$quote",
    expiresAt: '2026-12-08T10:10:00.000Z',
    origin: 'https://public.huabu.example',
  };
  it('awaits managed-token storage before returning a one-time enrollment command', async () => {
    mocks.getPersistedSecret.mockReturnValue(null);
    await initializeConnectionToken();
    mocks.setSecret.mockRejectedValueOnce(new Error('write failed'));
    await expect(
      buildAgentletConnectionCommand(request, credential),
    ).rejects.toThrow('write failed');
    const result = await buildAgentletConnectionCommand(request, credential);
    expect(mocks.setSecret).toHaveBeenCalledTimes(2);
    expect(result.expiresAt).toBe(credential.expiresAt);
    expect(result.content).toContain('HUABU_ENROLLMENT_CODE');
    expect(result.content).not.toContain(getConnectionToken());
  });

  it.skipIf(process.platform === 'win32')(
    'carries only the one-time code under the public origin and keeps the device ID in a real POSIX shell',
    async () => {
      vi.stubEnv('HUABU_CONNECTION_TOKEN', 'reusable-token');
      const result = await buildAgentletConnectionCommand(
        { ...request, origin: 'http://localhost:5173', agentletId: 'dev-1' },
        credential,
      );
      expect(result).toMatchObject({
        source: 'managed',
        warnings: [],
        expiresAt: credential.expiresAt,
      });
      expect(result.content).not.toContain('reusable-token');
      expect(result.content).not.toContain('HUABU_CONNECTION_TOKEN');
      const folder = mkdtempSync(join(tmpdir(), 'huabu-enroll-command-'));
      try {
        writeFileSync(
          join(folder, 'pnpm'),
          `#!${process.execPath}
console.log(JSON.stringify({origin: process.env.HUABU_PUBLIC_ORIGIN, code: process.env.HUABU_ENROLLMENT_CODE, args: process.argv.slice(2)}));
`,
          { mode: 0o700 },
        );
        const output = execFileSync('sh', ['-c', result.content], {
          encoding: 'utf8',
          env: { ...process.env, PATH: `${folder}:${process.env.PATH}` },
        });
        const child = JSON.parse(output);
        expect(child).toEqual({
          origin: credential.origin,
          code: credential.code,
          args: [
            'start:daemon',
            '--device-auth',
            '--max-agents',
            '7',
            '--agentlet-id=dev-1',
          ],
        });
        expect(parseDaemonArgs(child.args.slice(1))['device-auth']).toBe(true);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );
  it('restores the previous PowerShell code variable and refuses a dotenv file', async () => {
    const result = await buildAgentletConnectionCommand(
      { ...request, shell: 'powershell' },
      credential,
    );
    expect(result.content).toContain(
      "$env:HUABU_ENROLLMENT_CODE = 'code''with$quote'",
    );
    expect(result.content).toContain(
      "SetEnvironmentVariable('HUABU_ENROLLMENT_CODE', $huabuPreviousToken, 'Process')",
    );
    await expect(
      buildAgentletConnectionCommand(
        { ...request, format: 'env-file' },
        credential,
      ),
    ).rejects.toThrow('only as a command');
  });
});
