// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Shows an external Agent on the Space while it is writing in a turn.
 *
 * A turn registers itself with {@link AgentWritePresence.beginTurn}; the
 * writes the Agent then makes under its conversation thread are passed to
 * {@link AgentWritePresence.recordWrites}. From those two facts alone a node
 * is in one of two states, and nothing is guessed:
 *
 * - **writing** — a node the Agent created as a placeholder, without its
 *   content: a Note with only a heading as its body, an Image without a
 *   source ({@link CONTENT_FIELD}). It ends when the Agent writes that
 *   content. Reported as the Agent's `editingNodeIds`, so pages hold the edit
 *   lock on it.
 * - **revising** — any other node the Agent created, rewrote, moved or
 *   resized in this turn; it may still change it. Reported as
 *   `revisingNodeIds`, which locks nothing.
 *
 * Both end when the turn does. A write under a thread that has no turn
 * registered (a headless caller, a built-in Agent) is not shown.
 */

import { canvasPresence, type CanvasPresenceHub } from './canvas-presence.js';
import { presenceSpaceKey } from './presence-space-key.js';

import type { CanvasCommand, CanvasNodeType } from '@huabu/shared';

/** The data field that carries a node's content. */
type ContentField = 'content' | 'src';

/**
 * The node types an Agent may create as a placeholder, each with the field
 * that brings its content. One rule serves them all: the node is being
 * written from its creation without that field until the field arrives. A
 * type is shown this way by adding it here.
 */
const CONTENT_FIELD: Partial<Record<CanvasNodeType, ContentField>> = {
  note: 'content',
  image: 'src',
};

interface Turn {
  /** Turns of this thread in flight; the entry lives until the last ends. */
  count: number;
  label: string;
  spaceKey: string;
  /** Placeholders, each with the field whose arrival ends the writing. */
  writing: Map<string, ContentField>;
  revising: Set<string>;
  /** Whether the hub holds an entry for this turn. */
  shown: boolean;
}

/** One executed command of an Agent's request, as the executor reports it. */
export interface AgentWriteResult {
  command?: CanvasCommand;
  applied: boolean;
}

export interface AgentWritePresence {
  /**
   * Register a turn of `threadId` in `canvasId`. `label` is the Agent's name.
   * Call the returned function when the turn ends, however it ends.
   */
  beginTurn(canvasId: string, threadId: string, label: string): () => void;
  /** Take in the writes of one request the Agent made in its turn. */
  recordWrites(
    canvasId: string,
    threadId: string,
    results: readonly AgentWriteResult[],
  ): void;
}

/**
 * Whether a Note body is a placeholder: nothing, or a single ATX heading
 * line. An Agent creates a Note this way to show what it is about to write.
 */
export function isHeadingOnlyBody(content: unknown): boolean {
  if (content === undefined || content === null) return true;
  if (typeof content !== 'string') return false;
  const lines = content.split('\n').filter((line) => line.trim() !== '');
  if (lines.length === 0) return true;
  if (lines.length !== 1) return false;
  // The marker is matched alone and what follows it is looked at as a
  // string: a pattern that also ran over the spaces after the marker could
  // be made to take long by a line of nothing but spaces.
  const line = lines[0] ?? '';
  const marker = /^ {0,3}#{1,6}[ \t]/.exec(line);
  return marker !== null && line.slice(marker[0].length).trim() !== '';
}

/**
 * The Agent's name without the device it runs on. A Profile's default alias
 * is `<harness> (<device>)`; beside a node there is room for the first part
 * only, and the device says nothing about who is writing.
 */
export function shortAgentName(alias: string): string {
  // Read as a string, not with a pattern: one that ran over spaces before
  // the bracket could be made to take long by a name of nothing but spaces.
  const name = alias.trim();
  const open = name.lastIndexOf('(');
  const ends =
    name.endsWith(')') &&
    open >= 0 &&
    name.indexOf(')', open) === name.length - 1;
  return (ends ? name.slice(0, open).trim() : name) || name;
}

