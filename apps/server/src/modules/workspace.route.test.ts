// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { EventEmitter } from 'node:events';

import fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** How each picker helper behaves when started: its stdout and exit code, or absent. */
const pickers = vi.hoisted(() => ({
  commands: {} as Record<string, { stdout: string; code: number } | undefined>,
  started: [] as string[],
}));

const workspaceState = vi.hoisted(() => ({
  configured: false,
  managed: false,
  workspaceId: '00000000-0000-4000-8000-000000000001',
  path: '/tmp/sediment-workspace-route',
  name: 'sediment-workspace-route',
}));

vi.mock('./workspace.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkspaceModule>();
  return {
    ...actual,
    getWorkspaceHandle: () =>
      workspaceState.configured
        ? {
            workspaceId: workspaceState.workspaceId,
            name: workspaceState.name,
          }
        : null,
    getWorkspaceDirectory: () => workspaceState.path,
    getWorkspacePath: () => workspaceState.path,
    isManagedMode: () => workspaceState.managed,
    isWorkspaceConfigured: () => workspaceState.configured,
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>();
  return {
    ...actual,
    spawn: (command: string) => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
      };
      child.stdout = new EventEmitter();
      const behaviour = pickers.commands[command];
      pickers.started.push(command);
      queueMicrotask(() => {
        if (!behaviour) {
          // What Node reports for a helper that is not installed.
          child.emit('error', new Error(`spawn ${command} ENOENT`));
          return;
        }
        child.stdout.emit('data', Buffer.from(behaviour.stdout));
        child.emit('close', behaviour.code);
      });
      return child;
    },
  };
});

vi.mock('./workspace-activation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkspaceActivationModule>();
  return {
    ...actual,
    activateWorkspacePath: vi.fn(),
  };
});

vi.mock('./workspace-suggestion.js', () => ({
  suggestWorkspacePath: vi.fn(async () => '/home/someone/Huabu'),
}));

vi.mock('./storage/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof StorageModule>();
  return {
    ...actual,
    getStructuredStore: vi.fn(),
  };
});

import { getStructuredStore } from './storage/index.js';
import { activateWorkspacePath } from './workspace-activation.js';
import { WorkspacePathError } from './workspace-path-error.js';
import workspaceRoutes from './workspace.route.js';
import { registerLocalTestIdentity } from '../test-support/local-identity.js';

import type * as StorageModule from './storage/index.js';
import type * as WorkspaceActivationModule from './workspace-activation.js';
import type * as WorkspaceModule from './workspace.js';
import type * as ChildProcessModule from 'node:child_process';

async function buildApp() {
  const app = fastify();
  registerLocalTestIdentity(app);
  await app.register(workspaceRoutes, { prefix: '/workspace' });
  await app.ready();
  return app;
}

beforeEach(() => {
  workspaceState.configured = false;
  workspaceState.managed = false;
  workspaceState.workspaceId = '00000000-0000-4000-8000-000000000001';
  workspaceState.path = '/tmp/sediment-workspace-route';
  workspaceState.name = 'sediment-workspace-route';
  vi.mocked(getStructuredStore).mockReset();
  vi.mocked(activateWorkspacePath)
    .mockReset()
    .mockImplementation(async (nextPath) => {
      workspaceState.configured = true;
      workspaceState.path = nextPath;
      workspaceState.name = nextPath.split('/').filter(Boolean).at(-1) ?? '';
    });
});

