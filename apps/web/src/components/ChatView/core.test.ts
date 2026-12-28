// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { blocksFor, ChatDocument, projectBlocks, syntheticParts } from './core';

describe('projected ChatView document', () => {
  it.each(['- ', '1. '])(
    'keeps %slist fences in Markdown across appends',
    (marker) => {
      const indent = ' '.repeat(marker.length);
      const list = `Intro\n${marker}\`\`\`js\n${indent}run()\n\n${indent}\`\`\`\n\nAfter\n`;
      const part = { kind: 'text' as const, text: list + '~~~js\nnext()\n~~~' };
      const blocks = blocksFor('p', part);
      expect(
        blocks
          .filter((block) => block.kind === 'code')
          .map((block) => block.text),
      ).toEqual(['next()']);
      expect(blocks.map((block) => block.source).join('')).toBe(part.text);
      const previous = {
        ...part,
        text: list.slice(0, list.lastIndexOf('```') + 2),
      };
      expect(
        projectBlocks('p', part, {
          part: previous,
          blocks: blocksFor('p', previous),
        }).blocks,
      ).toEqual(blocks);
    },
  );

  it('rejoins prose when an appended backtick invalidates a tentative opener', () => {
    const part = { kind: 'text' as const, text: 'Intro\n```inline' };
    const next = { ...part, text: part.text + ' `value` here```\nAfter' };
    expect(
      projectBlocks('p', next, { part, blocks: blocksFor('p', part) }).blocks,
    ).toEqual(blocksFor('p', next));
  });

  it('deindents streamed code without changing source offsets or treating metadata as language', () => {
    const text =
      '   ```python title="sample"\n   def run():\n       pass\n  \n x\n   ```\nAfter';
    let part = { kind: 'text' as const, text: '' };
    let blocks = blocksFor('p', part);
    for (const char of text) {
      const next = { kind: 'text' as const, text: part.text + char };
      blocks = projectBlocks('p', next, { part, blocks }).blocks.slice();
      part = next;
      expect(blocks).toEqual(blocksFor('p', part));
    }
    expect(blocks[0]).toMatchObject({
      language: 'python',
      text: 'def run():\n    pass\n\nx',
      source: text.slice(0, text.indexOf('After')),
    });
    expect(blocks[1].start).toBe(text.indexOf('After'));
  });

  it('keeps inline backtick spans and following prose outside fences', () => {
    const text =
      '```a `value` here```\n\nFollowing prose\n~~~`example`\nbody\n~~~';
    const blocks = blocksFor('part', { kind: 'text', text });
    expect(blocks.map((block) => block.kind)).toEqual(['text', 'text', 'code']);
    expect(blocks[1].text).toBe('Following prose');
    expect(blocks[2].text).toBe('body');
  });

  it('rejects invalid batches before publishing any partial document', () => {
    const doc = new ChatDocument();
    const [part] = syntheticParts('history-plain', 1);
    expect(() => doc.apply([part, part])).toThrow(
      'Duplicate projection identity',
    );
    expect(doc.getIds()).toEqual([]);
    expect(doc.get(part.id)).toBeUndefined();
    expect(() => doc.apply([{ ...part, sequence: NaN }])).toThrow(
      'safe sequence',
    );
    doc.apply([part]);
    expect(() =>
      doc.apply([{ ...part, messageId: 'other', sequence: 1 }]),
    ).toThrow('moved between messages');
    expect(doc.get(part.id)?.messageId).toBe(part.messageId);
  });

  it('converges across split fences, tables, interruption and replay without losing source', () => {
    const text =
      '# Title\n\n```ts\nconst n = 1;\n```\n| a | b |\n| - | - |\n| 1 | 2 |\n~~~\nx\n~~~\n';
    const whole = blocksFor('part', { kind: 'text', text });
    for (const size of [1, 2, 7, 17]) {
      const doc = new ChatDocument();
      let sequence = 0;
      for (let end = size; end < text.length + size; end += size) {
        const projection = {
          id: 'part',
          messageId: 'message',
          sequence: sequence++,
          complete: end >= text.length,
          part: { kind: 'text' as const, text: text.slice(0, end) },
        };
        doc.apply([projection]);
        doc.apply([projection]);
      }
      expect(doc.get('part')?.blocks).toEqual(whole);
      expect(
        doc
          .get('part')
          ?.blocks.map((block) => block.source)
          .join(''),
      ).toBe(text);
      expect(doc.getIds()).toEqual(['part']);
    }
  });

  it('keeps settled blocks and unrelated subscribers stable while appending and prepending', () => {
    const doc = new ChatDocument();
    doc.apply(syntheticParts('history-code', 3));
    const original = doc.get('history/1/text');
    const tail = doc.get('history/2/text');
    if (!tail) throw new Error('Missing synthetic tail');
    const first = tail.blocks[0];
    let unrelated = 0;
    let changed = 0;
    doc.subscribe('history/1/text', () => unrelated++);
    doc.subscribe('history/2/text', () => changed++);
    doc.apply([
      {
        ...tail,
        sequence: 1,
        complete: false,
        part: { kind: 'text', text: first.source + '\nnext' },
      },
    ]);
    doc.apply(syntheticParts('history-plain', 2, 'older'), true);
    expect(doc.get('history/1/text')).toBe(original);
    expect(doc.get('history/2/text')?.blocks[0]).toBe(first);
    expect(unrelated).toBe(0);
    expect(changed).toBe(1);
    expect(doc.getIds().slice(0, 2)).toEqual(['older/0/text', 'older/1/text']);
  });

  it('does not close a fence with the wrong character or a shorter delimiter', () => {
    const blocks = blocksFor('part', {
      kind: 'text',
      text: '````ts\nx\n```\n~~~\n',
    });

    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.closed).toBe(false);
    expect(blocks[0]?.text).toContain('~~~');
  });

  it('continues a large open fence across split delimiters and reconciles replacements', () => {
    const doc = new ChatDocument();
    const body = 'const value = 1;\n'.repeat(60000);
    let text = 'Settled\n\n````ts\n' + body;
    let sequence = 0;
    const update = () =>
      doc.apply([
        {
          id: 'a',
          messageId: 'm',
          sequence: sequence++,
          complete: false,
          part: { kind: 'text', text },
        },
      ]);
    update();
    const first = doc.get('a')?.blocks[0];
    const before = doc.stats.parsedCharacters;
    for (const delta of [
      'tail',
      '\n``',
      '`',
      '`\r\n',
      'Next\n\n',
      '~~~\nline\n',
      '~~~\n',
    ]) {
      text += delta;
      update();
      expect(doc.get('a')?.blocks[0]).toBe(first);
    }
    expect(doc.stats.parsedCharacters - before).toBeLessThan(100);
    expect(doc.get('a')?.blocks).toEqual(
      blocksFor('a', { kind: 'text', text }),
    );
    text = 'Reconciled\n\n```js\nchanged';
    update();
    expect(doc.get('a')?.blocks).toEqual(
      blocksFor('a', { kind: 'text', text }),
    );
  });

  it('keeps permission and all tool variants inert and source-addressable', () => {
    for (const variant of [
      'generic',
      'agent_tool',
      'space_commands',
      'web_search',
      'snapshot_nodes',
      'image_generation',
    ] as const) {
      const block = blocksFor('part', {
        kind: 'tool',
        variant,
        toolName: 'read',
        toolCallId: 'call',
        title: 'Synthetic',
      });
      expect(block[0]?.kind).toBe('inert');
      expect(block[0]?.source).toContain('"toolCallId":"call"');
    }
    expect(
      blocksFor('p', {
        kind: 'permission',
        requestId: 'request',
        options: [],
        toolCall: {},
      })[0]?.text,
    ).toBe('Inert permission: request');
  });
});
