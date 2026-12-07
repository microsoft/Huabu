// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Which conversations' Agents made or changed a node, kept on the node
 * itself (`data.agentSources`) like its `origin`: the server writes it as
 * part of an Agent's write, and no command an Agent sends can name it.
 *
 * It outlives the change-review record of the same write, which is deleted
 * once the person keeps or reverts the change, and it is written whether or
 * not such a record is.
 *
 * Pure functions only: shared by the server (writer) and the web (reader).
 */

import type { CanvasNode } from './interfaces.js';
import type { NodeAgentSource } from '../types/canvas/node.js';

/** The node data key the sources are kept under. */
export const AGENT_SOURCES_KEY = 'agentSources';

/**
 * As many conversations as one node keeps: the ones that touched it last.
 * The way back is for recent work, and a node's data stays small.
 */
export const AGENT_SOURCES_LIMIT = 5;

function isSource(value: unknown): value is NodeAgentSource {
  if (!value || typeof value !== 'object') return false;
  const source = value as Record<string, unknown>;
  return (
    typeof source['threadId'] === 'string' &&
    source['threadId'].length > 0 &&
    (source['kind'] === 'create' || source['kind'] === 'update') &&
    typeof source['at'] === 'number' &&
    Number.isFinite(source['at']) &&
    (source['turn'] === undefined ||
      (typeof source['turn'] === 'string' && source['turn'].length > 0))
  );
}

/**
 * The sources a node's data holds, the conversation that touched it last
 * first. Anything that is not a well-formed source is left out, so data
 * written by an older or foreign build cannot break a reader.
 */
export function readAgentSources(
  data: Record<string, unknown> | undefined,
): NodeAgentSource[] {
  const raw = data?.[AGENT_SOURCES_KEY];
  return Array.isArray(raw) ? raw.filter(isSource) : [];
}

/** `data` without its sources, for comparisons that must not see them. */
export function withoutAgentSources<T extends Record<string, unknown>>(
  data: T,
): T {
  if (!(AGENT_SOURCES_KEY in data)) return data;
  const rest = { ...data };
  delete rest[AGENT_SOURCES_KEY];
  return rest;
}

/**
 * Data fields that follow where a node is and how big, not what it holds:
 * who owns its size, its place in a structured Frame, and its paint order.
 * A move, a resize or a reorder sets them.
 */
const PLACEMENT_KEYS: ReadonlySet<string> = new Set([
  'heightMode',
  'widthMode',
  'trackKey',
  'frameColumn',
  'frameRow',
  'paintKey',
]);

/**
 * Whether two data payloads differ in a field other than the sources and
 * the placement fields.
 */
function dataChanged(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
): boolean {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const key of keys) {
    if (key === AGENT_SOURCES_KEY || PLACEMENT_KEYS.has(key)) continue;
    if (prev[key] === next[key]) continue;
    if (JSON.stringify(prev[key]) !== JSON.stringify(next[key])) return true;
  }
  return false;
}

/**
 * `sources` with `threadId` recorded as having just touched the node: its
 * entry moves to the front with the new time. A conversation that made the
 * node stays its maker however it changes it afterwards.
 */
export function recordAgentSource(
  sources: readonly NodeAgentSource[],
  threadId: string,
  kind: NodeAgentSource['kind'],
  at: number,
  turn?: string,
): NodeAgentSource[] {
  const existing = sources.find((source) => source.threadId === threadId);
  const entry: NodeAgentSource = {
    threadId,
    kind: existing?.kind === 'create' ? 'create' : kind,
    at,
    // The turn of this touch, not of an earlier one: without it the way back
    // leads to the conversation, not to a turn that did something else.
    ...(turn ? { turn } : {}),
  };
  return [
    entry,
    ...sources.filter((source) => source.threadId !== threadId),
  ].slice(0, AGENT_SOURCES_LIMIT);
}

/**
 * The nodes after an Agent's write with their sources as they were stored:
 * whatever the write set, dropped or put on a new node is undone. Sources
 * are the server's to write, whichever entry the write came through and
 * whether or not it names a conversation.
 *
 * Nodes whose sources the write left alone are returned as they are.
 */
export function keepAgentSources(
  before: readonly CanvasNode[],
  after: readonly CanvasNode[],
): CanvasNode[] {
  const original = new Map(before.map((node) => [node.id, node]));
  return after.map((node) => {
    const prev = original.get(node.id);
    if (prev === node) return node;
    const data = (node.data ?? {}) as Record<string, unknown>;
    const stored = (prev?.data as Record<string, unknown> | undefined)?.[
      AGENT_SOURCES_KEY
    ];
    if (data[AGENT_SOURCES_KEY] === stored) return node;
    const rest = withoutAgentSources(data);
    return {
      ...node,
      data:
        stored === undefined ? rest : { ...rest, [AGENT_SOURCES_KEY]: stored },
    } as CanvasNode;
  });
}

/**
 * The nodes after an Agent's write, each node the write made or changed
 * carrying the conversation as a source.
 *
 * A node counts as changed when a data field differs; a move or a resize
 * alone does not, even one that changes who owns the node's size, its place
 * in a structured Frame or its paint order. An Agent Node is
 * not a product of its own conversation.
 *
 * Nodes the write left alone are returned as they are (same identity).
 *
 * @param turn The turn of the conversation the write was made in, when
 *   known; see {@link NodeAgentSource.turn}.
 */
export function stampAgentSources(
  before: readonly CanvasNode[],
  after: readonly CanvasNode[],
  threadId: string,
  at: number,
  turn?: string,
): CanvasNode[] {
  const original = new Map(before.map((node) => [node.id, node]));
  return after.map((node) => {
    const prev = original.get(node.id);
    if (prev === node) return node;
    const data = (node.data ?? {}) as Record<string, unknown>;
    if (node.type === 'question' && data['threadId'] === threadId) return node;
    const kind: NodeAgentSource['kind'] | null = !prev
      ? 'create'
      : dataChanged((prev.data ?? {}) as Record<string, unknown>, data)
        ? 'update'
        : null;
    if (!kind) return node;
    return {
      ...node,
      data: {
        ...data,
        [AGENT_SOURCES_KEY]: recordAgentSource(
          // What the node held before, not what the write handed back: a
          // command cannot add, drop or rewrite a source.
          readAgentSources(prev?.data as Record<string, unknown> | undefined),
          threadId,
          kind,
          at,
          turn,
        ),
      },
    } as CanvasNode;
  });
}
