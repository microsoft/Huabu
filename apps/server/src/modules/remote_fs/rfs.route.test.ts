// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Tests for the RFS route plugin (`/api/rfs/:canvasId/*`).
 *
 * Exercised via Fastify `inject()` so the catch-all body parser, wildcard
 * path routing, upload/download roundtrip, collision handling, and the
 * `/skill`-hint error envelope are covered end-to-end.
 *
 * Auth is applied by the global preHandler in `app.ts`, not by the route
 * plugin, so injecting the plugin directly needs no Bearer token.
 */

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yauzl from 'yauzl';

import {
  AGENT_CANVAS_COMMAND_TYPES,
  rfsCapabilitiesResponseSchema,
  rfsExecuteResponseSchema,
  rfsUploadResponseSchema,
  rfsOperationCapabilityResponseSchema,
  spaceQueryResponseSchema,
} from '@huabu/shared';
import { getNodeDefaultSize } from '@huabu/shared/canvas-engine';

const agentMocks = vi.hoisted(() => ({
  runAgent: vi.fn(),
  record: vi.fn(),
  get: vi.fn(),
  handleRun: vi.fn(),
}));

const serviceMocks = vi.hoisted(() => ({
  lease: vi.fn(),
  list: vi.fn(),
}));

vi.mock('../agent/agent.service.js', () => ({
  runAgent: agentMocks.runAgent,
}));

vi.mock('../agent/agenetes/drivers.js', () => ({
  INTERNAL_DRIVER_KIND: 'internal',
  agenetes: {
    record: agentMocks.record,
    get: agentMocks.get,
  },
}));

vi.mock('../services/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof ServiceModule>();
  return {
    ...actual,
    serviceProvisioner: serviceMocks,
  };
});

import rfsRoutes from './rfs.route.js';
import { toSafeFilename } from '../../utils/naming.js';
import { agentNodeService } from '../agent/agent-node.service.js';
import { agentThreadResolver } from '../agent/agent-thread-resolver.js';
import {
  AgentThreadBusyError,
  agentThreadService,
} from '../agent/agent-thread.service.js';
import { conversationTitleService } from '../agent/conversation-title.service.js';
import * as selectableProfiles from '../agent/selectable-agent-profile.js';
import { agentWritePresence } from '../canvas/agent-write-presence.js';
import { canvasPresence } from '../canvas/canvas-presence.js';
import { presenceSpaceKey } from '../canvas/presence-space-key.js';
import { withCanvasMutex } from '../canvas/write-coordinator.js';
import { ServiceProvisionError } from '../services/index.js';
import { createCanvas } from '../storage/compatibility/canvas.js';
import { getCanvasStore, resetStorageCache, space } from '../storage/index.js';
import { mountTestWorkspace } from '../storage/testing.js';
import {
  RunCompletionError,
  runCompletionService,
} from '../task/run-completion.service.js';
import { RunLaunchError, runLauncher } from '../task/run-launcher.js';
import { taskService } from '../task/task.service.js';
import {
  getWorkspaceKey,
  isWorkspaceLeased,
  setWorkspacePath,
} from '../workspace.js';

import type { FixedAgentNodeTarget } from '../agent/agent-thread-resolver.js';
import type * as ServiceModule from '../services/index.js';
import type { AgentTurnAccepted, CanvasNodeId } from '@huabu/shared';

/**
 * The Space's Disk directory, or a test failure.
 *
 * These cases are Disk-specific by construction; the assertion states that
 * rather than letting an optional-chained `undefined` quietly pass.
 */
function diskDirOf(canvasId: string): string {
  const tree = space(canvasId).diskTree;
  if (!tree) throw new Error('Expected the Disk backend in this test');
  return tree.directory();
}

let tmp: string;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function buildApp() {
  const app = fastify();
  await app.register(rfsRoutes, { prefix: '/rfs' });
  await app.ready();
  return app;
}

async function zipEntries(buffer: Buffer): Promise<string[]> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) {
        reject(error ?? new Error('Failed to open ZIP'));
        return;
      }
      const entries: string[] = [];
      zip.on('entry', (entry) => {
        entries.push(entry.fileName);
        zip.readEntry();
      });
      zip.on('end', () => resolve(entries));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

/**
 * Seed a note node (topology entry + `nodes/<safeLabel>.md` body) and
 * return its download path. Re-calling with the same id/label overwrites the
 * body (topology strips content, so the body only lives in the sidecar).
 */
function seedNote(
  canvasId: string,
  id: string,
  label: string,
  content: string,
): string {
  const store = getCanvasStore(canvasId);
  store.write({
    canvasId,
    title: null,
    version: 1,
    state: {
      nodes: [{ id, type: 'note', position: { x: 0, y: 0 }, data: { label } }],
      edges: [],
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  store.writeNode(id, { nodeId: id, type: 'note', label, content });
  return `nodes/${toSafeFilename(label, id)}.md`;
}

function seedInstructionFrame(
  canvasId: string,
  kind: 'prompt' | 'skill',
  content: string,
): void {
  const frameId = `frame-${kind}`;
  const textId = `text-${kind}`;
  const label = `${kind}: Workspace`;
  const store = getCanvasStore(canvasId);
  store.write({
    canvasId,
    title: null,
    version: 1,
    state: {
      nodes: [
        {
          id: frameId,
          type: 'frame',
          position: { x: 0, y: 0 },
          data: { label },
        },
        {
          id: textId,
          type: 'text',
          parentId: frameId,
          position: { x: 0, y: 0 },
          data: {},
        },
      ],
      edges: [],
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  store.writeNode(frameId, {
    nodeId: frameId,
    type: 'frame',
    label,
    labelSource: 'user',
    content: '',
  });
  store.writeNode(textId, {
    nodeId: textId,
    type: 'text',
    label: null,
    content,
  });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'huabu-rfs-'));
  setWorkspacePath(tmp);
  agentMocks.runAgent.mockReset();
  agentMocks.record.mockReset();
  agentMocks.get.mockReset();
  agentMocks.handleRun.mockReset();
  serviceMocks.lease.mockReset();
  serviceMocks.list.mockReset();
  agentMocks.runAgent.mockImplementation(async function* () {
    yield { type: 'done', data: { message: 'first answer' } };
    return [];
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

describe('GET /api/rfs/:canvasId/skill', () => {
  it('returns the bundled access guide as markdown', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'GET', url: '/rfs/c1/skill' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/text\/markdown/);
      expect(res.body).toMatch(/Accessing this Huabu Space/i);
      expect(res.body).toMatch(/POST \/?execute/);
      expect(res.body).toMatch(/work without an internal model provider/i);
      for (const command of AGENT_CANVAS_COMMAND_TYPES) {
        expect(res.body).toMatch(
          new RegExp(String.raw`-\s+\`${command}\`\s+—`),
        );
      }
      expect(res.body).toContain('/capabilities/commands/$COMMAND');
      expect(res.body).toContain('/services');
      expect(res.body).toContain('GET skill/services');
      expect(res.body).toContain('**parent-local**');
      expect(res.body).toContain('read-only `absolutePosition`');

      const layout = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill/layout',
      });
      expect(layout.statusCode).toBe(200);
      expect(layout.body).toContain(
        `${getNodeDefaultSize('web').width} × ${getNodeDefaultSize('web').height}px`,
      );
      expect(layout.body).toContain(
        `${getNodeDefaultSize('note').width} × ${getNodeDefaultSize('note').height}px`,
      );
    } finally {
      await app.close();
    }
  });

  it('serves the anonymous CLI root from the same endpoint by header', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill',
        headers: { 'x-huabu-skill-client': 'rfs-cli' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers.vary).toBe('X-Huabu-Skill-Client');
      expect(response.body).toContain('huabu-rfs query --help');
      expect(response.body).not.toContain('# Space-specific Skills');
    } finally {
      await app.close();
    }
  });

  it('keeps the authenticated root guide available for a missing Space', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/rfs/missing/skill',
        headers: { authorization: '******' },
      });

      expect(response.statusCode).toBe(200);
      expect(response.body).toMatch(/Accessing this Huabu Space/i);
      expect(response.body).not.toContain('# Space-specific Skills');
    } finally {
      await app.close();
    }
  });

  it('ignores a retired Space skill.md for anonymous and authenticated roots', async () => {
    seedNote('c1', 'node-1', 'Anchor', 'content');
    writeFileSync(
      join(diskDirOf('c1'), 'skill.md'),
      '# Retired Space Override',
      'utf8',
    );
    const app = await buildApp();
    try {
      const anonymous = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill',
      });
      const authenticated = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill',
        headers: { authorization: 'Bearer test-token' },
      });

      expect(anonymous.body).toMatch(/Accessing this Huabu Space/);
      expect(authenticated.body).toMatch(/Accessing this Huabu Space/);
      expect(anonymous.body).not.toContain('Retired Space Override');
      expect(authenticated.body).not.toContain('Retired Space Override');
    } finally {
      await app.close();
    }
  });

  it('appends live Skill Frames to the authenticated Space guide only', async () => {
    seedInstructionFrame('c1', 'skill', 'Prefer primary sources.');
    const app = await buildApp();
    try {
      const anonymous = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill',
      });
      const authenticated = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill',
        headers: { authorization: '******' },
      });

      expect(anonymous.body).toMatch(/Accessing this Huabu Space/);
      expect(anonymous.body).not.toContain('Prefer primary sources.');
      expect(authenticated.body).toMatch(/Accessing this Huabu Space/);
      expect(authenticated.body).toContain('# Space-specific Skills');
      expect(authenticated.body).toContain('Prefer primary sources.');
    } finally {
      await app.close();
    }
  });

  it('appends Skill Frames to the bundled guide despite a retired skill.md', async () => {
    seedInstructionFrame('c1', 'skill', 'Use the team glossary.');
    writeFileSync(
      join(diskDirOf('c1'), 'skill.md'),
      '# Legacy Space Guide',
      'utf8',
    );
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill',
        headers: { authorization: '******' },
      });

      expect(response.body).not.toContain('# Legacy Space Guide');
      expect(response.body).toContain('# Space-specific Skills');
      expect(response.body).toContain('Use the team glossary.');
      expect(response.body).toMatch(/Accessing this Huabu Space/i);
    } finally {
      await app.close();
    }
  });

  it('serves only known advanced skills', async () => {
    const app = await buildApp();
    try {
      const layout = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill/layout',
      });
      const tasks = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill/tasks',
      });
      const agents = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill/agents',
      });
      const pages = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill/pages',
      });
      const services = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill/services',
      });
      const unknown = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill/not-a-skill',
      });
      const traversal = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill/%2e%2e%2faccess-huabu',
      });

      expect(layout.statusCode).toBe(200);
      expect(layout.body).toContain('# Layout Recipes');
      expect(tasks.body).toContain('# Durable Tasks and Runs');
      expect(agents.body).toContain('# Creating and Prompting Agents');
      expect(pages.body).toContain('# HTML Pages');
      expect(services.statusCode).toBe(200);
      expect(services.body).toContain('# Using Huabu Services');
      expect(services.body).toContain('withServiceContext');
      expect(services.body).toContain('urllib.request');
      expect(pages.body).toContain('huabu.view.connect');
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json()).toMatchObject({ code: 'skill_not_found' });
      expect(traversal.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('selects HTTP/CLI presentations by header and shares Skill Frames', async () => {
    seedInstructionFrame('c1', 'skill', 'Use the CLI team glossary.');
    const app = await buildApp();
    const headers = { authorization: 'Bearer token' };
    try {
      const initial = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill',
        headers: { ...headers, 'x-huabu-skill-client': 'rfs-cli' },
      });
      expect(initial.statusCode).toBe(200);
      expect(initial.body).toContain('# Accessing this Huabu Space');
      expect(initial.body).toContain('huabu-rfs query --help');
      expect(initial.body).toContain('Use the CLI team glossary.');
      expect(initial.body).not.toContain('curl -fsS');
      const cli = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill',
        headers: { ...headers, 'x-huabu-skill-client': 'rfs-cli' },
      });
      const http = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill',
        headers,
      });
      expect(cli.body).toContain('# Accessing this Huabu Space');
      expect(cli.body).toContain('huabu-rfs query --help');
      expect(http.body).toContain('# Accessing this Huabu Space');
      expect(cli.body).not.toBe(http.body);
      expect(cli.headers.vary).toBe('X-Huabu-Skill-Client');
      expect(cli.body).toContain('Use the CLI team glossary.');
      expect(http.body).toContain('Use the CLI team glossary.');
      expect(cli.body).toContain('# Space-specific Skills');
    } finally {
      await app.close();
    }
  });

  it.each([
    ['agents', '# Creating and Prompting Agents'],
    ['layout', '# Advanced Space Layout'],
    ['pages', '# HTML Pages'],
    ['services', '# Using Huabu Services'],
  ])(
    'loads focused CLI Skill %s without Space instructions',
    async (id, heading) => {
      seedInstructionFrame('c1', 'skill', 'Private shared instructions.');
      const app = await buildApp();
      try {
        const res = await app.inject({
          method: 'GET',
          url: `/rfs/c1/skill/${id}`,
          headers: {
            'x-huabu-skill-client': 'rfs-cli',
            authorization: 'Bearer token',
          },
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain(heading);
        expect(res.body).not.toContain('{{include:');
        expect(res.body).not.toContain('Private shared instructions.');
      } finally {
        await app.close();
      }
    },
  );

  it('exposes unified Pages Skill (with interactiveView guidance) to CLI presentation while keeping Tasks HTTP-only', async () => {
    const app = await buildApp();
    try {
      const tasksResponse = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill/tasks',
        headers: { 'x-huabu-skill-client': 'rfs-cli' },
      });
      expect(tasksResponse.statusCode).toBe(404);
      expect(tasksResponse.json()).toMatchObject({ code: 'skill_not_found' });

      const pagesResponse = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill/pages',
        headers: { 'x-huabu-skill-client': 'rfs-cli' },
      });
      expect(pagesResponse.statusCode).toBe(200);
      expect(pagesResponse.body).toContain('# HTML Pages');
      expect(pagesResponse.body).toContain('interactiveView');
      expect(pagesResponse.body).toContain('huabu.view.connect');
    } finally {
      await app.close();
    }
  });

  it('rejects unknown Skill clients instead of falling back', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/rfs/c1/skill',
        headers: { 'x-huabu-skill-client': 'unknown' },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        message: expect.stringContaining('Invalid Skill client'),
      });
    } finally {
      await app.close();
    }
  });
});

