// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { KeyboardEvent } from 'react';

/**
 * Key handler for a tooltip's trigger: scrolls the tooltip it describes when
 * the tooltip is taller than its box, so keyboard users can read all of it.
 */
export function scrollTooltipOnKey(event: KeyboardEvent<HTMLElement>): void {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const tooltipId = event.currentTarget.getAttribute('aria-describedby');
  const tooltip = tooltipId
    ? event.currentTarget.ownerDocument.getElementById(tooltipId)
    : null;
  if (!tooltip || tooltip.scrollHeight <= tooltip.clientHeight) return;
  const page = tooltip.clientHeight;
  const amounts: Record<string, number> = {
    ArrowDown: 16,
    ArrowUp: -16,
    PageDown: page,
    PageUp: -page,
    Home: -tooltip.scrollHeight,
    End: tooltip.scrollHeight,
  };
  const amount = amounts[event.key];
  if (amount === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  tooltip.scrollBy({ top: amount });
}
