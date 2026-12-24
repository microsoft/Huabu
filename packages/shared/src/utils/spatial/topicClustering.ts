// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readAgentSources } from '../../canvas-engine/agentSources.js';
import {
  classifySpaceInstructionFrame,
  getQuestionNodeStatus,
  questionNodeAwaitsApproval,
} from '../../types/canvas/node.js';

export type TopicAttentionStatus =
  | 'approval'
  | 'error'
  | 'unread'
  | 'running'
  | 'idle';

export const TOPIC_ATTENTION_PRIORITY: Record<TopicAttentionStatus, number> = {
  approval: 4,
  error: 3,
  unread: 2,
  running: 1,
  idle: 0,
};

export interface TopicClusterableNode {
  id: string;
  type?: string;
  parentId?: string | null;
  data: {
    label?: unknown;
    labelSource?: unknown;
    noteNodeId?: unknown;
    [key: string]: unknown;
  };
}

export interface TopicClusterableEdge {
  id?: string;
  source: string;
  target: string;
}

/** Computed navigation relationships, never persisted as Canvas edges. */
export type TopicNavigationRelation =
  | { kind: 'affinity'; source: string; target: string }
  | { kind: 'attachment'; source: string; target: string };

/** Recent Agent participation supplies references, not Topic affinities or ownership. */
export function getAgentSourceAttachmentRelations(
  nodes: readonly TopicClusterableNode[],
): TopicNavigationRelation[] {
  const agentByThread = new Map<string, string>();
  for (const node of nodes) {
    if (
      node.type === 'question' &&
      typeof node.data.threadId === 'string' &&
      node.data.threadId.length > 0
    ) {
      agentByThread.set(node.data.threadId, node.id);
    }
  }
  const relations: TopicNavigationRelation[] = [];
  for (const node of nodes) {
    if (node.type === 'question' || node.type === 'frame') continue;
    const agents = new Set<string>();
    for (const source of readAgentSources(node.data)) {
      const agentId = agentByThread.get(source.threadId);
      if (agentId) agents.add(agentId);
    }
    for (const source of agents) {
      relations.push({ kind: 'attachment', source, target: node.id });
    }
  }
  return relations;
}

export interface TopicCluster {
  /** Stable cluster identifier derived from the anchor node (`topic:<anchorNodeId>`). */
  id: string;
  /** Node ID used to anchor cluster identity and derive its title. */
  anchorNodeId: string;
  /** Trimmed title derived from the anchor Frame/Agent/content node, or empty string when untitled. */
  title: string;
  /** Ordered content/Agent member node IDs (Frames and owned PDF notes excluded). */
  nodeIds: string[];
  /** True when the cluster represents a Prompt or Skill instruction Frame. */
  isInstruction: boolean;
  /** Highest live attention/activity status across Agent members in this cluster. */
  attentionStatus: TopicAttentionStatus;
  /** Latest finite `lastActivityAt` timestamp across members in this cluster (`0` when absent). */
  lastActivityAt: number;
}

export type TopicWorkingItem =
  | { kind: 'cluster'; cluster: TopicCluster }
  | {
      kind: 'standaloneAgent';
      nodeId: string;
      attentionStatus: TopicAttentionStatus;
      lastActivityAt: number;
    };

export interface TopicClusteringResult {
  /** Directed Agent -> content references, independent of Topic membership. */
  attachmentsByAgent: ReadonlyMap<string, readonly string[]>;
  /** Working and instruction topic clusters containing related nodes. */
  clusters: TopicCluster[];
  /**
   * Top-level working items ordered as a 3-tier notification / MRU queue
   * (sort priority -> sort recency -> z-order):
   * - Tier 1: items needing attention or actively running (`approval > error > unread > running`)
   * - Tier 2: viewed/completed clusters and standalone Agents with activity/view recency (`sortActivityAt > 0`)
   * - Tier 3: static working clusters without Agent activity (`sortActivityAt === 0`)
   */
  workingItems: TopicWorkingItem[];
  /** Static Prompt and Skill instruction Frame clusters (`isInstruction: true`). */
  instructionClusters: TopicCluster[];
  /** Static standalone Question nodes with neither attention status nor activity/view history. */
  idleStandaloneAgentIds: string[];
  /** All isolated Question/Agent nodes not connected to any other node or Frame. */
  standaloneAgentIds: string[];
  /** Highest live attention/activity status across standalone Agents. */
  standaloneAgentsAttentionStatus: TopicAttentionStatus;
  /** Isolated non-Agent content nodes not connected to any other node or Frame. */
  unclusteredNodeIds: string[];
}

