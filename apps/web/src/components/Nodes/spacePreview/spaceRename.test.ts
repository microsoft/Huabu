// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/api/_client';
import { useWorkspaceStore } from '@/store/workspaceStore';

import { renameSpaceTitle, resolveSpaceRenameAccess } from './spaceRename';

const mocks = vi.hoisted(() => ({ rename: vi.fn() }));

vi.mock('@/api/spaceCard', () => ({ renameSpace: mocks.rename }));
vi.mock('./useSpaceCardActivity', () => ({
  refreshSpaceCardActivity: vi.fn(),
  useSpaceCardActivity: vi.fn(),
}));

const refreshSpaceTitles = vi.fn();

function titleOf(id: string) {
  return useWorkspaceStore.getState().spaceTitles[id];
}

beforeEach(() => {
  mocks.rename.mockReset();
  refreshSpaceTitles.mockReset();
  useWorkspaceStore.setState({
    workspaceId: 'w1',
    isReady: true,
    isSyncing: false,
    spaceTitles: { a: 'Old' },
    refreshSpaceTitles,
  });
});

describe('renameSpaceTitle', () => {
  it('shows the new title at once and confirms it with the server title', async () => {
    let settle!: (value: { title: string; updatedAt: number }) => void;
    mocks.rename.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );

    const pending = renameSpaceTitle('a', 'New', 'Old');
    expect(titleOf('a')).toBe('New');

    settle({ title: 'New (server)', updatedAt: 1 });
    await expect(pending).resolves.toEqual({
      ok: true,
      title: 'New (server)',
    });
    expect(mocks.rename).toHaveBeenCalledWith('a', {
      title: 'New',
      expectedTitle: 'Old',
    });
    expect(titleOf('a')).toBe('New (server)');
  });

  it.each([
    ['CANVAS_TITLE_CONFLICT', 'conflict'],
    ['SPACE_TITLE_CHANGED', 'changed'],
    ['SOMETHING_ELSE', 'failed'],
  ])('rolls back and reports %s as %s', async (code, reason) => {
    mocks.rename.mockRejectedValue(new ApiError(409, { code }, 'fallback'));

    await expect(renameSpaceTitle('a', 'New', 'Old')).resolves.toEqual({
      ok: false,
      reason,
    });
    expect(titleOf('a')).toBe('Old');
    expect(refreshSpaceTitles).toHaveBeenCalledWith(['a']);
  });

  it('rolls back on a network error too, rather than keeping an unsaved name', async () => {
    mocks.rename.mockRejectedValue(new Error('offline'));

    await expect(renameSpaceTitle('a', 'New', 'Old')).resolves.toEqual({
      ok: false,
      reason: 'failed',
    });
    expect(titleOf('a')).toBe('Old');
  });

  it('does not undo a newer title that arrived while the request was open', async () => {
    mocks.rename.mockImplementation(() => {
      useWorkspaceStore.getState().setSpaceTitle('a', 'From sync');
      return Promise.reject(new Error('offline'));
    });

    await renameSpaceTitle('a', 'New', 'Old');
    expect(titleOf('a')).toBe('From sync');
  });

  it('leaves the cache alone if the workspace changed during the request', async () => {
    mocks.rename.mockImplementation(() => {
      useWorkspaceStore.setState({
        workspaceId: 'w2',
        spaceTitles: { a: 'X' },
      });
      return Promise.reject(new Error('offline'));
    });

    await renameSpaceTitle('a', 'New', 'Old');
    expect(titleOf('a')).toBe('X');
    expect(refreshSpaceTitles).not.toHaveBeenCalled();
  });
});

describe('resolveSpaceRenameAccess', () => {
  const base = {
    targetStatus: 'ready' as const,
    snapshot: undefined,
    bubble: false,
    locked: false,
    targetCanvasId: 'a',
    worldId: 'world',
  };

  it('needs a ready target that is neither locked nor the World', () => {
    expect(resolveSpaceRenameAccess(base)).toBe(true);
    expect(resolveSpaceRenameAccess({ ...base, targetStatus: 'loading' })).toBe(
      false,
    );
    expect(resolveSpaceRenameAccess({ ...base, locked: true })).toBe(false);
    expect(resolveSpaceRenameAccess({ ...base, targetCanvasId: 'world' })).toBe(
      false,
    );
  });

  it('follows the target manage permission, defaulting by provider', () => {
    const ready = (manage?: boolean) =>
      ({ status: 'ready', access: { manage } }) as never;
    expect(resolveSpaceRenameAccess({ ...base, snapshot: ready(false) })).toBe(
      false,
    );
    expect(resolveSpaceRenameAccess({ ...base, snapshot: ready(true) })).toBe(
      true,
    );
    expect(
      resolveSpaceRenameAccess({
        ...base,
        bubble: true,
        snapshot: ready(undefined),
      }),
    ).toBe(false);
    expect(resolveSpaceRenameAccess({ ...base, bubble: true })).toBe(false);
  });
});
