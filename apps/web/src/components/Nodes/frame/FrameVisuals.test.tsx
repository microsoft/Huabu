// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ReactFlowProvider } from '@xyflow/react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FRAME_DESIGN_CONFIG } from './frameDesign';
import { FrameHeader } from './FrameHeader.tsx';
import { FrameSurface } from './FrameSurface.tsx';
import { LayerLabel } from './LayerPriority';
import { ViewportSemanticPlaceholder } from '../SemanticPlaceholder';
import { noteFarLabel } from '../semanticZoom/noteFarDescription';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('Frame visual primitives', () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    if (root) act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('only renders complete lines in short Note previews', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32);
    container = document.createElement('div');
    root = createRoot(container);
    const render = (height: number) =>
      act(() =>
        root?.render(
          <ReactFlowProvider>
            <ViewportSemanticPlaceholder
              active
              type="note"
              data={{ type: 'note', content: '预览内容' }}
              width={200}
              height={height}
              label={{ title: '跨层', description: '预览内容' }}
            />
          </ReactFlowProvider>,
        ),
      );
    render(25);
    expect(
      container
        .querySelector('[data-study-label]')
        ?.getAttribute('aria-hidden'),
    ).toBe('true');
    render(42);
    expect(container.querySelector('[data-study-title]')?.textContent).toBe(
      '跨层',
    );
    expect(container.querySelector('[data-study-description]')).toBeNull();
    render(105);
    expect(
      container.querySelector('[data-study-description]')?.textContent,
    ).toBe('预览内容');
    render(300);
    expect(
      container.querySelector<HTMLElement>('[data-study-title]')?.style
        .maxHeight,
    ).toBe('256px');
  });

  it('shows a heading-only Note with its original section hierarchy', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32);
    container = document.createElement('div');
    root = createRoot(container);
    const label = noteFarLabel(
      '# Original\n\n## Section\n\n### Detail',
      'File label',
    );
    act(() =>
      root?.render(
        <ReactFlowProvider>
          <ViewportSemanticPlaceholder
            active
            type="note"
            data={{ type: 'note', content: '' }}
            width={400}
            height={300}
            label={label}
          />
        </ReactFlowProvider>,
      ),
    );
    expect(container.querySelector('[data-study-title]')?.textContent).toBe(
      'Original',
    );
    expect(container.textContent).not.toContain('File label');
    expect(container.querySelector('[aria-level="2"]')?.textContent).toBe(
      'Section',
    );
    expect(container.querySelector('[aria-level="3"]')?.textContent).toBe(
      'Detail',
    );
  });

  it('retains Note fields, inline code and numbered steps without repeating the heading', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(32);
    container = document.createElement('div');
    root = createRoot(container);
    const label = noteFarLabel(
      '# tmux\n\n定位：终端复用器\n\n3. **恢复** `tmux attach`\n4. 继续工作',
      'tmux',
    );
    act(() =>
      root?.render(
        <ReactFlowProvider>
          <ViewportSemanticPlaceholder
            active
            type="note"
            data={{ type: 'note', content: '' }}
            width={400}
            height={300}
            label={label}
          />
        </ReactFlowProvider>,
      ),
    );
    const rows = container.querySelectorAll('[data-note-excerpt-row]');
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector('strong')?.textContent).toBe('定位：');
    expect(rows[1].textContent).toMatch(/^3\.\s恢复 tmux attach$/);
    expect(rows[1].querySelector('code')?.textContent).toBe('tmux attach');
    expect(rows[2].textContent).toMatch(/^4\.\s继续工作$/);
  });

  it('allows a narrow Frame to use all complete rows, with title first', () => {
    container = document.createElement('div');
    root = createRoot(container);
    const render = (height: number) =>
      act(() =>
        root?.render(
          <LayerLabel
            width={115}
            height={height}
            zoom={1}
            count={6}
            fontSize={18}
            title="研究方向与后续计划"
            description={'一\n二\n三\n四\n五\n六'}
          />,
        ),
      );
    render(45);
    expect(container.querySelector('[data-frame-region-summary]')).toBeNull();
    render(160);
    expect(
      container.querySelector('[data-frame-region-summary]')?.textContent,
    ).toContain('五\n•\u00a0六');
    expect(
      container.querySelector('[data-frame-region-title]')?.parentElement?.style
        .maxHeight,
    ).toBe('132px');
  });

  it.each([1, 12, 120])(
    'keeps the %s child count outside the clamped title',
    (childCount) => {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      act(() =>
        root?.render(
          <LayerLabel
            count={childCount}
            width={120}
            height={120}
            fontSize={14}
            title="Agent task orchestration IDE"
            zoom={0.1}
          />,
        ),
      );
      const title = container.querySelector<HTMLElement>(
        '[data-frame-region-title]',
      );
      const count = container.querySelector<HTMLElement>(
        '[data-frame-region-count]',
      );
      expect(count?.textContent?.trim()).toBe(String(childCount));
      expect(title?.contains(count)).toBe(false);
    },
  );

  it('renders the production surface independently of canvas state', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() =>
      root?.render(
        <FrameSurface accent={null} borderRadius={32}>
          Frame content
        </FrameSurface>,
      ),
    );

    const surface = container.firstElementChild as HTMLElement | null;
    expect(surface?.classList.contains('bg-surface')).toBe(true);
    expect(surface?.style.borderWidth).toBe(
      `${FRAME_DESIGN_CONFIG.appearance.borderWidth}px`,
    );
    expect(surface?.style.borderStyle).toBe(
      FRAME_DESIGN_CONFIG.appearance.borderStyle,
    );
    expect(surface?.style.borderRadius).toBe('32px');
  });

  it('keeps the title before the icon-free instruction badge', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() =>
      root?.render(
        <FrameHeader
          metrics={{
            left: 20,
            top: 10,
            height: 43,
            fontSize: 36,
            maxWidth: 800,
          }}
          accent="#ffffff"
          instructionKind="prompt"
        >
          <span data-frame-title>Prompt</span>
        </FrameHeader>,
      ),
    );

    const header = container.firstElementChild;
    expect(header?.children).toHaveLength(3);
    expect(header?.children[0].getAttribute('aria-hidden')).toBe('true');
    expect(
      header?.children[1].querySelector('[data-frame-title]'),
    ).not.toBeNull();
    expect(header?.children[2].textContent).toBe('node.promptFrameBadgeGlobal');
    expect(header?.classList.contains('pointer-events-none')).toBe(true);
    expect(header?.children[2].classList.contains('pointer-events-auto')).toBe(
      true,
    );
    expect(header?.children[2].getAttribute('title')).toBe(
      'node.promptFrameBadgeGlobalDescription',
    );
    expect(header?.querySelector('svg')).toBeNull();
  });
});
