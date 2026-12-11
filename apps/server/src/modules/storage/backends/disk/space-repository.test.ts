// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const workspaceState = vi.hoisted(() => ({ path: '' }));

vi.mock('../../../workspace.js', () => ({
  getWorkspacePath: () => workspaceState.path,
}));

import { refreshCanvasDirIndex } from './canvas-dirs.js';
import { resetStorageCache } from './legacy/canvas-store-cache.js';
import { DiskSpaceRepository } from './space-repository.js';
import { DiskStructuredStore } from './structured-store.js';
import { toSafeFilename } from '../../../../utils/naming.js';
import { describeSpaceExtensionContract } from '../../ports/contracts/space-extension.contract.js';
import { describeSpaceRepositoryContract } from '../../ports/contracts/space-repository.contract.js';
import { beginSpaceDeleteAdmission } from '../../space-lifecycle-admission.js';

import type { CanvasFile } from '../../../canvas/persistence-types.js';

const roots: string[] = [];

function makeWorkspace(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(root);
  workspaceState.path = root;
  resetStorageCache();
  refreshCanvasDirIndex();
  return root;
}

function writeRecord(root: string, directory: string, value: unknown): void {
  const target = path.join(root, directory);
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'space.json'), JSON.stringify(value), 'utf8');
}

