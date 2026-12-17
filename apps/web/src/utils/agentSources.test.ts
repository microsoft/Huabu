// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { openableSources, producerConversation } from './agentSources';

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

describe('producerConversation', () => {
  const source = (threadId: string, at: number) => ({
    threadId,
    kind: 'update',
    at,
  });
  const conversations = [
    { nodeId: 'a', threadId: 'ta' },
    { nodeId: 'b', threadId: 'tb' },
  ];

  it('names the latest source that has a conversation', () => {
    const data = { agentSources: [source('gone', 3), source('tb', 2)] };
    expect(producerConversation(data, conversations)).toBe(conversations[1]);
  });

  it('names nothing for a node no Agent touched', () => {
    expect(producerConversation({}, conversations)).toBeUndefined();
    expect(producerConversation(undefined, conversations)).toBeUndefined();
    expect(
      producerConversation(
        { agentSources: [source('gone', 1)] },
        conversations,
      ),
    ).toBeUndefined();
  });
});