export interface ComputeTopicClustersOptions {
  /** Affinities are symmetric; attachment source must be an Agent. */
  virtualRelations?: readonly TopicNavigationRelation[];
  /** Include freehand `sketch` nodes in topic clustering. Defaults to `false`. */
  includeSketches?: boolean;
  /** Expose Sketch attachments without including Sketches in Topic membership. */
  includeSketchAttachments?: boolean;
  /**
   * Optional per-node sort-priority floor overrides (for example, latching an
   * unread Agent's status while its Preview tab remains open so marking it
   * viewed does not immediately jump its Topic cluster down the sidebar).
   * Live `attentionStatus` badges remain unlatched.
   */
  sortStatusOverrides?:
    | ReadonlyMap<string, TopicAttentionStatus>
    | Readonly<Record<string, TopicAttentionStatus>>;
  /**
   * Optional per-node sort-recency overrides (epoch ms) used to order recently
   * viewed items in the MRU tier or latch pre-open sort recency while a tab is
   * active, without mutating canonical `lastActivityAt` turn timestamps.
   */
  sortActivityOverrides?:
    | ReadonlyMap<string, number>
    | Readonly<Record<string, number>>;
}

function normalizedLabel(label: unknown): string {
  return typeof label === 'string' ? label.trim() : '';
}

export function getTopicAgentAttentionStatus(
  data: Record<string, unknown>,
): TopicAttentionStatus {
  if (questionNodeAwaitsApproval(data)) return 'approval';
  const status = getQuestionNodeStatus(data);
  if (status === 'running') return 'running';
  if (data.viewed === false) {
    if (status === 'error') return 'error';
    if (status === 'done') return 'unread';
  }
  return 'idle';
}

