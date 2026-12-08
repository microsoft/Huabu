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
 * The one place a Space's title is renamed. It updates the shared
 * `spaceTitles` cache optimistically, so every surface that shows the name
 * (card, Layers, tabs, ...) changes at once instead of flashing the old title
 * until the server answers, then confirms with the server's title or rolls
 * back to `expectedTitle` if the request fails.
 */
export async function renameSpaceTitle(
  canvasId: string,
  title: string,
  expectedTitle: string | null,
): Promise<SpaceRenameResult> {
  const { workspaceId } = useWorkspaceStore.getState();
  // A workspace switch mid-request must not write into the new workspace.
  const sameWorkspace = () => {
    const current = useWorkspaceStore.getState();
    return current.workspaceId === workspaceId && !current.isSyncing
      ? current
      : null;
  };
  useWorkspaceStore.getState().setSpaceTitle(canvasId, title);
  try {
    const result = await renameSpace(canvasId, { title, expectedTitle });
    const current = sameWorkspace();
    if (current) {
      current.setSpaceTitle(canvasId, result.title);
      void current.refreshSpaceTitles([canvasId]);
    }
    refreshSpaceCardActivity();
    return { ok: true, title: result.title };
  } catch (error) {
    const current = sameWorkspace();
    // Only undo our own optimistic write; a newer title from sync stays.
    if (current && current.spaceTitles[canvasId] === title) {
      current.setSpaceTitle(canvasId, expectedTitle);
    }
    // Resolve what the title really is (it may have changed elsewhere).
    if (current) void current.refreshSpaceTitles([canvasId]);
    refreshSpaceCardActivity();
    return {
      ok: false,
      reason:
        error instanceof ApiError && error.code === 'CANVAS_TITLE_CONFLICT'
          ? 'conflict'
          : error instanceof ApiError && error.code === 'SPACE_TITLE_CHANGED'
            ? 'changed'
            : 'failed',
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
