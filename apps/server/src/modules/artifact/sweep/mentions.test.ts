// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { createMentionScanner } from './mentions.js';

const A = 'artifact-11111111-1111-4111-8111-111111111111.png';
const B = 'cover_22222222-2222-4222-8222-222222222222.jpg';
const C = 'artifact-33333333-3333-4333-8333-333333333333-resized-1280.png';
const ODD = '我的 图 café.final.png';

const found = (names: string[], ...texts: string[]): string[] => {
  const scanner = createMentionScanner(names);
  for (const text of texts) scanner.feedText(text);
  return [...scanner.mentioned].sort();
};

describe('createMentionScanner', () => {
  it('finds a name written in capitals in a URL', () => {
    expect(found(['É.html'], '/artifact/%C3%89.html')).toEqual(['É.html']);
    expect(found(['é.html'], '/artifact/%C3%A9.html')).toEqual(['é.html']);
  });

  it('finds a name in a field, a Markdown image, a URL and a sentence', () => {
    expect(
      found(
        [A, B, C],
        `![](${A})`,
        `/api/canvas/canvas-1/artifact/${B}?v=2`,
        `saved as ${C}.`,
      ),
    ).toEqual([A, B, C].sort());
  });

  it('finds a name whatever is attached to it', () => {
    // Quoted JSON inside a string leaves `\n` in front of the name.
    expect(found([A], `{"text":"see:\\n${A}"}`)).toEqual([A]);
    expect(found([A], `see:\n${A}`)).toEqual([A]);
    expect(found([A], `prefix_${A}`)).toEqual([A]);
    expect(found([A], `${A}.bak`)).toEqual([A]);
    expect(found([A], `x${A}y`)).toEqual([A]);
  });

  it('finds a name written in another letter case', () => {
    expect(found([A], A.toUpperCase())).toEqual([A]);
    expect(found(['Photo-ABCDEF.PNG'], 'see photo-abcdef.png')).toEqual([
      'Photo-ABCDEF.PNG',
    ]);
  });

  it('finds both of two names that differ only in case', () => {
    expect(
      found(['Chart-1234.png', 'chart-1234.png'], 'CHART-1234.PNG'),
    ).toEqual(['Chart-1234.png', 'chart-1234.png']);
  });

  it('does not take part of a name for the name', () => {
    expect(found([A], A.replace('.png', ''), A.slice(4))).toEqual([]);
  });

  it('finds a name of unusual characters, plain, URL-encoded or in the other Unicode form', () => {
    expect(found([ODD], `![](${ODD})`)).toEqual([ODD]);
    expect(found([ODD], `/artifact/${encodeURIComponent(ODD)}`)).toEqual([ODD]);
    expect(found([ODD], `/artifact/${encodeURI(ODD)}`)).toEqual([ODD]);
    expect(found([ODD.normalize('NFD')], ODD.normalize('NFC'))).toEqual([
      ODD.normalize('NFD'),
    ]);
    expect(found([ODD.normalize('NFC')], ODD.normalize('NFD'))).toEqual([
      ODD.normalize('NFC'),
    ]);
  });

  it('walks nested values and their keys', () => {
    const scanner = createMentionScanner([A, B]);
    scanner.feedValue({
      nodes: [{ data: { src: A, n: 1, flag: true, none: null } }],
      [B]: 'key',
    });
    expect(scanner.mentioned).toEqual(new Set([A, B]));
    expect(scanner.complete).toBe(true);
  });

  it('is complete at once when there is nothing to look for', () => {
    expect(createMentionScanner([]).complete).toBe(true);
  });

  it('finds a name that is the beginning of another name looked for', () => {
    const name = 'artifact-example.png';
    const scanner = createMentionScanner([name, `${name}.bak`]);

    scanner.feedText(`see ${name}.bak`);

    expect([...scanner.mentioned].sort()).toEqual([name, `${name}.bak`]);
  });
});
