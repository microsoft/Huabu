// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, expect, it } from 'vitest';

import { activateWorkspace, createNamedWorkspace } from './storage.js';
import { mountTestWorkspace, type MountedTestStorage } from './testing.js';
import {
  acquireWorkspaceOperationLease,
  getWorkspaceHandle,
  WorkspaceOperationInProgressError,
} from '../workspace.js';

let mounted: MountedTestStorage | null = null;

afterEach(async () => {
  await mounted?.close();
  mounted = null;
});

it('keeps SQLite scope unchanged when a lease refuses activation', async () => {
  mounted = await mountTestWorkspace({
    structured: { kind: 'sqlite' },
    blobs: { kind: 'disk' },
  });
  const original = getWorkspaceHandle();
  const spaces = mounted.storage.structured.spaces();
  expect(
    (await spaces.create({ canvasId: 'original-space', title: 'Original' })).ok,
  ).toBe(true);
  const target = await createNamedWorkspace('Target');
  const lease = acquireWorkspaceOperationLease();
  const secondLease = acquireWorkspaceOperationLease();

  try {
    expect(lease.workspaceKey).toBe(`workspace:${original?.workspaceId}`);
    await expect(activateWorkspace(target)).rejects.toThrow(
      WorkspaceOperationInProgressError,
    );
    expect(getWorkspaceHandle()).toEqual(original);
    // Both retained handles and newly resolved handles must still serve the
    // original Workspace; checking only process identity misses a split scope.
    expect((await spaces.list()).map((space) => space.canvasId)).toEqual([
      'original-space',
    ]);
    expect(
      (await mounted.storage.structured.spaces().list()).map(
        (space) => space.canvasId,
      ),
    ).toEqual(['original-space']);
    lease.release();
    lease.release();
    // Releasing one holder twice must not release the other holder's lease.
    await expect(activateWorkspace(target)).rejects.toThrow(
      WorkspaceOperationInProgressError,
    );
    expect(
      (
        await mounted.storage.structured.spaces().create({
          canvasId: 'after-refusal',
          title: 'Written after refused switch',
        })
      ).ok,
    ).toBe(true);
  } finally {
    lease.release();
    secondLease.release();
  }

  await activateWorkspace(target);
  expect(getWorkspaceHandle()).toEqual(target);
  expect(await mounted.storage.structured.spaces().list()).toEqual([]);
  if (!original) throw new Error('Expected original Workspace');
  await activateWorkspace(original);
  expect(
    (await mounted.storage.structured.spaces().list())
      .map((space) => space.canvasId)
      .sort(),
  ).toEqual(['after-refusal', 'original-space']);
});
