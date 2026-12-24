// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useStore } from '@xyflow/react';

import { frameAccentToken } from '@huabu/shared/canvas-engine';

import { getAccentTokens, isWhiteAccent } from '../design/accentTokens';

import type { Node } from '@xyflow/react';

export function frameBackground(
  nodes: ReadonlyMap<string, Node>,
  id: string,
  accent: string | null,
) {
  const color = frameAccentToken(accent);
  const tokens = getAccentTokens(color);
  if (isWhiteAccent(color)) return tokens.bg;

  // Alternate only within a continuous run of the same accent.
  let soft = false;
  let parentId = nodes.get(id)?.parentId;
  for (let depth = 0; parentId && depth < nodes.size; depth++) {
    const parent = nodes.get(parentId);
    if (parent?.type !== 'frame') break;
    const style = parent.data.style;
    if (
      !style ||
      typeof style !== 'object' ||
      !('accent' in style) ||
      style.accent !== color
    )
      break;
    soft = !soft;
    parentId = parent.parentId;
  }
  return soft ? tokens.softBg : tokens.bg;
}

export function useFrameBackground(id: string, accent: string | null) {
  return useStore((state) => frameBackground(state.nodeLookup, id, accent));
}
