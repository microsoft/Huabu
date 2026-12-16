// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { InMemoryBubbleStore } from '@octostaff/bubble';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { migrateSpaceGrants } from './bubble.js';
import { describeSeveralPeople, host } from './multi-user.scenarios.js';
import { storageResourceDirectory } from './resources.js';
import { canvasJsonPath } from '../storage/backends/disk/layout.js';
import {
  closeStorage,
  createSpace,
  getWorkspaceRepository,
  openWorkspace,
  resetStorageCache,
  workspaceDirectory,
} from '../storage/index.js';
import { runInWorkspace } from '../workspace/context.js';
import {
  getProcessWorkspaceHandle,
  initWorkspaceFromEnv,
  setWorkspacePath,
} from '../workspace.js';

import type * as WorkspaceActivationModule from '../workspace-activation.js';
import type * as WorkspaceModule from '../workspace.js';
import type * as FsModule from 'node:fs';

// Lets a test take away the Server's own Workspace, as on a fresh Disk
// install whose administrator has yet to pick a folder.
const processWorkspace = vi.hoisted(() => ({ hidden: false }));
const scans = vi.hoisted(() => ({ path: '', count: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  return {
    ...actual,
    readdirSync: new Proxy(actual.readdirSync, {
      apply(target, thisArg, args) {
        if (args[0] === scans.path) scans.count++;
        return Reflect.apply(target, thisArg, args);
      },
    }),
  };
});
vi.mock('../workspace.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkspaceModule>();
  return {
    ...actual,
    getProcessWorkspaceHandle: () =>
      processWorkspace.hidden ? null : actual.getProcessWorkspaceHandle(),
  };
});

// Folder preparation runs in-process here instead of in its worker.
vi.mock('../workspace-activation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof WorkspaceActivationModule>();
  const { prepareWorkspaceOnDisk } = await import('../workspace-prepare.js');
  const workspace = await import('../workspace.js');
  return {
    ...actual,
    runWorkspacePreparation: async (workspacePath: string) => {
      prepareWorkspaceOnDisk(workspacePath);
    },
    prepareWorkspacePath: async (newPath: string) => {
      const resolved = workspace.resolveWorkspacePath(newPath);
      prepareWorkspaceOnDisk(resolved);
      return resolved;
    },
    activateWorkspacePath: async (newPath: string) => {
      const reservation = workspace.beginWorkspaceActivation(newPath);
      try {
        prepareWorkspaceOnDisk(reservation.workspacePath);
        reservation.commit();
      } finally {
        reservation.release();
      }
    },
  };
});

let tmp: string;
let previousDataDir: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'huabu-multi-user-'));
  previousDataDir = process.env.HUABU_DATA_DIR;
  process.env.HUABU_DATA_DIR = join(tmp, 'data');
  mkdirSync(join(tmp, 'server'));
  resetStorageCache();
  // The Server's own Workspace, where the administrator lands.
  setWorkspacePath(join(tmp, 'server'));
});
afterEach(async () => {
  processWorkspace.hidden = false;
  scans.path = '';
  await closeStorage();
  if (previousDataDir === undefined) delete process.env.HUABU_DATA_DIR;
  else process.env.HUABU_DATA_DIR = previousDataDir;
  resetStorageCache();
  rmSync(tmp, { recursive: true, force: true });
});

describeSeveralPeople('Disk', () => tmp);

