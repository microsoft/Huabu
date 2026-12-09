// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  resolveNodeListLabel,
  resolveSpaceTitle,
  spaceAncestorIds,
} from './spaceHierarchy';

describe('resolveSpaceTitle', () => {
  it('trims a title and falls back for empty, blank or missing ones', () => {
    expect(resolveSpaceTitle(' Plans ', 'Untitled')).toBe('Plans');
    expect(resolveSpaceTitle('  ', 'Untitled')).toBe('Untitled');
    expect(resolveSpaceTitle(null, 'Untitled')).toBe('Untitled');
    expect(resolveSpaceTitle(undefined, 'Untitled')).toBe('Untitled');
  });
});

describe('resolveNodeListLabel', () => {
  it('uses the target Space title for Space shortcuts', () => {
    const node = {
      type: 'spacePreview',
      data: { label: '', targetCanvasId: 'a' },
    };
    expect(resolveNodeListLabel(node, { a: ' Plans ' }, 'Untitled')).toBe(
      'Plans',
    );
    expect(resolveNodeListLabel(node, {}, 'Untitled')).toBe('Untitled');
  });

  it('uses data.label for other nodes', () => {
    expect(
      resolveNodeListLabel({ type: 'note', data: { label: 'Hi' } }, {}, 'U'),
    ).toBe('Hi');
  });
});

describe('Space hierarchy presentation', () => {
  const summaries = {
    root: { parentSpaceId: null },
    child: { parentSpaceId: 'root' },
    leaf: { parentSpaceId: 'child' },
  };
  it('uses canonical ancestry, independent of the shortcut used to enter', () => {
    expect(spaceAncestorIds('leaf', summaries)).toEqual([
      'root',
      'child',
      'leaf',
    ]);
    expect(spaceAncestorIds('missing', summaries)).toEqual(['missing']);
  });
});
