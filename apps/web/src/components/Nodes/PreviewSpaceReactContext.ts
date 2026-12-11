// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createContext, useContext } from 'react';

export interface PreviewSpaceContextValue {
  canvasId: string | null;
  canWrite: boolean;
  deleteNodes?: (nodeIds: string[]) => void;
}

export const PreviewSpaceReactContext =
  createContext<PreviewSpaceContextValue | null>(null);

export function useOptionalPreviewSpace(): PreviewSpaceContextValue | null {
  return useContext(PreviewSpaceReactContext);
}
