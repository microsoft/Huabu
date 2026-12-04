// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { NODE_SHELL_INSET } from '@huabu/shared/canvas-engine';

import { getAccentTokens, isWhiteAccent } from './accentTokens';

export const NODE_BORDER_WIDTH = NODE_SHELL_INSET / 2;

/**
 * A page stored in the Space (a file key or `data:` URI) is a view the Space
 * made, laid out for a width its author chose; a remote site is a link.
 */
function isStoredPage(data: object | undefined): boolean {
  const src = (data as { src?: unknown } | undefined)?.src;
  return typeof src === 'string' && src !== '' && !/^https?:\/\//i.test(src);
}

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
    (type === 'web' && isStoredPage(data))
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
