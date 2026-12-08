// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ApiError } from '@/api/_client';
import { renameSpace } from '@/api/spaceCard';
import { useIdentityStore } from '@/store/identityStore';
import { useWorkspaceStore } from '@/store/workspaceStore';

import {
  refreshSpaceCardActivity,
  useSpaceCardActivity,
} from './useSpaceCardActivity';
import { useSpaceShortcutTarget } from './useSpaceShortcutTarget';

import type { SpaceCardSnapshot } from '@huabu/shared';

export type SpaceRenameFailure = 'conflict' | 'changed' | 'failed';

export type SpaceRenameResult =
  | { ok: true; title: string | null }
  | { ok: false; reason: SpaceRenameFailure };

/** i18n key that explains each failure; shared by every rename surface. */
export const SPACE_RENAME_ERROR_KEY = {
  conflict: 'spacePreview.nameConflict',
  changed: 'spacePreview.nameChanged',
  failed: 'spacePreview.renameFailed',
} as const satisfies Record<SpaceRenameFailure, string>;

/**
 * What a settled rename leaves behind. `baseline` is the title the Space
 * should hold now if nothing else touched it: the server's title after a
 * success, the restored title after a failure. A rename queued behind this one
 * may continue only from that baseline.
 */
interface SettledRename {
  result: SpaceRenameResult;
  baseline: string | null;
}

/**
 * Pending rename per Space; each new rename waits for the previous one. Keyed
 * by workspace as well as Space ID, so workspaces never queue behind, or are
 * judged against, each other's renames.
 */
const renameQueue = new Map<string, Promise<SettledRename>>();
const queueKey = (workspaceId: string | null, canvasId: string) =>
  `${workspaceId ?? ''}\u0000${canvasId}`;

/**
 * The one place a Space's title is renamed. It updates the shared
 * `spaceTitles` cache optimistically, so every surface that shows the name
 * (card, Layers, tabs, ...) changes at once instead of flashing the old title
 * until the server answers, then confirms with the server's title or, if the
 * request fails, restores the title the cache held before the write.
 *
 * Renames of one Space run one at a time. Otherwise a second rename started
 * while the first is in flight would take the first's unsaved title as its
 * baseline, and a double failure would roll back to a name never saved.
 * `expectedTitle` is the title the caller last saw and must equal what the
 * cache holds when the rename is requested (while another rename is pending,
 * that is its optimistic title). Anything else is a stale edit and is
 * rejected before it is queued, rather than overwriting a newer title. Once
 * queued, a rename continues only from the earlier rename's own outcome (its
 * confirmed title, or the title it restored). If the cache holds anything else
 * by then, another client's title arrived in between and the rename is
 * rejected as `changed` rather than overwriting it. It is dropped as well if
 * the workspace changed in the meantime.
 */
export function renameSpaceTitle(
  canvasId: string,
  title: string,
  expectedTitle: string | null,
): Promise<SpaceRenameResult> {
  const start = useWorkspaceStore.getState();
  if (expectedTitle !== (start.spaceTitles[canvasId] ?? null)) {
    return Promise.resolve({ ok: false, reason: 'changed' });
  }
  const { workspaceId } = start;
  const key = queueKey(workspaceId, canvasId);
  const earlier = renameQueue.get(key);
  // With nothing in flight, start now so the optimistic title is written
  // synchronously, before the caller's next line.
  const run = earlier
    ? earlier.then((previous) =>
        applyRename(canvasId, title, workspaceId, previous.baseline),
      )
    : applyRename(canvasId, title, workspaceId, undefined);
  const tail = run.finally(() => {
    if (renameQueue.get(key) === tail) renameQueue.delete(key);
  });
  renameQueue.set(key, tail);
  return run.then((settled) => settled.result);
}

async function applyRename(
  canvasId: string,
  title: string,
  workspaceId: string | null,
  // Baseline left by the rename queued ahead of this one, if any.
  lineage: string | null | undefined,
): Promise<SettledRename> {
  const start = useWorkspaceStore.getState();
  const before = start.spaceTitles[canvasId] ?? null;
  // When nothing is written, pass the lineage on unchanged so a rename queued
  // behind this one is judged against the same baseline instead of accepting
  // whatever the cache holds.
  const carried = lineage === undefined ? before : lineage;
  // The workspace the rename was requested in is gone (or switching): writing
  // now could rename a different Space that happens to share the ID.
  if (start.workspaceId !== workspaceId || start.isSyncing) {
    return { result: { ok: false, reason: 'failed' }, baseline: carried };
  }
  if (lineage !== undefined && before !== lineage) {
    return { result: { ok: false, reason: 'changed' }, baseline: carried };
  }
  const expectedTitle = before;
  // A workspace switch mid-request must not write into the new workspace.
  const sameWorkspace = () => {
    const current = useWorkspaceStore.getState();
    return current.workspaceId === workspaceId && !current.isSyncing
      ? current
      : null;
  };
  start.setSpaceTitle(canvasId, title);
  try {
    const result = await renameSpace(canvasId, { title, expectedTitle });
    const current = sameWorkspace();
    if (current) {
      current.setSpaceTitle(canvasId, result.title);
      void current.refreshSpaceTitles([canvasId]);
    }
    refreshSpaceCardActivity();
    return {
      result: { ok: true, title: result.title },
      baseline: result.title,
    };
  } catch (error) {
    const current = sameWorkspace();
    // Only undo our own optimistic write; a newer title from sync stays.
    if (current && current.spaceTitles[canvasId] === title) {
      current.setSpaceTitle(canvasId, before);
    }
    // Resolve what the title really is (it may have changed elsewhere).
    if (current) void current.refreshSpaceTitles([canvasId]);
    refreshSpaceCardActivity();
    return {
      result: {
        ok: false,
        reason:
          error instanceof ApiError && error.code === 'CANVAS_TITLE_CONFLICT'
            ? 'conflict'
            : error instanceof ApiError && error.code === 'SPACE_TITLE_CHANGED'
              ? 'changed'
              : 'failed',
      },
      baseline: before,
    };
  }
}

/** Whether the current user may rename the Space a shortcut points at. */
export function resolveSpaceRenameAccess({
  targetStatus,
  snapshot,
  bubble,
  locked,
  targetCanvasId,
  worldId,
}: {
  targetStatus: 'loading' | 'ready' | 'missing' | 'error';
  snapshot: SpaceCardSnapshot | undefined;
  bubble: boolean;
  locked: boolean | undefined;
  targetCanvasId: string;
  worldId: string | null;
}): boolean {
  const canManage =
    snapshot?.status === 'ready'
      ? (snapshot.access?.manage ?? !bubble)
      : !bubble;
  return (
    targetStatus === 'ready' &&
    canManage &&
    !locked &&
    targetCanvasId !== worldId
  );
}

/** Rename permission for list rows that do not render the Space card. */
export function useSpaceRenameAccess(
  targetCanvasId: string,
  locked: boolean | undefined,
  enabled: boolean,
): boolean {
  const target = useSpaceShortcutTarget(enabled ? targetCanvasId : '');
  const snapshot = useSpaceCardActivity(
    targetCanvasId,
    enabled && target.status === 'ready',
  );
  const worldId = useWorkspaceStore((state) => state.worldCanvasId);
  const bubble = useIdentityStore(
    (state) => state.identity?.provider === 'bubble',
  );
  if (!enabled) return false;
  return resolveSpaceRenameAccess({
    targetStatus: snapshot?.status === 'missing' ? 'missing' : target.status,
    snapshot,
    bubble,
    locked,
    targetCanvasId,
    worldId,
  });
}