function record(
  canvasId: string,
  title: string | null,
  overrides: Partial<CanvasFile> = {},
): CanvasFile {
  return {
    canvasId,
    title,
    version: 0,
    state: { nodes: [], edges: [] },
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function seedSpace(
  root: string,
  canvasId: string,
  title: string | null,
  overrides: Partial<CanvasFile> = {},
): CanvasFile {
  const value = record(canvasId, title, overrides);
  writeRecord(root, toSafeFilename(title, canvasId), value);
  refreshCanvasDirIndex();
  return value;
}

afterEach(() => {
  resetStorageCache();
  refreshCanvasDirIndex();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

it('preserves a replacement owner that arrives after deletion admission', async () => {
  const root = makeWorkspace('huabu-space-delete-owner-');
  seedSpace(root, 'space-a', 'Project');
  const spaces = new DiskSpaceRepository();
  const deletion = await spaces.beginDelete({ canvasId: 'space-a' });
  if (!deletion.ok) throw new Error('Expected deletion admission');

  writeRecord(root, 'Project', record('space-b', 'Project'));
  await expect(deletion.session.finish()).resolves.toEqual({
    ok: false,
    reason: 'not-found',
  });
  expect(await spaces.listIds()).toEqual(['space-b']);
});

it('releases queued deletion admission when the Workspace changed', async () => {
  const root = makeWorkspace('huabu-space-delete-admission-');
  seedSpace(root, 'space-a', 'Project');
  const spaces = new DiskSpaceRepository();
  const release = await beginSpaceDeleteAdmission(root, 'space-a');
  const pending = spaces.beginDelete({ canvasId: 'space-a' });
  makeWorkspace('huabu-space-delete-other-workspace-');
  release();
  await expect(pending).rejects.toThrow(/inactive workspace/i);

  workspaceState.path = root;
  const retry = await spaces.beginDelete({ canvasId: 'space-a' });
  if (!retry.ok) throw new Error('Expected deletion admission to be released');
  await retry.session.abort();
});

describeSpaceRepositoryContract('Disk', () => {
  makeWorkspace('huabu-space-repository-contract-');
  const store = new DiskStructuredStore();
  return {
    repository: store.spaces(),
    read: (canvasId: string) => store.space(canvasId).read(),
    attemptMutation: (canvasId: string) =>
      store.space(canvasId).nodes.put({
        nodeId: 'delete-fence-node',
        record: {
          nodeId: 'delete-fence-node',
          type: 'note',
          label: 'Delete fence node',
          content: 'body',
        },
      }),
  };
});

describeSpaceExtensionContract('Disk', () => {
  makeWorkspace('huabu-space-extension-contract-');
  const store = new DiskStructuredStore();
  return {
    repository: store.spaces(),
    space: (canvasId: string) => store.space(canvasId),
    // An owner of a Disk namespace writes files into its directory; nothing
    // about the shape is storage's business, so the suite borrows the
    // simplest one an owner could pick.
    write: (substrate, value) => {
      if (substrate.kind !== 'disk') throw new Error('Expected Disk substrate');
      writeFileSync(path.join(substrate.directory, 'value'), value, 'utf8');
    },
    read: (substrate) => {
      if (substrate.kind !== 'disk') throw new Error('Expected Disk substrate');
      const file = path.join(substrate.directory, 'value');
      return existsSync(file) ? readFileSync(file, 'utf8') : null;
    },
  };
});

describe('DiskSpaceRepository membership', () => {
  it('refreshes external additions, deletions, and directory renames', async () => {
    const root = makeWorkspace('huabu-space-membership-refresh-');
    seedSpace(root, 'canvas-a', 'Alpha');
    const spaces = new DiskSpaceRepository();

    await expect(spaces.list()).resolves.toMatchObject([
      { canvasId: 'canvas-a', title: 'Alpha' },
    ]);

    seedSpace(root, 'canvas-b', 'Beta');
    renameSync(path.join(root, 'Beta'), path.join(root, 'Finder Beta'));
    rmSync(path.join(root, 'Alpha'), { recursive: true });

    await expect(spaces.list()).resolves.toEqual([
      {
        canvasId: 'canvas-b',
        title: 'Finder Beta',
        nodeCount: 0,
        createdAt: 1,
        updatedAt: 2,
      },
    ]);
  });

  it('coerces malformed summary fields without mutating the record', async () => {
    const root = makeWorkspace('huabu-space-membership-coercion-');
    const malformed = {
      canvasId: 'canvas-a',
      title: 42,
      version: 0,
      state: { nodes: 'invalid', edges: [] },
      createdAt: 'invalid',
    };
    writeRecord(root, 'canvas-a', malformed);
    const file = path.join(root, 'canvas-a', 'space.json');
    const before = readFileSync(file, 'utf8');
    const beforeMtime = statSync(file).mtimeMs;

    await expect(new DiskSpaceRepository().list()).resolves.toEqual([
      {
        canvasId: 'canvas-a',
        title: null,
        nodeCount: 0,
        createdAt: 0,
        updatedAt: 0,
      },
    ]);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(statSync(file).mtimeMs).toBe(beforeMtime);
  });

  it('uses a Finder-renamed directory as display title without write-back', async () => {
    const root = makeWorkspace('huabu-space-membership-finder-');
    seedSpace(root, 'canvas-a', 'Alpha');
    renameSync(path.join(root, 'Alpha'), path.join(root, 'Renamed'));
    const file = path.join(root, 'Renamed', 'space.json');
    const before = readFileSync(file, 'utf8');
    const beforeMtime = statSync(file).mtimeMs;

    await expect(new DiskSpaceRepository().list()).resolves.toMatchObject([
      { canvasId: 'canvas-a', title: 'Renamed' },
    ]);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(statSync(file).mtimeMs).toBe(beforeMtime);
  });

  it('skips directories without a Space record and rejects malformed records', async () => {
    const root = makeWorkspace('huabu-space-membership-malformed-');
    mkdirSync(path.join(root, 'unrelated'));
    const spaces = new DiskSpaceRepository();
    await expect(spaces.list()).resolves.toEqual([]);

    writeFileSync(
      path.join(root, 'unrelated', 'space.json'),
      '{broken',
      'utf8',
    );
    await expect(spaces.list()).rejects.toBeInstanceOf(SyntaxError);
  });

  it.each([
    ['a non-object record', '[]'],
    ['a record without canvasId', '{}'],
  ])('rejects %s', async (_label, contents) => {
    const root = makeWorkspace('huabu-space-membership-invalid-');
    const target = path.join(root, 'invalid');
    mkdirSync(target);
    writeFileSync(path.join(target, 'space.json'), contents, 'utf8');

    await expect(new DiskSpaceRepository().list()).rejects.toThrow(
      /Invalid Space record/,
    );
  });

  it('ignores legacy .world directories without reading or deleting them', async () => {
    const root = makeWorkspace('huabu-space-membership-legacy-world-');
    const store = new DiskStructuredStore();
    const spaces = store.spaces();
    writeRecord(root, '.world', record('legacy-world-id', 'World'));
    refreshCanvasDirIndex();

    await expect(spaces.list()).resolves.toEqual([]);
    await expect(spaces.listIds()).resolves.toEqual([]);
    await expect(store.space('legacy-world-id').read()).resolves.toBeNull();
    await expect(
      spaces.rename({ canvasId: 'legacy-world-id', title: 'Renamed' }),
    ).resolves.toEqual({ ok: false, reason: 'not-found' });
    const del = await spaces.beginDelete({ canvasId: 'legacy-world-id' });
    if (!del.ok) throw new Error('Expected session');
    await expect(del.session.finish()).resolves.toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(existsSync(path.join(root, '.world', 'space.json'))).toBe(true);

    // Even a corrupt legacy `.world/space.json` is skipped as a hidden dot-folder.
    writeFileSync(path.join(root, '.world', 'space.json'), '{broken', 'utf8');
    refreshCanvasDirIndex();
    await expect(spaces.list()).resolves.toEqual([]);
  });

  it('rejects a retained handle after the active Workspace changes', async () => {
    const firstRoot = makeWorkspace('huabu-space-membership-stale-a-');
    seedSpace(firstRoot, 'space-a', 'Space A');
    const held = new DiskSpaceRepository();
    await expect(held.listIds()).resolves.toEqual(['space-a']);

    const secondRoot = makeWorkspace('huabu-space-membership-stale-b-');
    seedSpace(secondRoot, 'space-b', 'Space B');
    await expect(held.list()).rejects.toThrow(/inactive workspace/i);
    await expect(held.listIds()).rejects.toThrow(/inactive workspace/i);
    await expect(new DiskSpaceRepository().listIds()).resolves.toEqual([
      'space-b',
    ]);
  });
});

describe('DiskSpaceRepository lifecycle', () => {
  it('persists the de-duplicated title and reports explicit delete outcomes', async () => {
    makeWorkspace('huabu-space-lifecycle-titles-');
    const spaces = new DiskSpaceRepository(() => 1);
    const first = await spaces.create({
      canvasId: 'canvas-a',
      title: 'Shared title',
    });
    const second = await spaces.create({
      canvasId: 'canvas-b',
      title: 'Shared title',
    });

    expect(first).toMatchObject({
      ok: true,
      record: { title: 'Shared title' },
    });
    expect(second).toMatchObject({
      ok: true,
      record: { title: 'Shared title (2)' },
    });
    const deletion = await spaces.beginDelete({ canvasId: 'canvas-b' });
    if (!deletion.ok) throw new Error('ordinary Space must be deletable');
    await expect(deletion.session.finish()).resolves.toEqual({
      ok: true,
      reason: 'deleted',
    });
    const missing = await spaces.beginDelete({ canvasId: 'canvas-b' });
    if (!missing.ok) throw new Error('missing Space must be cleanable');
    await expect(missing.session.finish()).resolves.toEqual({
      ok: false,
      reason: 'not-found',
    });
  });

  it('refreshes membership before allocating around an externally imported Space', async () => {
    const root = makeWorkspace('huabu-space-lifecycle-imported-');
    const spaces = new DiskSpaceRepository(() => 1);
    await spaces.create({ canvasId: 'warm-index', title: 'Warm index' });
    const importedRoot = path.join(root, 'Taken');
    mkdirSync(importedRoot, { recursive: true });
    const imported = {
      canvasId: 'external-space',
      title: 'Taken',
      version: 7,
      state: { nodes: [], edges: [] },
      createdAt: 2,
      updatedAt: 3,
    };
    writeFileSync(
      path.join(importedRoot, 'space.json'),
      JSON.stringify(imported),
      'utf8',
    );

    const created = await spaces.create({
      canvasId: 'new-space',
      title: 'Taken',
    });

    expect(created).toMatchObject({
      ok: true,
      record: { canvasId: 'new-space', title: 'Taken (2)' },
    });
    expect(
      JSON.parse(readFileSync(path.join(importedRoot, 'space.json'), 'utf8')),
    ).toEqual(imported);
  });

  it('keeps an allocated null title consistent in the record and the listing', async () => {
    makeWorkspace('huabu-space-lifecycle-null-title-');
    const spaces = new DiskSpaceRepository(() => 1);
    await spaces.create({
      canvasId: 'physical-name-owner',
      title: 'null-title-space',
    });
    const created = await spaces.create({
      canvasId: 'null-title-space',
      title: null,
    });

    expect(created).toMatchObject({ ok: true, record: { title: null } });
    await expect(spaces.list()).resolves.toContainEqual(
      expect.objectContaining({ canvasId: 'null-title-space', title: null }),
    );
  });
});
