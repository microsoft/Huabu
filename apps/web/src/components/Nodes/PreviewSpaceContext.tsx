// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useContext, useMemo, type ReactNode } from 'react';

import useCanvasStore, { selectCanWriteCanvas } from '@/store/canvasStore';

import { PreviewSpaceReactContext } from './PreviewSpaceReactContext';

export function PreviewSpaceProvider({
  canvasId,
  canWrite,
  deleteNodes,
  children,
}: {
  canvasId: string | null;
  canWrite?: boolean;
  deleteNodes?: (nodeIds: string[]) => void;
  children: ReactNode;
}) {
  const fallbackCanWrite = useCanvasStore(selectCanWriteCanvas);
  const resolvedCanWrite = canWrite ?? fallbackCanWrite;
  const value = useMemo(
    () => ({
      canvasId,
      canWrite: resolvedCanWrite,
      deleteNodes,
    }),
    [canvasId, deleteNodes, resolvedCanWrite],
  );
  return (
    <PreviewSpaceReactContext.Provider value={value}>
      {children}
    </PreviewSpaceReactContext.Provider>
  );
}

const canvasStoreSelector = useCanvasStore;

/**
 * Resolves the owning Space `canvasId` for the surrounding preview subtree,
 * falling back to the primary `useCanvasStore` `canvasId` when rendered outside
 * a preview tab (or inside a primary-Space surface).
 */
export function usePreviewCanvasId(): string {
  const context = useContext(PreviewSpaceReactContext);
  const storeCanvasId =
    typeof (canvasStoreSelector as unknown) === 'function'
      ? canvasStoreSelector((s) => s?.canvasId)
      : (
          canvasStoreSelector as { getState?: () => { canvasId?: string } }
        ).getState?.()?.canvasId;
  return context !== null ? (context.canvasId ?? '') : (storeCanvasId ?? '');
}

/**
 * Resolves whether the current user has write access to the owning Space of
 * the surrounding preview subtree.
 */
export function usePreviewCanWrite(): boolean {
  const context = useContext(PreviewSpaceReactContext);
  const fallbackCanWrite =
    typeof (canvasStoreSelector as unknown) === 'function'
      ? canvasStoreSelector(selectCanWriteCanvas)
      : true;
  return context !== null ? context.canWrite : fallbackCanWrite;
}

/**
 * Resolves a Space-scoped `deleteNodes` callback for the surrounding preview
 * subtree, falling back to `useCanvasStore`'s `deleteNodes` on the Canvas.
 */
export function usePreviewDeleteNodes(): (nodeIds: string[]) => void {
  const context = useContext(PreviewSpaceReactContext);
  const storeDeleteNodes =
    typeof (canvasStoreSelector as unknown) === 'function'
      ? canvasStoreSelector((s) => s?.deleteNodes)
      : undefined;
  return useCallback(
    (nodeIds: string[]) => {
      if (context?.deleteNodes) {
        context.deleteNodes(nodeIds);
        return;
      }
      if (typeof storeDeleteNodes === 'function') {
        storeDeleteNodes(nodeIds);
        return;
      }
      useCanvasStore.getState?.()?.deleteNodes?.(nodeIds);
    },
    [context, storeDeleteNodes],
  );
}
