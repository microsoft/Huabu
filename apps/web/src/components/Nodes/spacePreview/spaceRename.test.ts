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

  it('rejects a rename built on a stale title without writing or calling the server', async () => {
    useWorkspaceStore.setState({ spaceTitles: { a: 'Changed elsewhere' } });

    await expect(renameSpaceTitle('a', 'New', 'Old')).resolves.toEqual({
      ok: false,
      reason: 'changed',
    });
    expect(mocks.rename).not.toHaveBeenCalled();
    expect(titleOf('a')).toBe('Changed elsewhere');
  });

  it('never restores an unsaved title when overlapping renames both fail', async () => {
    mocks.rename.mockRejectedValue(new Error('offline'));

    // The second call is made while the first is still in flight, so it sees
    // the first's unsaved optimistic title as the current one.
    const first = renameSpaceTitle('a', 'First', 'Old');
    const second = renameSpaceTitle('a', 'Second', titleOf('a') ?? null);
    await Promise.all([first, second]);

    expect(titleOf('a')).toBe('Old');
    expect(mocks.rename.mock.calls.map(([, body]) => body)).toEqual([
      { title: 'First', expectedTitle: 'Old' },
      // Based on what the first left behind, not on its unsaved title.
      { title: 'Second', expectedTitle: 'Old' },
    ]);
  });

  it('rejects a stale edit instead of rebasing it onto a rename that is pending', async () => {
    let settle!: (value: { title: string; updatedAt: number }) => void;
    mocks.rename.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );

    const first = renameSpaceTitle('a', 'First', 'Old');
    // An editor opened on "Old" submits while "First" is still pending.
    await expect(renameSpaceTitle('a', 'Stale', 'Old')).resolves.toEqual({
      ok: false,
      reason: 'changed',
    });
    settle({ title: 'First', updatedAt: 1 });
    await first;

    expect(mocks.rename).toHaveBeenCalledTimes(1);
    expect(titleOf('a')).toBe('First');
  });

  it('drops a queued rename if the workspace changed before it ran', async () => {
    let settle!: (value: { title: string; updatedAt: number }) => void;
    mocks.rename.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );

    const first = renameSpaceTitle('a', 'First', 'Old');
    const second = renameSpaceTitle('a', 'Second', titleOf('a') ?? null);
    // Switch workspace while the first request is still open.
    useWorkspaceStore.setState({ workspaceId: 'w2', spaceTitles: { a: 'X' } });
    settle({ title: 'First', updatedAt: 1 });

    await first;
    await expect(second).resolves.toEqual({ ok: false, reason: 'failed' });
    expect(mocks.rename).toHaveBeenCalledTimes(1);
    expect(titleOf('a')).toBe('X');
  });

  it("rejects a queued rename when another client's title arrived before the earlier one failed", async () => {
    let fail!: (reason: unknown) => void;
    mocks.rename.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );

    const first = renameSpaceTitle('a', 'First', 'Old');
    const second = renameSpaceTitle('a', 'Second', titleOf('a') ?? null);
    // Sync delivers a rename made on another client, then the first fails
    // because the server saw that title.
    useWorkspaceStore.getState().setSpaceTitle('a', 'Other');
    fail(new ApiError(409, { code: 'SPACE_TITLE_CHANGED' }, 'changed'));

    await expect(first).resolves.toEqual({ ok: false, reason: 'changed' });
    await expect(second).resolves.toEqual({ ok: false, reason: 'changed' });
    // "Second" must never reach the server, and "Other" must survive.
    expect(mocks.rename).toHaveBeenCalledTimes(1);
    expect(titleOf('a')).toBe('Other');
  });

  it('keeps rejecting every rename queued behind one that was rejected as changed', async () => {
    let fail!: (reason: unknown) => void;
    mocks.rename.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );

    const first = renameSpaceTitle('a', 'First', 'Old');
    const second = renameSpaceTitle('a', 'Second', titleOf('a') ?? null);
    const third = renameSpaceTitle('a', 'Third', titleOf('a') ?? null);
    useWorkspaceStore.getState().setSpaceTitle('a', 'Other');
    fail(new Error('offline'));

    await Promise.all([first, second, third]);
    await expect(second).resolves.toEqual({ ok: false, reason: 'changed' });
    await expect(third).resolves.toEqual({ ok: false, reason: 'changed' });
    expect(mocks.rename).toHaveBeenCalledTimes(1);
    expect(titleOf('a')).toBe('Other');
  });

  it('does not queue a rename behind a pending one from another workspace', async () => {
    let settle!: (value: { title: string; updatedAt: number }) => void;
    mocks.rename.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    mocks.rename.mockResolvedValueOnce({ title: 'Renamed', updatedAt: 1 });

    const inFirstWorkspace = renameSpaceTitle('a', 'First', 'Old');
    // Switch to a workspace that happens to hold a Space with the same ID.
    useWorkspaceStore.setState({ workspaceId: 'w2', spaceTitles: { a: 'X' } });

    await expect(renameSpaceTitle('a', 'Renamed', 'X')).resolves.toEqual({
      ok: true,
      title: 'Renamed',
    });
    expect(mocks.rename).toHaveBeenLastCalledWith('a', {
      title: 'Renamed',
      expectedTitle: 'X',
    });

    settle({ title: 'First', updatedAt: 1 });
    await inFirstWorkspace;
    expect(titleOf('a')).toBe('Renamed');
  });

  it('lets a later rename build on an earlier one that succeeded', async () => {
    mocks.rename.mockImplementation(
      async (_id: string, body: { title: string }) => ({
        title: body.title,
        updatedAt: 1,
      }),
    );

    const first = renameSpaceTitle('a', 'First', 'Old');
    const second = renameSpaceTitle('a', 'Second', titleOf('a') ?? null);
    await Promise.all([first, second]);

    expect(titleOf('a')).toBe('Second');
    expect(mocks.rename.mock.calls.map(([, body]) => body)).toEqual([
      { title: 'First', expectedTitle: 'Old' },
      { title: 'Second', expectedTitle: 'First' },
    ]);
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
