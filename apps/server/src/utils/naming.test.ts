// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { performance } from 'node:perf_hooks';

import { describe, expect, it } from 'vitest';

import {
  dedupeDisplayLabel,
  MAX_FILENAME_LENGTH,
  normalizeForCompare,
  toSafeFilename,
} from './naming.js';

describe('toSafeFilename boundary cleanup', () => {
  it.each([
    [' ..report.md. ', 'report.md'],
    ['.env', 'env'],
    ['\u2003..cafe\u0301 report.md.\u00a0', 'caf\u00e9 report.md'],
    ['a .. b', 'a .. b'],
    [' ...\u2003 ', 'Untitled'],
    ['\tname\r\n', '_name__'],
  ])('preserves filename cleanup for %j', (input, expected) => {
    expect(toSafeFilename(input)).toBe(expected);
  });

  it.each([' ', '.'])(
    'handles a long internal %j run without quadratic backtracking',
    (character) => {
      const input = `a${character.repeat(100_000)}b`;
      const started = performance.now();
      const result = toSafeFilename(input);
      const elapsed = performance.now() - started;

      expect(result).toBe(input.slice(0, 120));
      // Linear cleanup takes milliseconds; allow a full second on slow CI.
      expect(elapsed).toBeLessThan(1_000);
    },
  );
});

describe('dedupeDisplayLabel', () => {
  it('preserves display punctuation while deduplicating by safe filename', () => {
    expect(
      dedupeDisplayLabel('Ops: Coordinator', 'node-2', ['Ops_ Coordinator']),
    ).toBe('Ops: Coordinator (2)');
  });

  it('trims near-limit stems so the (N) suffix survives MAX_FILENAME_LENGTH', () => {
    const longLabel = 'x'.repeat(MAX_FILENAME_LENGTH);
    const allocated = dedupeDisplayLabel(longLabel, 'node-2', [longLabel]);
    expect(allocated.endsWith(' (2)')).toBe(true);
    expect(normalizeForCompare(toSafeFilename(allocated, 'node-2'))).not.toBe(
      normalizeForCompare(toSafeFilename(longLabel, 'node-1')),
    );
  });

  it('terminates when characters expand under NFC to MAX_FILENAME_LENGTH', () => {
    // U+0958 (length 1) canonically decomposes under NFC to U+0915 + U+093C (length 2).
    const expandingLabel = '\u0958'.repeat(MAX_FILENAME_LENGTH / 2);
    const baseSafe = toSafeFilename(expandingLabel, 'node-1');
    expect(baseSafe).toHaveLength(MAX_FILENAME_LENGTH);

    const allocated = dedupeDisplayLabel(expandingLabel, 'node-2', [baseSafe]);
    expect(allocated.endsWith(' (2)')).toBe(true);
    expect(normalizeForCompare(toSafeFilename(allocated, 'node-2'))).not.toBe(
      normalizeForCompare(baseSafe),
    );
  });

  it('does not leave a dangling UTF-16 high surrogate when trimming astral stems', () => {
    // 60 astral code points = 120 UTF-16 code units; maxStem for " (10)" is 115 (odd).
    const astralLabel = '🚀'.repeat(MAX_FILENAME_LENGTH / 2);
    const existing = [
      toSafeFilename(astralLabel, 'node-1'),
      ...Array.from({ length: 8 }, (_, idx) =>
        toSafeFilename(
          `${astralLabel.slice(0, 116)} (${idx + 2})`,
          `node-${idx + 2}`,
        ),
      ),
    ];
    const allocated = dedupeDisplayLabel(astralLabel, 'node-10', existing);
    expect(allocated.endsWith(' (10)')).toBe(true);
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        allocated,
      ),
    ).toBe(false);
  });
});
