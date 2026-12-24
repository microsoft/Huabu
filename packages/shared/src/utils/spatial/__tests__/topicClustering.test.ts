// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  computeTopicClusters,
  getAgentSourceAttachmentRelations,
} from '../topicClustering.js';

describe('computeTopicClusters', () => {
  it('includes explicit and participation Sketch attachments without changing clustering or crossing instruction boundaries', () => {
    const nodes = [
      { id: 'a', type: 'question', data: { threadId: 'ta' } },
      { id: 'b', type: 'question', data: { threadId: 'tb' } },
      {
        id: 'sketch',
        type: 'sketch',
        data: { agentSources: [{ threadId: 'tb', kind: 'update', at: 1 }] },
      },
      {
        id: 'prompt',
        type: 'frame',
        data: { label: 'prompt: boundary', labelSource: 'user' },
      },
      { id: 'scoped', type: 'sketch', parentId: 'prompt', data: {} },
    ];
    const edges = [
      { source: 'sketch', target: 'a' },
      { source: 'a', target: 'scoped' },
      { source: 'a', target: 'missing' },
    ];
    const options = {
      virtualRelations: getAgentSourceAttachmentRelations(nodes),
    };
    const { attachmentsByAgent: original, ...originalTopics } =
      computeTopicClusters(nodes, edges, options);
    const { attachmentsByAgent, ...topics } = computeTopicClusters(
      nodes,
      edges,
      {
        ...options,
        includeSketchAttachments: true,
      },
    );
    expect(original.size).toBe(0);
    expect(topics).toEqual(originalTopics);
    expect(attachmentsByAgent.get('a')).toEqual(['sketch']);
    expect(attachmentsByAgent.get('b')).toEqual(['sketch']);
    expect(topics.standaloneAgentIds).toEqual(['b', 'a']);
  });

  it('projects recent creators and editors as shared references without changing Topic membership', () => {
    const nodes = [
      { id: 'a', type: 'question', data: { threadId: 'ta' } },
      { id: 'b', type: 'question', data: { threadId: 'tb' } },
      {
        id: 'n',
        type: 'note',
        data: {
          agentSources: [
            { threadId: 'ta', kind: 'create', at: 1 },
            { threadId: 'tb', kind: 'update', at: 2 },
            { threadId: 'missing', kind: 'create', at: 3 },
            { threadId: 'ta', kind: 'update', at: 4 },
          ],
        },
      },
    ];
    const virtualRelations = getAgentSourceAttachmentRelations(nodes);
    expect(virtualRelations).toEqual([
      { kind: 'attachment', source: 'a', target: 'n' },
      { kind: 'attachment', source: 'b', target: 'n' },
    ]);
    const { attachmentsByAgent, ...topics } = computeTopicClusters(nodes, [], {
      virtualRelations,
    });
    const { attachmentsByAgent: original, ...originalTopics } =
      computeTopicClusters(nodes, []);
    expect(original.size).toBe(0);
    expect(topics).toEqual(originalTopics);
    expect(attachmentsByAgent.get('a')).toEqual(['n']);
    expect(attachmentsByAgent.get('b')).toEqual(['n']);
    const remaining = virtualRelations.filter(
      (relation) => relation.source === 'b',
    );
    expect(
      computeTopicClusters(nodes, [{ source: 'n', target: 'a' }], {
        virtualRelations: remaining,
      }).attachmentsByAgent.get('a'),
    ).toEqual(['n']);
    expect(
      computeTopicClusters(nodes, [], {
        virtualRelations: remaining,
      }).attachmentsByAgent.has('a'),
    ).toBe(false);
  });

  it('normalizes participation references through PDF and instruction rules without nesting Agents or Frames', () => {
    const sources = [{ threadId: 'ta', kind: 'update', at: 1 }];
    const nodes = [
      { id: 'a', type: 'question', data: { threadId: 'ta' } },
      {
        id: 'b',
        type: 'question',
        data: { threadId: 'tb', agentSources: sources },
      },
      { id: 'pdf', type: 'pdf', data: { noteNodeId: 'owned' } },
      { id: 'owned', type: 'note', data: { agentSources: sources } },
      {
        id: 'p',
        type: 'frame',
        data: {
          label: 'prompt: boundary',
          labelSource: 'user',
          agentSources: sources,
        },
      },
      {
        id: 'scoped',
        type: 'note',
        parentId: 'p',
        data: { agentSources: sources },
      },
      { id: 'sketch', type: 'sketch', data: { agentSources: sources } },
    ];
    const virtualRelations = getAgentSourceAttachmentRelations(nodes);
    expect(
      virtualRelations.some(
        (relation) => relation.target === 'b' || relation.target === 'p',
      ),
    ).toBe(false);
    expect(
      computeTopicClusters(nodes, [], {
        virtualRelations,
      }).attachmentsByAgent.get('a'),
    ).toEqual(['pdf']);
    expect(
      computeTopicClusters(nodes, [], {
        virtualRelations,
        includeSketches: true,
      }).attachmentsByAgent.get('a'),
    ).toEqual(['pdf', 'sketch']);
  });

  it('keeps affinities symmetric and directed attachment references independent of membership', () => {
    const nodes = [
      { id: 'a', type: 'question', data: { label: 'A' } },
      { id: 'b', type: 'question', data: { label: 'B' } },
      { id: 'n', type: 'note', data: { label: 'Note' } },
    ];
    const result = computeTopicClusters(nodes, [], {
      virtualRelations: [
        { kind: 'affinity', source: 'n', target: 'b' },
        { kind: 'attachment', source: 'a', target: 'n' },
      ],
    });
    expect(result.standaloneAgentIds).toEqual(['a']);
    expect(result.clusters[0].nodeIds).toEqual(['b', 'n']);
    expect(result.attachmentsByAgent.get('a')).toEqual(['n']);
    expect(result.attachmentsByAgent.has('b')).toBe(false);
  });

  it('deduplicates reversed/shared attachment edges and keeps references with another source', () => {
    const nodes = [
      { id: 'a', type: 'question', data: {} },
      { id: 'b', type: 'question', data: {} },
      { id: 'pdf', type: 'pdf', data: { noteNodeId: 'owned' } },
      { id: 'owned', type: 'note', data: {} },
    ];
    const result = computeTopicClusters(nodes, [
      { source: 'owned', target: 'a' },
      { source: 'a', target: 'pdf' },
      { source: 'pdf', target: 'b' },
      { source: 'a', target: 'b' },
    ]);
    expect(result.attachmentsByAgent.get('a')).toEqual(['pdf']);
    expect(result.attachmentsByAgent.get('b')).toEqual(['pdf']);
    const removed = computeTopicClusters(
      nodes,
      [{ source: 'pdf', target: 'b' }],
      {
        virtualRelations: [{ kind: 'attachment', source: 'a', target: 'pdf' }],
      },
    );
    expect(removed.attachmentsByAgent.get('a')).toEqual(['pdf']);
    expect(removed.attachmentsByAgent.get('b')).toEqual(['pdf']);
  });

  it('applies instruction boundary rules to virtual relations as well as explicit edges', () => {
    const result = computeTopicClusters(
      [
        {
          id: 'p',
          type: 'frame',
          data: { label: 'prompt: instructions', labelSource: 'user' },
        },
        { id: 'n', type: 'note', parentId: 'p', data: {} },
        { id: 'a', type: 'question', data: {} },
      ],
      [{ source: 'n', target: 'a' }],
      {
        virtualRelations: [
          { kind: 'affinity', source: 'a', target: 'n' },
          { kind: 'attachment', source: 'a', target: 'n' },
        ],
      },
    );
    expect(result.standaloneAgentIds).toEqual(['a']);
    expect(result.attachmentsByAgent.size).toBe(0);
    expect(result.instructionClusters[0].nodeIds).toEqual(['n']);
  });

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
        attentionStatus: 'idle',
        lastActivityAt: 0,
      },
    ]);
    expect(result.standaloneAgentIds).toEqual(['node-agent-solo']);
    expect(result.standaloneAgentsAttentionStatus).toBe('idle');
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
        attentionStatus: 'idle',
        lastActivityAt: 0,
      },
      {
        id: 'topic:frame-prompt',
        anchorNodeId: 'frame-prompt',
        title: 'prompt: coordinator',
        nodeIds: ['note-prompt'],
        isInstruction: true,
        attentionStatus: 'idle',
        lastActivityAt: 0,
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
        attentionStatus: 'idle',
        lastActivityAt: 0,
      },
    ]);
    expect(result.unclusteredNodeIds).toEqual([]);
  });

  it('orders working clusters and standalone Agents by attention priority then recency while keeping anchor identity stable', () => {
    const nodes = [
      // Cluster 1 (oldest z-order): awaiting approval -> highest priority
      { id: 'f-approval', type: 'frame', data: { label: 'Release Gate' } },
      {
        id: 'q-approval',
        type: 'question',
        parentId: 'f-approval',
        data: {
          label: 'Deploy Agent',
          status: 'running',
          awaitingApproval: true,
          lastActivityAt: 100,
        },
      },
      // Cluster 2: running -> priority below unread/error
      { id: 'f-running', type: 'frame', data: { label: 'Benchmark' } },
      {
        id: 'q-running',
        type: 'question',
        parentId: 'f-running',
        data: {
          label: 'Runner',
          status: 'running',
          lastActivityAt: 900,
        },
      },
      // Cluster 3: unread done -> priority above running, below error/approval
      { id: 'f-unread', type: 'frame', data: { label: 'Paper Review' } },
      {
        id: 'q-unread',
        type: 'question',
        parentId: 'f-unread',
        data: {
          label: 'Reviewer',
          status: 'done',
          viewed: false,
          lastActivityAt: 300,
        },
      },
      // Cluster 4: unviewed error -> priority below approval, above unread
      { id: 'f-error', type: 'frame', data: { label: 'Migration' } },
      {
        id: 'q-error',
        type: 'question',
        parentId: 'f-error',
        data: {
          label: 'Migrator',
          status: 'error',
          viewed: false,
          lastActivityAt: 200,
        },
      },
      // Cluster 5 (highest z-order): viewed done -> idle, ordered after active clusters
      {
        id: 'q-hub',
        type: 'question',
        data: {
          label: 'Architecture Hub',
          status: 'done',
          viewed: true,
          lastActivityAt: 500,
        },
      },
      {
        id: 'q-secondary',
        type: 'question',
        data: {
          label: 'Follow-up Agent',
          status: 'done',
          viewed: true,
          lastActivityAt: 800,
        },
      },
      { id: 'n-spec', type: 'note', data: { label: 'Spec' } },
      // Standalone Agents
      {
        id: 'solo-idle',
        type: 'question',
        data: {
          label: 'Idle Solo',
          status: 'done',
          viewed: true,
          lastActivityAt: 999,
        },
      },
      {
        id: 'solo-static',
        type: 'question',
        data: {
          label: 'Static Question',
        },
      },
      {
        id: 'solo-unread',
        type: 'question',
        data: {
          label: 'Unread Solo',
          status: 'done',
          viewed: false,
          lastActivityAt: 100,
        },
      },
    ];
    const edges = [
      { source: 'q-hub', target: 'n-spec' },
      { source: 'q-hub', target: 'q-secondary' },
    ];

    const result = computeTopicClusters(nodes, edges);

    expect(result.clusters.map((c) => [c.title, c.attentionStatus])).toEqual([
      ['Release Gate', 'approval'],
      ['Migration', 'error'],
      ['Paper Review', 'unread'],
      ['Benchmark', 'running'],
      ['Architecture Hub', 'idle'],
    ]);
    // Inside 'Architecture Hub', q-hub has degree 2 so it remains the topological
    // anchor, while q-secondary has newer lastActivityAt (800 > 500) so it sorts first!
    const hubCluster = result.clusters[4];
    expect(hubCluster.id).toBe('topic:q-hub');
    expect(hubCluster.nodeIds).toEqual(['q-secondary', 'q-hub', 'n-spec']);

    expect(result.standaloneAgentIds).toEqual([
      'solo-unread',
      'solo-idle',
      'solo-static',
    ]);
    expect(result.standaloneAgentsAttentionStatus).toBe('unread');
    // Viewed standalone Agents with activity stay in Tier 2 of workingItems;
    // only static never-run standalone Question nodes fall back to idleStandaloneAgentIds.
    expect(result.idleStandaloneAgentIds).toEqual(['solo-static']);
    expect(
      result.workingItems.map((item) =>
        item.kind === 'cluster'
          ? ['cluster', item.cluster.title, item.cluster.attentionStatus]
          : ['standaloneAgent', item.nodeId, item.attentionStatus],
      ),
    ).toEqual([
      ['cluster', 'Release Gate', 'approval'],
      ['cluster', 'Migration', 'error'],
      ['cluster', 'Paper Review', 'unread'],
      ['standaloneAgent', 'solo-unread', 'unread'],
      ['cluster', 'Benchmark', 'running'],
      ['standaloneAgent', 'solo-idle', 'idle'],
      ['cluster', 'Architecture Hub', 'idle'],
    ]);

    // Anti-jump sortStatusOverrides: when q-unread or solo-unread is marked
    // viewed:true while open in Preview, its live attentionStatus clears to 'idle'
    // while its working-pool slot stays latched until the user switches tabs.
    const viewedNodes = nodes.map((n) =>
      n.id === 'q-unread' || n.id === 'solo-unread'
        ? { ...n, data: { ...n.data, viewed: true } }
        : n,
    );
    const latched = computeTopicClusters(viewedNodes, edges, {
      sortStatusOverrides: {
        'q-unread': 'unread',
        'solo-unread': 'unread',
      },
    });
    expect(latched.clusters.map((c) => [c.title, c.attentionStatus])).toEqual([
      ['Release Gate', 'approval'],
      ['Migration', 'error'],
      ['Paper Review', 'idle'],
      ['Benchmark', 'running'],
      ['Architecture Hub', 'idle'],
    ]);
    expect(latched.idleStandaloneAgentIds).toEqual(['solo-static']);
    expect(
      latched.workingItems.map((item) =>
        item.kind === 'cluster'
          ? ['cluster', item.cluster.title, item.cluster.attentionStatus]
          : ['standaloneAgent', item.nodeId, item.attentionStatus],
      ),
    ).toEqual([
      ['cluster', 'Release Gate', 'approval'],
      ['cluster', 'Migration', 'error'],
      ['cluster', 'Paper Review', 'idle'],
      ['standaloneAgent', 'solo-unread', 'idle'],
      ['cluster', 'Benchmark', 'running'],
      ['standaloneAgent', 'solo-idle', 'idle'],
      ['cluster', 'Architecture Hub', 'idle'],
    ]);

    // Once released with sortActivityOverrides (MRU viewedAt timestamps),
    // newly viewed items settle into Tier 2 immediately below running items
    // and above older viewed items without mutating canonical lastActivityAt.
    const postRelease = computeTopicClusters(viewedNodes, edges, {
      sortActivityOverrides: {
        'q-unread': 2000,
        'solo-unread': 2500,
        'q-hub': 1800,
      },
    });
    expect(
      postRelease.workingItems.map((item) =>
        item.kind === 'cluster'
          ? [
              'cluster',
              item.cluster.title,
              item.cluster.attentionStatus,
              item.cluster.lastActivityAt,
            ]
          : [
              'standaloneAgent',
              item.nodeId,
              item.attentionStatus,
              item.lastActivityAt,
            ],
      ),
    ).toEqual([
      ['cluster', 'Release Gate', 'approval', 100],
      ['cluster', 'Migration', 'error', 200],
      ['cluster', 'Benchmark', 'running', 900],
      ['standaloneAgent', 'solo-unread', 'idle', 100],
      ['cluster', 'Paper Review', 'idle', 300],
      ['cluster', 'Architecture Hub', 'idle', 800],
      ['standaloneAgent', 'solo-idle', 'idle', 999],
    ]);
    // Inside 'Architecture Hub', q-hub (sortActivityOverride 1800) now sorts
    // above q-secondary (lastActivityAt 800).
    const postReleaseHub = postRelease.clusters.find(
      (c) => c.id === 'topic:q-hub',
    );
    expect(postReleaseHub?.nodeIds).toEqual(['q-hub', 'q-secondary', 'n-spec']);
  });

  it('keeps active and recently active standalone Coordinator Agents in the working queue while static standalone Questions stay in fallback and prompt Frames sink below', () => {
    const result = computeTopicClusters(
      [
        {
          id: 'frame-prompt',
          type: 'frame',
          data: {
            label: 'prompt: issue tracking coordinator',
            labelSource: 'user',
          },
        },
        {
          id: 'note-prompt',
          type: 'note',
          parentId: 'frame-prompt',
          data: { label: 'Coordinator prompt' },
        },
        {
          id: 'frame-issues',
          type: 'frame',
          data: { label: 'Issues' },
        },
        {
          id: 'agent-done-viewed',
          type: 'question',
          parentId: 'frame-issues',
          data: {
            label: '#531 Studio view',
            status: 'done',
            viewed: true,
            lastActivityAt: 900,
          },
        },
        {
          id: 'coord-idle',
          type: 'question',
          data: {
            label: 'Issue Tracker Coordinator',
            status: 'done',
            viewed: true,
            lastActivityAt: 800,
          },
        },
        {
          id: 'coord-static',
          type: 'question',
          data: {
            label: 'Draft Question',
          },
        },
        {
          id: 'coord-running',
          type: 'question',
          data: {
            label: 'Issue Tracker Coordinator (2)',
            status: 'running',
            lastActivityAt: 1000,
          },
        },
      ],
      [
        { source: 'frame-prompt', target: 'coord-idle' },
        { source: 'frame-prompt', target: 'coord-running' },
      ],
    );

    expect(result.workingItems).toEqual([
      {
        kind: 'standaloneAgent',
        nodeId: 'coord-running',
        attentionStatus: 'running',
        lastActivityAt: 1000,
      },
      {
        kind: 'cluster',
        cluster: {
          id: 'topic:frame-issues',
          anchorNodeId: 'frame-issues',
          title: 'Issues',
          nodeIds: ['agent-done-viewed'],
          isInstruction: false,
          attentionStatus: 'idle',
          lastActivityAt: 900,
        },
      },
      {
        kind: 'standaloneAgent',
        nodeId: 'coord-idle',
        attentionStatus: 'idle',
        lastActivityAt: 800,
      },
    ]);
    expect(result.idleStandaloneAgentIds).toEqual(['coord-static']);
    expect(result.instructionClusters).toEqual([
      {
        id: 'topic:frame-prompt',
        anchorNodeId: 'frame-prompt',
        title: 'prompt: issue tracking coordinator',
        nodeIds: ['note-prompt'],
        isInstruction: true,
        attentionStatus: 'idle',
        lastActivityAt: 0,
      },
    ]);
  });
});
