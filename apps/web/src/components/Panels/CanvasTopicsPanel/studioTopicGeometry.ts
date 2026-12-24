// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  classifySpaceInstructionFrame,
  rectEdgeDistance,
  type Rect,
  type TopicNavigationRelation,
} from '@huabu/shared';
import {
  createAbsolutePositionGetter,
  getNodeSize,
} from '@huabu/shared/canvas-engine';

import type { Node } from '@xyflow/react';

const PROXIMITY_GAP = 400;
const MAX_INDEX_CELLS = 256;

export interface StudioTopicGeometry {
  rects: ReadonlyMap<string, Rect>;
  affinities: readonly TopicNavigationRelation[];
}

export function readTopicRects(
  nodes: Node[],
  includeSketches = false,
): {
  rects: Map<string, Rect>;
  proximityRects: Map<string, Rect>;
} {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const absolutePosition = createAbsolutePositionGetter(byId);
  const ownedNotes = new Set(
    nodes.flatMap((node) =>
      node.type === 'pdf' && typeof node.data.noteNodeId === 'string'
        ? [node.data.noteNodeId]
        : [],
    ),
  );
  const instructionOwners = new Map<string, boolean>();
  const isInstruction = (id: string): boolean => {
    const visited = new Set<string>();
    let current = byId.get(id);
    let result = false;
    while (current && !visited.has(current.id)) {
      const known = instructionOwners.get(current.id);
      if (known !== undefined) {
        result = known;
        break;
      }
      visited.add(current.id);
      if (
        current.type === 'frame' &&
        classifySpaceInstructionFrame(
          current.data.label,
          current.data.labelSource,
        ) !== null
      ) {
        result = true;
        break;
      }
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    for (const visitedId of visited) instructionOwners.set(visitedId, result);
    return result;
  };
  const rects = new Map<string, Rect>();
  const proximityRects = new Map<string, Rect>();
  for (const node of nodes) {
    if (node.type === 'frame' || ownedNotes.has(node.id)) continue;
    const position = absolutePosition(node.id);
    if (!position) continue;
    const rect = { ...position, ...getNodeSize(node) };
    rects.set(node.id, rect);
    if ((includeSketches || node.type !== 'sketch') && !isInstruction(node.id))
      proximityRects.set(node.id, rect);
  }
  return { rects, proximityRects };
}

function sameRect(a: Rect | undefined, b: Rect): boolean {
  return (
    a?.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
  );
}

export function sameTopicRects(
  a: ReadonlyMap<string, Rect>,
  b: ReadonlyMap<string, Rect>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [id, rect] of b) {
    if (!sameRect(a.get(id), rect)) return false;
  }
  return true;
}

function cellsFor(rect: Rect, padding = 0): string[] | null {
  const left = Math.floor((rect.x - padding) / PROXIMITY_GAP);
  const right = Math.floor((rect.x + rect.width + padding) / PROXIMITY_GAP);
  const top = Math.floor((rect.y - padding) / PROXIMITY_GAP);
  const bottom = Math.floor((rect.y + rect.height + padding) / PROXIMITY_GAP);
  if ((right - left + 1) * (bottom - top + 1) > MAX_INDEX_CELLS) return null;
  const cells: string[] = [];
  for (let x = left; x <= right; x += 1) {
    for (let y = top; y <= bottom; y += 1) cells.push(`${x}:${y}`);
  }
  return cells;
}

class RectGrid {
  private cells = new Map<string, Set<string>>();
  private cellsById = new Map<string, string[] | null>();
  private oversized = new Set<string>();

  add(id: string, rect: Rect): void {
    const cells = cellsFor(rect);
    this.cellsById.set(id, cells);
    if (cells === null) {
      this.oversized.add(id);
    } else {
      for (const cell of cells) {
        let bucket = this.cells.get(cell);
        if (!bucket) {
          bucket = new Set();
          this.cells.set(cell, bucket);
        }
        bucket.add(id);
      }
    }
  }

  remove(id: string): void {
    for (const cell of this.cellsById.get(id) ?? []) {
      const bucket = this.cells.get(cell);
      bucket?.delete(id);
      if (bucket?.size === 0) this.cells.delete(cell);
    }
    this.cellsById.delete(id);
    this.oversized.delete(id);
  }