describe('workspace route state and activation', () => {
  it('rejects remote maintenance, caller-supplied paths and unconfirmed deletion', async () => {
    const app = await buildApp();
    vi.stubEnv('DISPLAY', ':0');
    const url = '/workspace/conversation-maintenance';
    try {
      expect(
        (await app.inject({ url, remoteAddress: '192.0.2.1' })).statusCode,
      ).toBe(403);
      for (const payload of [
        { action: 'pick', path: '/tmp', revision: 'a' },
        { action: 'delete', revision: 'a' },
      ]) {
        expect(
          (await app.inject({ url, method: 'POST', payload })).statusCode,
        ).toBe(400);
      }
      workspaceState.managed = true;
      expect((await app.inject({ url })).statusCode).toBe(403);
    } finally {
      vi.unstubAllEnvs();
      await app.close();
    }
  });
  it('returns configured workspace identity without exposing World metadata', async () => {
    workspaceState.configured = true;
    const app = await buildApp();
    try {
      const response = await app.inject({ method: 'GET', url: '/workspace' });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({
        configured: true,
        workspaceId: '00000000-0000-4000-8000-000000000001',
      });
      expect(body).not.toHaveProperty('worldCanvasId');
      expect(getStructuredStore).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('does not resolve a Space repository before a Workspace is configured', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({ method: 'GET', url: '/workspace' });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body).toMatchObject({
        configured: false,
        workspaceId: null,
      });
      expect(body).not.toHaveProperty('worldCanvasId');
      expect(getStructuredStore).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('returns updated workspace state after activating a Workspace', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/workspace',
        payload: { path: '/tmp/new-workspace' },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        configured: true,
        workspaceId: '00000000-0000-4000-8000-000000000001',
        path: '/tmp/new-workspace',
        name: 'new-workspace',
      });
      expect(activateWorkspacePath).toHaveBeenCalledWith('/tmp/new-workspace');
    } finally {
      await app.close();
    }
  });

  it('surfaces activation errors inside the PUT error path', async () => {
    vi.mocked(activateWorkspacePath).mockRejectedValueOnce(
      new Error('Workspace activation failed'),
    );
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/workspace',
        payload: { path: '/tmp/new-workspace' },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        message: 'Workspace activation failed',
      });
    } finally {
      await app.close();
    }
  });

  it('names why a folder could not be opened', async () => {
    vi.mocked(activateWorkspacePath).mockRejectedValueOnce(
      new WorkspacePathError(
        'WORKSPACE_PATH_NOT_WRITABLE',
        "EACCES: permission denied, mkdir '/root/Huabu'",
      ),
    );
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'PUT',
        url: '/workspace',
        payload: { path: '/root/Huabu' },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        message: "EACCES: permission denied, mkdir '/root/Huabu'",
        code: 'WORKSPACE_PATH_NOT_WRITABLE',
      });
    } finally {
      await app.close();
    }
  });

  it('suggests a Home folder only while none is configured', async () => {
    const app = await buildApp();
    try {
      const before = await app.inject({ method: 'GET', url: '/workspace' });
      expect(before.json()).toMatchObject({
        configured: false,
        suggestedPath: '/home/someone/Huabu',
      });

      workspaceState.configured = true;
      const after = await app.inject({ method: 'GET', url: '/workspace' });
      expect(after.json()).not.toHaveProperty('suggestedPath');

      workspaceState.configured = false;
      workspaceState.managed = true;
      const managed = await app.inject({ method: 'GET', url: '/workspace' });
      expect(managed.json()).not.toHaveProperty('suggestedPath');
    } finally {
      await app.close();
    }
  });

  it('keeps managed-mode path privacy while returning the stable identity', async () => {
    workspaceState.configured = true;
    workspaceState.managed = true;
    const app = await buildApp();
    try {
      const response = await app.inject({ method: 'GET', url: '/workspace' });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        mode: 'managed',
        configured: true,
        workspaceId: '00000000-0000-4000-8000-000000000001',
        path: null,
        name: 'sediment-workspace-route',
      });
    } finally {
      await app.close();
    }
  });
});

describe('workspace folder picker', () => {
  const platform = process.platform;
  const display = process.env.DISPLAY;
  const pick = async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/workspace/pick-folder',
      });
      expect(response.statusCode).toBe(200);
      return response.json();
    } finally {
      await app.close();
    }
  };

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    process.env.DISPLAY = ':0';
    pickers.commands = {};
    pickers.started = [];
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    if (display === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = display;
  });

  it('answers the folder the picker chose', async () => {
    pickers.commands.zenity = { stdout: '/home/someone/Notes\n', code: 0 };
    expect(await pick()).toEqual({ ok: true, path: '/home/someone/Notes' });
  });

  it('says the picker was dismissed, without opening a second one', async () => {
    pickers.commands.zenity = { stdout: '', code: 1 };
    pickers.commands.kdialog = { stdout: '/home/someone/Other\n', code: 0 };
    expect(await pick()).toEqual({ ok: false, reason: 'cancelled' });
    expect(pickers.started).toEqual(['zenity']);
  });

  it('falls back to the second helper when the first is not installed', async () => {
    pickers.commands.kdialog = { stdout: '/home/someone/Other\n', code: 0 };
    expect(await pick()).toEqual({ ok: true, path: '/home/someone/Other' });
  });

  it('says there is no picker when no helper is installed, rather than that it was dismissed', async () => {
    expect(await pick()).toEqual({ ok: false, reason: 'no-picker' });
    expect(pickers.started).toEqual(['zenity', 'kdialog']);
  });
});
