// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { toast } from '@/components/Common/Toast';
import {
  getElectronBridge,
  requireDesktopTabSuccess,
} from '@/hooks/useElectron';
import { resolvePreferredSpaceView } from '@/hooks/usePreferredSpacePath';
import { i18n } from '@/i18n';
import useCanvasStore from '@/store/canvasStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { appNavigate } from '@/utils/appNavigation';
import { buildSpacePath } from '@/utils/spaceRoute';

import type { DesktopTabNavigation } from '@huabu/shared/desktop-tabs';
import type { Node } from '@xyflow/react';
import type { NavigateFunction } from 'react-router-dom';

export type SpaceShortcutTargetStatus =
  | 'loading'
  | 'ready'
  | 'missing'
  | 'error';

export function resolveSpaceShortcutStatusFromFlags(
  trimmedTargetId: string,
  flags: {
    exists: boolean;
    isReady: boolean;
    isSyncing: boolean;
    spaceTitlesStatus: ReturnType<
      typeof useWorkspaceStore.getState
    >['spaceTitlesStatus'];
  },
): SpaceShortcutTargetStatus {
  if (!trimmedTargetId) return 'missing';
  if (!flags.isReady || flags.isSyncing) return 'loading';
  if (flags.exists) return 'ready';
  if (
    flags.spaceTitlesStatus === 'idle' ||
    flags.spaceTitlesStatus === 'loading'
  ) {
    return 'loading';
  }
  return flags.spaceTitlesStatus === 'error' ? 'error' : 'missing';
}

export function resolveSpaceShortcutTargetStatus(
  targetCanvasId: string,
  workspace: Pick<
    ReturnType<typeof useWorkspaceStore.getState>,
    'isReady' | 'isSyncing' | 'spaceTitles' | 'spaceTitlesStatus'
  > = useWorkspaceStore.getState(),
): SpaceShortcutTargetStatus {
  const trimmed = targetCanvasId.trim();
  return resolveSpaceShortcutStatusFromFlags(trimmed, {
    exists: Boolean(trimmed) && Object.hasOwn(workspace.spaceTitles, trimmed),
    isReady: workspace.isReady,
    isSyncing: workspace.isSyncing,
    spaceTitlesStatus: workspace.spaceTitlesStatus,
  });
}

export function getSpacePreviewTargetId(
  node: Pick<Node, 'type' | 'data'>,
): string {
  if (node.type !== 'spacePreview') return '';
  return typeof node.data.targetCanvasId === 'string'
    ? node.data.targetCanvasId.trim()
    : '';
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
  const targetStatus = resolveSpaceShortcutTargetStatus(
    trimmedTarget,
    workspace,
  );
  if (targetStatus === 'loading') {
    if (
      workspace.isReady &&
      !workspace.isSyncing &&
      workspace.spaceTitlesStatus === 'idle'
    ) {
      void workspace.refreshSpaceTitles();
    }
    toast(i18n.t('spacePreview.loadingTarget'), { tone: 'info' });
    return false;
  }
  if (targetStatus === 'error') {
    toast(
      workspace.spaceTitlesError ?? i18n.t('spacePreview.targetsUnavailable'),
      { tone: 'danger' },
    );
    return false;
  }
  if (targetStatus === 'missing') {
    toast(i18n.t('spacePreview.missingTarget'), { tone: 'warning' });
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
