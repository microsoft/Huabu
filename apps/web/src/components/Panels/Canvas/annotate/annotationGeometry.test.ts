// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  blocksTouching,
  boxBetween,
  containedImageBox,
  findQuotedBlocks,
  isClickSized,
  regionInImage,
} from './annotationGeometry';

const box = (left: number, top: number, right: number, bottom: number) => ({
  left,
  top,
  right,
  bottom,
});

describe('containedImageBox', () => {
  it('letterboxes a wide bitmap inside a taller element', () => {
    expect(
      containedImageBox(box(100, 100, 500, 500), { width: 400, height: 200 }),
    ).toEqual(box(100, 200, 500, 400));
  });

  it('is unknown until the bitmap has a natural size', () => {
    expect(
      containedImageBox(box(0, 0, 10, 10), { width: 0, height: 0 }),
    ).toBeNull();
  });
});

describe('regionInImage', () => {
  const painted = box(100, 200, 500, 400);

  it('expresses the area as fractions of the painted image', () => {
    expect(regionInImage(painted, box(200, 250, 400, 350))).toEqual({
      x: 0.25,
      y: 0.25,
      width: 0.5,
      height: 0.5,
    });
  });

  it('clips an area that leaves the image', () => {
    expect(regionInImage(painted, box(0, 0, 300, 300))).toEqual({
      x: 0,
      y: 0,
      width: 0.5,
      height: 0.5,
    });
  });

  it('is nothing when the area misses the image', () => {
    expect(regionInImage(painted, box(0, 0, 50, 50))).toBeNull();
  });
});

describe('blocksTouching', () => {
  const blocks = [box(0, 0, 100, 20), box(0, 30, 40, 50), box(0, 60, 100, 80)];
  const visible = box(0, 0, 100, 70);

  it('picks the blocks a rectangle touches', () => {
    expect(blocksTouching(blocks, box(5, 32, 30, 62), visible)).toEqual([1, 2]);
  });

  it('picks nothing for a rectangle between blocks', () => {
    expect(blocksTouching(blocks, box(5, 22, 90, 28), visible)).toEqual([]);
  });

  it('includes a narrow block the rectangle passed beside', () => {
    expect(blocksTouching(blocks, box(60, 10, 90, 65), visible)).toEqual([
      0, 1, 2,
    ]);
  });

  it('ignores the part of a block scrolled out of view', () => {
    expect(blocksTouching(blocks, box(0, 72, 90, 79), visible)).toEqual([]);
  });
});

describe('isClickSized', () => {
  it('treats a short drag on either axis as a click', () => {
    expect(isClickSized(boxBetween({ x: 10, y: 35 }, { x: 11, y: 90 }))).toBe(
      true,
    );
    expect(isClickSized(boxBetween({ x: 10, y: 35 }, { x: 40, y: 90 }))).toBe(
      false,
    );
  });
});

describe('findQuotedBlocks', () => {
  const texts = ['Plan', 'First paragraph.', '', 'Second  paragraph.', 'Last'];

  it('finds the consecutive blocks whose text is the quotation', () => {
    expect(
      findQuotedBlocks(texts, 'First paragraph.\n\nSecond paragraph.'),
    ).toEqual({ start: 1, end: 3, from: 0, to: 17, whole: true });
  });

  it('finds a quotation that is part of a block', () => {
    expect(findQuotedBlocks(texts, 'Second')).toEqual({
      start: 3,
      end: 3,
      from: 0,
      to: 6,
      whole: false,
    });
  });

  it('finds a quotation that starts and ends partway through blocks', () => {
    expect(findQuotedBlocks(texts, 'paragraph.\n\nSecond')).toEqual({
      start: 1,
      end: 3,
      from: 6,
      to: 6,
      whole: false,
    });
  });

  it('finds a quotation that writes the cells of rows apart', () => {
    expect(
      findQuotedBlocks(
        ['Alpha Beta', 'Gamma Delta'],
        'pha\n\nBeta\n\nGamma\n\nDe',
      ),
    ).toEqual({ start: 0, end: 1, from: 2, to: 8, whole: false });
  });

  it('tells equal blocks apart by the text around them', () => {
    const same = ['Intro', 'Same.', 'Middle', 'Same.', 'Outro'];
    expect(findQuotedBlocks(same, 'Same.')).toMatchObject({ start: 1, end: 1 });
    expect(
      findQuotedBlocks(same, 'Same.', { before: 'Middle', after: 'Outro' }),
    ).toMatchObject({ start: 3, end: 3 });
  });

  it('tells equal blocks apart by context reaching over several blocks', () => {
    const same = ['Intro', 'Lead in.', 'Same.', 'Middle', 'Other.', 'Same.'];
    // The context before holds two blocks, and is cut short at its start.
    expect(
      findQuotedBlocks(same, 'Same.', { before: 'ddle\n\nOther.', after: '' }),
    ).toMatchObject({ start: 5, end: 5 });
    expect(
      findQuotedBlocks(same, 'Same.', {
        before: 'tro\n\nLead in.',
        after: 'Middle\n\nOth',
      }),
    ).toMatchObject({ start: 2, end: 2 });
  });

  it('tells equal words apart by the text of their own block', () => {
    const paragraphs = ['Alpha word tail.', 'Beta word tail.'];
    expect(
      findQuotedBlocks(paragraphs, 'word', {
        before: 'Alpha word tail.\n\nBeta ',
        after: ' tail.',
      }),
    ).toEqual({ start: 1, end: 1, from: 5, to: 9, whole: false });
    expect(
      findQuotedBlocks(['word word'], 'word', { before: 'word ', after: '' }),
    ).toMatchObject({ from: 5, to: 9 });
  });

  it('prefers a whole block to part of another when nothing else tells', () => {
    expect(findQuotedBlocks(['Same. More', 'Same.'], 'Same.')).toMatchObject({
      start: 1,
      whole: true,
    });
  });

  it('reports a quotation that is no longer in the document', () => {
    expect(findQuotedBlocks(texts, 'Removed text')).toBeNull();
  });
});