/** Whether `value` of `field` is still a placeholder's, not the content. */
function isPending(field: ContentField, value: unknown): boolean {
  return field === 'content'
    ? isHeadingOnlyBody(value)
    : typeof value !== 'string' || value === '';
}

export function createAgentWritePresence(
  hub: Pick<CanvasPresenceHub, 'setAgent' | 'removeAgent'>,
  spaceKeyOf: (canvasId: string) => string = presenceSpaceKey,
): AgentWritePresence {
  const turns = new Map<string, Turn>();
  // By the Space's presence key, not its id alone: two Workspaces can hold a
  // Space under the same id, and their turns are not one turn.
  const turnKey = (canvasId: string, threadId: string): string =>
    `${spaceKeyOf(canvasId)}\u0000${threadId}`;

  const publish = (threadId: string, turn: Turn): void => {
    if (!turn.shown && turn.writing.size === 0 && turn.revising.size === 0)
      return;
    hub.setAgent(turn.spaceKey, threadId, {
      label: turn.label,
      editingNodeIds: [...turn.writing.keys()],
      revisingNodeIds: [...turn.revising],
    });
    turn.shown = true;
  };

  const take = (turn: Turn, command: CanvasCommand): void => {
    switch (command.type) {
      case 'CREATE_NODES':
        for (const node of command.nodes) {
          if (!node.id) continue;
          const field = CONTENT_FIELD[node.nodeType];
          const data: Record<string, unknown> = node.data ?? {};
          if (field && isPending(field, data[field]))
            turn.writing.set(node.id, field);
          else turn.revising.add(node.id);
        }
        break;
      case 'MERGE_NODE_DATA':
        // The engine applies one patch per node, the last named: an earlier
        // one for the same node wrote nothing.
        for (const [nodeId, patch] of new Map(
          command.patches.map(({ nodeId, patch }) => [nodeId, patch]),
        )) {
          const field = turn.writing.get(nodeId);
          if (!field) {
            turn.revising.add(nodeId);
            continue;
          }
          // Only the content ends "writing"; a title or a style does not.
          if (field in patch && !isPending(field, patch[field])) {
            turn.writing.delete(nodeId);
            turn.revising.add(nodeId);
          }
        }
        break;
      case 'SET_NODE_GEOMETRY':
        for (const { nodeId } of command.items)
          if (!turn.writing.has(nodeId)) turn.revising.add(nodeId);
        break;
      // Moved or put elsewhere: changed by the turn, like a new geometry.
      case 'SET_NODE_PARENT':
      case 'ALIGN_NODES':
      case 'DISTRIBUTE_NODES':
        for (const nodeId of command.nodeIds)
          if (!turn.writing.has(nodeId)) turn.revising.add(nodeId);
        break;
      case 'DELETE_NODES':
        for (const nodeId of command.nodeIds) {
          turn.writing.delete(nodeId);
          turn.revising.delete(nodeId);
        }
        break;
      default:
        break;
    }
  };

  return {
    beginTurn(canvasId, threadId, label) {
      const key = turnKey(canvasId, threadId);
      const current = turns.get(key);
      if (current) {
        current.count += 1;
        current.label = shortAgentName(label);
      } else {
        turns.set(key, {
          count: 1,
          label: shortAgentName(label),
          spaceKey: spaceKeyOf(canvasId),
          writing: new Map(),
          revising: new Set(),
          shown: false,
        });
      }
      let finished = false;
      return () => {
        if (finished) return;
        finished = true;
        const turn = turns.get(key);
        if (!turn) return;
        turn.count -= 1;
        if (turn.count > 0) return;
        turns.delete(key);
        if (turn.shown) hub.removeAgent(turn.spaceKey, threadId);
      };
    },

    recordWrites(canvasId, threadId, results) {
      const turn = turns.get(turnKey(canvasId, threadId));
      if (!turn) return;
      for (const result of results)
        if (result.applied && result.command) take(turn, result.command);
      publish(threadId, turn);
    },
  };
}

/** The process-wide instance, on the hub the routes use. */
export const agentWritePresence = createAgentWritePresence(canvasPresence);
