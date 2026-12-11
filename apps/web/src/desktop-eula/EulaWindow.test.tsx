// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EulaWindow } from './EulaWindow';

import type {
  DesktopEulaApi,
  DesktopEulaDocument,
} from '@huabu/shared/desktop-eula';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const text = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../../desktop/packaging/EULA.txt',
  ),
  'utf8',
);
const agreement: DesktopEulaDocument = {
  text,
  version: '2026-12',
  requiresAcceptance: true,
};
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function renderAgreement(document = agreement) {
  const api: DesktopEulaApi = {
    read: vi.fn(async () => document),
    respond: vi.fn(async () => {}),
  };
  act(() => root.render(<EulaWindow document={document} api={api} />));
  return api;
}

describe('EULA dialog', () => {
  it('preserves every canonical paragraph in order while exposing navigable section headings', () => {
    renderAgreement();
    const article = container.querySelector('article');
    expect(
      Array.from(article?.children ?? [], (element) => element.textContent),
    ).toEqual(text.trim().split(/\r?\n\s*\r?\n/));
    const sectionHeadings = Array.from(
      container.querySelectorAll('h2'),
      (element) => element.textContent,
    );
    expect(sectionHeadings).toHaveLength(15);
    expect(sectionHeadings[0]).toBe('1. The Software');
    expect(sectionHeadings.at(-1)).toBe('15. Miscellaneous');
    expect(
      Array.from(
        container.querySelectorAll('nav button'),
        (element) => element.textContent,
      ),
    ).toEqual(sectionHeadings);
    expect(container.querySelector('footer')?.closest('section')).toBeNull();
    expect(container.querySelector('section')?.tabIndex).toBe(0);
  });

  it('navigates to a section without hiding text or recording consent', () => {
    const api = renderAgreement();
    const section = container.querySelector('h2');
    if (!section) throw new Error('The agreement section heading is missing.');
    const scroll = vi.spyOn(section, 'scrollIntoView');
    const navigationButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent === section.textContent);
    act(() => navigationButton?.click());
    expect(scroll).toHaveBeenCalledWith({ block: 'start' });
    expect(document.activeElement).toBe(section);
    expect(navigationButton?.getAttribute('aria-current')).toBe('location');
    expect(container.querySelectorAll('article > *')).toHaveLength(
      text.trim().split(/\r?\n\s*\r?\n/).length,
    );
    expect(api.respond).not.toHaveBeenCalled();
  });

  it('keeps the contents selection in sync with document scrolling', () => {
    renderAgreement();
    expect(container.querySelector('nav [aria-current="location"]')).toBeNull();
    const viewport = container.querySelector('section');
    if (!viewport) throw new Error('The agreement scroll viewport is missing.');
    const headings = Array.from(
      container.querySelectorAll('article h1, article h2'),
    );
    for (const [index, heading] of headings.entries()) {
      vi.spyOn(heading, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, index < 2 ? -100 : 200, 400, 40),
      );
    }
    act(() => viewport.dispatchEvent(new Event('scroll')));
    const selected = container.querySelector('nav [aria-current="location"]');
    expect(selected?.textContent).toBe('1. The Software');
    for (const [index, heading] of headings.entries()) {
      vi.mocked(heading.getBoundingClientRect).mockReturnValue(
        new DOMRect(0, index === 0 ? -100 : 200, 400, 40),
      );
    }
    act(() => viewport.dispatchEvent(new Event('scroll')));
    expect(container.querySelector('nav [aria-current="location"]')).toBeNull();
  });

  it('keeps acceptance explicit without adding a checkbox or scroll requirement', async () => {
    const api = renderAgreement();
    const agree = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Agree',
    );
    expect(agree?.disabled).toBe(false);
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    expect(api.respond).not.toHaveBeenCalled();
    await act(async () => agree?.click());
    expect(api.respond).toHaveBeenCalledExactlyOnceWith('agree');
  });

  it('selects the final section when scrolling reaches the end of the document', () => {
    renderAgreement();
    const viewport = container.querySelector('section');
    if (!viewport) throw new Error('The agreement scroll viewport is missing.');
    Object.defineProperties(viewport, {
      scrollTop: { value: 100 },
      clientHeight: { value: 300 },
      scrollHeight: { value: 400 },
    });
    for (const heading of container.querySelectorAll(
      'article h1, article h2',
    )) {
      vi.spyOn(heading, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(0, 200, 400, 40),
      );
    }
    act(() => viewport.dispatchEvent(new Event('scroll')));
    expect(
      container.querySelector('nav [aria-current="location"]')?.textContent,
    ).toBe('15. Miscellaneous');
  });

  it('retains a read-only viewer without an acceptance action', async () => {
    const api = renderAgreement({ ...agreement, requiresAcceptance: false });
    const buttons =
      container.querySelectorAll<HTMLButtonElement>('footer button');
    expect(Array.from(buttons, (button) => button.textContent)).toEqual([
      'Close',
    ]);
    await act(async () => buttons[0]?.click());
    expect(api.respond).toHaveBeenCalledExactlyOnceWith('close');
  });
});
