// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { NODE_SHELL_INSET } from '@huabu/shared/canvas-engine';

import { getAccentTokens, isWhiteAccent } from './accentTokens';
import { isLocalWebSource } from '../web/webSource';


export const NODE_BORDER_WIDTH = NODE_SHELL_INSET / 2;

/**
 * Whether the boundary is painted above the content instead of taking layout
 * space inside the shell.
 *
 * Media do, so their aspect-ratio box is the node's. A stored page does too:
 * its author sets the node to the width the page was made for, and a page
 * given less than that overflows by the border, with a scrollbar for the
 * difference. The node's size is the page's viewport.
 */
export function nodeBoundaryOverlays(
  type: string | undefined,
  data?: object,
): boolean {
  return (
    type === 'image' ||
    type === 'video' ||
    (type === 'web' &&
      isLocalWebSource((data as { src?: unknown } | undefined)?.src))
  );
}

/** Card layout inset, not painted stroke width; Frame surfaces stay separate. */
export function nodeLayoutBorderInset(
  type: string | undefined,
  data?: object,
): number {
  return nodeBoundaryOverlays(type, data) || type === 'sketch'
    ? 0
    : NODE_BORDER_WIDTH;
}

export function nodeBoundaryForAccent(accent: string | null) {
  const color =
    accent && !isWhiteAccent(accent)
      ? getAccentTokens(accent).border
      : 'var(--edge-default)';
  return {
    borderColor: color,
    borderWidth: NODE_BORDER_WIDTH,
  };
}