describe('GET /api/rfs/:canvasId/agent/profiles', () => {
  it('returns the available Profile catalogue', async () => {
    vi.spyOn(
      selectableProfiles,
      'listAvailableAgentProfiles',
    ).mockResolvedValue([
      { id: 'profile-a', alias: 'Researcher' },
      { id: 'profile-b', alias: 'Builder' },
    ]);
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/rfs/c1/agent/profiles',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        profiles: [
          { id: 'profile-a', alias: 'Researcher' },
          { id: 'profile-b', alias: 'Builder' },
        ],
      });
    } finally {
      await app.close();
    }
  });

  it('marks the Profile of the Agent that names its conversation', async () => {
    const list = vi
      .spyOn(selectableProfiles, 'listAvailableAgentProfiles')
      .mockResolvedValue([
        { id: 'profile-a', alias: 'Researcher', self: true },
      ]);
    const resolve = vi
      .spyOn(agentThreadResolver, 'resolveAgentNode')
      .mockResolvedValue({
        canvasId: 'c1',
        nodeId: 'node-agent',
        threadId: 'thread-host',
        agentBinding: {
          kind: 'external',
          alias: 'Researcher',
          profileId: 'profile-a',
        },
      });
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/rfs/c1/agent/profiles',
        headers: { 'x-huabu-host-thread-id': 'thread-host' },
      });

      expect(res.statusCode).toBe(200);
      expect(resolve).toHaveBeenCalledWith('c1', 'thread-host');
      expect(list).toHaveBeenCalledWith(undefined, {
        selfProfileId: 'profile-a',
      });
    } finally {
      await app.close();
    }
  });

  it('still lists Profiles when the calling conversation cannot be resolved', async () => {
    const list = vi
      .spyOn(selectableProfiles, 'listAvailableAgentProfiles')
      .mockResolvedValue([{ id: 'profile-a', alias: 'Researcher' }]);
    vi.spyOn(agentThreadResolver, 'resolveAgentNode').mockRejectedValue(
      new Error('Thread thread-host is bound to multiple Canvas nodes'),
    );
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/rfs/c1/agent/profiles',
        headers: { 'x-huabu-host-thread-id': 'thread-host' },
      });

      expect(res.statusCode).toBe(200);
      expect(list).toHaveBeenCalledWith(undefined, {
        selfProfileId: undefined,
      });
    } finally {
      await app.close();
    }
  });
});

describe('Task RFS adapters', () => {
  it('creates a Task through TaskService', async () => {
    const task = {
      taskId: 'task-a',
      canvasId: 'c1',
      goal: 'Investigate',
      defaultRootProfileId: 'profile-a',
      anchorNodeId: 'node-task',
      createdAt: 1,
    };
    const create = vi.spyOn(taskService, 'create').mockResolvedValue(task);
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/c1/task/create',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          goal: 'Investigate',
          defaultRootProfileId: 'profile-a',
          position: { x: 100, y: 200 },
        }),
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual({ task });
      expect(create).toHaveBeenCalledWith('c1', {
        goal: 'Investigate',
        defaultRootProfileId: 'profile-a',
        position: { x: 100, y: 200 },
      });
    } finally {
      await app.close();
    }
  });

  it('starts a Task Run through RunLauncher', async () => {
    const run = {
      runId: 'run-a',
      taskId: 'task-a',
      canvasIdSnapshot: 'c1',
      goalSnapshot: 'Investigate',
      rootProfileIdSnapshot: 'profile-b',
      status: 'running' as const,
      rootNodeId: 'node-root',
      rootThreadId: 'thread-root',
      createdAt: 1,
      startedAt: 2,
    };
    const start = vi.spyOn(runLauncher, 'start').mockResolvedValue(run);
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/c1/task/task-a/run/create',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          rootProfileId: 'profile-b',
          workingDirPath: '/work/task',
        }),
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual({ run });
      expect(start).toHaveBeenCalledWith(
        'c1',
        'task-a',
        {
          rootProfileId: 'profile-b',
          workingDirPath: '/work/task',
        },
        { logger: expect.anything() },
      );
    } finally {
      await app.close();
    }
  });

  it('completes a Task Run through RunCompletionService', async () => {
    const run = {
      runId: 'run-a',
      taskId: 'task-a',
      canvasIdSnapshot: 'c1',
      goalSnapshot: 'Investigate',
      rootProfileIdSnapshot: 'profile-b',
      status: 'completed' as const,
      rootNodeId: 'node-root',
      rootThreadId: 'thread-root',
      createdAt: 1,
      startedAt: 2,
      completion: { completedAt: 3, message: 'PR merged' },
    };
    const complete = vi
      .spyOn(runCompletionService, 'complete')
      .mockResolvedValue(run);
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/c1/task/task-a/run/run-a/complete',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ message: 'PR merged' }),
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ run });
      expect(complete).toHaveBeenCalledWith('c1', 'task-a', 'run-a', {
        message: 'PR merged',
      });
    } finally {
      await app.close();
    }
  });

  it.each([
    ['task_not_found', 404],
    ['run_not_found', 404],
    ['run_not_running', 409],
    ['completion_conflict', 409],
  ] as const)('maps %s completion errors to HTTP %s', async (code, status) => {
    vi.spyOn(runCompletionService, 'complete').mockRejectedValue(
      new RunCompletionError(code, `Completion failed: ${code}`),
    );
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/c1/task/task-a/run/run-a/complete',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });

      expect(res.statusCode).toBe(status);
      expect(res.json()).toMatchObject({ code });
      expect(res.json().message).toContain(`Completion failed: ${code}`);
    } finally {
      await app.close();
    }
  });

  it('rejects invalid Task and Run bodies before calling services', async () => {
    const create = vi.spyOn(taskService, 'create');
    const start = vi.spyOn(runLauncher, 'start');
    const app = await buildApp();
    try {
      const taskResponse = await app.inject({
        method: 'POST',
        url: '/rfs/c1/task/create',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          goal: '',
          defaultRootProfileId: 'profile-a',
          position: { x: 0, y: 0 },
        }),
      });
      const runResponse = await app.inject({
        method: 'POST',
        url: '/rfs/c1/task/task-a/run/create',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ rootProfileId: '' }),
      });

      expect(taskResponse.statusCode).toBe(400);
      expect(runResponse.statusCode).toBe(400);
      expect(create).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('reports retained Run and root Agent identities on launch failure', async () => {
    vi.spyOn(runLauncher, 'start').mockRejectedValue(
      new RunLaunchError(
        'invocation_failed',
        'Root invocation failed',
        'run-partial',
        'node-root' as CanvasNodeId,
        'thread-root',
      ),
    );
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/c1/task/task-a/run/create',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });

      expect(res.statusCode).toBe(500);
      expect(res.json()).toMatchObject({ code: 'invocation_failed' });
      expect(res.json().message).toContain('Run: run-partial.');
      expect(res.json().message).toContain('Root node: node-root.');
      expect(res.json().message).toContain('Root thread: thread-root.');
    } finally {
      await app.close();
    }
  });
});

