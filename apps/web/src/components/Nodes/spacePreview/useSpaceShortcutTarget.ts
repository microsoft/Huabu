// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { useWorkspaceStore } from '@/store/workspaceStore';
import { resolveSpaceTitle } from '@/utils/spaceHierarchy';

import {
  resolveSpaceShortcutStatusFromFlags,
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
  const trimmedId = targetCanvasId.trim();
  const title = useWorkspaceStore((state) =>
    trimmedId && Object.hasOwn(state.spaceTitles, trimmedId)
      ? state.spaceTitles[trimmedId]
      : null,
  );
  const exists = useWorkspaceStore((state) =>
    Boolean(trimmedId && Object.hasOwn(state.spaceTitles, trimmedId)),
  );
  const summary = useWorkspaceStore((state) =>
    trimmedId && Object.hasOwn(state.spaceSummaries, trimmedId)
      ? state.spaceSummaries[trimmedId]
      : undefined,
  );
  const metadataStatus = useWorkspaceStore((state) => state.spaceTitlesStatus);
  const error = useWorkspaceStore((state) => state.spaceTitlesError);
  const isReady = useWorkspaceStore((state) => state.isReady);
  const isSyncing = useWorkspaceStore((state) => state.isSyncing);
  const available = isReady && !isSyncing;
  const refresh = useWorkspaceStore((state) => state.refreshSpaceTitles);

  useEffect(() => {
    if (trimmedId && available && metadataStatus === 'idle') {
      void refresh();
    }
  }, [trimmedId, available, metadataStatus, refresh]);

  const retry = useCallback(() => {
    void refresh();
  }, [refresh]);

  return {
    title: resolveSpaceTitle(title, t('spacePreview.untitledSpace')),
    nodeCount: available && exists ? summary?.nodeCount : undefined,
    updatedAt: available && exists ? summary?.updatedAt : undefined,
    status: resolveSpaceShortcutStatusFromFlags(trimmedId, {
      exists,
      isReady,
      isSyncing,
      spaceTitlesStatus: metadataStatus,
    }),
    error,
    retry,
  };
}