  candidates(rect: Rect): Set<string> {
    const cells = cellsFor(rect, PROXIMITY_GAP);
    const candidates = new Set(this.oversized);
    if (cells === null) {
      for (const id of this.cellsById.keys()) candidates.add(id);
    } else {
      for (const cell of cells) {
        for (const id of this.cells.get(cell) ?? []) candidates.add(id);
      }
    }
    return candidates;
  }
}

interface ProximityComponent {
  ids: ReadonlySet<string>;
  affinities: readonly TopicNavigationRelation[];
}

/** One instance belongs to one retained Space, never the Workspace. */
export class StudioTopicProximity {
  private rects: ReadonlyMap<string, Rect> = new Map();
  private componentById = new Map<string, ProximityComponent>();
  private components = new Set<ProximityComponent>();
  private relations: readonly TopicNavigationRelation[] = [];

  update(
    next: ReadonlyMap<string, Rect>,
    distance: typeof rectEdgeDistance = rectEdgeDistance,
  ): readonly TopicNavigationRelation[] {
    const steps = this.updateSteps(next, distance);
    let result = steps.next();
    while (!result.done) result = steps.next();
    return result.value;
  }

  *updateSteps(
    next: ReadonlyMap<string, Rect>,
    distance: typeof rectEdgeDistance = rectEdgeDistance,
  ): Generator<void, readonly TopicNavigationRelation[]> {
    let work = 0;
    const changed = new Set<string>();
    for (const [id, rect] of next) {
      if (!sameRect(this.rects.get(id), rect)) changed.add(id);
    }
    for (const id of this.rects.keys()) {
      if (!next.has(id)) changed.add(id);
    }
    if (changed.size === 0) return this.relations;

    const affected = new Set<ProximityComponent>();
    const seeds = new Set<string>(changed);
    for (const id of changed) {
      const old = this.componentById.get(id);
      if (!old || affected.has(old)) continue;
      affected.add(old);
      for (const member of old.ids) seeds.add(member);
    }

    // Remove discovered vertices from the query index. A dense group is explored
    // once, not materialized as a quadratic clique of redundant proximity edges.
    const grid = new RectGrid();
    for (const [id, rect] of next) {
      grid.add(id, rect);
      if (++work % 256 === 0) yield;
    }
    const visited = new Set<string>();
    const replacements = new Set<ProximityComponent>();
    for (const seed of seeds) {
      if (!next.has(seed) || visited.has(seed)) continue;
      const queue = [seed];
      visited.add(seed);
      grid.remove(seed);
      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        const id = queue[cursor];
        const old = this.componentById.get(id);
        if (old) affected.add(old);
        const rect = next.get(id);
        if (!rect) continue;
        for (const candidate of grid.candidates(rect)) {
          if (++work % 256 === 0) yield;
          const other = next.get(candidate);
          if (!other || distance(rect, other) >= PROXIMITY_GAP) continue;
          visited.add(candidate);
          grid.remove(candidate);
          queue.push(candidate);
        }
        if (++work % 256 === 0) yield;
      }
      const ids = new Set(queue);
      const old = this.componentById.get(seed);
      const unchanged =
        old?.ids.size === ids.size && queue.every((id) => old.ids.has(id));
      if (unchanged) {
        replacements.add(old);
        continue;
      }
      const root = queue.reduce((first, id) => (id < first ? id : first));
      replacements.add({
        ids,
        // These are component affinities, not direct distance/attachment edges.
        affinities: queue
          .filter((id) => id !== root)
          .map((target) => ({
            kind: 'affinity',
            source: root,
            target,
          })),
      });
    }
    this.rects = next;
    let membershipChanged = false;
    for (const old of affected) {
      if (replacements.has(old)) continue;
      membershipChanged = true;
      this.components.delete(old);
      for (const id of old.ids) this.componentById.delete(id);
    }
    for (const component of replacements) {
      if (!this.components.has(component)) {
        membershipChanged = true;
        this.components.add(component);
        for (const id of component.ids) this.componentById.set(id, component);
      }
    }
    if (membershipChanged) {
      this.relations = Array.from(this.components).flatMap(
        (component) => component.affinities,
      );
    }
    return this.relations;
  }
}

export function compareTopicPositions(
  rects: ReadonlyMap<string, Rect>,
  a: string,
  b: string,
): number {
  const left = rects.get(a);
  const right = rects.get(b);
  return (
    (left?.y ?? 0) - (right?.y ?? 0) ||
    (left?.x ?? 0) - (right?.x ?? 0) ||
    a.localeCompare(b)
  );
}