describe('third-party Services', () => {
  it('publishes discovery and package files without configuration secrets', async () => {
    serviceMocks.list.mockResolvedValue([
      {
        id: 'image-gen',
        version: '1.0.0',
        name: 'Image Generation',
        description: 'Generate images.',
        configured: true,
        availableToExternalAgent: true,
      },
    ]);
    const app = await buildApp();
    try {
      const discovery = await app.inject({
        method: 'GET',
        url: '/rfs/c1/services',
      });
      const manifest = await app.inject({
        method: 'GET',
        url: '/rfs/c1/services/image-gen/manifest',
      });
      const skill = await app.inject({
        method: 'GET',
        url: '/rfs/c1/services/image-gen/skill',
      });
      const packageDownload = await app.inject({
        method: 'GET',
        url: '/rfs/c1/download/services/image-gen.zip',
      });

      expect(discovery.statusCode).toBe(200);
      expect(discovery.json()).toMatchObject({
        services: [{ id: 'image-gen', configured: true }],
      });
      expect(manifest.statusCode).toBe(200);
      expect(manifest.json()).toMatchObject({
        id: 'image-gen',
        storage: { namespace: 'llm.imageConfig' },
      });
      expect(skill.statusCode).toBe(200);
      expect(skill.headers['content-type']).toMatch(/text\/markdown/);
      expect(packageDownload.statusCode).toBe(200);
      expect(packageDownload.headers['content-type']).toMatch(
        /application\/zip/,
      );
      expect(packageDownload.headers['content-disposition']).toContain(
        'image-gen-1.0.0.zip',
      );
      expect(packageDownload.headers['cache-control']).toBe(
        'private, max-age=300',
      );
      expect((await zipEntries(packageDownload.rawPayload)).sort()).toEqual([
        'image-gen/SKILL.md',
        'image-gen/entry.mjs',
        'image-gen/service.yaml',
      ]);

      const notModified = await app.inject({
        method: 'GET',
        url: '/rfs/c1/download/services/image-gen.zip',
        headers: { 'if-none-match': packageDownload.headers.etag },
      });
      expect(notModified.statusCode).toBe(304);

      for (const response of [discovery, manifest, skill, packageDownload]) {
        expect(response.body).not.toContain('test-secret');
        expect(response.body).not.toContain('api-key');
      }
    } finally {
      await app.close();
    }
  });

  it('rejects Package files that are absent or use invalid ids', async () => {
    const app = await buildApp();
    try {
      const noSkill = await app.inject({
        method: 'GET',
        url: '/rfs/c1/services/ink-ocr/skill',
      });
      const noPackage = await app.inject({
        method: 'GET',
        url: '/rfs/c1/download/services/youtube-transcripts.zip',
      });
      const invalid = await app.inject({
        method: 'GET',
        url: '/rfs/c1/services/INVALID/manifest',
      });

      expect(noSkill.statusCode).toBe(404);
      expect(noSkill.json()).toMatchObject({ code: 'skill_not_found' });
      expect(noPackage.statusCode).toBe(403);
      expect(noPackage.json()).toMatchObject({
        code: 'service_not_agent_accessible',
      });
      expect(invalid.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('returns a no-store lease and maps provisioning failures', async () => {
    serviceMocks.lease.mockReturnValueOnce({
      id: 'image-gen',
      version: '1.0.0',
      manifest: {
        schema: 'huabu-service/v1',
        id: 'image-gen',
        version: '1.0.0',
        name: 'Image Generation (AOAI)',
        description: 'Generate images.',
        storage: { namespace: 'llm.imageConfig' },
        package: { files: ['SKILL.md', 'entry.mjs'] },
        configuration: [],
      },
      config: { apiKey: 'test-secret' },
    });
    const app = await buildApp();
    try {
      const lease = await app.inject({
        method: 'POST',
        url: '/rfs/c1/services/image-gen/lease',
      });
      expect(lease.statusCode).toBe(200);
      expect(lease.headers['cache-control']).toBe('no-store');
      expect(lease.json()).toMatchObject({
        id: 'image-gen',
        manifest: { id: 'image-gen', version: '1.0.0' },
        config: { apiKey: 'test-secret' },
      });

      serviceMocks.lease.mockImplementationOnce(() => {
        throw new ServiceProvisionError(
          'service_not_agent_accessible',
          'Service is not available to External Agents',
        );
      });
      const rejected = await app.inject({
        method: 'POST',
        url: '/rfs/c1/services/ink-ocr/lease',
      });
      expect(rejected.statusCode).toBe(403);
      expect(rejected.json()).toMatchObject({
        code: 'service_not_agent_accessible',
      });
    } finally {
      await app.close();
    }
  });
});

describe('direct Space query discovery', () => {
  it('publishes bounded operation capabilities and generated schemas', async () => {
    const app = await buildApp();
    try {
      const capabilities = await app.inject({
        method: 'GET',
        url: '/rfs/c1/capabilities',
      });
      expect(capabilities.statusCode).toBe(200);
      const parsedCapabilities = rfsCapabilitiesResponseSchema.parse(
        capabilities.json(),
      );
      expect(parsedCapabilities).toMatchObject({
        permissions: { read: true, write: true },
        execution: { atomic: false, idempotent: false },
        limits: { queryMax: 200, executeMaxCommands: 50 },
      });

      const detail = await app.inject({
        method: 'GET',
        url: '/rfs/c1/capabilities/queries/INSPECT_NODES',
      });
      expect(detail.statusCode).toBe(200);
      const parsedDetail = rfsOperationCapabilityResponseSchema.parse(
        detail.json(),
      );
      expect(parsedDetail).toMatchObject({
        kind: 'query',
        type: 'INSPECT_NODES',
        result: expect.stringContaining('threadId'),
      });
      expect(parsedDetail.schema).toHaveProperty('properties.type');

      const commandDetail = await app.inject({
        method: 'GET',
        url: '/rfs/c1/capabilities/commands/CREATE_NODES',
      });
      const parsedCommand = rfsOperationCapabilityResponseSchema.parse(
        commandDetail.json(),
      );
      expect(parsedCommand.examples).toHaveLength(1);

      const snapshotDetail = await app.inject({
        method: 'GET',
        url: '/rfs/c1/capabilities/queries/SNAPSHOT_NODES',
      });
      const parsedSnapshot = rfsOperationCapabilityResponseSchema.parse(
        snapshotDetail.json(),
      );
      expect(parsedSnapshot).toMatchObject({
        kind: 'query',
        type: 'SNAPSHOT_NODES',
      });
      expect(parsedSnapshot.schema).toHaveProperty('properties.nodeIds');
    } finally {
      await app.close();
    }
  });

  it('returns a structured unsupported-operation error', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/rfs/c1/capabilities/queries/UNKNOWN',
      });
      expect(response.statusCode).toBe(404);
      expect(response.json<{ code: string }>()).toMatchObject({
        code: 'unsupported_query',
      });

      const inheritedName = await app.inject({
        method: 'GET',
        url: '/rfs/c1/capabilities/queries/toString',
      });
      expect(inheritedName.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe('POST /api/rfs/:canvasId/query', () => {
  it('dispatches spatial queries through the canonical JSON response', async () => {
    seedNote('c1', 'node-1', 'Alpha', 'hello body');
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/rfs/c1/query',
        headers: { 'content-type': 'application/json' },
        payload: { type: 'INSPECT_NODES', ids: ['node-1'] },
      });
      expect(response.statusCode).toBe(200);
      const parsed = spaceQueryResponseSchema.parse(response.json());
      expect(parsed).toMatchObject({
        type: 'INSPECT_NODES',
        result: {
          count: 1,
          nodes: [{ id: 'node-1', label: 'Alpha' }],
        },
      });
    } finally {
      await app.close();
    }
  });

  it('exposes persisted Question thread mappings without Agent side effects', async () => {
    const store = getCanvasStore('c1');
    store.write({
      canvasId: 'c1',
      title: null,
      version: 1,
      state: {
        nodes: [
          {
            id: 'node-agent',
            type: 'question',
            position: { x: 0, y: 0 },
            data: { threadId: 'thread-agent' },
          },
          {
            id: 'node-unbound',
            type: 'question',
            position: { x: 250, y: 0 },
            data: {},
          },
          {
            id: 'node-note',
            type: 'note',
            position: { x: 500, y: 0 },
            data: { threadId: 'thread-invalid' },
          },
        ],
        edges: [],
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const before = store.read();
    const create = vi.spyOn(agentNodeService, 'create');
    const invoke = vi.spyOn(agentThreadService, 'invoke');

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/rfs/c1/query',
        headers: { 'content-type': 'application/json' },
        payload: { type: 'INSPECT_NODES' },
      });

      expect(response.statusCode).toBe(200);
      const parsed = spaceQueryResponseSchema.parse(response.json());
      if (parsed.type !== 'INSPECT_NODES') {
        throw new Error('Expected INSPECT_NODES response');
      }
      const nodes = new Map(parsed.result.nodes.map((node) => [node.id, node]));
      expect(nodes.get('node-agent')).toMatchObject({
        id: 'node-agent',
        threadId: 'thread-agent',
      });
      expect(nodes.get('node-unbound')).not.toHaveProperty('threadId');
      expect(nodes.get('node-note')).not.toHaveProperty('threadId');
      expect(getCanvasStore('c1').read()).toEqual(before);
      expect(create).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
      expect(agentMocks.record).not.toHaveBeenCalled();
      expect(agentMocks.get).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('collects streaming search into a bounded JSON result', async () => {
    seedNote('c1', 'node-1', 'Alpha', 'hello searchable body');
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/rfs/c1/query',
        headers: { 'content-type': 'application/json' },
        payload: { type: 'SEARCH', query: 'searchable', limit: 10 },
      });
      expect(response.statusCode).toBe(200);
      expect(spaceQueryResponseSchema.parse(response.json())).toMatchObject({
        type: 'SEARCH',
        result: {
          count: 1,
          truncated: false,
          matches: [
            {
              tier: 'content',
              match: {
                nodeId: 'node-1',
                source: {
                  hash: expect.stringMatching(/^[a-f0-9]{64}$/),
                  offset: 6,
                  length: 10,
                },
              },
            },
          ],
        },
      });
    } finally {
      await app.close();
    }
  });

  it('rejects invalid JSON and out-of-range query limits', async () => {
    const app = await buildApp();
    try {
      const invalidJson = await app.inject({
        method: 'POST',
        url: '/rfs/c1/query',
        headers: { 'content-type': 'application/json' },
        payload: '{',
      });
      expect(invalidJson.statusCode).toBe(400);
      expect(invalidJson.json<{ code: string }>().code).toBe('invalid_json');

      const invalidLimit = await app.inject({
        method: 'POST',
        url: '/rfs/c1/query',
        headers: { 'content-type': 'application/json' },
        payload: { type: 'INSPECT_NODES', limit: 201 },
      });
      expect(invalidLimit.statusCode).toBe(400);
      expect(invalidLimit.json<{ code: string }>().code).toBe(
        'validation_failed',
      );
    } finally {
      await app.close();
    }
  });
});

describe('SNAPSHOT_NODES Space query', () => {
  it('renders a sketch into a downloadable PNG artifact', async () => {
    const store = getCanvasStore('c1');
    store.write({
      canvasId: 'c1',
      title: null,
      version: 1,
      state: {
        nodes: [
          {
            id: 'frame-root',
            type: 'frame',
            position: { x: 0, y: 0 },
            style: { width: 300, height: 200 },
            data: { type: 'frame' },
          },
          {
            id: 'frame-nested',
            type: 'frame',
            parentId: 'frame-root',
            position: { x: 20, y: 20 },
            style: { width: 200, height: 120 },
            data: { type: 'frame' },
          },
          {
            id: 'sketch-1',
            type: 'sketch',
            parentId: 'frame-nested',
            position: { x: 20, y: 30 },
            style: { width: 120, height: 80 },
            data: {
              type: 'sketch',
              initialSize: { width: 120, height: 80 },
              strokes: [
                {
                  id: 'stroke-1',
                  points: [
                    [10, 10, 0.5],
                    [60, 60, 0.5],
                    [110, 10, 0.5],
                  ],
                  color: 'blue',
                  size: 4,
                },
              ],
            },
          },
        ],
        edges: [],
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/rfs/c1/query',
        headers: { 'content-type': 'application/json' },
        payload: {
          type: 'SNAPSHOT_NODES',
          nodeIds: ['frame-root'],
          maxPixels: 512,
        },
      });
      expect(response.statusCode).toBe(200);
      const parsed = spaceQueryResponseSchema.parse(response.json());
      expect(parsed).toMatchObject({ type: 'SNAPSHOT_NODES' });
      if (parsed.type !== 'SNAPSHOT_NODES') {
        throw new Error('Expected SNAPSHOT_NODES response');
      }
      expect(parsed.result.snapshots).toEqual([
        {
          src: expect.stringMatching(/^sketch-raster-.+\.png$/),
          width: expect.any(Number),
          height: expect.any(Number),
          originNodeIds: ['sketch-1'],
        },
      ]);

      const download = await app.inject({
        method: 'GET',
        url: `/rfs/c1/download/${parsed.result.snapshots[0].src}`,
      });
      expect(download.statusCode).toBe(200);
      expect(download.rawPayload.subarray(0, 8)).toEqual(
        Buffer.from('89504e470d0a1a0a', 'hex'),
      );
    } finally {
      await app.close();
    }
  });

  it('validates requests before rendering', async () => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/rfs/c1/query',
        headers: { 'content-type': 'application/json' },
        payload: {
          type: 'SNAPSHOT_NODES',
          nodeIds: [],
          maxPixels: 128,
        },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json<{ code: string }>().code).toBe('validation_failed');
    } finally {
      await app.close();
    }
  });
});

