// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useState } from 'react';

import { InPreviewSearchBar } from './InPreviewSearchBar';
import { PreviewSearchAdapterProvider } from './PreviewSearchAdapterContext';

import type { PointerEventHandler, ReactNode } from 'react';

type PreviewSearchBodyProps = {
  /** Active search target identity (`nodeId` or file `targetKey`), or `null` when search is unsupported. */
  searchId: string | null;
  /** True only for the focused preview group so split groups do not double-mount search bars. */
  hasFocusPriority: boolean;
  /** Wait for an explicit `PreviewSearchAdapter` instead of DOM text walking (e.g. virtualized PDFs). */
  requiresAdapter?: boolean;
  className?: string;
  onBodyElementChange?: (element: HTMLDivElement | null) => void;
  onPointerDown?: PointerEventHandler<HTMLDivElement>;
  children: ReactNode;
};

/**
 * Shared preview body shell that mounts `PreviewSearchAdapterProvider` and
 * `InPreviewSearchBar` over a preview surface (used by both Space node previews
 * in `ExpandedNodePanel` and node-free File Explorer tabs in `PreviewRenderer`).
 */
export function PreviewSearchBody({
  searchId,
  hasFocusPriority,
  requiresAdapter = false,
  className = 'relative min-h-0 flex-1 overflow-hidden',
  onBodyElementChange,
  onPointerDown,
  children,
}: PreviewSearchBodyProps): React.JSX.Element {
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);
  const handleBodyRef = useCallback(
    (element: HTMLDivElement | null) => {
      setBodyEl(element);
      onBodyElementChange?.(element);
    },
    [onBodyElementChange],
  );

  return (
    <div
      ref={handleBodyRef}
      className={className}
      onPointerDown={onPointerDown}
    >
      <PreviewSearchAdapterProvider key={searchId ?? 'none'}>
        <InPreviewSearchBar
          scopeEl={bodyEl}
          nodeId={hasFocusPriority ? searchId : null}
          requiresAdapter={requiresAdapter}
        />
        {children}
      </PreviewSearchAdapterProvider>
    </div>
  );
}
