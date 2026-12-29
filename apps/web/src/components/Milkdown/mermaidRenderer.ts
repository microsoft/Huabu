// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type * as MermaidModule from 'mermaid';

let runtime: Promise<typeof MermaidModule> | undefined;
let tail: Promise<unknown> = Promise.resolve();
let nextId = 0;

export interface MermaidPalette {
  background: string;
  foreground: string;
  border: string;
  accent: string;
}

export interface MermaidImage {
  src: string;
  width: number;
  height: number;
}

export function readMermaidPalette(element: HTMLElement): MermaidPalette {
  const style = getComputedStyle(element);
  return {
    background: style.getPropertyValue('--bg-surface').trim(),
    foreground: style.getPropertyValue('--fg-default').trim(),
    border: style.getPropertyValue('--edge-default').trim(),
    accent: style.getPropertyValue('--info-bg').trim(),
  };
}

function normalizePalette(palette: MermaidPalette): MermaidPalette {
  if (Object.values(palette).every((color) => /^#[\da-f]{6}$/i.test(color))) {
    return palette;
  }
  // Mermaid's color parser does not accept the app's OKLCH tokens.
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Cannot resolve Mermaid theme colors');
  const resolve = (color: string) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = palette.background;
    context.fillRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    return `#${[...context.getImageData(0, 0, 1, 1).data]
      .slice(0, 3)
      .map((channel) => channel.toString(16).padStart(2, '0'))
      .join('')}`;
  };
  return {
    background: resolve(palette.background),
    foreground: resolve(palette.foreground),
    border: resolve(palette.border),
    accent: resolve(palette.accent),
  };
}

export function renderMermaid(
  source: string,
  palette: MermaidPalette,
): Promise<MermaidImage> {
  const run = tail.then(async () => {
    if (!source.trim()) throw new Error('Empty Mermaid diagram');
    if (source.length > 50_000) throw new Error('Mermaid diagram is too large');
    runtime ??= import('mermaid');
    const { default: mermaid } = await runtime;
    const colors = normalizePalette(palette);
    const config: MermaidModule.MermaidConfig = {
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      htmlLabels: false,
      maxTextSize: 50_000,
      maxEdges: 500,
      layout: 'dagre',
      theme: 'base',
      fontFamily: 'Arial, sans-serif',
      themeVariables: {
        background: colors.background,
        primaryColor: colors.accent,
        primaryTextColor: colors.foreground,
        primaryBorderColor: colors.border,
        secondaryColor: colors.background,
        tertiaryColor: colors.background,
        lineColor: colors.foreground,
        textColor: colors.foreground,
      },
      secure: [
        'secure',
        'securityLevel',
        'startOnLoad',
        'suppressErrorRendering',
        'maxTextSize',
        'maxEdges',
        'htmlLabels',
        'dompurifyConfig',
        'theme',
        'themeVariables',
        'themeCSS',
        'fontFamily',
        'layout',
        'flowchart',
      ],
    };
    // Initialization and rendering share one queue: Mermaid's config is global.
    mermaid.initialize(config);
    const { svg } = await mermaid.render(`huabu-mermaid-${nextId++}`, source);
    const root = new DOMParser().parseFromString(
      svg,
      'image/svg+xml',
    ).documentElement;
    const [, , width, height] = (root.getAttribute('viewBox') ?? '')
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (!(width > 0 && height > 0)) {
      throw new Error('Mermaid returned an invalid diagram size');
    }
    return {
      src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
      width,
      height,
    };
  });
  tail = run.catch(() => undefined);
  return run;
}
