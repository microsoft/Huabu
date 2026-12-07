// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { openableSources } from './agentSources';

describe('openableSources', () => {
  const data = {
    agentSources: [
      { threadId: 'latest', kind: 'update', at: 3 },
      { threadId: 'gone', kind: 'update', at: 2 },
      { threadId: 'maker', kind: 'create', at: 1 },
    ],
  };

  it('keeps the stored order and drops conversations that are not here', () => {
    const sources = openableSources(data, (threadId) =>
      threadId === 'gone' ? undefined : { title: threadId },
    );

    expect(sources.map((source) => source.threadId)).toEqual([
      'latest',
      'maker',
    ]);
    expect(sources[1]).toMatchObject({
      kind: 'create',
      conversation: { title: 'maker' },
    });
  });

  it('is empty for a node no Agent touched', () => {
    expect(openableSources({ content: 'mine' }, () => ({}))).toEqual([]);
    expect(openableSources(undefined, () => ({}))).toEqual([]);
  });
});
