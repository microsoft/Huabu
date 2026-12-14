// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

// @vitest-environment node

import { describe, expect, it } from 'vitest';

import viteConfig, { startupPrefetchPlugin } from './vite.config';

describe('Vite feature flags', () => {
  it('declares Vue esm-bundler defaults used by Milkdown', async () => {
    if (typeof viteConfig !== 'function') {
      throw new TypeError('Expected Vite config to be a function');
    }

    const config = await viteConfig({
      command: 'serve',
      mode: 'test',
      isSsrBuild: false,
      isPreview: false,
    });

    expect(config.define).toMatchObject({
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    });
  });
});

describe('startup prefetch plugin', () => {
  const html = '<head><!-- startup-prefetch --><title>x</title></head>';
  const transform = (apiBase: string | undefined) => {
    const hook = startupPrefetchPlugin(apiBase).transformIndexHtml;
    const handler = typeof hook === 'function' ? hook : hook?.handler;
    return (handler as (html: string) => string).call({} as never, html);
  };

  it('inlines the script ahead of everything else in the head', () => {
    const out = transform(undefined);
    expect(out).toMatch(/^<head><script>[\s\S]*__huabuStartupPrefetch/);
    expect(out).not.toContain('<!-- startup-prefetch -->');
    // Only the code travels, none of the file's leading comments.
    expect(out).not.toMatch(/<script>\s*(\/\/|\/\*)/);
    expect(out).toContain('<title>x</title>');
  });

  it('leaves it out when the API lives on another origin', () => {
    expect(transform('https://api.example.com')).toBe(
      '<head><title>x</title></head>',
    );
  });
});
