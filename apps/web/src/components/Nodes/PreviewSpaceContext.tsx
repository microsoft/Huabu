// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createContext, useContext, type ReactNode } from 'react';

import useCanvasStore, { selectCanWriteCanvas } from '@/store/canvasStore';
import { useSpaceCanWrite } from '@/store/spaceDocumentStore';

const PreviewSpaceContext = createContext<string | null>(null);

export function PreviewSpaceProvider({
  canvasId,
  children,
}: {
  canvasId: string | null;
  children: ReactNode;
}) {
  return (
    <PreviewSpaceContext.Provider value={canvasId}>
      {children}
    </PreviewSpaceContext.Provider>
  );
}

/**
 * Resolves the owning Space `canvasId` for the surrounding preview subtree,
 * falling back to the primary `useCanvasStore` `canvasId` when rendered outside
 * a preview tab (or inside a primary-Space surface).
 */
export function usePreviewCanvasId(): string {
  const contextCanvasId = useContext(PreviewSpaceContext);
  const storeCanvasId = useCanvasStore((s) => s.canvasId);
  return contextCanvasId ?? storeCanvasId ?? '';
}

/**
 * Resolves whether the current user has write access to the owning Space of
 * the surrounding preview subtree.
 */
export function usePreviewCanWrite(): boolean {
  const contextCanvasId = useContext(PreviewSpaceContext);
  const fallbackCanWrite = useCanvasStore(selectCanWriteCanvas);
  const spaceCanWrite = useSpaceCanWrite(contextCanvasId);
  return contextCanvasId !== null ? spaceCanWrite : fallbackCanWrite;
}
