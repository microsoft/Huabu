// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  FORM_CONTROLS_ATTRIBUTE,
  FORM_CONTROLS_SCOPE,
  isOutsideCanvasInteraction,
} from './isEditableTarget';

function mount(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  document.body.append(host);
  return host;
}

describe('isOutsideCanvasInteraction', () => {
  it('treats the controls of a marked form as outside the Canvas', () => {
    const host = mount(
      `<form><textarea id="t"></textarea><div ${FORM_CONTROLS_ATTRIBUTE}="${FORM_CONTROLS_SCOPE}"><button id="b"></button></div></form>`,
    );
    expect(isOutsideCanvasInteraction(host.querySelector('#b'))).toBe(true);
    // The text field stays outside the mark: its keys are decided elsewhere.
    expect(isOutsideCanvasInteraction(host.querySelector('#t'))).toBe(false);
    host.remove();
  });

  it('keeps panels, dialogs and menus outside the Canvas', () => {
    const host = mount(
      '<div data-canvas-panel="left"><i id="p"></i></div><div role="menu"><i id="m"></i></div><i id="c"></i>',
    );
    expect(isOutsideCanvasInteraction(host.querySelector('#p'))).toBe(true);
    expect(isOutsideCanvasInteraction(host.querySelector('#m'))).toBe(true);
    expect(isOutsideCanvasInteraction(host.querySelector('#c'))).toBe(false);
    host.remove();
  });
});