describe('POST /api/rfs/:canvasId/execute', () => {
  it('tells the caller which node a new node covers', async () => {
    getCanvasStore('placement').write({
      canvasId: 'placement',
      title: 'Placement',
      version: 1,
      createdAt: 1,
      updatedAt: 1,
      state: {
        nodes: [
          {
            id: 'node-diagram',
            type: 'image',
            position: { x: 0, y: 0 },
            style: { width: 400, height: 300 },
            data: {},
          },
        ],
        edges: [],
      },
    });
    const app = await buildApp();
    try {
      const create = (x: number) =>
        app.inject({
          method: 'POST',
          url: '/rfs/placement/execute',
          payload: {
            commands: [
              {
                type: 'CREATE_NODES',
                nodes: [
                  {
                    nodeType: 'note',
                    data: { label: 'Summary', content: '# Summary' },
                    position: { x, y: 100 },
                  },
                ],
              },
            ],
          },
        });

      const covering = await create(200);
      expect(covering.statusCode).toBe(200);
      expect(rfsExecuteResponseSchema.safeParse(covering.json()).success).toBe(
        true,
      );
      expect(covering.json().overlaps).toEqual([
        {
          nodeId: covering.json().results[0].nodes[0].nodeId,
          label: 'Summary',
          overlaps: [{ nodeId: 'node-diagram' }],
        },
      ]);

      const clear = await create(900);
      expect(clear.statusCode).toBe(200);
      expect(clear.json()).not.toHaveProperty('overlaps');
      expect(clear.json()).not.toHaveProperty('unmeasured');
    } finally {
      await app.close();
    }
  });

  it('persists relative reading placement across reload, rejects stale anchors and keeps layer moves independent', async () => {
    getCanvasStore('layout-placement').write({
      canvasId: 'layout-placement',
      title: 'Layout',
      version: 1,
      createdAt: 1,
      updatedAt: 1,
      state: {
        nodes: [
          {
            id: 'node-frame',
            type: 'frame',
            position: { x: 0, y: 0 },
            data: { layoutMode: 'column', gridCount: 1, sizing: 'manual' },
            style: { width: 400, height: 600 },
          },
          ...['a', 'b', 'c'].map((id, i) => ({
            id: `node-${id}`,
            type: 'note',
            parentId: 'node-frame',
            position: { x: 20, y: 80 + i * 120 },
            style: { width: 200, height: 100 },
            data: { frameColumn: 0 },
          })),
        ],
        edges: [],
      },
    });
    const app = await buildApp();
    try {
      const execute = (commands: unknown[]) =>
        app.inject({
          method: 'POST',
          url: '/rfs/layout-placement/execute',
          payload: { commands },
        });
      const placed = await execute([
        {
          type: 'SET_FRAME_LAYOUT',
          frameId: 'node-frame',
          mode: 'column',
          placements: [{ nodeId: 'node-c', before: 'node-a' }],
        },
      ]);
      expect(placed.statusCode).toBe(200);
      expect(placed.json().results[0].applied).toBe(true);
      resetStorageCache();
      const read = await app.inject({
        method: 'POST',
        url: '/rfs/layout-placement/query',
        payload: { type: 'INSPECT_NODES', ids: ['node-frame'] },
      });
      expect(read.statusCode).toBe(200);
      expect(spaceQueryResponseSchema.safeParse(read.json()).success).toBe(
        true,
      );
      expect(read.json().result.nodes[0].layout).toEqual({
        mode: 'column',
        tracks: [['node-c', 'node-a', 'node-b']],
      });
      const invalid = await execute([
        {
          type: 'SET_FRAME_LAYOUT',
          frameId: 'node-frame',
          mode: 'column',
          placements: [{ nodeId: 'node-b', after: 'node-missing' }],
        },
      ]);
      expect(invalid.json().results[0]).toMatchObject({
        applied: false,
        reason: 'invalid-target',
      });
      const painted = await execute([
        { type: 'REORDER_NODES', nodeIds: ['node-c'], to: 'bottom' },
      ]);
      expect(painted.json().results[0].applied).toBe(true);
      resetStorageCache();
      // The order is stored on the children, not as a list on the Frame,
      // and a layer move does not change it.
      const record = getCanvasStore('layout-placement').read();
      const stored = record?.state.nodes as Array<{
        id: string;
        data: Record<string, unknown>;
      }>;
      expect(
        stored.find((node) => node.id === 'node-frame')?.data,
      ).not.toHaveProperty('layoutOrder');
      const trackKey = (id: string) =>
        stored.find((node) => node.id === id)?.data.trackKey as string;
      expect(trackKey('node-c') < trackKey('node-a')).toBe(true);
      expect(trackKey('node-a') < trackKey('node-b')).toBe(true);
      const reread = await app.inject({
        method: 'POST',
        url: '/rfs/layout-placement/query',
        payload: { type: 'INSPECT_NODES', ids: ['node-frame'] },
      });
      expect(reread.json().result.nodes[0].layout).toEqual({
        mode: 'column',
        tracks: [['node-c', 'node-a', 'node-b']],
      });
    } finally {
      await app.close();
    }
  });

  it('initializes PDF notes through the public schema and returns the same Note on concurrent retries', async () => {
    seedNote('c1', 'node-independent', 'Independent', 'Do not claim');
    const app = await buildApp();
    try {
      const execute = (commands: unknown[]) =>
        app.inject({
          method: 'POST',
          url: '/rfs/c1/execute',
          headers: { 'content-type': 'application/json' },
          payload: { commands },
        });
      const pdfResponse = await execute([
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              nodeType: 'pdf',
              position: { x: 0, y: 0 },
              data: { label: 'Paper' },
            },
          ],
        },
      ]);
      expect(pdfResponse.statusCode).toBe(200);
      const pdfId = rfsExecuteResponseSchema.parse(pdfResponse.json())
        .results[0].nodes?.[0].nodeId;
      expect(pdfId).toBeDefined();
      const command = { type: 'INITIALIZE_PDF_NOTE', nodeId: pdfId };
      const responses = await Promise.all([
        execute([command]),
        execute([command]),
      ]);
      responses.forEach((response) => expect(response.statusCode).toBe(200));
      const results = responses.map((response) =>
        rfsExecuteResponseSchema.parse(response.json()),
      );
      const created = results.find((result) => result.results[0].applied);
      const reused = results.find((result) => !result.results[0].applied);
      const noteId = created?.results[0].nodes?.[0].nodeId;
      expect(noteId).toBeDefined();
      expect(reused?.results[0]).toMatchObject({
        reason: 'no-op',
        nodes: [{ nodeId: noteId }],
      });
      expect(reused?.toVersion).toBe(reused?.fromVersion);
      const store = getCanvasStore('c1');
      expect(store.read()?.state.nodes).toHaveLength(3);
      expect(store.read()?.state.nodes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: noteId,
            type: 'note',
            hidden: true,
            selected: false,
          }),
          expect.objectContaining({
            id: pdfId,
            data: expect.objectContaining({ noteNodeId: noteId }),
          }),
        ]),
      );
      const edit = await execute([
        {
          type: 'MERGE_NODE_DATA',
          patches: [
            {
              nodeId: noteId,
              patch: { content: 'Edited through the ordinary Note API' },
              expectRev: created?.revisions.find(
                (entry) => entry.nodeId === noteId,
              )?.rev,
            },
          ],
        },
      ]);
      expect(edit.statusCode).toBe(200);
      expect(
        rfsExecuteResponseSchema.parse(edit.json()).results[0].applied,
      ).toBe(true);
      const repeated = rfsExecuteResponseSchema.parse(
        (await execute([command])).json(),
      );
      expect(repeated.results[0]).toMatchObject({
        applied: false,
        reason: 'no-op',
        nodes: [{ nodeId: noteId }],
      });
      if (!noteId) throw new Error('Missing initialized Note ID');
      expect(store.readNode(noteId)?.content).toBe(
        'Edited through the ordinary Note API',
      );
      const before = store.read();
      for (const nodeId of ['node-independent', 'node-missing']) {
        const invalid = rfsExecuteResponseSchema.parse(
          (await execute([{ ...command, nodeId }])).json(),
        );
        expect(invalid.results[0].applied).toBe(false);
        expect(invalid.results[0].nodes).toBeUndefined();
        expect(invalid.toVersion).toBe(invalid.fromVersion);
      }
      expect(store.read()).toEqual(before);
    } finally {
      await app.close();
    }
  });

  const writeSpaceFixture = (
    directory: string,
    canvasId: string,
    nodes: unknown[],
  ): void => {
    const root = join(tmp, directory);
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, 'space.json'),
      JSON.stringify({
        canvasId,
        title: directory,
        version: 0,
        state: { nodes, edges: [] },
        createdAt: 1,
        updatedAt: 1,
      }),
    );
  };

  const pinPayload = (sourceCanvasId: string, sourceNodeId: string) => ({
    commands: [
      {
        type: 'SET_PORTAL_NODE_PINS',
        updates: [
          {
            sourceCanvasId,
            sourceNodeIds: [sourceNodeId],
            pinned: true,
          },
        ],
      },
    ],
  });

  it('rejects retired Pin commands without mutating the Space', async () => {
    writeSpaceFixture('Project', 'canvas-source', [
      {
        id: 'node-source',
        type: 'note',
        position: { x: 0, y: 0 },
        data: {},
      },
    ]);
    resetStorageCache();

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/rfs/canvas-source/execute',
        headers: { 'content-type': 'application/json' },
        payload: pinPayload('canvas-source', 'node-source'),
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'validation_failed' });
      expect(getCanvasStore('canvas-source').read()?.version).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('rejects retired Pin commands before resolving their source', async () => {
    writeSpaceFixture('Project', 'canvas-source', [
      {
        id: 'node-source',
        type: 'note',
        position: { x: 0, y: 0 },
        data: {},
      },
    ]);
    resetStorageCache();

    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/rfs/canvas-source/execute',
        headers: { 'content-type': 'application/json' },
        payload: pinPayload('canvas-ghost', 'node-ghost'),
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        code: 'validation_failed',
      });
      expect(getCanvasStore('canvas-source').read()?.version).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('attributes change-review records to the host thread only when the header is present', async () => {
    seedNote('c1', 'node-1', 'Alpha', 'existing body');
    // Attribution needs the thread to be a conversation of this Space.
    {
      const store = getCanvasStore('c1');
      const record = store.read();
      if (!record) throw new Error('Test Space is missing');
      store.write({
        ...record,
        state: {
          ...record.state,
          nodes: [
            ...record.state.nodes,
            {
              id: 'node-agent',
              type: 'question',
              position: { x: 400, y: 0 },
              data: { threadId: 'thread-abc' },
            },
          ],
        },
      });
      store.writeNode('node-agent', {
        nodeId: 'node-agent',
        type: 'question',
        label: null,
        content: '',
      });
    }
    const app = await buildApp();
    try {
      const payload = {
        commands: [
          {
            type: 'CREATE_NODES',
            nodes: [
              {
                nodeType: 'note',
                data: { label: 'Attributed', content: '# Attributed' },
                position: { x: 120, y: 80 },
              },
            ],
          },
        ],
      };

      // With the host-thread header → records persisted to that thread's sidecar.
      const attributed = await app.inject({
        method: 'POST',
        url: '/rfs/c1/execute',
        headers: {
          'content-type': 'application/json',
          'x-huabu-host-thread-id': 'thread-abc',
        },
        payload,
      });
      expect(attributed.statusCode).toBe(200);
      expect(getCanvasStore('c1').readChanges('thread-abc')).toHaveLength(1);

      // Without the header → no attribution, no records written.
      const unattributed = await app.inject({
        method: 'POST',
        url: '/rfs/c1/execute',
        headers: { 'content-type': 'application/json' },
        payload,
      });
      expect(unattributed.statusCode).toBe(200);
      expect(getCanvasStore('c1').readChanges('thread-xyz')).toHaveLength(0);

      // A malformed filesystem ID is ignored: the write still applies, but
      // no change-review sidecar is attributed to it.
      const malformed = await app.inject({
        method: 'POST',
        url: '/rfs/c1/execute',
        headers: {
          'content-type': 'application/json',
          'x-huabu-host-thread-id': 'thread/invalid',
        },
        payload,
      });
      expect(malformed.statusCode).toBe(200);
      expect(
        malformed.json<{ affected: { nodeIds: string[] } }>().affected.nodeIds,
      ).toHaveLength(1);
      expect(getCanvasStore('c1').readChanges('thread-invalid')).toHaveLength(
        0,
      );
    } finally {
      await app.close();
    }
  });

  it('shows the Agent of a running turn as writing the Notes it creates with a heading', async () => {
    seedNote('c1', 'node-1', 'Alpha', 'existing body');
    // Attribution needs the thread to be a conversation of this Space.
    {
      const store = getCanvasStore('c1');
      const record = store.read();
      if (!record) throw new Error('Test Space is missing');
      store.write({
        ...record,
        state: {
          ...record.state,
          nodes: [
            ...record.state.nodes,
            {
              id: 'node-agent',
              type: 'question',
              position: { x: 400, y: 0 },
              data: { threadId: 'thread-abc' },
            },
          ],
        },
      });
      store.writeNode('node-agent', {
        nodeId: 'node-agent',
        type: 'question',
        label: null,
        content: '',
      });
    }
    const shown = () =>
      canvasPresence
        .snapshot(presenceSpaceKey('c1'))
        .find((page) => page.kind === 'agent');
    const execute = (
      app: Awaited<ReturnType<typeof buildApp>>,
      commands: unknown[],
    ) =>
      app.inject({
        method: 'POST',
        url: '/rfs/c1/execute',
        headers: {
          'content-type': 'application/json',
          'x-huabu-host-thread-id': 'thread-abc',
        },
        payload: { commands },
      });
    const app = await buildApp();
    const finishTurn = agentWritePresence.beginTurn(
      'c1',
      'thread-abc',
      'Claude',
    );
    try {
      const created = await execute(app, [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              nodeType: 'note',
              data: { label: 'Plan', content: '## Plan' },
              position: { x: 120, y: 80 },
            },
            {
              nodeType: 'note',
              data: { label: 'Done', content: 'Already written.' },
              position: { x: 520, y: 80 },
            },
          ],
        },
      ]);
      expect(created.statusCode).toBe(200);
      const body = created.json<{
        results: Array<{ nodes: Array<{ nodeId: string }> }>;
        revisions: Array<{ nodeId: string; rev: string }>;
      }>();
      const [planId, doneId] = body.results[0]!.nodes.map(
        (node) => node.nodeId,
      );
      expect(shown()).toMatchObject({
        label: 'Claude',
        editingNodeIds: [planId],
        revisingNodeIds: [doneId],
      });

      // The body is written with the revision the create response gave.
      const filled = await execute(app, [
        {
          type: 'MERGE_NODE_DATA',
          patches: [
            {
              nodeId: planId,
              expectRev: body.revisions.find((entry) => entry.nodeId === planId)
                ?.rev,
              patch: { content: '## Plan\n\nFirst step.' },
            },
          ],
        },
      ]);
      expect(
        filled.json<{ results: Array<{ applied: boolean }> }>().results,
      ).toEqual([expect.objectContaining({ applied: true })]);
      expect(shown()).toMatchObject({
        editingNodeIds: [],
        revisingNodeIds: [doneId, planId],
      });

      // An Image without a source is a placeholder too. With a width only
      // it gets the default proportions instead of no height.
      const image = await execute(app, [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              nodeType: 'image',
              data: { label: 'A fox at dawn' },
              position: { x: 120, y: 480 },
              size: { width: 320 },
            },
          ],
        },
      ]);
      const imageNode = image.json<{
        results: Array<{
          nodes: Array<{ nodeId: string; width: number; height: number }>;
        }>;
      }>().results[0]!.nodes[0]!;
      expect(imageNode).toMatchObject({ width: 320, height: 240 });
      expect(shown()?.editingNodeIds).toEqual([imageNode.nodeId]);

      finishTurn();
      expect(shown()).toBeUndefined();

      // After the turn the same thread's writes are no longer shown.
      await execute(app, [
        {
          type: 'CREATE_NODES',
          nodes: [
            {
              nodeType: 'note',
              data: { label: 'Late', content: '## Late' },
              position: { x: 920, y: 80 },
            },
          ],
        },
      ]);
      expect(shown()).toBeUndefined();
    } finally {
      finishTurn();
      await app.close();
    }
  });

  it('executes adjacent requests independently when they reuse a runId', async () => {
    const anchorFile = seedNote('c1', 'node-1', 'Alpha', 'existing body');
    agentMocks.runAgent.mockImplementation(() => {
      throw new Error('Internal model provider is not configured');
    });
    const app = await buildApp();
    try {
      const anchorQuery = await app.inject({
        method: 'POST',
        url: '/rfs/c1/query',
        headers: { 'content-type': 'application/json' },
        payload: { type: 'INSPECT_NODES', ids: ['node-1'] },
      });
      expect(anchorQuery.statusCode).toBe(200);
      expect(anchorQuery.json()).toMatchObject({
        result: { nodes: [{ id: 'node-1', filename: anchorFile }] },
      });

      const anchorDownload = await app.inject({
        method: 'GET',
        url: `/rfs/c1/download/${anchorFile}`,
      });
      expect(anchorDownload.statusCode).toBe(200);
      expect(anchorDownload.body).toContain('existing body');

      const createResponse = await app.inject({
        method: 'POST',
        url: '/rfs/c1/execute',
        headers: { 'content-type': 'application/json' },
        payload: {
          runId: 'external-run-1',
          commands: [
            {
              type: 'CREATE_NODES',
              nodes: [
                {
                  nodeType: 'note',
                  data: { label: 'Created', content: '# Created' },
                  position: { x: 200, y: 100 },
                },
              ],
            },
          ],
        },
      });
      expect(createResponse.statusCode).toBe(200);
      const created = rfsExecuteResponseSchema.parse(createResponse.json());
      const createdNodeId = created.results[0]?.nodes?.[0]?.nodeId;
      expect(created).toMatchObject({
        runId: 'external-run-1',
        fromVersion: 1,
        toVersion: 2,
        results: [{ index: 0, type: 'CREATE_NODES', applied: true }],
      });
      expect(createdNodeId).toMatch(/^node-/);
      expect(created.revisions).toContainEqual({
        nodeId: createdNodeId,
        rev: expect.any(String),
      });
      expect(JSON.stringify(created.commands)).not.toMatch(
        /origin|labelSource/,
      );

      const connectResponse = await app.inject({
        method: 'POST',
        url: '/rfs/c1/execute',
        headers: { 'content-type': 'application/json' },
        payload: {
          runId: 'external-run-1',
          commands: [
            {
              type: 'CONNECT_NODES',
              edges: [{ source: 'node-1', target: createdNodeId }],
            },
          ],
        },
      });
      const connected = rfsExecuteResponseSchema.parse(connectResponse.json());
      expect(connected).toMatchObject({
        runId: 'external-run-1',
        fromVersion: 2,
        toVersion: 3,
      });
      expect(connected.results[0]?.edges?.[0]).toMatchObject({
        edgeId: expect.stringMatching(/^edge-/),
        source: 'node-1',
        target: createdNodeId,
      });

      const verification = await app.inject({
        method: 'POST',
        url: '/rfs/c1/query',
        headers: { 'content-type': 'application/json' },
        payload: {
          type: 'INSPECT_EDGES',
          between: { a: 'node-1', b: createdNodeId },
        },
      });
      expect(verification.statusCode).toBe(200);
      expect(verification.json()).toMatchObject({
        result: {
          count: 1,
          edges: [{ source: 'node-1', target: createdNodeId }],
        },
      });
      expect(agentMocks.runAgent).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('returns stale content conflicts as HTTP 200 without echoing content', async () => {
    seedNote('c1', 'node-1', 'Alpha', 'current secret body');
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/rfs/c1/execute',
        headers: { 'content-type': 'application/json' },
        payload: {
          commands: [
            {
              type: 'MERGE_NODE_DATA',
              patches: [
                {
                  nodeId: 'node-1',
                  expectRev: 'stale-revision',
                  patch: { content: 'replacement' },
                },
              ],
            },
          ],
        },
      });
      expect(response.statusCode).toBe(200);
      const result = rfsExecuteResponseSchema.parse(response.json());
      expect(result).toMatchObject({
        fromVersion: 1,
        toVersion: 1,
        results: [{ applied: false, reason: 'conflict' }],
        conflicts: [{ nodeId: 'node-1', reason: 'stale' }],
      });
      expect(response.body).not.toContain('current secret body');
      expect(getCanvasStore('c1').readNode('node-1')?.content).toBe(
        'current secret body',
      );
    } finally {
      await app.close();
    }
  });

  it('applies content updates guarded by the downloaded revision', async () => {
    const file = seedNote('c1', 'node-1', 'Alpha', 'before');
    const app = await buildApp();
    try {
      const download = await app.inject({
        method: 'GET',
        url: `/rfs/c1/download/${file}`,
      });
      const revision = String(download.headers['etag']).replace(/"/g, '');

      const response = await app.inject({
        method: 'POST',
        url: '/rfs/c1/execute',
        headers: { 'content-type': 'application/json' },
        payload: {
          commands: [
            {
              type: 'MERGE_NODE_DATA',
              patches: [
                {
                  nodeId: 'node-1',
                  expectRev: revision,
                  patch: { content: 'after' },
                },
              ],
            },
          ],
        },
      });
      const result = rfsExecuteResponseSchema.parse(response.json());
      expect(result).toMatchObject({
        fromVersion: 1,
        toVersion: 2,
        results: [{ applied: true }],
        revisions: [{ nodeId: 'node-1', rev: expect.any(String) }],
      });
      expect(result.revisions[0]?.rev).not.toBe(revision);
      expect(getCanvasStore('c1').readNode('node-1')?.content).toBe('after');
    } finally {
      await app.close();
    }
  });

  it('unwraps a downloaded node sidecar when it is written back as content', async () => {
    const file = seedNote('c1', 'node-1', 'Alpha', '# Existing body');
    const app = await buildApp();
    try {
      const download = await app.inject({
        method: 'GET',
        url: `/rfs/c1/download/${file}`,
      });
      expect(download.body).toMatch(/^---\n/);
      const revision = String(download.headers['etag']).replace(/"/g, '');

      const response = await app.inject({
        method: 'POST',
        url: '/rfs/c1/execute',
        headers: { 'content-type': 'application/json' },
        payload: {
          commands: [
            {
              type: 'MERGE_NODE_DATA',
              patches: [
                {
                  nodeId: 'node-1',
                  expectRev: revision,
                  patch: { content: download.body },
                },
              ],
            },
          ],
        },
      });

      expect(response.statusCode).toBe(200);
      expect(rfsExecuteResponseSchema.parse(response.json())).toMatchObject({
        fromVersion: 1,
        toVersion: 2,
        results: [{ applied: true }],
      });
      expect(getCanvasStore('c1').readNode('node-1')?.content).toBe(
        '# Existing body',
      );
    } finally {
      await app.close();
    }
  });

  it('rejects caller-owned origin and UI-only commands', async () => {
    seedNote('c1', 'node-1', 'Alpha', 'body');
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/rfs/c1/execute',
        headers: { 'content-type': 'application/json' },
        payload: {
          commands: [{ type: 'SET_NODE_SELECTION', nodeIds: ['node-1'] }],
        },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json<{ code: string }>().code).toBe('validation_failed');
    } finally {
      await app.close();
    }
  });

  it('refuses an HTML page too heavy for a node at upload, storing nothing', async () => {
    createCanvas('c1');
    const app = await buildApp();
    try {
      const image = `data:image/png;base64,${Buffer.alloc(46_000, 7).toString('base64')}`;
      const heavy = `<html><body>${`<img src="${image}">`.repeat(12)}</body></html>`;
      const refused = await app.inject({
        method: 'POST',
        url: '/rfs/c1/upload/map.html',
        headers: { 'content-type': 'text/html' },
        payload: Buffer.from(heavy),
      });
      expect(refused.statusCode).toBe(400);
      expect(refused.json<{ code: string; message: string }>().code).toBe(
        'validation_failed',
      );
      expect(await space('c1').artifacts.list()).toEqual([]);

      const ok = await app.inject({
        method: 'POST',
        url: '/rfs/c1/upload/small.html',
        headers: { 'content-type': 'text/html' },
        payload: Buffer.from('<h1>small</h1>'),
      });
      expect(ok.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it('creates an audio node from an uploaded file', async () => {
    createCanvas('c1');
    const app = await buildApp();
    try {
      const bytes = Buffer.from('RIFF-audio-bytes');
      const up = await app.inject({
        method: 'POST',
        url: '/rfs/c1/upload/clip.wav',
        headers: { 'content-type': 'application/octet-stream' },
        payload: bytes,
      });
      expect(up.statusCode).toBe(201);
      const src = up.json<{ id: string }>().id;

      const response = await app.inject({
        method: 'POST',
        url: '/rfs/c1/execute',
        headers: { 'content-type': 'application/json' },
        payload: {
          commands: [
            {
              type: 'CREATE_NODES',
              nodes: [
                {
                  nodeType: 'audio',
                  data: { label: 'Clip', src },
                  position: { x: 0, y: 0 },
                },
              ],
            },
          ],
        },
      });
      expect(response.statusCode).toBe(200);
      const created = rfsExecuteResponseSchema.parse(response.json());
      const nodeId = created.results[0]?.nodes?.[0]?.nodeId;
      if (!nodeId) throw new Error('Expected a created audio node');

      const handle = space('c1');
      expect((await handle.nodes.read(nodeId))?.record).toMatchObject({
        type: 'audio',
        src,
      });
      expect(await handle.artifacts.read(src)).toEqual(bytes);
    } finally {
      await app.close();
    }
  });
});

describe('POST/GET/DELETE /api/rfs/:canvasId/upload', () => {
  it.each(['note.md', 'nested/note.md'])(
    'roundtrips upload %s into Space artifacts then downloads by id',
    async (filename) => {
      createCanvas('c1');
      const app = await buildApp();
      try {
        const up = await app.inject({
          method: 'POST',
          url: `/rfs/c1/upload/${filename}`,
          headers: { 'content-type': 'text/plain' },
          payload: 'hello world',
        });
        expect(up.statusCode).toBe(201);
        expect(rfsUploadResponseSchema.safeParse(up.json()).success).toBe(true);
        const body = up.json<{ id: string; size: number }>();
        expect(body).toEqual({
          id: expect.stringMatching(/^artifact-[^/]+\.md$/),
          size: 11,
        });

        const down = await app.inject({
          method: 'GET',
          url: `/rfs/c1/download/${body.id}`,
        });
        expect(down.statusCode).toBe(200);
        expect(down.body).toBe('hello world');
      } finally {
        await app.close();
      }
    },
  );

  it('returns 404 canvas_not_found when uploading to a missing Space', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/missing/upload/note.md',
        payload: 'orphan',
      });
      expect(res.statusCode).toBe(404);
      expect(res.json<{ code: string }>().code).toBe('canvas_not_found');
    } finally {
      await app.close();
    }
  });

  it('allocates distinct artifact keys without overwriting when two requests upload the same filename', async () => {
    createCanvas('c1');
    const app = await buildApp();
    try {
      const bodies = ['first body', 'second body'];
      const results = await Promise.all(
        bodies.map((payload) =>
          app.inject({
            method: 'POST',
            url: '/rfs/c1/upload/race.txt',
            payload,
          }),
        ),
      );
      expect(results.map((result) => result.statusCode)).toEqual([201, 201]);
      const [first, second] = results.map((r) =>
        r.json<{ id: string; size: number }>(),
      );
      expect(first?.id).not.toBe(second?.id);
      for (const [idx, item] of [first, second].entries()) {
        const saved = await app.inject({
          method: 'GET',
          url: `/rfs/c1/download/${item?.id}`,
        });
        expect(saved.statusCode).toBe(200);
        expect(saved.body).toBe(bodies[idx]);
      }
    } finally {
      await app.close();
    }
  });

  it.each(['POST', 'DELETE'] as const)(
    'rejects %s paths escaping the upload area without touching a node',
    async (method) => {
      const nodePath = seedNote('c1', 'keep', 'Keep', 'Original content');
      const filename = join(diskDirOf('c1'), nodePath);
      const before = readFileSync(filename, 'utf8');
      const app = await buildApp();
      try {
        const response = await app.inject({
          method,
          url: '/rfs/c1/upload/%2e%2e%2Fnodes%2FKeep.md',
          ...(method === 'POST' ? { payload: 'Must not write' } : {}),
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().message).toContain('/skill');
        expect(readFileSync(filename, 'utf8')).toBe(before);
      } finally {
        await app.close();
      }
    },
  );

  it('holds a Workspace lease while an upload waits for the Space mutex', async () => {
    createCanvas('c1');
    const app = await buildApp();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = withCanvasMutex('c1', () => gate);
    const pending = app.inject({
      method: 'POST',
      url: '/rfs/c1/upload/queued.bin',
      payload: 'Queued bytes',
    });
    try {
      await vi.waitFor(() =>
        expect(isWorkspaceLeased(getWorkspaceKey())).toBe(true),
      );
      expect(await space('c1').artifacts.list()).toEqual([]);
      release();
      await held;
      expect((await pending).statusCode).toBe(201);
      expect(isWorkspaceLeased(getWorkspaceKey())).toBe(false);
    } finally {
      release();
      await held;
      await pending;
      await app.close();
    }
  });

  it('deletes a legacy staged upload', async () => {
    createCanvas('c1');
    await space('c1').uploads.put('gone.md', Buffer.from('x'));
    const app = await buildApp();
    try {
      const before = await app.inject({
        method: 'GET',
        url: '/rfs/c1/download/upload/gone.md',
      });
      expect(before.statusCode).toBe(200);
      const del = await app.inject({
        method: 'DELETE',
        url: '/rfs/c1/upload/gone.md',
      });
      expect(del.statusCode).toBe(204);
      const after = await app.inject({
        method: 'GET',
        url: '/rfs/c1/download/upload/gone.md',
      });
      expect(after.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe('GET /api/rfs/:canvasId/download', () => {
  it('downloads a node by id with clean frontmatter, ETag, and X-Huabu-Basis', async () => {
    const store = getCanvasStore('c1');
    store.write({
      canvasId: 'c1',
      title: null,
      version: 1,
      state: {
        nodes: [
          {
            id: 'node-clean',
            type: 'pdf',
            position: { x: 0, y: 0 },
            data: { label: 'Paper', src: 'artifact-paper.pdf' },
          },
        ],
        edges: [],
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    store.writeNode('node-clean', {
      nodeId: 'node-clean',
      type: 'pdf',
      label: 'Paper',
      labelSource: 'user',
      titleGenerated: true,
      src: 'artifact-paper.pdf',
      content: 'Annotated summary',
    });

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/rfs/c1/download/node-clean',
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-huabu-node-id']).toBe('node-clean');
      expect(res.headers['x-huabu-src']).toBe('artifact-paper.pdf');
      expect(res.headers['x-huabu-basis']).toEqual(expect.any(String));
      expect(res.body).toContain('id: node-clean');
      expect(res.body).toContain('src: artifact-paper.pdf');
      expect(res.body).toContain('Annotated summary');
      expect(res.body).not.toContain('labelSource');
      expect(res.body).not.toContain('titleGenerated');

      const spaceJson = await app.inject({
        method: 'GET',
        url: '/rfs/c1/download/space.json',
      });
      expect(spaceJson.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('404s a missing file with a runnable /skill recovery command', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/rfs/c1/download/nodes/missing.md',
      });
      expect(res.statusCode).toBe(404);
      expect(res.json<{ message: string }>().message).toMatch(/curl .*\/skill/);
    } finally {
      await app.close();
    }
  });

  it('refuses reads of private bookkeeping dirs', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/rfs/c1/download/.memory/state.json',
      });
      expect(res.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe('node download revision (ETag / conditional GET)', () => {
  it('serves an ETag and 304s a matching If-None-Match', async () => {
    const app = await buildApp();
    try {
      const file = seedNote('c1', 'node-1', 'Alpha', 'hello body');

      const res = await app.inject({
        method: 'GET',
        url: `/rfs/c1/download/${file}`,
      });
      expect(res.statusCode).toBe(200);
      const etag = res.headers['etag'] as string;
      expect(etag).toMatch(/^".+"$/);

      // Same content → 304, empty body.
      const notModified = await app.inject({
        method: 'GET',
        url: `/rfs/c1/download/${file}`,
        headers: { 'if-none-match': etag },
      });
      expect(notModified.statusCode).toBe(304);
      expect(notModified.body).toBe('');
    } finally {
      await app.close();
    }
  });

  it('changes the ETag when the authored body changes', async () => {
    const app = await buildApp();
    try {
      const file = seedNote('c1', 'node-1', 'Alpha', 'first body');
      const first = await app.inject({
        method: 'GET',
        url: `/rfs/c1/download/${file}`,
      });
      const etag1 = first.headers['etag'] as string;

      seedNote('c1', 'node-1', 'Alpha', 'second body');
      const second = await app.inject({
        method: 'GET',
        url: `/rfs/c1/download/${file}`,
        headers: { 'if-none-match': etag1 },
      });
      // Body changed → the stale If-None-Match no longer matches → 200.
      expect(second.statusCode).toBe(200);
      expect(second.headers['etag']).not.toBe(etag1);
    } finally {
      await app.close();
    }
  });
});

describe('POST /api/rfs/:canvasId/agent', () => {
  it('creates an idle Agent and connects its parent when available', async () => {
    vi.spyOn(agentThreadResolver, 'resolveAgentNodeId').mockResolvedValue(
      'node-parent' as CanvasNodeId,
    );
    const create = vi.spyOn(agentNodeService, 'create').mockResolvedValue({
      canvasId: 'c1',
      nodeId: 'node-child' as CanvasNodeId,
      threadId: 'thread-child',
      profileId: 'profile-child',
      parentConnection: 'connected',
    });
    const invoke = vi.spyOn(agentThreadService, 'invoke');

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/c1/agent',
        headers: {
          'content-type': 'application/json',
          'x-huabu-agent-start': 'false',
          'x-huabu-host-thread-id': 'thread-parent',
        },
        payload: JSON.stringify({
          profileId: 'profile-child',
          position: { x: 1200, y: 480 },
          workingDirPath: '/work/child',
          additionalInitialPreamble: 'Review the implementation.',
        }),
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual({
        nodeId: 'node-child',
        threadId: 'thread-child',
        profileId: 'profile-child',
        parentConnection: 'connected',
        warnings: [],
      });
      expect(create).toHaveBeenCalledWith({
        canvasId: 'c1',
        profileId: 'profile-child',
        position: { x: 1200, y: 480 },
        anchor: {
          kind: 'delegated',
          parentAgentNodeId: 'node-parent',
        },
        launchOverrides: {
          workingDirPath: '/work/child',
          additionalInitialPreamble: 'Review the implementation.',
        },
      });
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each(['fixed', 'selectable'] as const)(
    'submits a prompt to an existing %s Agent through AgentThreadService',
    async (policy) => {
      const target: FixedAgentNodeTarget = {
        canvasId: 'c1',
        nodeId: 'node-fixed' as CanvasNodeId,
        threadId: 'thread-fixed',
        agentBinding: {
          kind: 'external',
          profileId: 'profile-fixed',
          alias: 'Fixed Agent',
        },
        status: 'idle',
        content: '',
      };
      const store = getCanvasStore('c1');
      store.write({
        canvasId: 'c1',
        title: null,
        version: 1,
        state: {
          nodes: [
            {
              id: 'node-fixed',
              type: 'question',
              position: { x: 0, y: 0 },
              data: {
                threadId: 'thread-fixed',
                agentBindingPolicy: policy,
                agentBinding: target.agentBinding,
              },
            },
          ],
          edges: [],
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      store.writeNode('node-fixed', {
        nodeId: 'node-fixed',
        type: 'question',
        label: null,
        content: '',
      });

      vi.spyOn(agentThreadService, 'resolveFixedTarget').mockResolvedValue(
        policy === 'fixed' ? target : null,
      );
      const dispose = vi.fn().mockResolvedValue(undefined);
      const invoke = vi
        .spyOn(agentThreadService, 'invoke')
        .mockImplementation(async (options) => ({
          binding: target.agentBinding,
          fixedTarget: target,
          signal: options.signal ?? new AbortController().signal,
          acceptance: Promise.resolve(null),
          dispose,
          events: (async function* () {
            yield {
              type: 'done' as const,
              data: { message: 'delegated answer' },
            };
          })(),
        }));

      const app = await buildApp();
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/rfs/c1/agent/thread-fixed/prompt',
          headers: {
            'content-type': 'text/plain',
          },
          payload: 'continue delegated work',
        });

        expect(res.statusCode).toBe(200);
        expect(res.body).toContain('data: delegated answer');
        expect(invoke).toHaveBeenCalledWith(
          expect.objectContaining({
            threadId: 'thread-fixed',
            canvasId: 'c1',
            content: 'continue delegated work',
            mode: 'operate',
            fixedTarget: policy === 'fixed' ? target : null,
            agentTarget: expect.objectContaining({ nodeId: target.nodeId }),
            envelope: expect.any(Function),
          }),
        );
        expect(agentMocks.get).not.toHaveBeenCalled();
        expect(dispose).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    },
  );

  it('uses text/plain to create and immediately start the default Agent', async () => {
    seedNote('c1', 'node-anchor', 'Anchor', 'content');
    const target: FixedAgentNodeTarget = {
      canvasId: 'c1',
      nodeId: 'node-default' as CanvasNodeId,
      threadId: 'thread-default',
      agentBinding: {
        kind: 'external',
        profileId: 'profile-default',
        alias: 'Default',
      },
      status: 'idle',
      content: '',
    };
    vi.spyOn(agentNodeService, 'create').mockResolvedValue({
      canvasId: 'c1',
      nodeId: target.nodeId,
      threadId: target.threadId,
      profileId: 'profile-default',
      parentConnection: 'not_requested',
    });
    vi.spyOn(agentThreadService, 'resolveFixedTarget').mockResolvedValue(
      target,
    );
    vi.spyOn(agentThreadService, 'invoke').mockImplementation(
      async (options) => ({
        binding: target.agentBinding,
        fixedTarget: target,
        signal: options.signal ?? new AbortController().signal,
        acceptance: Promise.resolve(null),
        dispose: vi.fn().mockResolvedValue(undefined),
        events: (async function* () {
          yield { type: 'done' as const, data: { message: 'first answer' } };
        })(),
      }),
    );
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/c1/agent',
        headers: { 'content-type': 'text/plain' },
        payload: 'hello',
      });

      expect(res.statusCode).toBe(201);
      expect(res.headers['content-type']).toMatch(/text\/event-stream/);
      expect(res.body).toContain(': threadId thread-default');
      expect(res.body).toContain('event: created');
      expect(res.body).toContain('"profileId":"profile-default"');
      expect(res.body).toContain('data: first answer');
      expect(agentNodeService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          canvasId: 'c1',
          profileId: undefined,
        }),
      );
      expect(agentThreadService.invoke).toHaveBeenCalledOnce();
      expect(
        vi.mocked(agentNodeService.create).mock.invocationCallOrder[0],
      ).toBeLessThan(
        vi.mocked(agentThreadService.invoke).mock.invocationCallOrder[0] ??
          Infinity,
      );
    } finally {
      await app.close();
    }
  });

  it('reports created identity when the first turn cannot start', async () => {
    seedNote('c1', 'node-anchor', 'Anchor', 'content');
    vi.spyOn(agentNodeService, 'create').mockResolvedValue({
      canvasId: 'c1',
      nodeId: 'node-created' as CanvasNodeId,
      threadId: 'thread-created',
      profileId: 'huabu',
      parentConnection: 'not_requested',
    });
    vi.spyOn(agentThreadService, 'resolveFixedTarget').mockResolvedValue(null);

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/c1/agent',
        headers: { 'content-type': 'text/plain' },
        payload: 'hello',
      });

      expect(res.statusCode).toBe(500);
      expect(res.json<{ message: string; code: string }>()).toMatchObject({
        code: 'agent_resolution_failed',
        message: expect.stringContaining(
          'Agent node-created was created with thread thread-created',
        ),
      });
    } finally {
      await app.close();
    }
  });

  it('continues an existing Huabu Agent through the prompt endpoint', async () => {
    const target: FixedAgentNodeTarget = {
      canvasId: 'c1',
      nodeId: 'node-huabu' as CanvasNodeId,
      threadId: 'thread-huabu',
      agentBinding: { kind: 'internal' },
      status: 'done',
      content: 'Earlier request',
    };
    vi.spyOn(agentThreadService, 'resolveFixedTarget').mockResolvedValue(
      target,
    );
    const invoke = vi
      .spyOn(agentThreadService, 'invoke')
      .mockImplementation(async (options) => ({
        binding: target.agentBinding,
        fixedTarget: target,
        signal: options.signal ?? new AbortController().signal,
        acceptance: Promise.resolve(null),
        dispose: vi.fn().mockResolvedValue(undefined),
        events: (async function* () {
          yield {
            type: 'done' as const,
            data: { message: 'continued answer' },
          };
        })(),
      }));

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/c1/agent/thread-huabu/prompt',
        headers: { 'content-type': 'text/plain' },
        payload: 'continue',
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(': threadId thread-huabu');
      expect(res.body).toContain('data: continued answer');
      expect(invoke).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: 'thread-huabu',
          content: 'continue',
        }),
      );

      const next = await app.inject({
        method: 'POST',
        url: '/rfs/c1/agent/thread-huabu/prompt',
        headers: { 'content-type': 'text/plain' },
        payload: 'continue again',
      });
      expect(next.statusCode).toBe(200);
      expect(invoke).toHaveBeenCalledTimes(2);

      // A caller that names its own conversation is recorded as the sender;
      // a prompt to itself, or from an unknown conversation, has none.
      const describe = vi
        .spyOn(agentThreadResolver, 'describeAgentNode')
        .mockImplementation(async (_canvasId, sender) =>
          sender === 'thread-asker'
            ? { nodeId: 'node-asker', threadId: 'thread-asker', label: 'Asker' }
            : null,
        );
      const senderOf = async (
        hostThreadId: string,
        eventMode = 'all',
        awaitsAnswer?: 'true' | 'false',
      ) => {
        await app.inject({
          method: 'POST',
          url: '/rfs/c1/agent/thread-huabu/prompt',
          headers: {
            'content-type': 'text/plain',
            'x-huabu-host-thread-id': hostThreadId,
            'x-huabu-event-mode': eventMode,
            ...(awaitsAnswer ? { 'x-huabu-awaits-answer': awaitsAnswer } : {}),
          },
          payload: 'report',
        });
        const options = invoke.mock.calls.at(-1)?.[0];
        const envelope =
          typeof options?.envelope === 'function'
            ? await options.envelope()
            : options?.envelope;
        return envelope?.user.fromAgent;
      };
      expect(await senderOf('thread-asker')).toEqual({
        nodeId: 'node-asker',
        threadId: 'thread-asker',
        label: 'Asker',
      });
      // A caller that reads the answer from this response cannot take a
      // prompt until the turn ends, so the receiver is told it is waiting.
      expect(await senderOf('thread-asker', 'final')).toEqual({
        nodeId: 'node-asker',
        threadId: 'thread-asker',
        label: 'Asker',
        waiting: true,
      });
      // The event mode only selects events. A caller that says whether it
      // waits is believed over what its event mode would suggest.
      expect((await senderOf('thread-asker', 'all', 'true'))?.waiting).toBe(
        true,
      );
      expect(
        (await senderOf('thread-asker', 'final', 'false'))?.waiting,
      ).toBeUndefined();
      expect(await senderOf('thread-unknown')).toBeUndefined();
      describe.mockClear();
      expect(await senderOf('thread-huabu')).toBeUndefined();
      expect(describe).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('returns thread_not_found before opening SSE', async () => {
    seedNote('c1', 'node-other', 'Other', 'content');
    vi.spyOn(agentThreadService, 'resolveFixedTarget').mockResolvedValue(null);

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/c1/agent/missing-thread/prompt',
        headers: { 'content-type': 'text/plain' },
        payload: 'continue',
      });

      expect(res.statusCode).toBe(404);
      expect(res.json<{ code: string }>().code).toBe('thread_not_found');
    } finally {
      await app.close();
    }
  });

  it('creates the Agent when its requested parent cannot be found', async () => {
    seedNote('c1', 'node-anchor', 'Anchor', 'content');
    vi.spyOn(agentThreadResolver, 'resolveAgentNodeId').mockResolvedValue(null);
    vi.spyOn(agentNodeService, 'create').mockResolvedValue({
      canvasId: 'c1',
      nodeId: 'node-independent' as CanvasNodeId,
      threadId: 'thread-independent',
      profileId: 'profile-a',
      parentConnection: 'not_requested',
    });

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/c1/agent',
        headers: {
          'content-type': 'application/json',
          'x-huabu-agent-start': 'false',
        },
        payload: JSON.stringify({
          profileId: 'profile-a',
          parentThreadId: 'missing-parent',
        }),
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({
        nodeId: 'node-independent',
        parentConnection: 'not_found',
        warnings: [{ code: 'parent_not_found' }],
      });
      expect(agentNodeService.create).toHaveBeenCalledWith(
        expect.not.objectContaining({ anchor: expect.anything() }),
      );
    } finally {
      await app.close();
    }
  });

  it('returns thread_busy before opening SSE', async () => {
    const target: FixedAgentNodeTarget = {
      canvasId: 'c1',
      nodeId: 'node-busy' as CanvasNodeId,
      threadId: 'thread-busy',
      agentBinding: { kind: 'internal' },
      status: 'running',
      content: 'Working',
    };
    vi.spyOn(agentThreadService, 'resolveFixedTarget').mockResolvedValue(
      target,
    );
    vi.spyOn(agentThreadService, 'invoke').mockRejectedValue(
      new AgentThreadBusyError('thread-busy'),
    );

    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/c1/agent/thread-busy/prompt',
        headers: { 'content-type': 'text/plain' },
        payload: 'continue',
      });

      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('thread_busy');
    } finally {
      await app.close();
    }
  });

  it('announces durable acceptance before any answer and drains after the caller disconnects', async () => {
    const target: FixedAgentNodeTarget = {
      canvasId: 'c1',
      nodeId: 'node-accepted' as CanvasNodeId,
      threadId: 'thread-accepted',
      agentBinding: { kind: 'internal' },
      status: 'idle',
      content: '',
    };
    vi.spyOn(agentThreadService, 'resolveFixedTarget').mockResolvedValue(
      target,
    );
    const receipt = deferred<AgentTurnAccepted | null>();
    const finish = deferred<void>();
    const drained = deferred<void>();
    const controller = new AbortController();
    const dispose = vi.fn();
    vi.spyOn(agentThreadService, 'invoke').mockResolvedValue({
      binding: target.agentBinding,
      fixedTarget: target,
      signal: controller.signal,
      acceptance: receipt.promise,
      dispose,
      events: (async function* () {
        receipt.resolve({ threadId: target.threadId, turnStartSeq: 9 });
        await finish.promise;
        yield { type: 'done' as const, data: { message: 'later answer' } };
        drained.resolve();
      })(),
    });
    const app = await buildApp();
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const response = await fetch(
        `${address}/rfs/c1/agent/${target.threadId}/prompt`,
        {
          method: 'POST',
          headers: {
            'content-type': 'text/plain',
            'x-huabu-event-mode': 'all',
          },
          body: 'investigate only',
        },
      );
      if (!response.body) throw new Error('Expected SSE response body');
      const reader = response.body.getReader();
      let received = '';
      while (!received.includes('"turnStartSeq":9}')) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        received += new TextDecoder().decode(chunk.value);
      }
      expect(received).toContain('event: accepted');
      expect(received).not.toContain('later answer');
      await reader.cancel();
      finish.resolve();
      await drained.promise;
      expect(controller.signal.aborted).toBe(false);
      expect(dispose).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      await app.close();
    }
  });

  it.each(['final', 'all'])(
    'keeps pre-acceptance errors visible in %s mode without blocking stream settlement',
    async (eventMode) => {
      const target: FixedAgentNodeTarget = {
        canvasId: 'c1',
        nodeId: 'node-error' as CanvasNodeId,
        threadId: 'thread-error',
        agentBinding: { kind: 'internal' },
        status: 'idle',
        content: '',
      };
      vi.spyOn(agentThreadService, 'resolveFixedTarget').mockResolvedValue(
        target,
      );
      const receipt = deferred<AgentTurnAccepted | null>();
      vi.spyOn(agentThreadService, 'invoke').mockImplementation(
        async (options) => ({
          binding: target.agentBinding,
          fixedTarget: target,
          signal: options.signal ?? new AbortController().signal,
          acceptance: receipt.promise,
          dispose: vi.fn().mockResolvedValue(undefined),
          events: (async function* () {
            yield { type: 'error' as const, data: { error: 'model failed' } };
            receipt.resolve(null);
          })(),
        }),
      );

      const app = await buildApp();
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/rfs/c1/agent/thread-error/prompt',
          headers: {
            'content-type': 'text/plain',
            'x-huabu-event-mode': eventMode,
          },
          payload: 'hello',
        });

        expect(res.statusCode).toBe(200);
        expect(res.body).toContain('event: error');
        expect(res.body).toContain('"error":"model failed"');
        expect(res.body).not.toContain('event: accepted');
      } finally {
        await app.close();
      }
    },
  );

  it('lets event-mode headers override JSON prompt options', async () => {
    const target: FixedAgentNodeTarget = {
      canvasId: 'c1',
      nodeId: 'node-all' as CanvasNodeId,
      threadId: 'thread-all',
      agentBinding: { kind: 'internal' },
      status: 'idle',
      content: '',
    };
    vi.spyOn(agentThreadService, 'resolveFixedTarget').mockResolvedValue(
      target,
    );
    vi.spyOn(agentThreadService, 'invoke').mockImplementation(
      async (options) => ({
        binding: target.agentBinding,
        fixedTarget: target,
        signal: options.signal ?? new AbortController().signal,
        acceptance: Promise.resolve(null),
        dispose: vi.fn().mockResolvedValue(undefined),
        events: (async function* () {
          yield { type: 'done' as const, data: { message: 'complete' } };
        })(),
      }),
    );
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/rfs/c1/agent/thread-all/prompt',
        headers: {
          'content-type': 'application/json',
          'x-huabu-event-mode': 'all',
        },
        payload: JSON.stringify({ prompt: 'hello', eventMode: 'final' }),
      });

      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('event: meta');
      expect(res.body).toContain('event: done');
      expect(res.body).toContain('event: end');
    } finally {
      await app.close();
    }
  });

  it('serves symmetric GET and PUT /agent/:threadId/title with self-scoping, user protection, and 409 conflict', async () => {
    const app = await buildApp();
    try {
      const store = getCanvasStore('c1');
      const now = Date.now();
      store.write({
        canvasId: 'c1',
        title: 'Title RFS Space',
        version: 1,
        createdAt: now,
        updatedAt: now,
        state: {
          nodes: [
            {
              id: 'node-q-self',
              type: 'question',
              position: { x: 0, y: 0 },
              data: {
                label: 'Question 1',
                labelSource: 'auto',
                threadId: 'thread-self',
                agentBinding: { kind: 'internal' },
              },
            },
            {
              id: 'node-note-taken',
              type: 'note',
              position: { x: 400, y: 0 },
              data: {
                label: 'Taken topic',
              },
            },
          ],
          edges: [],
        },
      });
      store.writeNode('node-q-self', {
        nodeId: 'node-q-self',
        type: 'question',
        label: 'Question 1',
        labelSource: 'auto',
        content: 'Initial prompt',
      });
      store.writeNode('node-note-taken', {
        nodeId: 'node-note-taken',
        type: 'note',
        label: 'Taken topic',
        content: 'Existing note',
      });

      const missingGet = await app.inject({
        method: 'GET',
        url: '/rfs/c1/agent/thread-missing/title',
      });
      expect(missingGet.statusCode).toBe(404);
      expect(missingGet.json().code).toBe('thread_not_found');

      const initialGet = await app.inject({
        method: 'GET',
        url: '/rfs/c1/agent/thread-self/title',
      });
      expect(initialGet.statusCode).toBe(200);
      expect(initialGet.json()).toEqual({ title: 'Question 1' });
      expect(initialGet.json()).not.toHaveProperty('source');

      const missingHeaderPut = await app.inject({
        method: 'PUT',
        url: '/rfs/c1/agent/thread-self/title',
        headers: {
          'content-type': 'application/json',
        },
        payload: { title: 'Missing host-thread header' },
      });
      expect(missingHeaderPut.statusCode).toBe(403);
      expect(missingHeaderPut.json().code).toBe('forbidden_thread');

      const forbiddenPut = await app.inject({
        method: 'PUT',
        url: '/rfs/c1/agent/thread-self/title',
        headers: {
          'content-type': 'application/json',
          'x-huabu-host-thread-id': 'thread-other',
        },
        payload: { title: 'Cross-thread hijack' },
      });
      expect(forbiddenPut.statusCode).toBe(403);
      expect(forbiddenPut.json().code).toBe('forbidden_thread');

      const conflictPut = await app.inject({
        method: 'PUT',
        url: '/rfs/c1/agent/thread-self/title',
        headers: {
          'content-type': 'application/json',
          'x-huabu-host-thread-id': 'thread-self',
        },
        payload: { title: 'Taken topic' },
      });
      expect(conflictPut.statusCode).toBe(409);
      expect(conflictPut.json().code).toBe('label_conflict');

      const updatedPut = await app.inject({
        method: 'PUT',
        url: '/rfs/c1/agent/thread-self/title',
        headers: {
          'content-type': 'application/json',
          'x-huabu-host-thread-id': 'thread-self',
        },
        payload: { title: '  Database indexing audit  ' },
      });
      expect(updatedPut.statusCode).toBe(200);
      expect(updatedPut.json()).toEqual({
        title: 'Database indexing audit',
        updated: true,
      });

      const unchangedPut = await app.inject({
        method: 'PUT',
        url: '/rfs/c1/agent/thread-self/title',
        headers: {
          'content-type': 'application/json',
          'x-huabu-host-thread-id': 'thread-self',
        },
        payload: { title: 'Database indexing audit' },
      });
      expect(unchangedPut.statusCode).toBe(200);
      expect(unchangedPut.json()).toEqual({
        title: 'Database indexing audit',
        updated: false,
        reason: 'unchanged',
      });

      await conversationTitleService.setUserTitle(
        'c1',
        'thread-self',
        'User locked title',
      );

      const protectedPut = await app.inject({
        method: 'PUT',
        url: '/rfs/c1/agent/thread-self/title',
        headers: {
          'content-type': 'application/json',
          'x-huabu-host-thread-id': 'thread-self',
        },
        payload: { title: 'Agent attempt after user lock' },
      });
      expect(protectedPut.statusCode).toBe(200);
      expect(protectedPut.json()).toEqual({
        title: 'User locked title',
        updated: false,
        reason: 'user_title_protected',
      });
    } finally {
      await app.close();
    }
  });
});

