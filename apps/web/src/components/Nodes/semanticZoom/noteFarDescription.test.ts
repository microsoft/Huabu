// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it, vi } from 'vitest';

import { stripMarkdown } from '@huabu/shared/canvas-engine';

import { noteFarDescription, noteFarLabel } from './noteFarDescription';

vi.mock('@huabu/shared/canvas-engine', { spy: true });

describe('noteFarDescription', () => {
  it('resolves nested image definitions in document order, including forward references', () => {
    const label = noteFarLabel(
      '![map][pic] ![plot][chart]\n\n> [pic]: map.png\n\n- [chart]: graph.png\n\n[pic]: later.png',
      'Title',
    );
    expect(label.excerpt).toEqual([
      { text: '', image: 'map.png', alt: 'map' },
      { text: '', image: 'graph.png', alt: 'plot' },
    ]);
  });

  it('keeps linked images in order and alt text out of prose', () => {
    const label = noteFarLabel(
      '**Before [![diagram](map.png)](https://example.com) after** [![][pic]](next) `end`\n\n[pic]: chart.webp',
      'Title',
    );
    expect(label.description).toBe('Before after end');
    expect(label.excerpt).toMatchObject([
      { runs: [{ type: 'strong' }] },
      { image: 'map.png', alt: 'diagram' },
      { runs: [{ type: 'strong' }, { type: 'text' }] },
      { image: 'chart.webp', alt: '' },
      { text: 'end' },
    ]);
  });

  it('promotes only the first Markdown H1 and preserves subsequent heading levels', () => {
    const label = noteFarLabel(
      '```\n# Example\n```\n\n# **Original** title\n\n## Section\n\nText\n\n### Detail\n\n# Appendix',
      'File label',
    );
    expect(label.title).toBe('Original title');
    expect(label.excerpt).toEqual([
      { text: 'Section', heading: 2 },
      { text: 'Text' },
      { text: 'Detail', heading: 3 },
      { text: 'Appendix', heading: 1 },
    ]);
    expect(label.description).toBe('Text');
  });

  it('uses a Setext H1 or falls back to the label without dropping H2', () => {
    expect(noteFarLabel('Original\n===', 'File label').title).toBe('Original');
    expect(noteFarLabel('Section\n---', 'File label')).toMatchObject({
      title: 'File label',
      excerpt: [{ text: 'Section', heading: 2 }],
    });
  });
  it('keeps inline and reference images in order without treating code as media', () => {
    const label = noteFarLabel(
      'Intro ![map](map.png) after.\n\n![chart][ref]\n\n[ref]: chart.webp\n\n```\n![](code.png)\n```',
      'Title',
    );
    expect(label.excerpt.map((row) => row.image ?? row.text)).toEqual([
      'Intro',
      'map.png',
      'after.',
      'chart.webp',
    ]);
    expect(label.description).toBe('Intro after.');
  });
  it('does not reparse projected paragraphs when comparing them with the title', () => {
    vi.mocked(stripMarkdown).mockClear();
    const paragraphs = Array.from(
      { length: 100 },
      (_, index) => `Paragraph ${index} with **formatting**.`,
    );
    expect(noteFarDescription(paragraphs.join('\n\n'), '**Title**')).toBe(
      paragraphs.map((text) => text.replaceAll('**', '')).join(' '),
    );
    expect(stripMarkdown).toHaveBeenCalledExactlyOnceWith('**Title**');
  });

  it('does not reinterpret literal Markdown text as a repeated title', () => {
    expect(noteFarDescription('`**Title**`', 'Title')).toBe('**Title**');
  });

  it.each([
    '![tmux 代表图](art_tmux.png)',
    '![tmux 代表图](images/tmux(v2).png "Preview")',
    '![tmux 代表图][cover]\n\n[cover]: art_tmux.png',
    '![cover]\n\n[cover]: art_tmux.png',
    '<figure><img src="tmux.png" alt="tmux 代表图"><figcaption>tmux 代表图</figcaption></figure>',
  ])('skips image labels and selects the following body: %s', (image) => {
    expect(
      noteFarDescription(
        `# tmux\n\n${image}\n\n管理多个终端会话，支持分屏与会话恢复。`,
        'tmux',
      ),
    ).toBe('管理多个终端会话，支持分屏与会话恢复。');
    expect(noteFarDescription(image, 'tmux')).toBeUndefined();
  });

  it('preserves body text beside an image without including its alt', () => {
    expect(
      noteFarDescription('![代表图](tmux.png)\n管理多个终端会话。', 'tmux'),
    ).toBe('管理多个终端会话。');
    expect(
      noteFarDescription('Before ![preview](image.png) after.', 'Title'),
    ).toBe('Before after.');
  });

  it.each([
    '',
    ' \n\t ',
    '# Title',
    '## Other heading\n\n# Title',
    'Title\n===',
    '---\n\n***',
  ])('omits empty or heading-only content: %j', (markdown) => {
    expect(noteFarDescription(markdown, 'Title')).toBeUndefined();
  });

  it('skips headings and repeated titles while retaining later prose paragraphs', () => {
    expect(
      noteFarDescription(
        '# Title\n\n**TITLE:**\n\nFirst **useful** paragraph.\nContinues here.\n\nLater paragraph.',
        'Title',
      ),
    ).toBe('First useful paragraph. Continues here. Later paragraph.');
  });

  it('keeps prose immediately after ATX and setext headings', () => {
    expect(noteFarDescription('## Heading\nUseful prose.', 'Title')).toBe(
      'Useful prose.',
    );
    expect(noteFarDescription('Heading\n---\nUseful prose.', 'Title')).toBe(
      'Useful prose.',
    );
  });

  it('normalizes whitespace and inline formatting using the shared stripper', () => {
    expect(
      noteFarDescription(
        '  Read [the guide](https://example.com) with `code` and <b>bold</b>.\r\nNext line.\r\n\r\nLater.',
        'Title',
      ),
    ).toBe('Read the guide with code and bold. Next line. Later.');
  });

  it.each(['## Code\n    const x = 1;', 'Code\n===\n\tconst x = 1;'])(
    'skips code immediately after headings: %j',
    (block) => {
      expect(
        noteFarDescription(`Intro prose.\n\n${block}\n\nLater prose.`, 'Title'),
      ).toBe('Intro prose. Later prose.');
      expect(noteFarDescription(block, 'Title')).toBeUndefined();
    },
  );

  it('skips fenced code with blank lines, longer fences, and tilde fences', () => {
    expect(
      noteFarDescription(
        '````md\n```\n\nNot prose\n````\n\n~~~js\nconst x = 1;\n~~~\n\nActual prose.',
        'Title',
      ),
    ).toBe('Actual prose.');
  });

  it('does not expose an unclosed code block as prose', () => {
    expect(
      noteFarDescription(
        '# Title\n\n```js\nconst x = 1;\n\nStill code.',
        'Title',
      ),
    ).toBeUndefined();
  });

  it.each(['    const x = 1;', '\tconst x = 1;'])(
    'skips indented code: %j',
    (block) => {
      expect(noteFarDescription(`${block}\n\nActual prose.`, 'Title')).toBe(
        'Actual prose.',
      );
      expect(noteFarDescription(block, 'Title')).toBeUndefined();
    },
  );

  it.each([
    ['- First\n  continuation\n- Second', 'First continuation Second'],
    ['## Tasks\n- First\n- Second', 'First Second'],
    ['Tasks\n---\n1. First\n2. Second', 'First Second'],
    ['- [ ] Pending\n- [x] Done', 'Pending Done'],
    ['- Item.\n\n  List continuation.', 'Item. List continuation.'],
    ['10. Item.\n\n    List continuation.', 'Item. List continuation.'],
    ['- Parent\n  - Child\n    - Grandchild', 'Parent Child Grandchild'],
  ])('retains list text without markers: %j', (block, expected) => {
    expect(
      noteFarDescription(`Intro prose.\n\n${block}\n\nLater prose.`, 'Title'),
    ).toBe(`Intro prose. ${expected} Later prose.`);
  });

  it('excludes nested list code while retaining following list paragraphs', () => {
    expect(
      noteFarDescription(
        '- Item.\n\n  ```js\n  hidden();\n  ```\n\n  Continuation.\n\n      indented();\n\n  - Child with `inline` code.',
        'Title',
      ),
    ).toBe('Item. Continuation. Child with inline code.');
  });

  it('preserves Chinese prose and skips a repeated Chinese title', () => {
    expect(
      noteFarDescription(
        '# 研究计划\n\n**研究计划**。\n\n通过访谈理解协作过程。\n\n后续安排。',
        '研究计划',
      ),
    ).toBe('通过访谈理解协作过程。 后续安排。');
  });

  it('does not discard prose just because it begins with the title', () => {
    expect(
      noteFarDescription(
        'Project plan explains the next steps.',
        'Project plan',
      ),
    ).toBe('Project plan explains the next steps.');
  });
});
