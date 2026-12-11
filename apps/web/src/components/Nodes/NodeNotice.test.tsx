// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { FileText, RefreshCw } from 'lucide-react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NodeNotice, type NodeNoticeProps } from './NodeNotice';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('<NodeNotice>', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  const render = (props: NodeNoticeProps) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const mounted = root;
    act(() => mounted.render(<NodeNotice {...props} />));
    const full = container.querySelector<HTMLElement>('.node-notice__full');
    if (!full) throw new Error('Missing full layout');
    return full;
  };

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('puts the name first and the status under it, with the detail described', () => {
    const full = render({
      name: 'report.pdf',
      status: 'Upload failed',
      detail: 'Failed to save file',
    });
    expect(full.textContent).toBe('report.pdfUpload failed');
    const notice = full.closest('.node-notice');
    const describedBy = notice?.getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(describedBy)?.textContent).toBe(
      'Failed to save file',
    );
  });

  it('describes each action by the detail, as the container is not inherited', () => {
    const full = render({
      name: 'report.pdf',
      status: 'Upload failed',
      detail: 'Failed to save file',
      actions: [{ label: 'Retry', icon: RefreshCw, onClick: vi.fn() }],
    });
    const describedBy = full
      .closest('.node-notice')
      ?.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    for (const button of full
      .closest('.node-notice')
      ?.querySelectorAll('button') ?? [])
      expect(button.getAttribute('aria-describedby')).toBe(describedBy);
  });

  it('opens the detail when the keyboard reaches an action', async () => {
    const full = render({
      name: 'report.pdf',
      status: 'Upload failed',
      detail: 'Failed to save file',
      actions: [{ label: 'Retry', icon: RefreshCw, onClick: vi.fn() }],
    });
    await act(async () =>
      full.querySelector<HTMLButtonElement>('button')?.focus(),
    );
    await vi.waitFor(() =>
      expect(
        [...document.body.querySelectorAll('[role="tooltip"]')].map(
          (tooltip) => tooltip.textContent,
        ),
      ).toContain('Failed to save file'),
    );
  });

  it('uses the status as the title when there is no name', () => {
    const full = render({ status: 'File missing' });
    expect(full.textContent).toBe('File missing');
    expect(full.querySelector('.node-notice__status')?.textContent).toBe('');
  });

  it('keeps the actions in the layout so the pointer can swap them in', () => {
    const onClick = vi.fn();
    const full = render({
      name: 'report.pdf',
      status: 'Upload failed',
      actions: [{ label: 'Retry', icon: RefreshCw, onClick }],
    });
    expect(
      full
        .closest('.node-notice')
        ?.classList.contains('node-notice--actionable'),
    ).toBe(true);
    const retry = full.querySelector<HTMLButtonElement>(
      '.node-notice__swap button[aria-label="Retry"]',
    );
    act(() => retry?.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('shows the given icon in a turning ring while busy, and no problem mark', () => {
    const full = render({
      name: 'report.pdf',
      status: 'Uploading',
      busyIcon: FileText,
    });
    expect(full.querySelector('.node-notice__busy svg')).not.toBeNull();
    expect(full.querySelector('.text-danger')).toBeNull();
    const notice = full.closest('.node-notice');
    expect(notice?.classList.contains('node-notice--actionable')).toBe(false);
    // The larger mark needs a taller column, so the stylesheet keys on this.
    expect(notice?.classList.contains('node-notice--busy')).toBe(true);
  });
});
