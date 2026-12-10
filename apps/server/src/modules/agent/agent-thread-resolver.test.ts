// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { AgentThreadResolver } from './agent-thread-resolver.js';

import type { AgentThreadResolutionError } from './agent-thread-resolver.js';

function createResolver(
  nodes: Array<{
    id: string;
    type?: string;
    data?: Record<string, unknown>;
  }>,
  content = '',
) {
  return new AgentThreadResolver({
    readCanvasNodes: async () => nodes,
    readNodeContent: async () => content,
  });
}

const FIXED_NODE = {
  id: 'node-agent',
  type: 'question',
  data: {
    threadId: 'thread-a',
    agentBindingPolicy: 'fixed',
    agentBinding: {
      kind: 'external',
      profileId: 'profile-a',
      alias: 'Researcher',
    },
    agentLaunchOverrides: {
      workingDirPath: '/work/research',
      additionalInitialPreamble: 'Focus on primary sources.',
    },
    status: 'done',
  },
};

describe('AgentThreadResolver', () => {
  it('names the Agent Node a conversation runs as, with a bounded one-line title', async () => {
    const resolver = createResolver([
      {
        id: 'node-a',
        type: 'question',
        data: {
          threadId: 'thread-a',
          label: `  README\n诊断  ${'x'.repeat(200)}`,
        },
      },
      { id: 'node-note', type: 'note', data: { threadId: 'thread-note' } },
      { id: 'node-b', type: 'question', data: { threadId: 'thread-b' } },
    ]);

    const named = await resolver.describeAgentNode('c1', 'thread-a');
    expect(named).toMatchObject({ nodeId: 'node-a', threadId: 'thread-a' });
    expect(named?.label).toHaveLength(80);
    expect(named?.label?.startsWith('README 诊断 x')).toBe(true);
    expect(await resolver.describeAgentNode('c1', 'thread-b')).toEqual({
      nodeId: 'node-b',
      threadId: 'thread-b',
    });
    // Not an Agent Node, or not on this Space: no sender.
    expect(await resolver.describeAgentNode('c1', 'thread-note')).toBeNull();
    expect(await resolver.describeAgentNode('c1', 'thread-none')).toBeNull();
  });

  it('resolves selectable and fixed Agent Nodes without applying binding policy', async () => {
    const selectable = {
      ...FIXED_NODE,
      data: { ...FIXED_NODE.data, agentBindingPolicy: 'selectable' },
    };

    await expect(
      createResolver([selectable], 'Selectable prompt').resolveAgentNode(
        'canvas-a',
        'thread-a',
      ),
    ).resolves.toEqual({
      canvasId: 'canvas-a',
      nodeId: 'node-agent',
      threadId: 'thread-a',
      agentBinding: FIXED_NODE.data.agentBinding,
      launchOverrides: FIXED_NODE.data.agentLaunchOverrides,
    });
    await expect(
      createResolver([FIXED_NODE], 'Fixed prompt').resolveAgentNode(
        'canvas-a',
        'thread-a',
      ),
    ).resolves.toEqual({
      canvasId: 'canvas-a',
      nodeId: 'node-agent',
      threadId: 'thread-a',
      agentBinding: FIXED_NODE.data.agentBinding,
      launchOverrides: FIXED_NODE.data.agentLaunchOverrides,
    });
  });

  it('resolves a fixed external Agent Node from Canvas storage', async () => {
    const target = await createResolver(
      [FIXED_NODE],
      'Existing prompt',
    ).resolveFixedAgentNode('canvas-a', 'thread-a');

    expect(target).toEqual({
      canvasId: 'canvas-a',
      nodeId: 'node-agent',
      threadId: 'thread-a',
      agentBinding: {
        kind: 'external',
        profileId: 'profile-a',
        alias: 'Researcher',
      },
      agentMode: 'ask',
      launchOverrides: {
        workingDirPath: '/work/research',
        additionalInitialPreamble: 'Focus on primary sources.',
      },
      status: 'done',
      content: 'Existing prompt',
    });
  });

  it('falls back for selectable or unrelated threads', async () => {
    const selectable = {
      ...FIXED_NODE,
      data: { ...FIXED_NODE.data, agentBindingPolicy: 'selectable' },
    };
    await expect(
      createResolver([selectable]).resolveFixedAgentNode(
        'canvas-a',
        'thread-a',
      ),
    ).resolves.toBeNull();
    await expect(
      createResolver([FIXED_NODE]).resolveFixedAgentNode(
        'canvas-a',
        'thread-other',
      ),
    ).resolves.toBeNull();
  });

  it('resolves any Question Node as a possible parent', async () => {
    const selectable = {
      ...FIXED_NODE,
      data: { ...FIXED_NODE.data, agentBindingPolicy: 'selectable' },
    };
    await expect(
      createResolver([selectable]).resolveAgentNodeId('canvas-a', 'thread-a'),
    ).resolves.toBe('node-agent');
  });

  it('resolves a Huabu Agent binding for invocation', async () => {
    const internal = {
      ...FIXED_NODE,
      data: {
        ...FIXED_NODE.data,
        agentBinding: { kind: 'internal' },
      },
    };
    expect(
      (
        await createResolver([internal]).resolveFixedAgentNode(
          'canvas-a',
          'thread-a',
        )
      )?.agentBinding,
    ).toEqual({ kind: 'internal' });
  });

  it('preserves an explicit operate mode from the Question Node', async () => {
    const operate = {
      ...FIXED_NODE,
      data: { ...FIXED_NODE.data, agentMode: 'operate' },
    };

    await expect(
      createResolver([operate]).resolveAgentNode('canvas-a', 'thread-a'),
    ).resolves.toMatchObject({ agentMode: 'operate' });
    await expect(
      createResolver([operate]).resolveFixedAgentNode('canvas-a', 'thread-a'),
    ).resolves.toMatchObject({ agentMode: 'operate' });
  });

  it('rejects duplicate threads and corrupt fixed-node metadata', async () => {
    const duplicateResolver = createResolver([
      FIXED_NODE,
      { ...FIXED_NODE, id: 'node-agent-2' },
    ]);
    await expect(
      duplicateResolver.resolveFixedAgentNode('canvas-a', 'thread-a'),
    ).rejects.toThrowError(
      expect.objectContaining<Partial<AgentThreadResolutionError>>({
        code: 'duplicate_thread',
      }),
    );

    const corruptResolver = createResolver([
      { ...FIXED_NODE, data: { ...FIXED_NODE.data, agentBinding: null } },
    ]);
    await expect(
      corruptResolver.resolveFixedAgentNode('canvas-a', 'thread-a'),
    ).rejects.toThrowError(
      expect.objectContaining<Partial<AgentThreadResolutionError>>({
        code: 'invalid_binding',
      }),
    );
  });
});
