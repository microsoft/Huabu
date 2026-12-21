// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// @vitest-environment happy-dom

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fingerprintMarkdownKeys } from '@huabu/shared/canvas-engine';

import { i18n } from '@/i18n';

import { createMilkdown, type MilkdownInstance } from '../createMilkdown';
import { renderMermaid } from '../mermaidRenderer';

import type { MermaidImage } from '../mermaidRenderer';

vi.mock('../mermaidRenderer', () => ({
  readMermaidPalette: () => ({
    background: document.documentElement.classList.contains('dark')
      ? '#202020'
      : '#ffffff',
  }),
  renderMermaid: vi.fn(),
}));

const rendered = (label: string): MermaidImage => ({
  src: `data:image/svg+xml,${label}`,
  width: 200,
  height: 100,
});
const source = 'flowchart LR\n  A --> B';
const markdown = (body = source) => `\`\`\`mermaid\n${body}\n\`\`\``;
let host: HTMLDivElement;
let instance: MilkdownInstance | undefined;

async function mount(
  options: {
    editable?: boolean;
    previewMode?: boolean;
    renderMermaid?: boolean;
    mermaidMode?: 'interactive' | 'render-only';
    singleFile?: boolean;
  } = {},
) {
  await act(async () => {
    instance = await createMilkdown({
      root: host,
      initialMarkdown: markdown(),
      toolbarMode: 'none',
      ...options,
    });
  });
  if (!instance) throw new Error('Editor did not mount');
  return instance;
}

async function click(label: string) {
  const button = [...host.querySelectorAll('button')].find(
    (button) => button.textContent === label,
  );
  expect(button).toBeDefined();
  await act(async () => button?.click());
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await i18n.changeLanguage('en');
  vi.mocked(renderMermaid).mockReset().mockResolvedValue(rendered('first'));
  host = document.createElement('div');
  document.body.append(host);
});

afterEach(async () => {
  await act(async () => instance?.destroy());
  instance = undefined;
  host.remove();
  document.documentElement.classList.remove('dark');
  vi.unstubAllGlobals();
});

