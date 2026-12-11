// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  IMAGE_CLOSE,
  IMAGE_OPEN,
  findQuotation,
  quotationDisplayText,
  quotationText,
} from '../quotationText';

const image = (reference: string) => `${IMAGE_OPEN}${reference}${IMAGE_CLOSE}`;

describe('quotationText', () => {
  it('writes images as their references and escapes typed image syntax', () => {
    expect(
      quotationText(`See ${image('![](artifact-1.png)')} and ![alt](a.png).`),
    ).toBe('See ![](artifact-1.png) and !\\[alt](a.png).');
  });
});

describe('quotationDisplayText', () => {
  it('reads a quotation back as the text its document shows', () => {
    const raw = `See ${image('![](artifact-1.png)')} and ![alt](a.png).`;
    expect(quotationDisplayText(quotationText(raw))).toBe(
      'See  and ![alt](a.png).',
    );
  });

  it('leaves out an image whatever it points at', () => {
    expect(
      quotationDisplayText(
        'A ![chart](https://example.com/a_(1).png "Title") B',
      ),
    ).toBe('A  B');
  });
});

describe('findQuotation', () => {
  const texts = ['Plan', 'First paragraph.', '', 'Second  paragraph.', 'Last'];

  it('finds the consecutive blocks whose text is the quotation', () => {
    expect(
      findQuotation(texts, 'First paragraph.\n\nSecond paragraph.'),
    ).toEqual({ start: 1, end: 3, from: 0, to: 17, whole: true });
  });

  it('finds a quotation that is part of a block', () => {
    expect(findQuotation(texts, 'Second')).toEqual({
      start: 3,
      end: 3,
      from: 0,
      to: 6,
      whole: false,
    });
  });

  it('finds a quotation that starts and ends partway through blocks', () => {
    expect(findQuotation(texts, 'paragraph.\n\nSecond')).toEqual({
      start: 1,
      end: 3,
      from: 6,
      to: 6,
      whole: false,
    });
  });

  it('finds a quotation that writes the cells of rows apart', () => {
    expect(
      findQuotation(
        ['Alpha Beta', 'Gamma Delta'],
        'pha\n\nBeta\n\nGamma\n\nDe',
      ),
    ).toEqual({ start: 0, end: 1, from: 2, to: 8, whole: false });
  });

  it('tells equal blocks apart by the text around them', () => {
    const same = ['Intro', 'Same.', 'Middle', 'Same.', 'Outro'];
    expect(findQuotation(same, 'Same.')).toMatchObject({ start: 1, end: 1 });
    expect(
      findQuotation(same, 'Same.', { before: 'Middle', after: 'Outro' }),
    ).toMatchObject({ start: 3, end: 3 });
  });

  it('tells equal blocks apart by context reaching over several blocks', () => {
    const same = ['Intro', 'Lead in.', 'Same.', 'Middle', 'Other.', 'Same.'];
    // The context before holds two blocks, and is cut short at its start.
    expect(
      findQuotation(same, 'Same.', { before: 'ddle\n\nOther.', after: '' }),
    ).toMatchObject({ start: 5, end: 5 });
    expect(
      findQuotation(same, 'Same.', {
        before: 'tro\n\nLead in.',
        after: 'Middle\n\nOth',
      }),
    ).toMatchObject({ start: 2, end: 2 });
  });

  it('tells equal words apart by the text of their own block', () => {
    const paragraphs = ['Alpha word tail.', 'Beta word tail.'];
    expect(
      findQuotation(paragraphs, 'word', {
        before: 'Alpha word tail.\n\nBeta ',
        after: ' tail.',
      }),
    ).toEqual({ start: 1, end: 1, from: 5, to: 9, whole: false });
    expect(
      findQuotation(['word word'], 'word', { before: 'word ', after: '' }),
    ).toMatchObject({ from: 5, to: 9 });
  });

  it('prefers a whole block to part of another when nothing else tells', () => {
    expect(findQuotation(['Same. More', 'Same.'], 'Same.')).toMatchObject({
      start: 1,
      whole: true,
    });
  });

  it('reports a quotation that is no longer in the document', () => {
    expect(findQuotation(texts, 'Removed text')).toBeNull();
  });
});