it('omits children with unavailable ancestry from a viewer catalogue', async () => {
  const { call, store, workspaceOf } = await host();
  const workspaceId = await workspaceOf('carol');
  const parent = (
    await call('carol', 'POST', '/api/canvas', { title: 'Parent' })
  ).body.canvasId as string;
  const children: string[] = [];
  for (let i = 0; i < 5; i++) {
    children.push(
      (
        await call('carol', 'POST', `/api/canvas/${parent}/children`, {
          title: `Child ${i}`,
        })
      ).body.canvasId as string,
    );
  }
  const healthy = (
    await call('carol', 'POST', '/api/canvas', { title: 'Healthy' })
  ).body.canvasId as string;
  await store.grants.add({
    target: { type: 'huabu.workspace', id: workspaceId },
    principalId: 'dave',
    role: 'huabu.workspace.viewer',
    grantedByPrincipalId: 'carol',
  });
  await call('dave', 'POST', `/api/workspaces/${workspaceId}/activate`);
  const workspace = await getWorkspaceRepository().get(workspaceId);
  if (!workspace) throw new Error('Workspace not found');
  const scope = await openWorkspace(workspace);
  const record = await runInWorkspace(scope, () => canvasJsonPath(parent));
  const saved = readFileSync(record);
  writeFileSync(record, '{broken');

  if (!scope.path) throw new Error('Workspace path not found');
  scans.path = scope.path;
  scans.count = 0;
  const partial = await call('dave', 'GET', '/api/canvas');
  expect(scans.count).toBeGreaterThanOrEqual(1);
  expect(scans.count).toBeLessThanOrEqual(2);
  scans.path = '';
  expect(partial.status).toBe(200);
  expect(
    partial.body.canvases.map((item: { canvasId: string }) => item.canvasId),
  ).toEqual([healthy]);
  expect(
    (await call('dave', 'GET', `/api/canvas/${children[0]}`)).status,
  ).toBeGreaterThanOrEqual(400);

  writeFileSync(record, saved);
  const restored = await call('dave', 'GET', '/api/canvas');
  expect(restored.status).toBe(200);
  expect(
    restored.body.canvases.map((item: { canvasId: string }) => item.canvasId),
  ).toEqual(expect.arrayContaining([parent, ...children, healthy]));
});

it('lists only allowed Workspace manifests even when an unrelated manifest is corrupt', async () => {
  const { call, workspaceOf } = await host();
  const carolWs = await workspaceOf('carol');
  const side = (
    await call('carol', 'POST', '/api/workspaces', { name: 'Side' })
  ).body.workspaceId as string;
  const expected = (await getWorkspaceRepository().list())
    .filter((w) => [carolWs, side].includes(w.workspaceId))
    .map((w) => w.workspaceId);
  writeFileSync(join(tmp, 'server', '.workspace.json'), '{broken');
  const response = await call('carol', 'GET', '/api/workspaces');
  expect(response.status).toBe(200);
  expect(
    response.body.map((w: { workspaceId: string }) => w.workspaceId),
  ).toEqual(expected);
  expect(
    (await call('admin', 'GET', '/api/workspaces')).status,
  ).toBeGreaterThanOrEqual(500);
});

it("never lands an administrator in a member's Workspace while the Server has none of its own", async () => {
  processWorkspace.hidden = true;
  const { call, workspaceOf, spacesOf } = await host();
  const carolWs = await workspaceOf('carol');
  await call('carol', 'POST', '/api/canvas', { title: 'carol notes' });

  // The administrator is asked to choose instead of being put in carol's.
  const state = (await call('admin', 'GET', '/api/workspace')).body;
  expect(state).toMatchObject({ configured: false, workspaceId: null });
  expect(
    (await call('admin', 'POST', '/api/canvas', { title: 'admin secret' }))
      .status,
  ).toBeGreaterThanOrEqual(400);
  expect(await spacesOf('carol')).toEqual(['carol notes']);

  // Choosing a Workspace explicitly still works.
  await call('admin', 'POST', `/api/workspaces/${carolWs}/activate`);
  expect(await workspaceOf('admin')).toBe(carolWs);
});

it('preserves legacy ownership while a registered Disk Workspace is offline, then migrates it on recovery', async () => {
  const store = new InMemoryBubbleStore();
  await createSpace('canvas-legacy', 'Legacy');
  await store.grants.add({
    target: { type: 'huabu.space', id: 'canvas-legacy' },
    principalId: 'carol',
    role: 'huabu.space.owner',
    grantedByPrincipalId: null,
  });
  renameSync(join(tmp, 'server'), join(tmp, 'offline'));
  await migrateSpaceGrants(store, storageResourceDirectory);
  expect((await store.grants.list()).map((grant) => grant.target)).toEqual([
    { type: 'huabu.space', id: 'canvas-legacy' },
  ]);
  renameSync(join(tmp, 'offline'), join(tmp, 'server'));
  await migrateSpaceGrants(store, storageResourceDirectory);
  expect((await store.grants.list()).map((grant) => grant.target)).toEqual([
    { type: 'huabu.space', id: expect.stringMatching(/:canvas-legacy$/) },
  ]);
});

it('propagates a Space read failure without removing its legacy ownership grant', async () => {
  const store = new InMemoryBubbleStore();
  await createSpace('canvas-legacy', 'Legacy');
  await store.grants.add({
    target: { type: 'huabu.space', id: 'canvas-legacy' },
    principalId: 'carol',
    role: 'huabu.space.owner',
    grantedByPrincipalId: null,
  });
  const recordPath = canvasJsonPath('canvas-legacy');
  rmSync(recordPath);
  mkdirSync(recordPath);
  await expect(
    migrateSpaceGrants(store, storageResourceDirectory),
  ).rejects.toThrow();
  expect((await store.grants.list()).map((grant) => grant.target)).toEqual([
    { type: 'huabu.space', id: 'canvas-legacy' },
  ]);
});

