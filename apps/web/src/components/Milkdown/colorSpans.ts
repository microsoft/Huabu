// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { isAccentToken, type AccentToken } from '@huabu/shared';

import { getAccentTokens } from '@/components/Nodes/design/accentTokens';

export const LEGACY_COLOR_DATA_ATTRS = {
  'data-huabu-text-color': 'data-sediment-text-color',
  'data-huabu-background-color': 'data-sediment-background-color',
};
export type HuabuColorDataAttr = keyof typeof LEGACY_COLOR_DATA_ATTRS;
type Color = { dataAttr: HuabuColorDataAttr; token: AccentToken };

export function colorCssForAccent(
  token: AccentToken,
  kind: 'text' | 'background',
) {
  const tokens = getAccentTokens(token);
  return kind === 'text' ? tokens.fg : tokens.highlightBg;
}

function openingColors(value: unknown): Color[] {
  if (typeof value !== 'string') return [];
  const attrs = value.match(/^<span\b([^>]*)>$/i)?.[1];
  if (!attrs) return [];
  const colors: Color[] = [];
  for (const dataAttr of [
    'data-huabu-text-color',
    'data-huabu-background-color',
  ] as const) {
    const legacy = LEGACY_COLOR_DATA_ATTRS[dataAttr];
    const token = attrs.match(
      new RegExp(`(?:${dataAttr}|${legacy})=["']([^"']+)["']`, 'i'),
    )?.[1];
    if (isAccentToken(token)) colors.push({ dataAttr, token });
  }
  return colors;
}

// Consume only matched, palette-backed spans. Never forward authored HTML or styles.
export function mapColorSpans<T extends { type: string; value?: unknown }, R>(
  nodes: readonly T[],
  render: (node: T, index: number) => R,
  wrap: (color: Color, children: R[], index: number) => R,
): R[] {
  const result: R[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const colors = node.type === 'html' ? openingColors(node.value) : [];
    if (colors.length) {
      const end = nodes.findIndex(
        (n, j) =>
          j > i && n.type === 'html' && /^<\/span>$/i.test(String(n.value)),
      );
      if (end !== -1) {
        let children = nodes.slice(i + 1, end).map(render);
        for (const color of colors.reverse())
          children = [wrap(color, children, i)];
        result.push(...children);
        i = end;
        continue;
      }
    }
    result.push(render(node, i));
  }
  return result;
}
