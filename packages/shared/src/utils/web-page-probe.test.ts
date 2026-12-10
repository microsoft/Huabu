// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { WEB_PAGE_PROBE_SCRIPT, injectWebPageProbe } from './web-page-probe.js';

describe('injectWebPageProbe', () => {
  it('adds the probe after the whole page, so after its own scripts', () => {
    const page =
      '<!doctype html><html><body><p>Hi</p><script>run()</script></body></html>';
    expect(injectWebPageProbe(page)).toBe(
      `${page}<script data-huabu-page-probe>${WEB_PAGE_PROBE_SCRIPT}</script>`,
    );
  });

  it('leaves the page as written, whatever in it looks like a closing tag', () => {
    // No body end tag: the only one is text inside a script's string.
    const page = '<body><script>window.template = "</body>";</script>';
    expect(injectWebPageProbe(page).startsWith(`${page}<script data-`)).toBe(
      true,
    );
  });

  it('cannot be ended early by its own text', () => {
    // The probe sits inside a script element: a closing tag in its source
    // would end the element and spill the rest onto the page.
    expect(WEB_PAGE_PROBE_SCRIPT).not.toMatch(/<\/script/i);
    expect(WEB_PAGE_PROBE_SCRIPT).not.toContain('<!--');
  });
});
