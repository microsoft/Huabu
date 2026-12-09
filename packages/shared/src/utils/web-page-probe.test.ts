// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { WEB_PAGE_PROBE_SCRIPT, injectWebPageProbe } from './web-page-probe.js';

describe('injectWebPageProbe', () => {
  it('puts the probe last in the body, after the page own scripts', () => {
    const page =
      '<!doctype html><html><body><p>Hi</p><script>run()</script></body></html>';
    const framed = injectWebPageProbe(page);
    expect(framed).toBe(
      `<!doctype html><html><body><p>Hi</p><script>run()</script><script data-huabu-page-probe>${WEB_PAGE_PROBE_SCRIPT}</script></body></html>`,
    );
  });

  it('uses the last closing body tag, whatever its case', () => {
    const framed = injectWebPageProbe(
      '<body><pre>&lt;/body&gt; </body> text</pre></BODY>',
    );
    expect(framed.endsWith('</script></BODY>')).toBe(true);
    expect(
      framed.startsWith('<body><pre>&lt;/body&gt; </body> text</pre>'),
    ).toBe(true);
  });

  it('appends the probe to a page that never closes its body', () => {
    const framed = injectWebPageProbe('<p>Fragment</p>');
    expect(
      framed.startsWith('<p>Fragment</p><script data-huabu-page-probe>'),
    ).toBe(true);
  });

  it('cannot be ended early by its own text', () => {
    // The probe sits inside a script element: a closing tag in its source
    // would end the element and spill the rest onto the page.
    expect(WEB_PAGE_PROBE_SCRIPT).not.toMatch(/<\/script/i);
    expect(WEB_PAGE_PROBE_SCRIPT).not.toContain('<!--');
  });
});
