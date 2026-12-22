// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useLayoutEffect, useState } from 'react';

const ZOOM_FADE_MS = 150;
export const zoomFadeStyle = { '--zoom-fade': `${ZOOM_FADE_MS}ms` };

// Keep the outgoing visual (including its stacking order) until CSS finishes.
// Interaction and accessibility always follow the current target instead.
export function useZoomFade<T>(target: T | null) {
  const [retained, setRetained] = useState(target);
  if (target !== null && target !== retained) setRetained(target);
  const exiting = target === null && retained !== null;
  useLayoutEffect(() => {
    if (!exiting) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setRetained(null);
      return;
    }
    const timeout = window.setTimeout(() => setRetained(null), ZOOM_FADE_MS);
    return () => window.clearTimeout(timeout);
  }, [exiting]);
  return target ?? retained;
}
