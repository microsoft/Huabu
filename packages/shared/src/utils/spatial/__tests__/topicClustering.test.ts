// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import { computeTopicClusters } from '../topicClustering.js';

describe('computeTopicClusters', () => {
  it('groups edge-connected nodes around their Agent anchor and separates standalone Agents and unclustered content', () => {
    const result = computeTopicClusters(
      [
        { id: 'node-note-1', type: 'note', data: { label: 'Draft Spec' } },
        { id: 'node-pdf-1', type: 'pdf', data: { label: 'Paper.pdf' } },
        {
          id: 'node-agent-1',
          type: 'question',
          data: { label: 'Literature Synthesis', threadId: 't-1' },
        },
        {
          id: 'node-agent-solo',
          type: 'question',
          data: { label: 'Quick Question', threadId: 't-2' },
        },
        { id: 'node-loose', type: 'note', data: { label: 'Scratchpad' } },
        { id: 'node-sketch', type: 'sketch', data: { label: 'Ink' } },
      ],
      [
        { source: 'node-note-1', target: 'node-agent-1' },
        { source: 'node-pdf-1', target: 'node-agent-1' },
      ],
    );

    expect(result.clusters).toEqual([
      {
        id: 'topic:node-agent-1',
        anchorNodeId: 'node-agent-1',
        title: 'Literature Synthesis',
        nodeIds: ['node-agent-1', 'node-pdf-1', 'node-note-1'],
        isInstruction: false,
      },
    ]);
    expect(result.standaloneAgentIds).toEqual(['node-agent-solo']);
    expect(result.unclusteredNodeIds).toEqual(['node-loose']);
  });

  it('ignores Prompt and Skill Frame scoping edges so independent Agents do not merge', () => {
    const result = computeTopicClusters(
      [
        {
          id: 'frame-prompt',
          type: 'frame',
          data: { label: 'prompt: coordinator', labelSource: 'user' },
        },
        {
          id: 'note-prompt',
          type: 'note',
          parentId: 'frame-prompt',
          data: { label: 'Coordinator Instructions' },
        },
        {
          id: 'frame-issues',
          type: 'frame',
          data: { label: 'Issues', labelSource: 'user' },
        },
        {
          id: 'agent-531',
          type: 'question',
          parentId: 'frame-issues',
          data: { label: '#531 Studio view' },
        },
        {
          id: 'agent-526',
          type: 'question',
          parentId: 'frame-issues',
          data: { label: '#526 Space move' },
        },
        {
          id: 'agent-coord-1',
          type: 'question',
          data: { label: 'Coordinator 1' },
        },
        {
          id: 'agent-coord-2',
          type: 'question',
          data: { label: 'Coordinator 2' },
        },
      ],
      [
        { source: 'frame-prompt', target: 'agent-coord-1' },
        { source: 'frame-prompt', target: 'agent-coord-2' },
        { source: 'note-prompt', target: 'agent-coord-1' },
      ],
    );

    expect(result.clusters).toEqual([
      {
        id: 'topic:frame-issues',
        anchorNodeId: 'frame-issues',
        title: 'Issues',
        nodeIds: ['agent-526', 'agent-531'],
        isInstruction: false,
      },
      {
        id: 'topic:frame-prompt',
        anchorNodeId: 'frame-prompt',
        title: 'prompt: coordinator',
        nodeIds: ['note-prompt'],
        isInstruction: true,
      },
    ]);
    expect(result.standaloneAgentIds).toEqual([
      'agent-coord-2',
      'agent-coord-1',
    ]);
    expect(result.unclusteredNodeIds).toEqual([]);
  });

  it('bridges edges targeting a PDF companion note back to the owning PDF and hides the owned note row', () => {
    const result = computeTopicClusters(
      [
        {
          id: 'pdf-1',
          type: 'pdf',
          data: { label: 'Attention.pdf', noteNodeId: 'pdf-note-1' },
        },
        {
          id: 'pdf-note-1',
          type: 'note',
          data: { label: 'Owned PDF Notes' },
        },
        {
          id: 'note-summary',
          type: 'note',
          data: { label: 'Key Takeaways' },
        },
      ],
      [{ source: 'pdf-note-1', target: 'note-summary' }],
    );

    expect(result.clusters).toEqual([
      {
        id: 'topic:note-summary',
        anchorNodeId: 'note-summary',
        title: 'Key Takeaways',
        nodeIds: ['note-summary', 'pdf-1'],
        isInstruction: false,
      },
    ]);
    expect(result.unclusteredNodeIds).toEqual([]);
  });
});