describe('Mermaid code-block presentation', () => {
  it.each([true, false])(
    'switches renderer categories as a fence language changes (editable=%s)',
    async (editable) => {
      const editor = await mount({
        editable,
        previewMode: true,
        renderMermaid: false,
      });
      await act(async () => editor.setMarkdown('```mer\n```'));
      expect(host.querySelector('.huabu-mermaid-block')).toBeNull();
      await act(async () => editor.setMarkdown('```mermaid\n```'));
      const block = host.querySelector('.huabu-mermaid-block');
      expect(block).not.toBeNull();
      await act(async () => editor.setMarkdown(markdown()));
      expect(host.querySelector('.huabu-mermaid-block')).toBe(block);
      expect(renderMermaid).not.toHaveBeenCalled();
      await act(async () => editor.setMermaidEnabled(true));
      expect(renderMermaid).toHaveBeenCalledWith(source, expect.anything());
      await act(async () =>
        editor.setMarkdown(`\`\`\`text\n${source}\n\`\`\``),
      );
      expect(host.querySelector('.huabu-mermaid-block')).toBeNull();
      expect(editor.getMarkdown()).toContain(`\`\`\`text\n${source}`);
    },
  );

  it('does not render streaming source and renders the final body when enabled', async () => {
    const editor = await mount({ renderMermaid: false, previewMode: true });
    await act(async () => {
      editor.setMarkdown(markdown('flowchart LR\n A -->'));
      editor.setMarkdown(markdown('flowchart LR\n A --> C'));
    });
    expect(renderMermaid).not.toHaveBeenCalled();
    expect(host.querySelector('[data-mermaid-pending]')).toBeNull();
    await act(async () => editor.setMermaidEnabled(true));
    expect(renderMermaid).toHaveBeenCalledOnce();
    expect(renderMermaid).toHaveBeenCalledWith(
      'flowchart LR\n A --> C',
      expect.anything(),
    );
    expect(
      host.querySelector('.huabu-mermaid-diagram img')?.getAttribute('src'),
    ).toBe(rendered('first').src);
    await act(async () => editor.setMermaidEnabled(false));
    expect(
      host.querySelector<HTMLElement>('.huabu-mermaid-source')?.hidden,
    ).toBe(false);
    await act(async () => editor.setMermaidEnabled(true));
    expect(
      host.querySelector<HTMLElement>('.huabu-mermaid-diagram')?.hidden,
    ).toBe(false);
  });

  it.each([
    { editable: true, previewMode: false },
    { editable: false, previewMode: false },
    { editable: true, previewMode: true },
    { editable: false, previewMode: true },
  ])(
    'keeps source and block identity in $editable/$previewMode mode',
    async (options) => {
      const editor = await mount(options);
      const before = editor.getMarkdown();
      await click('Show source');
      await click('Show diagram');
      expect(editor.getMarkdown()).toBe(before);
      expect(fingerprintMarkdownKeys(before)).toEqual(
        fingerprintMarkdownKeys(markdown()),
      );
      editor.__selectCurrentBlockForTest?.();
      expect(editor.getDragPayload()?.markdown).toContain(markdown());
      editor.__selectTextBetweenForTest?.('flowchart', 'A --> B');
      expect(editor.getTextSelection()?.markdown).toContain('```mermaid');
    },
  );

  it('does not render source edits until returning to the diagram', async () => {
    const editor = await mount();
    await click('Show source');
    vi.mocked(renderMermaid).mockClear();
    await act(async () =>
      editor.setMarkdown(markdown('flowchart LR\n B --> C')),
    );
    expect(renderMermaid).not.toHaveBeenCalled();
    await click('Show diagram');
    expect(renderMermaid).toHaveBeenCalledOnce();
    expect(renderMermaid).toHaveBeenCalledWith(
      'flowchart LR\n B --> C',
      expect.anything(),
    );
  });

  it('keeps source readable and settles measurement after a render failure', async () => {
    vi.mocked(renderMermaid).mockRejectedValueOnce(new Error('Invalid syntax'));
    const editor = await mount({ editable: false });
    expect(host.textContent).toContain('Diagram unavailable. Source is shown.');
    expect(
      host.querySelector<HTMLElement>('.huabu-mermaid-source')?.hidden,
    ).toBe(false);
    expect(host.querySelector('[data-mermaid-pending]')).toBeNull();
    expect(editor.getMarkdown()).toContain(source);
    await act(async () =>
      editor.setMarkdown(markdown('flowchart LR\n B --> C')),
    );
    expect(renderMermaid).toHaveBeenCalledOnce();
    await click('Show diagram');
    expect(renderMermaid).toHaveBeenCalledTimes(2);
  });

  it('recovers a render-only card from invalid to valid saved source without remounting', async () => {
    vi.mocked(renderMermaid).mockRejectedValueOnce(new Error('Invalid syntax'));
    const editor = await mount({
      editable: false,
      mermaidMode: 'render-only',
    });
    const block = host.querySelector('.huabu-mermaid-block');
    expect(host.textContent).toContain('Diagram unavailable. Source is shown.');
    await act(async () =>
      editor.setMarkdown(markdown('flowchart LR\n B --> C')),
    );
    expect(host.querySelector('.huabu-mermaid-block')).toBe(block);
    expect(renderMermaid).toHaveBeenCalledTimes(2);
    expect(
      host.querySelector<HTMLElement>('.huabu-mermaid-source')?.hidden,
    ).toBe(true);
    expect(
      host.querySelector<HTMLElement>('.huabu-mermaid-diagram')?.hidden,
    ).toBe(false);
    expect(host.querySelector('[data-mermaid-pending]')).toBeNull();
  });

  it('ignores stale results after source replacement or editor destruction', async () => {
    let finish!: (image: MermaidImage) => void;
    vi.mocked(renderMermaid).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const editor = await mount({ editable: false });
    expect(host.querySelector('[data-mermaid-pending]')).not.toBeNull();
    await act(async () =>
      editor.setMarkdown(markdown('flowchart LR\n B --> C')),
    );
    expect(host.querySelector('img')?.getAttribute('src')).toBe(
      rendered('first').src,
    );
    await act(async () => finish(rendered('obsolete')));
    expect(host.querySelector('img')?.getAttribute('src')).toBe(
      rendered('first').src,
    );
    await act(async () => {
      editor.setMarkdown(markdown('flowchart LR\n C --> D'));
      await editor.destroy();
    });
    instance = undefined;
    expect(host.querySelector('.ProseMirror')).toBeNull();
  });

  it('restores source if the returned image cannot be displayed', async () => {
    const editor = await mount();
    const image = host.querySelector('img');
    if (!image) throw new Error('Missing rendered image');
    await act(async () => image.dispatchEvent(new Event('error')));
    expect(
      host.querySelector<HTMLElement>('.huabu-mermaid-source')?.hidden,
    ).toBe(false);
    expect(host.textContent).toContain('Diagram unavailable. Source is shown.');
    expect(editor.getMarkdown()).toContain(source);
    expect(renderMermaid).toHaveBeenCalledOnce();
  });

  it('renders offscreen without waiting for CodeMirror visibility and follows theme changes', async () => {
    host.style.position = 'absolute';
    host.style.left = '-100000px';
    await mount({ editable: false });
    expect(renderMermaid).toHaveBeenCalledOnce();
    await act(async () => document.documentElement.classList.add('dark'));
    expect(renderMermaid).toHaveBeenCalledTimes(2);
  });

  it('does not enable Mermaid in the restricted single-file renderer', async () => {
    const editor = await mount({ singleFile: true });
    const block = host.querySelector('.milkdown-code-block');
    await act(async () => editor.setMarkdown(`\`\`\`mer\n${source}\n\`\`\``));
    await act(async () => editor.setMarkdown(markdown()));
    expect(host.querySelector('.milkdown-code-block')).toBe(block);
    expect(renderMermaid).not.toHaveBeenCalled();
    expect(host.querySelector('.huabu-mermaid-block')).toBeNull();
    expect(editor.getMarkdown()).toContain(source);
  });
});
