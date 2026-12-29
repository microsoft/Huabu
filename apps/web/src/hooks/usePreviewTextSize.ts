// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useState, type CSSProperties, type KeyboardEvent } from 'react';

export function usePreviewTextSize() {
  const [percent, setPercent] = useState(100);

  function onKeyDownCapture(event: KeyboardEvent<HTMLDivElement>) {
    if (
      !(event.ctrlKey || event.metaKey) ||
      event.altKey ||
      event.nativeEvent.isComposing ||
      !event.currentTarget.contains(event.target as Node)
    )
      return;

    const { key } = event;
    const increase = key === '+' || key === '=';
    const decrease = key === '-' || key === '_';
    if (!increase && !decrease && key !== '0') return;

    // Browser zoom may already be prevented by useDisableBrowserZoom.
    event.preventDefault();
    event.stopPropagation();
    setPercent((current) =>
      key === '0'
        ? 100
        : Math.min(200, Math.max(70, current + (increase ? 10 : -10))),
    );
  }

  const style: CSSProperties & { '--preview-text-scale'?: number } =
    percent === 100 ? {} : { '--preview-text-scale': percent / 100 };
  return { tabIndex: 0, style, onKeyDownCapture };
}
