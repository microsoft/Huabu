// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EulaDialog } from './EulaDialog';

import type {
  DesktopEulaApi,
  DesktopEulaDocument,
} from '@huabu/shared/desktop-eula';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
const language = vi.hoisted(() => ({ change: vi.fn(async () => {}) }));
vi.mock('@/i18n', () => ({ i18n: { changeLanguage: language.change } }));
vi.mock('../components/Onboarding/LanguageMenu', () => ({
  LanguageMenu: ({
    onChoose,
  }: {
    onChoose: (value: string) => Promise<void>;
  }) => (
    <button data-testid="language" onClick={() => void onChoose('zh-CN')}>
      language
    </button>
  ),
}));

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
  mode: 'accept',
  language: null,
  topInset: 36,
};
let container: HTMLDivElement;
let root: Root;

const scrolled = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = scrolled;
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
    setLanguage: vi.fn(async () => {}),
  };
  act(() => root.render(<EulaDialog document={document} api={api} />));
  return api;
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const button = (name: string) =>
  [...dialog().querySelectorAll<HTMLButtonElement>('button')].find(
    (item) =>
      item.textContent === name || item.getAttribute('aria-label') === name,
  );
const escape = () =>
  act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });

describe('EULA dialog', () => {
  it('shows every canonical paragraph in order, in a dialog named by its heading', () => {
    renderAgreement();
    const article = dialog().querySelector('article')!;
    expect([...article.children].map((element) => element.textContent)).toEqual(
      text.trim().split(/\r?\n\s*\r?\n/),
    );
    expect(dialog().getAttribute('aria-modal')).toBe('true');
    expect(
      document.getElementById(dialog().getAttribute('aria-labelledby')!)
        ?.textContent,
    ).toBe('eula.title');
    // Tab reaches the agreement, so the keyboard can scroll all of it.
    expect(article.getAttribute('tabindex')).toBe('0');
  });

  it('asks a new install to agree or to quit, with no checkbox and no way to dismiss it', async () => {
    const api = renderAgreement();
    expect(dialog().querySelector('input')).toBeNull();
    expect(button('actions.close')).toBeUndefined();
    await escape();
    expect(api.respond).not.toHaveBeenCalled();
    await act(async () => button('eula.agreeAndContinue')!.click());
    expect(api.respond).toHaveBeenCalledExactlyOnceWith('agree');
  });

  it('quits on decline, and can be answered again if the quit does not happen', async () => {
    const api = renderAgreement();
    await act(async () => button('eula.decline')!.click());
    expect(api.respond).toHaveBeenCalledExactlyOnceWith('decline');
    expect(button('eula.agreeAndContinue')!.disabled).toBe(false);
  });

  it('says so when the language could not be kept', async () => {
    const api = renderAgreement();
    vi.mocked(api.setLanguage).mockRejectedValueOnce(new Error('Disk is full'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () =>
      dialog()
        .querySelector<HTMLButtonElement>('[data-testid="language"]')!
        .click(),
    );
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
      'Disk is full',
    );
    expect(language.change).not.toHaveBeenCalled();
  });

  it('lets a new install choose the language, which the main process keeps', async () => {
    const api = renderAgreement();
    await act(async () =>
      dialog()
        .querySelector<HTMLButtonElement>('[data-testid="language"]')!
        .click(),
    );
    expect(api.setLanguage).toHaveBeenCalledExactlyOnceWith('zh-CN');
    expect(language.change).toHaveBeenCalledExactlyOnceWith('zh-CN');
  });

  it('says the agreement has changed to someone who accepted an earlier one, in the language they already use', async () => {
    const api = renderAgreement({ ...agreement, mode: 'updated' });
    expect(
      document.getElementById(dialog().getAttribute('aria-labelledby')!)
        ?.textContent,
    ).toBe('eula.updatedTitle');
    expect(dialog().querySelector('[data-testid="language"]')).toBeNull();
    expect(button('actions.close')).toBeUndefined();
    await act(async () => button('eula.agree')!.click());
    expect(api.respond).toHaveBeenCalledExactlyOnceWith('agree');
  });

  it('only closes when opened to be read, by its button, its corner or Escape', async () => {
    const api = renderAgreement({ ...agreement, mode: 'view' });
    expect(button('eula.decline')).toBeUndefined();
    expect(button('eula.agreeAndContinue')).toBeUndefined();
    expect(dialog().querySelector('[data-testid="language"]')).toBeNull();
    await escape();
    expect(api.respond).toHaveBeenCalledExactlyOnceWith('close');
  });

  it('says why an answer could not be given, and can be answered again', async () => {
    const api = renderAgreement();
    vi.mocked(api.respond).mockRejectedValueOnce(new Error('Disk is full'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => button('eula.agreeAndContinue')!.click());
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
      'Disk is full',
    );
    // The reason follows the whole agreement; it is scrolled into view.
    expect(scrolled).toHaveBeenCalled();
    expect(button('eula.agreeAndContinue')!.disabled).toBe(false);
  });
});
