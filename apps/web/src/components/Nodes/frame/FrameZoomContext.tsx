// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useStoreApi, type Node } from '@xyflow/react';
import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';

import { getCanvasVisibleArea } from '@/utils/canvasViewport';

import {
  EMPTY_FRAME_ZOOM,
  prepareFrameLayout,
  resolveFrameZoom,
  type FrameZoomSnapshot,
} from './frameZoom';

export const createFrameZoomStore = () =>
  createStore<FrameZoomSnapshot>(() => EMPTY_FRAME_ZOOM);
const fallback = createFrameZoomStore();
export const FrameZoomContext = createContext(fallback);

/** Per-canvas ephemeral state; previews and other canvases cannot affect each other. */
export function FrameZoomProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createFrameZoomStore);
  return (
    <FrameZoomContext.Provider value={store}>
      {children}
    </FrameZoomContext.Provider>
  );
}

export function useFrameRegions() {
  return useStore(useContext(FrameZoomContext), (state) => state.regionByNode);
}

export function useFrameRegionVisible(id: string) {
  return useStore(useContext(FrameZoomContext), (state) =>
    state.visible.has(id),
  );
}

export function useFrameRole(id: string) {
  return useStore(useContext(FrameZoomContext), (state) =>
    state.stages.get(id) === 'expanded' ? 'ancestor' : 'normal',
  );
}

export function useFrameHeadingObstacles(id: string) {
  return useStore(useContext(FrameZoomContext), (state) =>
    state.headingObstacles.get(id),
  );
}

export function useFrameSuppressed(id: string | readonly string[]) {
  return useStore(useContext(FrameZoomContext), (state) =>
    typeof id === 'string'
      ? state.suppressed.has(id)
      : id.some((nodeId) => state.suppressed.has(nodeId)),
  );
}

export function useFrameRegionZ(id: string) {
  return useStore(
    useContext(FrameZoomContext),
    (state) => state.regionZ.get(id) ?? 0,
  );
}

/** Only internal edges share a region; cross-region connections stay unchanged. */
export function useFrameInternalEdge(source: string, target: string) {
  return useStore(useContext(FrameZoomContext), (state) => {
    const region = state.regionByNode.get(source);
    return region !== undefined && region === state.regionByNode.get(target);
  });
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((id) => b.has(id));

/** XYFlow siblings are not DOM descendants of their Frame. Keep geometry but
 * remove the entire hit target, including handles and keyboard focus. */
export function useFrameHitTargets(
  nodes: Node[],
  store: ReturnType<typeof createFrameZoomStore>,
) {
  const suppressed = useStore(store, (state) => state.suppressed);
  return useMemo(
    () =>
      suppressed.size
        ? nodes.map((node) =>
            suppressed.has(node.id)
              ? {
                  ...node,
                  selectable: false,
                  draggable: false,
                  focusable: false,
                  domAttributes: { ...node.domAttributes, inert: true },
                }
              : node,
          )
        : nodes,
    [nodes, suppressed],
  );
}

/** One subscription per React Flow instance, not a tree scan in every node. */
export function FrameZoomController({
  scopeKey,
}: {
  scopeKey?: string | null;
}) {
  const flow = useStoreApi();
  const store = useContext(FrameZoomContext);
  useLayoutEffect(() => {
    let lastNodes: ReturnType<typeof flow.getState>['nodes'] | undefined;
    let geometry: ReturnType<typeof prepareFrameLayout> | undefined;
    let lastZoom: number | undefined;
    let canvas: HTMLElement | null = null;
    let area: ReturnType<typeof getCanvasVisibleArea> | undefined;
    let restyled: MutationObserver | undefined;
    const measure = () => {
      if (!canvas) return;
      const next = getCanvasVisibleArea(canvas);
      if (
        area?.width === next.width &&
        area.height === next.height &&
        area.x === next.x
      )
        return;
      area = next;
      lastZoom = undefined;
      update();
    };
    const resized =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(measure);
    const update = () => {
      const state = flow.getState();
      const zoom = state.transform[2];
      if (canvas !== state.domNode) {
        resized?.disconnect();
        restyled?.disconnect();
        canvas = state.domNode;
        area = canvas ? getCanvasVisibleArea(canvas) : undefined;
        if (canvas) resized?.observe(canvas);
        const layout = canvas?.closest('[data-overlay-layout]');
        if (layout) {
          restyled = new MutationObserver(measure);
          restyled.observe(layout, {
            attributes: true,
            attributeFilter: ['style'],
          });
        }
      } else if (lastNodes === state.nodes && lastZoom === zoom) return;
      if (lastNodes !== state.nodes) geometry = prepareFrameLayout(state.nodes);
      lastNodes = state.nodes;
      lastZoom = zoom;
      const previous = store.getState();
      const next = resolveFrameZoom(
        state.nodes,
        zoom,
        previous,
        area,
        geometry,
      );
      if (
        previous.headingObstacles.size !== next.headingObstacles.size ||
        [...next.headingObstacles].some(
          ([id, spans]) => previous.headingObstacles.get(id) !== spans,
        ) ||
        previous.stages.size !== next.stages.size ||
        [...next.stages].some(
          ([id, stage]) => previous.stages.get(id) !== stage,
        ) ||
        !sameSet(previous.active, next.active) ||
        !sameSet(previous.visible, next.visible) ||
        !sameSet(previous.suppressed, next.suppressed) ||
        previous.regionByNode.size !== next.regionByNode.size ||
        [...next.regionByNode].some(
          ([id, owner]) => previous.regionByNode.get(id) !== owner,
        ) ||
        previous.regionZ.size !== next.regionZ.size ||
        [...next.regionZ].some(([id, z]) => previous.regionZ.get(id) !== z)
      )
        store.setState(
          sameSet(previous.suppressed, next.suppressed)
            ? { ...next, suppressed: previous.suppressed }
            : next,
          true,
        );
    };
    update();
    const unsubscribe = flow.subscribe(update);
    return () => {
      unsubscribe();
      resized?.disconnect();
      restyled?.disconnect();
      store.setState(EMPTY_FRAME_ZOOM, true);
    };
  }, [flow, store, scopeKey]);
  return null;
}