describe('portable RFS on SQLite structured storage', () => {
  it('serves skill, upload, execute, query, snapshot, and download with no diskTree', async () => {
    const mounted = await mountTestWorkspace(
      { structured: { kind: 'sqlite' }, blobs: { kind: 'disk' } },
      'huabu-rfs-sqlite-',
    );
    const app = await buildApp();
    try {
      const canvasId = 'c-sqlite';
      const created = await mounted.storage.structured
        .spaces()
        .create({ canvasId, title: 'SQLite RFS Space' });
      if (!created.ok) throw new Error('Expected SQLite Space creation');
      expect(space(canvasId).diskTree).toBeNull();

      // Seed a Skill Frame with a child Note so `/skill` renders `<space_skill>`
      // without Disk `file=` paths.
      await mounted.storage.space(canvasId).write({
        expectedVersion: 0,
        nextRecord: {
          ...created.record,
          version: 1,
          state: {
            nodes: [
              {
                id: 'frame-skill',
                type: 'frame',
                position: { x: 0, y: -400 },
                data: {},
              },
              {
                id: 'note-skill',
                type: 'note',
                parentId: 'frame-skill',
                position: { x: 20, y: 40 },
                data: {},
              },
              {
                id: 'sketch-sqlite',
                type: 'sketch',
                position: { x: 0, y: 400 },
                style: { width: 200, height: 120 },
                data: {
                  type: 'sketch',
                  initialSize: { width: 200, height: 120 },
                  strokes: [
                    {
                      id: 's1',
                      points: [
                        [10, 10, 0.5],
                        [120, 80, 0.5],
                      ],
                      color: 'blue',
                      size: 4,
                    },
                  ],
                },
              },
            ],
            edges: [],
          },
        },
        nodeMutations: [
          {
            kind: 'put',
            nodeId: 'frame-skill',
            record: {
              nodeId: 'frame-skill',
              type: 'frame',
              label: 'skill: Safety',
              labelSource: 'user',
              content: '',
            },
          },
          {
            kind: 'put',
            nodeId: 'note-skill',
            record: {
              nodeId: 'note-skill',
              type: 'note',
              label: 'Safety Contract',
              content: 'Read before mutating.',
            },
          },
        ],
      });

      const skill = await app.inject({
        method: 'GET',
        url: `/rfs/${canvasId}/skill`,
        headers: { authorization: 'Bearer test-token' },
      });
      expect(skill.statusCode).toBe(200);
      expect(skill.body).toContain(
        '<note id="note-skill" label="Safety Contract"',
      );
      expect(skill.body).not.toContain('file=');

      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      );
      const upPng = await app.inject({
        method: 'POST',
        url: `/rfs/${canvasId}/upload/diagram.png`,
        payload: pngBytes,
      });
      expect(upPng.statusCode).toBe(201);
      const pngId = upPng.json<{ id: string }>().id;

      const upMhtml = await app.inject({
        method: 'POST',
        url: `/rfs/${canvasId}/upload/archive.mhtml`,
        payload: 'MIME-Version: 1.0\r\n\r\n<p>saved</p>',
      });
      expect(upMhtml.statusCode).toBe(201);
      const mhtmlId = upMhtml.json<{ id: string }>().id;

      const upPdf = await app.inject({
        method: 'POST',
        url: `/rfs/${canvasId}/upload/wrong.pdf`,
        payload: '%PDF-1.4',
      });
      expect(upPdf.statusCode).toBe(201);
      const pdfId = upPdf.json<{ id: string }>().id;

      const badWeb = await app.inject({
        method: 'POST',
        url: `/rfs/${canvasId}/execute`,
        headers: { 'content-type': 'application/json' },
        payload: {
          commands: [
            {
              type: 'CREATE_NODES',
              nodes: [
                {
                  nodeType: 'web',
                  position: { x: 0, y: 0 },
                  data: { label: 'Invalid Web', src: pdfId },
                },
              ],
            },
          ],
        },
      });
      expect(badWeb.statusCode).toBe(400);

      const executed = await app.inject({
        method: 'POST',
        url: `/rfs/${canvasId}/execute`,
        headers: { 'content-type': 'application/json' },
        payload: {
          commands: [
            {
              type: 'CREATE_NODES',
              nodes: [
                {
                  nodeType: 'note',
                  position: { x: 0, y: 0 },
                  data: { label: 'SQLite Note', content: 'Portable body' },
                },
                {
                  nodeType: 'image',
                  position: { x: 440, y: 0 },
                  data: { label: 'Diagram', src: pngId },
                },
                {
                  nodeType: 'web',
                  position: { x: 880, y: 0 },
                  data: { label: 'Saved Page', src: mhtmlId },
                },
              ],
            },
          ],
        },
      });
      expect(executed.statusCode).toBe(200);
      const parsedExec = rfsExecuteResponseSchema.parse(executed.json());
      const createdNoteId = parsedExec.results[0]?.nodes?.[0]?.nodeId;
      expect(createdNoteId).toEqual(expect.any(String));

      const noteDown = await app.inject({
        method: 'GET',
        url: `/rfs/${canvasId}/download/${createdNoteId}`,
      });
      expect(noteDown.statusCode).toBe(200);
      expect(noteDown.body).toContain('Portable body');
      const etag = noteDown.headers['etag'] as string;
      expect(etag).toMatch(/^".+"$/);

      const notModified = await app.inject({
        method: 'GET',
        url: `/rfs/${canvasId}/download/${createdNoteId}`,
        headers: { 'if-none-match': etag },
      });
      expect(notModified.statusCode).toBe(304);

      const artifactDown = await app.inject({
        method: 'GET',
        url: `/rfs/${canvasId}/download/${pngId}`,
      });
      expect(artifactDown.statusCode).toBe(200);
      expect(artifactDown.rawPayload).toEqual(pngBytes);

      const snapRes = await app.inject({
        method: 'POST',
        url: `/rfs/${canvasId}/query`,
        headers: { 'content-type': 'application/json' },
        payload: {
          type: 'SNAPSHOT_NODES',
          nodeIds: ['sketch-sqlite'],
          maxPixels: 512,
        },
      });
      expect(snapRes.statusCode).toBe(200);
      const snapParsed = spaceQueryResponseSchema.parse(snapRes.json());
      if (snapParsed.type !== 'SNAPSHOT_NODES') {
        throw new Error('Expected SNAPSHOT_NODES');
      }
      expect(snapParsed.result.snapshots).toHaveLength(1);
      const snapPng = await app.inject({
        method: 'GET',
        url: `/rfs/${canvasId}/download/${snapParsed.result.snapshots[0].src}`,
      });
      expect(snapPng.statusCode).toBe(200);
      expect(snapPng.rawPayload.subarray(0, 8)).toEqual(
        Buffer.from('89504e470d0a1a0a', 'hex'),
      );
    } finally {
      await app.close();
      await mounted.close();
    }
  });
});
