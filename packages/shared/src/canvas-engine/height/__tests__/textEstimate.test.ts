// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * @file The renderer-free estimate of Text and Question boxes.
 *
 * `textEstimate.real.json` holds heights the desktop app rendered on macOS
 * for Text nodes of the stated content, width, font size and weight. The
 * first group pins how closely the estimate follows them.
 */

import { describe, expect, it } from 'vitest';

import { measuredSizeKey } from '../freshness.js';
import {
  TEXT_BOX_METRICS,
  countWrappedLines,
  estimateNodeTextBox,
  estimateTextBoxHeight,
} from '../textEstimate.js';
import rendered from './textEstimate.real.json' with { type: 'json' };

import type { Node } from '@xyflow/react';

interface Rendered {
  text: string;
  width: number;
  fontSize: number;
  bold: boolean;
  height: number;
}

function lineError(sample: Rendered): number {
  const estimated = estimateTextBoxHeight(
    {
      text: sample.text,
      width: sample.width,
      fontSize: sample.fontSize,
      weight: sample.bold ? 'bold' : 'normal',
    },
    TEXT_BOX_METRICS,
  );
  return Math.round(
    (Math.ceil(estimated) - sample.height) /
      (sample.fontSize * TEXT_BOX_METRICS.lineHeight),
  );
}

describe('estimate against heights the app rendered', () => {
  const samples = rendered as Rendered[];
  const atDefault = samples.filter((s) => s.fontSize === 24);
  const atOther = samples.filter((s) => s.fontSize !== 24);

  it('has both groups to check', () => {
    expect(atDefault.length).toBeGreaterThanOrEqual(50);
    expect(atOther.length).toBeGreaterThanOrEqual(40);
  });

  it('gets the line count right for at least 95% at the default font size', () => {
    const errors = atDefault.map(lineError);
    const exact = errors.filter((e) => e === 0).length;

    expect(exact / errors.length).toBeGreaterThanOrEqual(0.95);
  });

  it('never estimates a default-size box shorter than it renders', () => {
    expect(atDefault.map(lineError).filter((e) => e < 0)).toEqual([]);
  });

  it('gets the line count right for at least 85% at other font sizes', () => {
    const errors = atOther.map(lineError);
    const exact = errors.filter((e) => e === 0).length;

    expect(exact / errors.length).toBeGreaterThanOrEqual(0.85);
  });

  it('rarely estimates short at other font sizes, and then by one line', () => {
    const short = atOther.map(lineError).filter((e) => e < 0);

    expect(short.length).toBeLessThanOrEqual(2);
    expect(Math.min(0, ...short)).toBeGreaterThanOrEqual(-2);
  });

  it('matches the rendered height to the pixel when the lines match', () => {
    const exact = atDefault.filter((sample) => lineError(sample) === 0);
    for (const sample of exact) {
      const estimated = Math.ceil(
        estimateTextBoxHeight(
          {
            text: sample.text,
            width: sample.width,
            fontSize: 24,
            weight: sample.bold ? 'bold' : 'normal',
          },
          TEXT_BOX_METRICS,
        ),
      );
      expect(Math.abs(estimated - sample.height)).toBeLessThanOrEqual(1);
    }
  });
});

describe('countWrappedLines', () => {
  // Every glyph one em wide: widths below are in characters.
  const em = () => 1000;
  const lines = (text: string, chars: number) =>
    countWrappedLines(text, chars * 1000, em);

  it('gives an empty text and each empty paragraph one line', () => {
    expect(lines('', 10)).toBe(1);
    expect(lines('a\n\nb', 10)).toBe(3);
    expect(lines('a\r\nb', 10)).toBe(2);
  });

  it('breaks between words and lets the space at the end hang', () => {
    expect(lines('aaaa bbbb', 9)).toBe(1);
    expect(lines('aaaa bbbb', 8)).toBe(2);
    // The second word fits exactly; the space before it was left behind.
    expect(lines('aaaa bbbb', 4)).toBe(2);
  });

  it('breaks CJK between any two characters', () => {
    expect(lines('一二三四五六', 3)).toBe(2);
    expect(lines('一二三四五六七', 3)).toBe(3);
  });

  it('keeps closing punctuation off the start of a line', () => {
    // "三。" stays together, so the first line holds only two characters.
    expect(lines('一二三。四', 3)).toBe(2);
    expect(lines('一二三四', 3)).toBe(2);
  });

  it('keeps an opening bracket with what follows it', () => {
    expect(lines('一二（三四', 3)).toBe(2);
  });

  it('breaks a word longer than the line where it runs out', () => {
    expect(lines('abcdefghij', 4)).toBe(3);
  });

  it('breaks after a hyphen', () => {
    expect(lines('aaaa-bbbb', 5)).toBe(2);
    expect(lines('aaaa-bbbb', 9)).toBe(1);
  });

  it('treats a URL as one box, broken only where it runs out', () => {
    // As words it would break after "https:"; as one box it fills the line.
    expect(lines('x https://a.io/b', 8)).toBe(3);
  });
});

