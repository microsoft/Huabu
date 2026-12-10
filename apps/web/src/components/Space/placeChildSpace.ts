// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createChildSpace } from '@/api/spaceHierarchy';
import { toast } from '@/components/Common/Toast';
import { i18n } from '@/i18n';
import useCanvasStore, { drainPendingSaves } from '@/store/canvasStore';
import { usePanelStore } from '@/store/panelStore';
import {
  drainSpacePendingSaves,
  ensureSpaceLoaded,
  getSpaceSnapshot,
  useSpaceDocumentStore,
} from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { pageLifecycle } from '@/utils/pageLifecycle';

import type { CreateChildSpaceBody } from '@huabu/shared';

export async function placeChildSpace(
  canvasId: string,
  position?: CreateChildSpaceBody['position'],
): Promise<string | undefined> {
  const workspaceId = useWorkspaceStore.getState().workspaceId;
  const isPrimaryTarget = useCanvasStore.getState().canvasId === canvasId;
  const isStillCurrent = () =>
    useWorkspaceStore.getState().workspaceId === workspaceId &&
    (isPrimaryTarget
      ? useCanvasStore.getState().canvasId === canvasId
      : usePanelStore.getState().isStudio &&
        getSpaceSnapshot(canvasId).canWrite);
  try {
    return await pageLifecycle.run('updating', async () => {
      if (isPrimaryTarget) {
        await drainPendingSaves();
      } else {
        await drainSpacePendingSaves(canvasId);
      }
      if (!isStillCurrent()) {
        throw new Error(i18n.t('spaceHierarchy.workspaceChanged'));
      }
      const result = await createChildSpace(canvasId, {
        title: i18n.t('canvasList.untitled'),
        ...(position ? { position } : {}),
      });
      if (useWorkspaceStore.getState().workspaceId !== workspaceId) return;
      await useWorkspaceStore
        .getState()
        .refreshSpaceTitles([canvasId, result.canvasId]);
      if (
        !isPrimaryTarget &&
        useSpaceDocumentStore.getState().documents[canvasId]
      ) {
        await ensureSpaceLoaded(canvasId, { force: true });
      }
      if (isStillCurrent()) return result.canvasId;
    });
  } catch (error) {
    toast(
      error instanceof Error ? error.message : i18n.t('spaceHierarchy.failed'),
      { tone: 'danger' },
    );
  }
}
