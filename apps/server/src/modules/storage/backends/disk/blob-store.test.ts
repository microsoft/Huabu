// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const workspaceState = vi.hoisted(() => ({ path: '' }));

vi.mock('../../../workspace.js', () => ({
  getWorkspacePath: () => workspaceState.path,
  getWorkspaceKey: () => workspaceState.path,
}));

import { DiskBlobStore } from './blob-store.js';
import { canvasRoot } from './layout.js';
import { describeBlobStoreContract } from '../../ports/contracts/blob-store.contract.js';

describeBlobStoreContract('DiskBlobStore', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'huabu-blob-'));
  workspaceState.path = root;
  return {
    store: new DiskBlobStore(canvasRoot),
    canvasId: 'canvas-under-test',
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
});

/**
 * Atomic writes land in a sibling file first, which only this adapter knows
 * about. The port can prove the blob is never half-visible; only a
 * filesystem-level check can prove the sibling is always cleaned up.
 */
describe('DiskBlobStore temp file hygiene', () => {
  const canvasId = 'canvas-under-test';
  let root = '';

  const artifactsDir = (): string => path.join(root, canvasId, '.artifacts');

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'huabu-blob-temp-'));
    workspaceState.path = root;
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('cleans up after both successful and failed writes', async () => {
    const scope = new DiskBlobStore(canvasRoot).space(canvasId).artifacts;

    await scope.put('kept.bin', Buffer.from('fine'));
    await scope.put('streamed.bin', Readable.from([Buffer.from('also fine')]));

    async function* brokenBody(): AsyncGenerator<Buffer> {
      yield Buffer.from('partial');
      throw new Error('body exploded');
    }
    await expect(
      scope.put('never.bin', Readable.from(brokenBody())),
    ).rejects.toThrow(/body exploded/);

    // A leaked sibling would be invisible through the port — `list()` filters
    // them — but would accumulate on disk forever, since the port has no
    // per-key delete to remove it.
    expect(readdirSync(artifactsDir()).sort()).toEqual([
      'kept.bin',
      'streamed.bin',
    ]);
  });

  it('cleans up siblings from concurrent writers to one key', async () => {
    const scope = new DiskBlobStore(canvasRoot).space(
      'concurrent-canvas',
    ).artifacts;

    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        scope.put('hot.bin', Buffer.alloc(1024 * (i + 1), String(i))),
      ),
    );

    expect(
      readdirSync(path.join(root, 'concurrent-canvas', '.artifacts')),
    ).toEqual(['hot.bin']);
  });

  it('binds in-flight paths to their original workspace and rejects a held scope after activation', async () => {
    const otherRoot = mkdtempSync(path.join(tmpdir(), 'huabu-blob-switched-'));
    const scope = new DiskBlobStore(canvasRoot).space(canvasId).artifacts;
    let signalStarted = (): void => {};
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let releaseBody = (): void => {};
    const bodyReleased = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });

    async function* slowBody(): AsyncGenerator<Buffer> {
      signalStarted();
      yield Buffer.from('bound ');
      await bodyReleased;
      yield Buffer.from('bytes');
    }

    try {
      const writing = scope.put('bound.bin', Readable.from(slowBody()));
      await started;
      workspaceState.path = otherRoot;
      releaseBody();
      await writing;

      expect(
        readFileSync(path.join(root, canvasId, '.artifacts', 'bound.bin')),
      ).toEqual(Buffer.from('bound bytes'));
      expect(existsSync(path.join(otherRoot, canvasId))).toBe(false);

      await expect(scope.read('bound.bin')).rejects.toThrow(
        /inactive workspace/,
      );
      await expect(scope.deleteAll()).rejects.toThrow(/inactive workspace/);
    } finally {
      workspaceState.path = root;
      rmSync(otherRoot, { recursive: true, force: true });
    }
  });
});

describe('DiskBlobStore moves between areas', () => {
  const canvasId = 'canvas-under-test';
  let root = '';

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'huabu-blob-move-'));
    workspaceState.path = root;
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('renames a blob that is unchanged, and counts the move as a write', async () => {
    const { artifacts, held } = new DiskBlobStore(canvasRoot).space(canvasId);
    await artifacts.put('moves.bin', Buffer.from('bytes'));
    const looked = await artifacts.head('moves.bin');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(await artifacts.canMoveTo?.('held')).toBe(true);
    expect(
      await artifacts.moveIfUnchanged?.(
        'moves.bin',
        looked?.updatedAt ?? 0,
        'held',
      ),
    ).toBe(true);

    expect(await artifacts.head('moves.bin')).toBeNull();
    expect(await held.read('moves.bin')).toEqual(Buffer.from('bytes'));
    expect((await held.head('moves.bin'))?.updatedAt).toBeGreaterThan(
      looked?.updatedAt ?? 0,
    );
    // The probe leaves nothing behind in either area.
    expect(readdirSync(path.join(root, canvasId, '.held'))).toEqual([
      'moves.bin',
    ]);
    expect(readdirSync(path.join(root, canvasId, '.artifacts'))).toEqual([]);
  });

  it('leaves a blob that was written since, or is gone', async () => {
    const { artifacts, held } = new DiskBlobStore(canvasRoot).space(canvasId);
    await artifacts.put('stale.bin', Buffer.from('one'));

    expect(await artifacts.moveIfUnchanged?.('stale.bin', 1, 'held')).toBe(
      false,
    );
    expect(await artifacts.read('stale.bin')).toEqual(Buffer.from('one'));
    expect(await held.head('stale.bin')).toBeNull();
    expect(await artifacts.moveIfUnchanged?.('none.bin', 1, 'held')).toBe(
      false,
    );
  });
});