describe('estimateNodeTextBox', () => {
  const node = (patch: Partial<Node> & { data?: Record<string, unknown> }) =>
    ({
      id: 'n',
      position: { x: 0, y: 0 },
      type: 'text',
      style: { width: 400 },
      data: {},
      ...patch,
    }) as Node;

  it('sizes a one-line Text at the default font', () => {
    // 24px × 1.5 line + 2 × 4.5 padding + the 2px shell.
    expect(estimateNodeTextBox(node({ data: { content: '你好' } }))).toEqual({
      width: 400,
      height: 47,
    });
  });

  it('sizes an empty Text as its placeholder line', () => {
    expect(estimateNodeTextBox(node({}))?.height).toBe(47);
  });

  it('scales padding and line height with the authored font size', () => {
    expect(
      estimateNodeTextBox(
        node({ data: { content: '你好', style: { fontSize: 48 } } }),
      )?.height,
    ).toBe(92);
  });

  it('wraps a Text to more lines in a narrower box', () => {
    const content = '画布是人和代理共用的记忆，不是过程记录。';
    const wide = estimateNodeTextBox(node({ data: { content } }));
    const narrow = estimateNodeTextBox(
      node({ data: { content }, style: { width: 200 } }),
    );

    expect(narrow?.height).toBeGreaterThan(wide?.height ?? Infinity);
  });

  it('sizes a one-line Question as the app renders it', () => {
    // ceil(24 × 1.3) + 2 × 36, as four Questions in a real Space measure.
    expect(
      estimateNodeTextBox(
        node({ type: 'question', data: { label: '方案构思与实现规划' } }),
      ),
    ).toEqual({ width: 400, height: 104 });
  });

  it('lays a Question out from its label, else the start of its content', () => {
    const long = '问'.repeat(300);
    const labelled = estimateNodeTextBox(
      node({ type: 'question', data: { label: '短', content: long } }),
    );
    const preview = estimateNodeTextBox(
      node({ type: 'question', data: { content: long } }),
    );
    const eighty = estimateNodeTextBox(
      node({ type: 'question', data: { content: `${'问'.repeat(80)}…` } }),
    );

    expect(labelled?.height).toBe(104);
    expect(preview?.height).toBe(eighty?.height);
  });

  it('has no estimate without a width to wrap in or for other node types', () => {
    expect(estimateNodeTextBox(node({ style: {} }))).toBeUndefined();
    expect(estimateNodeTextBox(node({ type: 'note' }))).toBeUndefined();
  });
});

describe('measuredSizeKey', () => {
  const node = (patch: Partial<Node> & { data?: Record<string, unknown> }) =>
    ({
      id: 'n',
      position: { x: 0, y: 0 },
      type: 'text',
      style: { width: 400 },
      data: { content: '你好' },
      ...patch,
    }) as Node;

  it('changes with the font a Text is set in', () => {
    const plain = measuredSizeKey(node({}));

    for (const style of [
      { fontSize: 48 },
      { fontWeight: 'bold' },
      { fontFamily: 'mono' },
      { fontStyle: 'italic' },
    ]) {
      expect(
        measuredSizeKey(node({ data: { content: '你好', style } })),
      ).not.toBe(plain);
    }
  });

  it('does not change with a colour or a label on a Text', () => {
    const plain = measuredSizeKey(node({}));

    expect(
      measuredSizeKey(
        node({ data: { content: '你好', style: { accent: 'blue' } } }),
      ),
    ).toBe(plain);
    expect(
      measuredSizeKey(node({ data: { content: '你好', label: 'Greeting' } })),
    ).toBe(plain);
  });

  it('follows the text a Question renders: its label, else its content', () => {
    const question = (data: Record<string, unknown>) =>
      measuredSizeKey(node({ type: 'question', data }));

    expect(question({ label: 'Short', content: 'body' })).not.toBe(
      question({ label: 'A much longer title', content: 'body' }),
    );
    // The body is not shown while there is a label.
    expect(question({ label: 'Short', content: 'body' })).toBe(
      question({ label: 'Short', content: 'another body' }),
    );
    expect(question({ content: 'body' })).not.toBe(
      question({ content: 'another body' }),
    );
  });
});
