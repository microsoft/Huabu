// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { rankNodeMentions } from './nodeMention';

const nodes = [
  { id: 'body', data: { label: 'Plan', content: 'About the Launch date' } },
  { id: 'inner', data: { label: 'Pre-launch list' } },
  { id: 'prefix', data: { label: 'Launch notes' } },
  { id: 'blank', data: { label: '  ' } },
];

const ids = (matches: Array<{ node: { id: string } }>) =>
  matches.map((match) => match.node.id);

describe('rankNodeMentions', () => {
  it('lists every node for an empty query, naming untitled ones', () => {
    const matches = rankNodeMentions(nodes, '', 'Untitled');
    expect(ids(matches)).toEqual(['body', 'inner', 'prefix', 'blank']);
    expect(matches[3].label).toBe('Untitled');
  });

  it('orders title prefix, title substring, then body text', () => {
    expect(ids(rankNodeMentions(nodes, 'LAUNCH', 'Untitled', true))).toEqual([
      'prefix',
      'inner',
      'body',
    ]);
  });

  it('matches titles only unless body search is asked for', () => {
    expect(ids(rankNodeMentions(nodes, 'launch', 'Untitled'))).toEqual([
      'prefix',
      'inner',
    ]);
  });
});