it('keeps every Bubble member in the Workspace managed mode locks', async () => {
  const serverWs = getProcessWorkspaceHandle()!.workspaceId;
  const previous = process.env.HUABU_WORKSPACE;
  process.env.HUABU_WORKSPACE = join(tmp, 'locked');
  mkdirSync(join(tmp, 'locked'));
  try {
    initWorkspaceFromEnv();
    const locked = getProcessWorkspaceHandle()!.workspaceId;
    const registered = async () =>
      (await getWorkspaceRepository().list()).map((w) => w.workspaceId).sort();
    const before = await registered();
    const { call, store, workspaceOf } = await host();

    // No personal Workspace is made beside the locked one.
    expect(await workspaceOf('carol')).toBe(locked);
    expect(await registered()).toEqual(before);

    // A grant elsewhere neither moves a member nor lets them switch there.
    await store.grants.add({
      target: { type: 'huabu.workspace', id: serverWs },
      principalId: 'dave',
      role: 'huabu.workspace.owner',
      grantedByPrincipalId: null,
    });
    expect(await workspaceOf('dave')).toBe(locked);
    expect(
      (await call('dave', 'POST', `/api/workspaces/${serverWs}/activate`))
        .status,
    ).toBe(403);
    expect(await workspaceOf('dave')).toBe(locked);
    expect(
      (await call('dave', 'GET', '/api/workspace')).body.capabilities,
    ).toMatchObject({ canChangeWorkspace: false });

    // An administrator sees only the locked Workspace, as in local mode.
    expect(
      (await call('admin', 'GET', '/api/workspaces')).body.map(
        (w: { workspaceId: string }) => w.workspaceId,
      ),
    ).toEqual([locked]);
  } finally {
    if (previous === undefined) delete process.env.HUABU_WORKSPACE;
    else process.env.HUABU_WORKSPACE = previous;
    initWorkspaceFromEnv();
  }
});

it("moves the process Workspace for a Bubble administrator's folder change, and only for that", async () => {
  const serverWs = getProcessWorkspaceHandle()!.workspaceId;
  const { call, workspaceOf } = await host();
  const mine = (
    await call('admin', 'POST', '/api/workspaces', { name: 'Mine' })
  ).body.workspaceId as string;
  await call('admin', 'POST', `/api/workspaces/${mine}/activate`);
  expect(await workspaceOf('admin')).toBe(mine);

  // Registering their current Workspace's moved folder moves nothing else.
  const moved = join(tmp, 'moved');
  renameSync(workspaceDirectory(mine)!, moved);
  expect(
    (await call('admin', 'POST', '/api/workspaces', { path: moved })).status,
  ).toBeLessThan(300);
  expect(getProcessWorkspaceHandle()!.workspaceId).toBe(serverWs);
  expect(workspaceDirectory(mine)).toBe(moved);

  // Picking a folder moves the process there, and its picker with it.
  mkdirSync(join(tmp, 'picked'));
  const put = await call('admin', 'PUT', '/api/workspace', {
    path: join(tmp, 'picked'),
  });
  expect(put.status).toBe(200);
  const picked = getProcessWorkspaceHandle()!.workspaceId;
  expect(picked).not.toBe(serverWs);
  expect(put.body.workspaceId).toBe(picked);
  expect(await workspaceOf('admin')).toBe(picked);
});

it("resolves Spaces of the call's own Workspace without looking it up again", async () => {
  const workspace = getProcessWorkspaceHandle()!;
  const ids = ['one', 'two', 'three'];
  for (const id of ids) await createSpace(id, id);
  const scope = await openWorkspace(workspace);
  const get = vi.spyOn(getWorkspaceRepository(), 'get');
  try {
    const parents = await runInWorkspace(scope, () =>
      Promise.all(
        ids.map((id) =>
          storageResourceDirectory.spaceParent(workspace.workspaceId, id),
        ),
      ),
    );
    expect(parents).toEqual(
      ids.map(() => ({ type: 'workspace', id: workspace.workspaceId })),
    );
    expect(get).not.toHaveBeenCalled();
  } finally {
    get.mockRestore();
  }
});
