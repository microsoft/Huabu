// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  MAX_RENDER_CHARS,
  WebRenderError,
  renderWebMarkdown,
} from './web-render.js';

/** About 1 s of `marked` at 4 KB, and cubic: effectively unbounded at 24 KB. */
const PATHOLOGICAL = '[a]('.repeat(6000);

describe('renderWebMarkdown', () => {
  it('renders sanitized HTML for reader and preview', async () => {
    const markdown =
      '# Title\n\n[link](https://example.com) <script>x</script>';
    const reader = await renderWebMarkdown('c/ok', 'reader', markdown);
    expect(reader).toContain('<h1>Title</h1>');
    expect(reader).toContain('rel="noopener noreferrer"');
    expect(reader).not.toContain('<script');

    const preview = await renderWebMarkdown('c/ok', 'preview', markdown);
    expect(preview).toContain('<h1>Title</h1>');
    expect(preview).not.toContain('<a ');
  });

  it('refuses oversized content without parsing it', async () => {
    const error = await renderWebMarkdown(
      'c/big',
      'reader',
      'a'.repeat(MAX_RENDER_CHARS + 1),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WebRenderError);
    expect((error as WebRenderError).reason).toBe('too-large');
  });

  it('keeps the event loop free, stops a runaway parse and recovers', async () => {
    let maxStall = 0;
    let last = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      maxStall = Math.max(maxStall, now - last);
      last = now;
    }, 10);

    try {
      const started = performance.now();
      const error = await renderWebMarkdown('c/slow', 'reader', PATHOLOGICAL, {
        timeoutMs: 300,
      }).catch((e: unknown) => e);
      expect((error as WebRenderError).reason).toBe('timeout');
      expect(performance.now() - started).toBeLessThan(3000);
      expect(maxStall).toBeLessThan(250);

      // The worker that was stopped is replaced.
      await expect(
        renderWebMarkdown('c/after', 'reader', 'still **works**'),
      ).resolves.toContain('<strong>works</strong>');
    } finally {
      clearInterval(ticker);
    }
  });

  it('answers a repeat of a failed node at once, until the content changes', async () => {
    await renderWebMarkdown('c/bad', 'reader', PATHOLOGICAL, {
      timeoutMs: 300,
    }).catch(() => undefined);

    const started = performance.now();
    const error = await renderWebMarkdown('c/bad', 'reader', PATHOLOGICAL, {
      timeoutMs: 300,
    }).catch((e: unknown) => e);
    expect((error as WebRenderError).reason).toBe('timeout');
    expect(performance.now() - started).toBeLessThan(100);

    await expect(
      renderWebMarkdown('c/bad', 'reader', 'edited'),
    ).resolves.toContain('edited');
  });

  it('fails requests queued behind an identical failing render without running them', async () => {
    const started = performance.now();
    const results = await Promise.all(
      ['reader', 'preview', 'reader', 'preview'].map((kind) =>
        renderWebMarkdown(
          'c/queued',
          kind as 'reader' | 'preview',
          PATHOLOGICAL,
          {
            timeoutMs: 300,
          },
        ).catch((e: unknown) => e as WebRenderError),
      ),
    );
    expect(results.map((r) => (r as WebRenderError).reason)).toEqual([
      'timeout',
      'timeout',
      'timeout',
      'timeout',
    ]);
    // One timeout, not four.
    expect(performance.now() - started).toBeLessThan(900);
  });

  it('refuses requests beyond the queue instead of holding them all', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 45 }, (_, i) =>
        renderWebMarkdown(`c/burst-${i}`, 'reader', `item ${i}`),
      ),
    );
    const refused = results.filter(
      (r) =>
        r.status === 'rejected' &&
        (r.reason as WebRenderError).reason === 'busy',
    );
    expect(refused.length).toBeGreaterThan(0);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(33);
    // A refusal is not remembered against the content.
    await expect(
      renderWebMarkdown('c/burst-44', 'reader', 'item 44'),
    ).resolves.toContain('item 44');
  });

  it('survives a parse that exhausts memory', async () => {
    // 813 K characters: inside the size limit, and still exhausts the heap.
    const nested = Array.from(
      { length: 900 },
      (_, i) => `${' '.repeat(i * 2)}- x`,
    ).join('\n');
    const error = await renderWebMarkdown('c/oom', 'reader', nested, {
      timeoutMs: 20_000,
    }).catch((e: unknown) => e);
    expect((error as WebRenderError).reason).toBe('failed');

    await expect(
      renderWebMarkdown('c/after-oom', 'reader', 'fine'),
    ).resolves.toContain('fine');
  }, 30_000);
});
