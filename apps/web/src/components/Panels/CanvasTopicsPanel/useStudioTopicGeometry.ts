// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useRef, useState } from 'react';

import {
  readTopicRects,
  sameTopicRects,
  StudioTopicProximity,
  type StudioTopicGeometry,
} from './studioTopicGeometry';

import type { Node } from '@xyflow/react';

interface SpaceGeometryRuntime {
  nodes: Node[];
  includeSketches: boolean;
  input: ReturnType<typeof readTopicRects>;
  committedInput?: ReturnType<typeof readTopicRects>;
  proximity: StudioTopicProximity;
  timer?: ReturnType<typeof setTimeout>;
  workTimer?: ReturnType<typeof setTimeout>;
  work?: ReturnType<StudioTopicProximity['updateSteps']>;
}

function cancelGeometryWork(runtime: SpaceGeometryRuntime): void {
  clearTimeout(runtime.timer);
  clearTimeout(runtime.workTimer);
  runtime.timer = undefined;
  runtime.workTimer = undefined;
  runtime.work?.return([]);
  runtime.work = undefined;
}

/** Geometry settles independently per Space; status/content updates do not delay it. */
export function useStudioTopicGeometry(
  sources: ReadonlyMap<string, Node[]>,
  enabled: boolean,
  includeSketches = false,
): ReadonlyMap<string, StudioTopicGeometry> {
  const runtimes = useRef(new Map<string, SpaceGeometryRuntime>());
  const [snapshots, setSnapshots] = useState(
    () => new Map<string, StudioTopicGeometry>(),
  );

  useEffect(() => {
    const current = runtimes.current;
    for (const [id, runtime] of current) {
      if (enabled && sources.has(id)) continue;
      cancelGeometryWork(runtime);
      current.delete(id);
      setSnapshots((previous) => {
        const next = new Map(previous);
        next.delete(id);
        return next;
      });
    }
    if (!enabled) return;
    for (const [id, nodes] of sources) {
      const previous = current.get(id);
      if (
        previous?.nodes === nodes &&
        previous.includeSketches === includeSketches
      )
        continue;
      if (previous) previous.nodes = nodes;
      if (nodes.some((node) => node.dragging || node.resizing)) {
        if (previous) {
          cancelGeometryWork(previous);
        }
        continue;
      }
      const input = readTopicRects(nodes, includeSketches);
      if (previous) previous.includeSketches = includeSketches;
      if (
        previous &&
        (previous.timer !== undefined ||
          previous.work !== undefined ||
          previous.committedInput === previous.input) &&
        sameTopicRects(previous.input.rects, input.rects) &&
        sameTopicRects(previous.input.proximityRects, input.proximityRects)
      ) {
        continue;
      }
      const runtime: SpaceGeometryRuntime = previous ?? {
        nodes,
        includeSketches,
        input,
        proximity: new StudioTopicProximity(),
      };
      runtime.input = input;
      cancelGeometryWork(runtime);
      current.set(id, runtime);
      const commit = () => {
        runtime.timer = undefined;
        const input = runtime.input;
        const steps = runtime.proximity.updateSteps(input.proximityRects);
        runtime.work = steps;
        const resume = () => {
          const result = steps.next();
          if (!result.done) {
            runtime.workTimer = setTimeout(resume, 0);
            return;
          }
          runtime.work = undefined;
          runtime.workTimer = undefined;
          runtime.committedInput = input;
          setSnapshots((previousSnapshots) => {
            const next = new Map(previousSnapshots);
            next.set(id, { rects: input.rects, affinities: result.value });
            return next;
          });
        };
        resume();
      };
      if (previous) runtime.timer = setTimeout(commit, 300);
      else commit();
    }
  }, [enabled, includeSketches, sources]);

  useEffect(() => {
    const current = runtimes.current;
    return () => {
      for (const runtime of current.values()) cancelGeometryWork(runtime);
      current.clear();
    };
  }, []);

  return snapshots;
}
