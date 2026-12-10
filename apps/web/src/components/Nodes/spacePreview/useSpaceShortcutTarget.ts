// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { useWorkspaceStore } from '@/store/workspaceStore';
import { resolveSpaceTitle } from '@/utils/spaceHierarchy';

import {
  resolveSpaceShortcutTargetStatus,
  type SpaceShortcutTargetStatus,
} from './spaceShortcutActions';

export interface SpaceShortcutTarget {
  title: string;
  nodeCount?: number;
  updatedAt?: number;
  status: SpaceShortcutTargetStatus;
  /** Refresh errors may coexist with a last-confirmed ready target. */
  error: string | null;
  retry: () => void;
}

export function useSpaceShortcutTarget(
  targetCanvasId = '',
): SpaceShortcutTarget {
  const { t } = useTranslation();
  const spaceTitles = useWorkspaceStore((state) => state.spaceTitles);
  const title = Object.hasOwn(spaceTitles, targetCanvasId)
    ? spaceTitles[targetCanvasId]
    : null;
  const exists = Object.hasOwn(spaceTitles, targetCanvasId);
  const summary = useWorkspaceStore((state) =>
    Object.hasOwn(state.spaceSummaries, targetCanvasId)
      ? state.spaceSummaries[targetCanvasId]
      : undefined,
  );
  const metadataStatus = useWorkspaceStore((state) => state.spaceTitlesStatus);
  const error = useWorkspaceStore((state) => state.spaceTitlesError);
  const isReady = useWorkspaceStore((state) => state.isReady);
  const isSyncing = useWorkspaceStore((state) => state.isSyncing);
  const available = isReady && !isSyncing;
  const refresh = useWorkspaceStore((state) => state.refreshSpaceTitles);

  useEffect(() => {
    if (targetCanvasId && available && metadataStatus === 'idle') {
      void refresh();
    }
  }, [targetCanvasId, available, metadataStatus, refresh]);

  const retry = useCallback(() => {
    void refresh();
  }, [refresh]);

  return {
    title: resolveSpaceTitle(title, t('spacePreview.untitledSpace')),
    nodeCount: available && exists ? summary?.nodeCount : undefined,
    updatedAt: available && exists ? summary?.updatedAt : undefined,
    status: resolveSpaceShortcutTargetStatus(targetCanvasId, {
      isReady,
      isSyncing,
      spaceTitles,
      spaceTitlesStatus: metadataStatus,
    }),
    error,
    retry,
  };
}
