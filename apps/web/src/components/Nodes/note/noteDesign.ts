// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { getAccentTokens, isWhiteAccent } from '../design/accentTokens';
import { NODE_BORDER_WIDTH } from '../design/nodeBoundary';
import { NODE_CONTENT_SPACING } from '../design/nodeSpacing';

import type { CSSProperties } from 'react';

export { nodeBoundaryForAccent as noteBoundaryForAccent } from '../design/nodeBoundary';

export const NOTE_SURFACE_DESIGN_CONFIG = {
  borderWidth: NODE_BORDER_WIDTH,
  contentPaddingBlock: NODE_CONTENT_SPACING.padding,
  contentPaddingInline: NODE_CONTENT_SPACING.padding,
  truncationFadeHeight: 12,
} as const;

export const NOTE_SURFACE_BACKGROUND =
  'var(--note-surface-background, var(--bg-note-surface))';
export const NOTE_TRUNCATION_FADE = `linear-gradient(to top, ${NOTE_SURFACE_BACKGROUND}, transparent)`;

/** Keep the shell and its inherited truncation fade on the same opaque tint. */
export function noteSurfaceStyle(accent: string | null): CSSProperties {
  const tokens = accent ? getAccentTokens(accent) : null;
  return {
    '--note-surface-background': tokens?.softBg ?? 'var(--bg-note-surface)',
    '--note-table-header-background':
      accent && !isWhiteAccent(accent) ? tokens?.bg : undefined,
    backgroundColor: NOTE_SURFACE_BACKGROUND,
  } as CSSProperties;
}
