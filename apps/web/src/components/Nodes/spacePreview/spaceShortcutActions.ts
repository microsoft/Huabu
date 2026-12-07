// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import i18next from 'i18next';

import { ApiError } from '@/api/_client';
import { renameSpace } from '@/api/spaceCard';
import { toast } from '@/components/Common/Toast';
import {
  getElectronBridge,
  requireDesktopTabSuccess,
} from '@/hooks/useElectron';
import { resolvePreferredSpaceView } from '@/hooks/usePreferredSpacePath';
import useCanvasStore from '@/store/canvasStore';
import { useIdentityStore } from '@/store/identityStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { appNavigate } from '@/utils/appNavigation';
import { buildSpacePath } from '@/utils/spaceRoute';

import { refreshSpaceCardActivity } from './useSpaceCardActivity';

import type { DesktopTabNavigation } from '@huabu/shared/desktop-tabs';
import type { Node } from '@xyflow/react';
import type { NavigateFunction } from 'react-router-dom';

export function getSpacePreviewTargetId(
  node: Pick<Node, 'type' | 'data'>,
): string {
  if (node.type !== 'spacePreview') return '';
  return typeof node.data.targetCanvasId === 'string'
    ? node.data.targetCanvasId.trim()
    : '';
}

export function resolveSpacePreviewTitle(
  node: Pick<Node, 'type' | 'data'>,
  spaceTitles: Readonly<Record<string, string | null>>,
  untitledFallback: string,
): string {
  const targetId = getSpacePreviewTargetId(node);
  if (targetId && Object.hasOwn(spaceTitles, targetId)) {
    const mapped = spaceTitles[targetId]?.trim();
    if (mapped) return mapped;
  }
  const rawLabel =
    typeof node.data.label === 'string' ? node.data.label.trim() : '';
  return rawLabel || untitledFallback;
}

export function canOpenSpacePreviewNode(
  node: Pick<Node, 'type' | 'data'>,
  spaceTitles: Readonly<
    Record<string, string | null>
  > = useWorkspaceStore.getState().spaceTitles,
): boolean {
  const targetId = getSpacePreviewTargetId(node);
  const workspace = useWorkspaceStore.getState();
  if (!targetId || !workspace.isReady || workspace.isSyncing) return false;
  return Object.hasOwn(spaceTitles, targetId);
}

export function canRenameSpacePreviewNode(
  node: Pick<Node, 'type' | 'data'> | undefined,
  canWrite = true,
): boolean {
  if (!node || !canWrite) return false;
  const targetId = getSpacePreviewTargetId(node);
  const workspace = useWorkspaceStore.getState();
  if (
    !targetId ||
    !workspace.isReady ||
    workspace.isSyncing ||
    !Object.hasOwn(workspace.spaceTitles, targetId) ||
    targetId === workspace.worldCanvasId ||
    Boolean(node.data.locked)
  ) {
    return false;
  }
  const isBubble = useIdentityStore.getState().identity?.provider === 'bubble';
  return !isBubble;
}

export interface OpenSpaceShortcutParams {
  targetCanvasId: string;
  entryNodeId: string;
  sourceCanvasId?: string;
  workspaceId?: string | null;
  openIn?: DesktopTabNavigation['openIn'];
  navigate?: NavigateFunction;
}

export function openSpaceShortcutTarget({
  targetCanvasId,
  entryNodeId,
  sourceCanvasId = useCanvasStore.getState().canvasId,
  workspaceId = useWorkspaceStore.getState().workspaceId,
  openIn,
  navigate,
}: OpenSpaceShortcutParams): boolean {
  const trimmedTarget = targetCanvasId.trim();
  const workspace = useWorkspaceStore.getState();
  if (!trimmedTarget) return false;
  if (!workspace.isReady || workspace.isSyncing) {
    toast(i18next.t('spacePreview.loadingTarget'), { tone: 'info' });
    return false;
  }
  if (!Object.hasOwn(workspace.spaceTitles, trimmedTarget)) {
    toast(i18next.t('spacePreview.missingTarget'), { tone: 'warning' });
    return false;
  }

  const summary = workspace.spaceSummaries[trimmedTarget];
  const isChildEntry =
    summary?.parentSpaceId === sourceCanvasId &&
    summary?.parentEntryNodeId === entryNodeId;
  const state = isChildEntry
    ? undefined
    : { returnToSpace: sourceCanvasId, workspaceId };
  const preferredView = resolvePreferredSpaceView(trimmedTarget);
  const tabs = getElectronBridge()?.tabs;

  if (openIn === 'current-tab' && tabs?.context.role === 'space') {
    void tabs
      .open({
        canvasId: trimmedTarget,
        ...(preferredView === 'studio' ? { spaceView: 'studio' } : {}),
        openIn,
        state,
      })
      .then((result) => {
        if (!result.ok && result.cancelled) return;
        requireDesktopTabSuccess(result);
      })
      .catch((error: unknown) => {
        console.error('[desktop-tabs] Could not open Space:', error);
        toast(error instanceof Error ? error.message : String(error), {
          tone: 'danger',
        });
      });
    return true;
  }

  const path = buildSpacePath(trimmedTarget, preferredView);
  if (navigate) {
    if (isChildEntry) navigate(path);
    else navigate(path, { state });
  } else if (isChildEntry) {
    void appNavigate(path);
  } else {
    void appNavigate(path, { state });
  }
  return true;
}

export async function renameSpaceShortcutTarget(
  targetCanvasId: string,
  nextName: string,
): Promise<boolean> {
  const title = nextName.trim();
  if (!title) {
    toast(i18next.t('spacePreview.nameRequired'), { tone: 'warning' });
    return false;
  }
  const workspace = useWorkspaceStore.getState();
  const workspaceId = workspace.workspaceId;
  const expectedTitle = workspace.spaceTitles[targetCanvasId] ?? null;
  if (title === expectedTitle) return true;

  try {
    const result = await renameSpace(targetCanvasId, {
      title,
      expectedTitle,
    });
    const current = useWorkspaceStore.getState();
    if (current.workspaceId !== workspaceId || current.isSyncing) return false;
    current.setSpaceTitle(targetCanvasId, result.title);
    void current.refreshSpaceTitles([targetCanvasId]);
    refreshSpaceCardActivity();
    return true;
  } catch (error) {
    toast(
      i18next.t(
        error instanceof ApiError && error.code === 'CANVAS_TITLE_CONFLICT'
          ? 'spacePreview.nameConflict'
          : error instanceof ApiError && error.code === 'SPACE_TITLE_CHANGED'
            ? 'spacePreview.nameChanged'
            : 'spacePreview.renameFailed',
      ),
      { tone: 'danger' },
    );
    refreshSpaceCardActivity();
    return false;
  }
}
