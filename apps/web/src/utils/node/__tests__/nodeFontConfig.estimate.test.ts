// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The headless engine estimates Text and Question boxes with its own copy
 * of this renderer's box model (`estimateNodeTextBox` in `@huabu/shared`).
 * A change here that the copy does not follow makes every estimate wrong,
 * silently. These tests are where that shows.
 */

import { describe, expect, it } from 'vitest';

import {
  QUESTION_BOX_METRICS,
  TEXT_BOX_METRICS,
} from '@huabu/shared/canvas-engine';

import {
  NODE_LINE_HEIGHT,
  QUESTION_NODE_DEFAULT_FONT_SIZE,
  QUESTION_NODE_HEADER_INSET,
  QUESTION_NODE_PADDING,
  QUESTION_NODE_PADDING_Y,
  QUESTION_NODE_PLACEHOLDER,
  QUESTION_NODE_TITLE_WEIGHT,
  TEXT_NODE_DEFAULT_FONT_SIZE,
  TEXT_NODE_PADDING_X,
  TEXT_NODE_PADDING_Y,
  TEXT_NODE_PLACEHOLDER,
  getQuestionFontOpts,
} from '../nodeFontConfig';

describe('box model shared with the headless estimate', () => {
  it('agrees on the Text box', () => {
    expect(TEXT_BOX_METRICS).toMatchObject({
      baseFontSize: TEXT_NODE_DEFAULT_FONT_SIZE,
      // TextNode states its padding at 16px and scales it to its base size.
      paddingX: (TEXT_NODE_PADDING_X * TEXT_NODE_DEFAULT_FONT_SIZE) / 16,
      paddingY: (TEXT_NODE_PADDING_Y * TEXT_NODE_DEFAULT_FONT_SIZE) / 16,
      lineHeight: NODE_LINE_HEIGHT,
      placeholder: TEXT_NODE_PLACEHOLDER,
    });
  });

  it('agrees on the Question box', () => {
    expect(QUESTION_BOX_METRICS).toMatchObject({
      baseFontSize: QUESTION_NODE_DEFAULT_FONT_SIZE,
      paddingX: QUESTION_NODE_PADDING,
      paddingY: QUESTION_NODE_PADDING_Y + QUESTION_NODE_HEADER_INSET,
      lineHeight: getQuestionFontOpts().lineHeight,
      placeholder: QUESTION_NODE_PLACEHOLDER,
    });
    // The estimate reads Question advances from its medium-weight table.
    expect(QUESTION_NODE_TITLE_WEIGHT).toBe(500);
  });
});
