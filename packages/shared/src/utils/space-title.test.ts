// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { isDefaultSpaceTitle } from './space-title.js';

describe('isDefaultSpaceTitle', () => {
  it.each([
    undefined,
    null,
    '',
    '  ',
    'Untitled',
    'Untitled (1)',
    ' Untitled (12) ',
    '未命名',
    '未命名 (2)',
    'Без названия',
  ])('takes %j for no chosen name', (title) => {
    expect(isDefaultSpaceTitle(title)).toBe(true);
  });

  it.each(['Weekly report', 'Untitled draft', 'Untitled (a)', 'untitled'])(
    'keeps %j as a chosen name',
    (title) => {
      expect(isDefaultSpaceTitle(title)).toBe(false);
    },
  );
});