export function getNodeLastActivityAt(data: Record<string, unknown>): number {
  const value = data.lastActivityAt;
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function lookupStatusOverride(
  overrides: ComputeTopicClustersOptions['sortStatusOverrides'],
  nodeId: string,
): TopicAttentionStatus | undefined {
  if (!overrides) {
    return undefined;
  }
  if (overrides instanceof Map) {
    return overrides.get(nodeId);
  }
  return (overrides as Readonly<Record<string, TopicAttentionStatus>>)[nodeId];
}

function lookupActivityOverride(
  overrides: ComputeTopicClustersOptions['sortActivityOverrides'],
  nodeId: string,
): number | undefined {
  if (!overrides) {
    return undefined;
  }
  const raw =
    overrides instanceof Map
      ? overrides.get(nodeId)
      : (overrides as Readonly<Record<string, number>>)[nodeId];
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
    ? raw
    : undefined;
}

/**
 * Connection-based navigation topic clustering.
 *
 * Groups visible Space nodes into connected topic clusters using:
 * - Explicit canvas edges (remapping PDF companion `noteNodeId` endpoints to their PDF node)
 * - Parent Frame membership (`parentId`)
 * - Optional computed affinities (attachment references remain independent)
 *
 * Prompt and Skill instruction Frames (`classifySpaceInstructionFrame`) keep their own
 * child notes grouped together (`isInstruction: true`), while scoping edges between an
 * instruction Frame (or its descendants) and external Agents/nodes are ignored so
 * shared Prompt/Skill Frames never collapse independent topics into one cluster.
 */
export function computeTopicClusters(
  nodes: readonly TopicClusterableNode[],
  edges: readonly TopicClusterableEdge[],
  options?: ComputeTopicClustersOptions,
): TopicClusteringResult {
  const includeSketches = options?.includeSketches ?? false;

  // Map owned PDF companion note IDs back to their owning PDF node ID so edges
  // pointing to a companion note still connect the PDF into the topic cluster.
  const ownedPdfNoteToPdf = new Map<string, string>();
  for (const node of nodes) {
    if (
      node.type === 'pdf' &&
      typeof node.data.noteNodeId === 'string' &&
      node.data.noteNodeId.length > 0
    ) {
      ownedPdfNoteToPdf.set(node.data.noteNodeId, node.id);
    }
  }

  const candidateNodes: TopicClusterableNode[] = [];
  const candidateById = new Map<string, TopicClusterableNode>();
  const attachmentCandidateById = new Map<string, TopicClusterableNode>();
  const orderIndexById = new Map<string, number>();

  for (const node of nodes) {
    if (ownedPdfNoteToPdf.has(node.id)) continue;
    if (
      includeSketches ||
      options?.includeSketchAttachments ||
      node.type !== 'sketch'
    ) {
      attachmentCandidateById.set(node.id, node);
    }
    if (!includeSketches && node.type === 'sketch') continue;
    orderIndexById.set(node.id, candidateNodes.length);
    candidateNodes.push(node);
    candidateById.set(node.id, node);
  }

  if (candidateNodes.length === 0) {
    return {
      clusters: [],
      workingItems: [],
      instructionClusters: [],
      idleStandaloneAgentIds: [],
      standaloneAgentIds: [],
      standaloneAgentsAttentionStatus: 'idle',
      unclusteredNodeIds: [],
      attachmentsByAgent: new Map(),
    };
  }

  const instructionFrameIds = new Set<string>();
  for (const node of candidateNodes) {
    if (
      node.type === 'frame' &&
      classifySpaceInstructionFrame(node.data.label, node.data.labelSource) !==
        null
    ) {
      instructionFrameIds.add(node.id);
    }
  }

  // Resolve the enclosing instruction Frame (if any) for each candidate node
  // with cycle protection so cross-boundary edges can be filtered cleanly.
  const instructionOwnerById = new Map<string, string | null>();
  const resolveInstructionOwner = (nodeId: string): string | null => {
    if (instructionOwnerById.has(nodeId)) {
      return instructionOwnerById.get(nodeId) ?? null;
    }
    const visited = new Set<string>();
    let currentId: string | null | undefined = nodeId;
    let found: string | null = null;
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      if (instructionFrameIds.has(currentId)) {
        found = currentId;
        break;
      }
      currentId = attachmentCandidateById.get(currentId)?.parentId;
    }
    for (const id of visited) {
      if (!instructionOwnerById.has(id)) {
        instructionOwnerById.set(id, found);
      }
    }
    return found;
  };
  for (const node of attachmentCandidateById.values()) {
    resolveInstructionOwner(node.id);
  }

  // Union-Find over candidate nodes.
  const parent = new Map<string, string>();
  const rank = new Map<string, number>();
  const degree = new Map<string, number>();

  for (const node of candidateNodes) {
    parent.set(node.id, node.id);
    rank.set(node.id, 0);
    degree.set(node.id, 0);
  }

  const find = (x: string): string => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let cur = x;
    while (cur !== root) {
      const next = parent.get(cur)!;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };

  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    const rankA = rank.get(ra) ?? 0;
    const rankB = rank.get(rb) ?? 0;
    if (rankA < rankB) {
      parent.set(ra, rb);
    } else if (rankA > rankB) {
      parent.set(rb, ra);
    } else {
      parent.set(rb, ra);
      rank.set(ra, rankA + 1);
    }
  };

  // 1. Connect children to their parent Frame when present in candidates.
  for (const node of candidateNodes) {
    if (node.parentId && candidateById.has(node.parentId)) {
      union(node.id, node.parentId);
    }
  }

  const attachmentsByAgent = new Map<string, Set<string>>();
  const addAttachment = (agentId: string, contentId: string) => {
    if (
      attachmentCandidateById.get(agentId)?.type !== 'question' ||
      attachmentCandidateById.get(contentId)?.type === 'question' ||
      attachmentCandidateById.get(contentId)?.type === 'frame'
    ) {
      return;
    }
    let attachments = attachmentsByAgent.get(agentId);
    if (!attachments) {
      attachments = new Set();
      attachmentsByAgent.set(agentId, attachments);
    }
    attachments.add(contentId);
  };

  // 2. Connect nodes linked by non-scoping edges or computed affinities.
  const seenUndirectedEdges = new Set<string>();
  const relations: Array<{
    source: string;
    target: string;
    kind: 'edge' | TopicNavigationRelation['kind'];
  }> = [
    ...edges.map((edge) => ({ ...edge, kind: 'edge' as const })),
    ...(options?.virtualRelations ?? []),
  ];
  for (const edge of relations) {
    const s = ownedPdfNoteToPdf.get(edge.source) ?? edge.source;
    const t = ownedPdfNoteToPdf.get(edge.target) ?? edge.target;
    if (s === t) continue;
    if (!attachmentCandidateById.has(s) || !attachmentCandidateById.has(t))
      continue;

    // Ignore scoping edges touching Prompt/Skill Frames or crossing an
    // instruction Frame boundary.
    const ownerS = instructionOwnerById.get(s) ?? null;
    const ownerT = instructionOwnerById.get(t) ?? null;
    if (ownerS !== ownerT) continue;

    if (edge.kind === 'attachment') {
      addAttachment(s, t);
      continue;
    }
    if (edge.kind === 'edge') {
      addAttachment(s, t);
      addAttachment(t, s);
    }
    if (!candidateById.has(s) || !candidateById.has(t)) continue;

    const pairKey = s < t ? `${s}\0${t}` : `${t}\0${s}`;
    if (seenUndirectedEdges.has(pairKey)) continue;
    seenUndirectedEdges.add(pairKey);

    union(s, t);
    if (edge.kind === 'edge') {
      degree.set(s, (degree.get(s) ?? 0) + 1);
      degree.set(t, (degree.get(t) ?? 0) + 1);
    }
  }

  // Group candidate nodes by connected component.
  const components = new Map<string, TopicClusterableNode[]>();
  for (const node of candidateNodes) {
    const root = find(node.id);
    const list = components.get(root);
    if (list) list.push(node);
    else components.set(root, [node]);
  }

  // Higher z-order (later in `nodes`) comes first, matching Layers ordering.
  const byZOrderDesc = (
    a: TopicClusterableNode,
    b: TopicClusterableNode,
  ): number =>
    (orderIndexById.get(b.id) ?? 0) - (orderIndexById.get(a.id) ?? 0);

  const byDegreeThenZOrder = (
    a: TopicClusterableNode,
    b: TopicClusterableNode,
  ): number => {
    const degDiff = (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0);
    return degDiff !== 0 ? degDiff : byZOrderDesc(a, b);
  };

  const liveAttentionById = new Map<string, TopicAttentionStatus>();
  const sortPriorityById = new Map<string, number>();
  const activityAtById = new Map<string, number>();
  const sortActivityAtById = new Map<string, number>();

  for (const node of candidateNodes) {
    const liveStatus: TopicAttentionStatus =
      node.type === 'question'
        ? getTopicAgentAttentionStatus(node.data)
        : 'idle';
    liveAttentionById.set(node.id, liveStatus);
    const override = lookupStatusOverride(
      options?.sortStatusOverrides,
      node.id,
    );
    const effectivePriority = Math.max(
      TOPIC_ATTENTION_PRIORITY[liveStatus],
      override ? TOPIC_ATTENTION_PRIORITY[override] : 0,
    );
    sortPriorityById.set(node.id, effectivePriority);
    const rawActivityAt = getNodeLastActivityAt(node.data);
    activityAtById.set(node.id, rawActivityAt);
    const activityOverride = lookupActivityOverride(
      options?.sortActivityOverrides,
      node.id,
    );
    sortActivityAtById.set(node.id, activityOverride ?? rawActivityAt);
  }

  const byAgentActivityDesc = (
    a: TopicClusterableNode,
    b: TopicClusterableNode,
  ): number => {
    const prioDiff =
      (sortPriorityById.get(b.id) ?? 0) - (sortPriorityById.get(a.id) ?? 0);
    if (prioDiff !== 0) {
      return prioDiff;
    }
    const actDiff =
      (sortActivityAtById.get(b.id) ?? 0) - (sortActivityAtById.get(a.id) ?? 0);
    if (actDiff !== 0) {
      return actDiff;
    }
    return byDegreeThenZOrder(a, b);
  };

  const byStandaloneAgentActivityDesc = (
    a: TopicClusterableNode,
    b: TopicClusterableNode,
  ): number => {
    const prioDiff =
      (sortPriorityById.get(b.id) ?? 0) - (sortPriorityById.get(a.id) ?? 0);
    if (prioDiff !== 0) {
      return prioDiff;
    }
    const actDiff =
      (sortActivityAtById.get(b.id) ?? 0) - (sortActivityAtById.get(a.id) ?? 0);
    if (actDiff !== 0) {
      return actDiff;
    }
    return byZOrderDesc(a, b);
  };

  const workingClusters: Array<{
    cluster: TopicCluster;
    sortPriority: number;
    sortActivityAt: number;
    maxOrder: number;
  }> = [];
  const instructionClusters: Array<{
    cluster: TopicCluster;
    maxOrder: number;
  }> = [];
  const standaloneAgents: TopicClusterableNode[] = [];
  const unclusteredNodes: TopicClusterableNode[] = [];

  for (const component of components.values()) {
    const frames = component.filter((node) => node.type === 'frame');
    const members = component.filter((node) => node.type !== 'frame');
    if (members.length === 0) continue;

    const isCluster = members.length >= 2 || frames.length >= 1;
    if (!isCluster) {
      const single = members[0];
      if (single.type === 'question') {
        standaloneAgents.push(single);
      } else {
        unclusteredNodes.push(single);
      }
      continue;
    }

    const isInstruction = frames.some((frame) =>
      instructionFrameIds.has(frame.id),
    );

    const rawAgents = members.filter((node) => node.type === 'question');
    // Keep anchor selection strictly topological (degree -> z-order) so cluster
    // IDs and titles never flicker when an Agent starts or finishes a turn.
    const topologicalAgents = rawAgents.slice().sort(byDegreeThenZOrder);
    // Order displayed members: active/attention Agents first, then content by z-order.
    const agentMembers = rawAgents.slice().sort(byAgentActivityDesc);
    const otherMembers = members
      .filter((node) => node.type !== 'question')
      .sort(byZOrderDesc);
    const orderedMembers = [...agentMembers, ...otherMembers];

    // Pick anchor for stable ID and title:
    // 1. Outermost Frame in this component with a non-empty label
    // 2. Highest-degree Agent node with a non-empty label
    // 3. Highest-degree content node with a non-empty label
    // 4. First topological member (or first Frame)
    const componentFrameIds = new Set(frames.map((f) => f.id));
    const rootFrames = frames
      .filter((f) => !f.parentId || !componentFrameIds.has(f.parentId))
      .sort(byZOrderDesc);
    const labeledFrame =
      rootFrames.find((f) => normalizedLabel(f.data.label).length > 0) ??
      frames
        .slice()
        .sort(byZOrderDesc)
        .find((f) => normalizedLabel(f.data.label).length > 0);
    const labeledAgent = topologicalAgents.find(
      (n) => normalizedLabel(n.data.label).length > 0,
    );
    const labeledContent = otherMembers
      .slice()
      .sort(byDegreeThenZOrder)
      .find((n) => normalizedLabel(n.data.label).length > 0);

    const anchor =
      labeledFrame ??
      labeledAgent ??
      labeledContent ??
      topologicalAgents[0] ??
      otherMembers[0] ??
      frames[0];

    const maxOrder = component.reduce(
      (max, node) => Math.max(max, orderIndexById.get(node.id) ?? 0),
      -1,
    );

    let attentionStatus: TopicAttentionStatus = 'idle';
    let sortPriority = 0;
    let lastActivityAt = 0;
    let sortActivityAt = 0;
    for (const member of members) {
      const memberLive = liveAttentionById.get(member.id) ?? 'idle';
      if (
        TOPIC_ATTENTION_PRIORITY[memberLive] >
        TOPIC_ATTENTION_PRIORITY[attentionStatus]
      ) {
        attentionStatus = memberLive;
      }
      sortPriority = Math.max(
        sortPriority,
        sortPriorityById.get(member.id) ?? 0,
      );
      lastActivityAt = Math.max(
        lastActivityAt,
        activityAtById.get(member.id) ?? 0,
      );
      sortActivityAt = Math.max(
        sortActivityAt,
        sortActivityAtById.get(member.id) ?? 0,
      );
    }

    const cluster: TopicCluster = {
      id: `topic:${anchor.id}`,
      anchorNodeId: anchor.id,
      title: normalizedLabel(anchor.data.label),
      nodeIds: orderedMembers.map((node) => node.id),
      isInstruction,
      attentionStatus,
      lastActivityAt,
    };

    if (isInstruction) {
      instructionClusters.push({ cluster, maxOrder });
    } else {
      workingClusters.push({
        cluster,
        sortPriority,
        sortActivityAt,
        maxOrder,
      });
    }
  }

  workingClusters.sort((a, b) => {
    if (b.sortPriority !== a.sortPriority) {
      return b.sortPriority - a.sortPriority;
    }
    if (b.sortActivityAt !== a.sortActivityAt) {
      return b.sortActivityAt - a.sortActivityAt;
    }
    return b.maxOrder - a.maxOrder;
  });
  instructionClusters.sort((a, b) => b.maxOrder - a.maxOrder);
  standaloneAgents.sort(byStandaloneAgentActivityDesc);
  unclusteredNodes.sort(byZOrderDesc);

  const workingEntries: Array<{
    item: TopicWorkingItem;
    sortPriority: number;
    sortActivityAt: number;
    maxOrder: number;
  }> = workingClusters.map((entry) => ({
    item: { kind: 'cluster', cluster: entry.cluster },
    sortPriority: entry.sortPriority,
    sortActivityAt: entry.sortActivityAt,
    maxOrder: entry.maxOrder,
  }));

  const idleStandaloneAgentIds: string[] = [];
  let standaloneAgentsAttentionStatus: TopicAttentionStatus = 'idle';
  for (const agent of standaloneAgents) {
    const live = liveAttentionById.get(agent.id) ?? 'idle';
    if (
      TOPIC_ATTENTION_PRIORITY[live] >
      TOPIC_ATTENTION_PRIORITY[standaloneAgentsAttentionStatus]
    ) {
      standaloneAgentsAttentionStatus = live;
    }
    const effectivePriority = sortPriorityById.get(agent.id) ?? 0;
    const sortActivityAt = sortActivityAtById.get(agent.id) ?? 0;
    if (effectivePriority > 0 || sortActivityAt > 0) {
      const lastActivityAt = activityAtById.get(agent.id) ?? 0;
      workingEntries.push({
        item: {
          kind: 'standaloneAgent',
          nodeId: agent.id,
          attentionStatus: live,
          lastActivityAt,
        },
        sortPriority: effectivePriority,
        sortActivityAt,
        maxOrder: orderIndexById.get(agent.id) ?? 0,
      });
    } else {
      idleStandaloneAgentIds.push(agent.id);
    }
  }

  workingEntries.sort((a, b) => {
    if (b.sortPriority !== a.sortPriority) {
      return b.sortPriority - a.sortPriority;
    }
    if (b.sortActivityAt !== a.sortActivityAt) {
      return b.sortActivityAt - a.sortActivityAt;
    }
    return b.maxOrder - a.maxOrder;
  });

  const orderedInstructionClusters = instructionClusters.map(
    (entry) => entry.cluster,
  );

  return {
    attachmentsByAgent: new Map(
      Array.from(attachmentsByAgent, ([id, attachments]) => [
        id,
        Array.from(attachments),
      ]),
    ),
    clusters: [
      ...workingClusters.map((entry) => entry.cluster),
      ...orderedInstructionClusters,
    ],
    workingItems: workingEntries.map((entry) => entry.item),
    instructionClusters: orderedInstructionClusters,
    idleStandaloneAgentIds,
    standaloneAgentIds: standaloneAgents.map((node) => node.id),
    standaloneAgentsAttentionStatus,
    unclusteredNodeIds: unclusteredNodes.map((node) => node.id),
  };
}
