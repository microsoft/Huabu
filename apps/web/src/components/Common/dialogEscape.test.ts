// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { afterEach, describe, expect, it } from 'vitest';

import { ownsEscape } from './dialogEscape';

function dialog(): HTMLElement {
  const element = document.createElement('div');
  element.setAttribute('role', 'dialog');
  element.setAttribute('aria-modal', 'true');
  const button = document.createElement('button');
  element.append(button);
  document.body.append(element);
  return element;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('ownsEscape', () => {
  it('gives Escape to the only dialog open, wherever focus is', () => {
    const only = dialog();
    expect(ownsEscape(only)).toBe(true);
  });

  it('gives Escape to the dialog holding focus, not to the one under it', () => {
    const under = dialog();
    const over = dialog();
    over.querySelector('button')?.focus();
    expect(ownsEscape(over)).toBe(true);
    expect(ownsEscape(under)).toBe(false);
  });

  it('gives Escape to neither of two dialogs when focus is in none', () => {
    const first = dialog();
    const second = dialog();
    expect(ownsEscape(first)).toBe(false);
    expect(ownsEscape(second)).toBe(false);
  });

  it('never gives it to a dialog that is not there', () => {
    expect(ownsEscape(null)).toBe(false);
  });
});
