// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { existsSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { createId } from '@huabu/shared';

import { describeDispatchStoreContract } from './dispatch-store.contract.js';
import { dispatchStore } from './dispatch-store.js';
import { diskSpaceDispatchesPath } from '../../storage/backends/disk/data-dir.js';
import { createSpace } from '../../storage/index.js';
import {
  PRODUCT_STORAGE_PROFILES,
  describeProfile,
  mountTestWorkspace,
} from '../../storage/testing.js';
import { getWorkspaceHandle } from '../../workspace.js';

// The profiles that need no service; the rest run in `dispatch-store.remote.test.ts`.
for (const profile of PRODUCT_STORAGE_PROFILES)
  describeDispatchStoreContract(profile);

describe('dispatch store on Disk', () => {
  const disk = PRODUCT_STORAGE_PROFILES.find(
    (profile) => profile.structured.kind === 'disk',
  );
  it(`keeps its table in the Server's own SQLite file, not in a Workspace folder (${disk ? describeProfile(disk) : ''})`, async () => {
    if (!disk) throw new Error('No Disk profile');
    const mounted = await mountTestWorkspace(disk, 'dispatch-disk-');
    try {
      const canvasId = createId('canvas');
      await createSpace(canvasId, 'Disk');
      await dispatchStore.add(
        {
          requestId: 'r1',
          canvasId,
          turn: { content: 'x' },
          placement: { x: 0, y: 0 },
          sourceNodeIds: [],
          agentBinding: { kind: 'internal' },
        },
        {
          workspaceId: getWorkspaceHandle()?.workspaceId ?? '',
          owner: null,
          routerProfileId: null,
        },
      );
      expect(existsSync(diskSpaceDispatchesPath())).toBe(true);
      expect(diskSpaceDispatchesPath()).not.toContain(mounted.workspacePath);
    } finally {
      await mounted.close();
    }
  });
});
