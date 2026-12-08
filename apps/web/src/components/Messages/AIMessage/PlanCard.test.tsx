// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlanCard } from './PlanCard';

import type { AcpPlanEntry } from '@huabu/shared';
import type * as ReactI18next from 'react-i18next';

const { copy } = vi.hoisted(() => ({
  copy: vi.fn(),
}));

vi.mock('../../../utils/io/clipboard', () => ({
  copyToClipboard: copy,
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) =>
      options?.count === undefined ? key : `${key}:${options.count}`,
  }),
}));

vi.mock('lottie-react', () => ({ default: () => null }));

let root: Root;
let container: HTMLDivElement;

function render(entries: AcpPlanEntry[], isActive = false) {
  act(() => root.render(<PlanCard entries={entries} isActive={isActive} />));
}

function headerToggle(): HTMLButtonElement {
  const button = container.querySelector(
    '[data-assistant-plan] button[aria-expanded]',
  ) as HTMLButtonElement | null;
  if (!button) throw new Error('Missing PlanCard toggle button');
  return button;
}

function completedToggle(): HTMLButtonElement | null {
  return (
    ([...container.querySelectorAll('button')].find((el) =>
      el.textContent?.startsWith('messages.planCompletedItems:'),
    ) as HTMLButtonElement | undefined) ?? null
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function entry(
  content: string,
  status: AcpPlanEntry['status'],
  priority: AcpPlanEntry['priority'] = 'medium',
): AcpPlanEntry {
  return { content, status, priority };
}

describe('PlanCard', () => {
  it('defaults collapsed in historical/inactive turns and suppresses stale in-progress chrome', () => {
    const entries: AcpPlanEntry[] = [
      entry('Old finished task', 'completed'),
      entry('Interrupted step', 'in_progress'),
    ];
    render(entries, false);

    expect(headerToggle().getAttribute('aria-expanded')).toBe('false');
    expect(headerToggle().textContent).toContain('messages.plan· 1/2');
    expect(container.textContent).not.toContain('Old finished task');
    expect(container.textContent).not.toContain('messages.planInProgress');

    act(() => headerToggle().click());
    expect(headerToggle().getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Interrupted step');
    expect(container.textContent).not.toContain('messages.planInProgress');
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it('auto-expands while active with remaining items, auto-collapses when all complete, and re-expands if new pending items arrive', () => {
    render(
      [entry('Step 1', 'completed'), entry('Step 2', 'in_progress')],
      true,
    );
    expect(headerToggle().getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Step 1');
    expect(container.textContent).toContain('Step 2');
    expect(container.textContent).toContain('messages.planInProgress');

    render([entry('Step 1', 'completed'), entry('Step 2', 'completed')], true);
    expect(headerToggle().getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('Step 1');
    expect(container.textContent).not.toContain('messages.planInProgress');

    render(
      [
        entry('Step 1', 'completed'),
        entry('Step 2', 'completed'),
        entry('Step 3', 'pending'),
      ],
      true,
    );
    expect(headerToggle().getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Step 3');
  });

  it.each([true, false])(
    'preserves manual collapsed=%s choice across streaming updates and turn completion',
    (collapsed) => {
      const entries: AcpPlanEntry[] = [entry('Step 1', 'in_progress')];
      render(entries, true);
      act(() => headerToggle().click());
      if (!collapsed) act(() => headerToggle().click());

      render([entry('Step 1', 'completed')], false);
      expect(headerToggle().getAttribute('aria-expanded')).toBe(
        String(!collapsed),
      );
    },
  );

  it('folds accumulated completed items (>= 3) behind a secondary toggle when remaining items exist, while preserving original order on copy', () => {
    const entries: AcpPlanEntry[] = [
      entry('Done 1', 'completed'),
      entry('Pending middle', 'pending', 'high'),
      entry('Done 2', 'completed'),
      entry('Done 3', 'completed'),
      entry('Active tail', 'in_progress'),
    ];
    render(entries, true);

    expect(headerToggle().getAttribute('aria-expanded')).toBe('true');
    const foldBtn = completedToggle();
    expect(foldBtn).not.toBeNull();
    expect(foldBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(foldBtn?.textContent).toBe('messages.planCompletedItems:3');
    expect(container.textContent).not.toContain('Done 1');
    expect(container.textContent).toContain('Pending middle');
    expect(container.textContent).toContain('Active tail');

    act(() => foldBtn?.click());
    expect(foldBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('Done 1');
    expect(container.textContent).toContain('Done 2');
    expect(container.textContent).toContain('Done 3');

    const copyBtn = container.querySelector(
      'button[aria-label="messages.copyPlan"]',
    ) as HTMLButtonElement;
    act(() => copyBtn.click());
    expect(copy).toHaveBeenCalledWith(
      [
        '- [x] Done 1',
        '- [ ] Pending middle',
        '- [x] Done 2',
        '- [x] Done 3',
        '- [~] Active tail',
      ].join('\n'),
    );
  });

  it('shows all completed items directly without a secondary fold when an all-completed plan is manually expanded', () => {
    const entries: AcpPlanEntry[] = [
      entry('Done 1', 'completed'),
      entry('Done 2', 'completed'),
      entry('Done 3', 'completed'),
      entry('Done 4', 'completed'),
    ];
    render(entries, false);
    expect(headerToggle().getAttribute('aria-expanded')).toBe('false');

    act(() => headerToggle().click());
    expect(completedToggle()).toBeNull();
    expect(container.textContent).toContain('Done 1');
    expect(container.textContent).toContain('Done 4');
  });

  it('aligns outer card border at 4px and inner text at the 20px assistant spine with trailing chevrons', () => {
    const entries: AcpPlanEntry[] = [
      entry('Done 1', 'completed'),
      entry('Done 2', 'completed'),
      entry('Done 3', 'completed'),
      entry('Active tail', 'in_progress'),
    ];
    render(entries, true);

    const foldBtn = completedToggle();
    expect(foldBtn).not.toBeNull();
    act(() => foldBtn?.click());

    const card = container.querySelector('[data-assistant-plan]');
    const cardBox = card?.firstElementChild as HTMLElement | null;
    expect(card?.querySelector('.border-t, .border-l')).toBeNull();
    expect(cardBox?.className).toContain('ml-1');
    expect(cardBox?.className).toContain('mr-4');
    expect(headerToggle().parentElement?.className).toContain('px-4');
    expect(headerToggle().lastElementChild?.tagName.toLowerCase()).toBe('svg');
    expect(foldBtn?.lastElementChild?.tagName.toLowerCase()).toBe('svg');
    expect(foldBtn?.parentElement?.className).toContain('px-4');
    expect(card?.querySelector('ul')?.className).toContain('pl-4');
  });
});
