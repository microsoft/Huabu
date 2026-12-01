// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Where the tags go that point, from the edge of the visible canvas, at the
 * marked nodes out of view. Pure geometry: the layer that draws them reads
 * the stores and the DOM, and hands the numbers in.
 */

import {
  findClusters,
  sortByReadingOrder,
  type CanvasViewport,
  type Rect,
} from '@huabu/shared';

import { MIN_ZOOM } from '@/config/canvas';
import { ATTENTION_RANK, type AttentionKind } from '@/utils/attention';

/** The numbers the tags are laid out by. See `edgeTagConfig.ts`. */
export interface EdgeTagConfig {
  clusterGap: number;
  maxTags: number;
  edgePadding: number;
  topClearance: number;
  topLeftClearance: number;
  topRightClearance: number;
  bottomLeftClearance: number;
  bottomRightClearance: number;
  toolbarGap: number;
  bottomClearance: number;
  dotSize: number;
  pointerSize: number;
  pointerGap: number;
  tagGap: number;
  flyPadding: number;
  flyDurationMs: number;
}

interface NodeBox {
  id: string;
  /** Its box in canvas units, absolute. */
  rect: Rect;
  label?: string;
  type?: string;
}

/**
 * What a tag may point at a node for: content that carries an unseen mark,
 * or a conversation's own node when the conversation holds something unseen.
 */
export type MarkedAs =
  | {
      /** `create` when an Agent made it, `update` when one changed it. */
      kind: 'create' | 'update';
      attention?: undefined;
    }
  | {
      /** What the conversation holds unseen. */
      attention: AttentionKind;
    };

/** A node a tag may point at. */
export type MarkedNode = NodeBox & MarkedAs;

/** A span along an edge, in screen px. */
export interface Span {
  from: number;
  to: number;
}

export type TagEdge = 'left' | 'right' | 'top' | 'bottom';

/** One tag: the nodes it points at and where it sits. */
export interface EdgeTag {
  /** Stable while its first node stays out of view on the same side. */
  key: string;
  /** The nodes of one piece that are out of view on one side, in reading order. */
  nodes: MarkedNode[];
  /** What the tag is about: `done` for content an Agent made or changed. */
  attention: AttentionKind;
  /** The edge of the visible canvas the tag sits against. */
  edge: TagEdge;
  /** The point on that edge the tag is anchored to, in screen px. */
  x: number;
  y: number;
}

/** What a tag for a node is about: `done` for content. */
const about = (node: MarkedNode): AttentionKind => node.attention ?? 'done';

/**
 * The nodes grouped into pieces, each in reading order. Nodes close to one
 * another are one piece when a tag for them would say the same thing: a
 * finished conversation joins the content beside it, whichever conversation
 * made that, while one that waits for approval or failed stays apart from
 * what only reports.
 */
export function unseenPieces(
  nodes: readonly MarkedNode[],
  clusterGap: number,
): MarkedNode[][] {
  return (['approval', 'error', 'done'] as const).flatMap((kind) =>
    findClusters(
      nodes.filter((node) => about(node) === kind),
      clusterGap,
    ).map(sortByReadingOrder),
  );
}

const union = (rects: readonly Rect[]): Rect => {
  const left = Math.min(...rects.map((rect) => rect.x));
  const top = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
};

const intersects = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

/**
 * Move values apart, keeping their order, until neighbours are at least
 * `step` apart and none lies past `max`. The values start within their
 * range, which must have the room for them.
 */
function spread(values: number[], step: number, max: number): number[] {
  const order = values.map((_, index) => index);
  order.sort((a, b) => values[a] - values[b]);
  const result = [...values];
  for (let i = 1; i < order.length; i++)
    result[order[i]] = Math.max(result[order[i]], result[order[i - 1]] + step);
  const last = order.length - 1;
  if (last >= 0 && result[order[last]] > max) {
    result[order[last]] = max;
    for (let i = last - 1; i >= 0; i--)
      result[order[i]] = Math.min(
        result[order[i]],
        result[order[i + 1]] - step,
      );
  }
  return result;
}

/**
 * The tags to show: one for the nodes of each piece that lie outside the
 * visible canvas on one side, at most `config.maxTags` of them: first what
 * waits for the person, then what failed, then the rest, the nearest first
 * within each. Nodes whose edge has no room left for a tag get none, and
 * the next ones are tried in their place.
 *
 * @param pieces What {@link unseenPieces} made of the nodes. Grouping does
 *   not depend on the view, so it is not done again as the view moves.
 * @param area The visible canvas within its container, in screen px.
 * @param toolbar The span of the bottom edge the main toolbar takes, as it
 *   is drawn now; null when there is none.
 */
export function edgeTags(
  pieces: readonly MarkedNode[][],
  viewport: CanvasViewport,
  area: Rect,
  toolbar: Span | null,
  config: EdgeTagConfig,
): EdgeTag[] {
  const left = area.x + config.edgePadding;
  const right = area.x + area.width - config.edgePadding;
  const top = area.y + config.edgePadding;
  const bottom = area.y + area.height - config.edgePadding;
  if (right <= left || bottom <= top || viewport.zoom <= 0) return [];
  // Where along each edge a tag's centre may lie. Only parts of the top and
  // bottom are taken, by what sits there: the Space title and the panel
  // buttons in the top corners; the zoom menu, the toolbar and the minimap
  // along the bottom. A tag keeps out of those sideways, and a tag on a
  // side edge keeps above and below them.
  const half = config.dotSize / 2;
  const step = config.dotSize + config.tagGap;
  const alongBottom: [number, number] = [
    left + config.bottomLeftClearance + half,
    right - config.bottomRightClearance - half,
  ];
  const side: [number, number][] = [
    [top + config.topClearance + half, bottom - config.bottomClearance - half],
  ];
  const along: Record<TagEdge, [number, number][]> = {
    top: [
      [
        left + config.topLeftClearance + half,
        right - config.topRightClearance - half,
      ],
    ],
    bottom: toolbar
      ? [
          [alongBottom[0], toolbar.from - config.toolbarGap - half],
          [toolbar.to + config.toolbarGap + half, alongBottom[1]],
        ]
      : [alongBottom],
    left: side,
    right: side,
  };
  // Each stretch with the tags it holds. One too short for a tag is not a
  // place at all, and one that is full takes no more: tags pushed together
  // would lie on top of one another, and all but one could not be reached.
  const stretches = Object.fromEntries(
    (Object.keys(along) as TagEdge[]).map((edge) => [
      edge,
      along[edge]
        .filter(([from, to]) => from <= to)
        .map(([from, to]) => ({
          from,
          to,
          room: Math.floor((to - from) / step) + 1,
          tags: [] as EdgeTag[],
        })),
    ]),
  ) as Record<
    TagEdge,
    { from: number; to: number; room: number; tags: EdgeTag[] }[]
  >;
  /** The stretch of an edge with room that is nearest a point along it. */
  const settle = (edge: TagEdge, wanted: number) => {
    let best: (typeof stretches)[TagEdge][number] | undefined;
    let off = Infinity;
    for (const stretch of stretches[edge]) {
      if (stretch.tags.length >= stretch.room) continue;
      const away = Math.abs(clamp(wanted, stretch.from, stretch.to) - wanted);
      if (away < off) {
        best = stretch;
        off = away;
      }
    }
    return best;
  };
  const centreX = (left + right) / 2;
  const centreY = (top + bottom) / 2;
  const onScreen = (rect: Rect): Rect => ({
    x: rect.x * viewport.zoom + viewport.x,
    y: rect.y * viewport.zoom + viewport.y,
    width: rect.width * viewport.zoom,
    height: rect.height * viewport.zoom,
  });

  /**
   * How far along the line from the middle of the view to a point each pair
   * of edges is reached, and so which edge the line leaves by.
   */
  const leave = (dx: number, dy: number) => {
    const untilSide = dx === 0 ? Infinity : (right - left) / 2 / Math.abs(dx);
    const untilEnd = dy === 0 ? Infinity : (bottom - top) / 2 / Math.abs(dy);
    const edge: TagEdge =
      untilSide <= untilEnd
        ? dx > 0
          ? 'right'
          : 'left'
        : dy > 0
          ? 'bottom'
          : 'top';
    return { edge, untilSide, untilEnd };
  };

  // What a tag counts is what cannot be seen. Each node is in view or not
  // by itself: a piece with one node showing still has the rest of it out
  // of view, and saying nothing of them until the last one leaves makes the
  // number jump from none to all. The nodes of a piece that are out of view
  // on different sides are pointed at from each side.
  const away = pieces.flatMap((piece) => {
    const sides = new Map<TagEdge, { node: MarkedNode; rect: Rect }[]>();
    for (const node of piece) {
      const rect = onScreen(node.rect);
      if (intersects(rect, area)) continue;
      const { edge } = leave(
        rect.x + rect.width / 2 - centreX,
        rect.y + rect.height / 2 - centreY,
      );
      const side = sides.get(edge);
      if (side) side.push({ node, rect });
      else sides.set(edge, [{ node, rect }]);
    }
    return [...sides].map(([edge, hidden]) => {
      const bounds = union(hidden.map((entry) => entry.rect));
      const distance = Math.hypot(
        Math.max(bounds.x - centreX, 0, centreX - (bounds.x + bounds.width)),
        Math.max(bounds.y - centreY, 0, centreY - (bounds.y + bounds.height)),
      );
      return {
        piece: hidden.map((entry) => entry.node),
        edge,
        bounds,
        distance,
        attention: about(piece[0]),
      };
    });
  });
  away.sort(
    (a, b) =>
      ATTENTION_RANK[b.attention] - ATTENTION_RANK[a.attention] ||
      a.distance - b.distance,
  );

  const tags: EdgeTag[] = [];
  for (const { piece, edge, bounds, attention } of away) {
    if (tags.length >= config.maxTags) break;
    const dx = bounds.x + bounds.width / 2 - centreX;
    const dy = bounds.y + bounds.height / 2 - centreY;
    // Where the line to the nodes crosses the edge they lie beyond.
    const { untilSide, untilEnd } = leave(dx, dy);
    const sideways = edge === 'left' || edge === 'right';
    const wanted = sideways
      ? centreY + dy * Math.min(untilSide, 1)
      : centreX + dx * Math.min(untilEnd, 1);
    const stretch = settle(edge, wanted);
    if (!stretch) continue;
    const at = clamp(wanted, stretch.from, stretch.to);
    const tag: EdgeTag = {
      key: piece[0].id,
      nodes: piece,
      attention,
      edge,
      // The tag hangs from this point: centred on it along the edge.
      x: sideways ? (dx > 0 ? right : left) : at,
      y: sideways ? at : dy > 0 ? bottom : top,
    };
    stretch.tags.push(tag);
    tags.push(tag);
  }

  // Tags on the same stretch of an edge are moved apart; there is room.
  for (const edge of Object.keys(stretches) as TagEdge[]) {
    const sideways = edge === 'left' || edge === 'right';
    for (const stretch of stretches[edge]) {
      if (stretch.tags.length < 2) continue;
      const apart = spread(
        stretch.tags.map((tag) => (sideways ? tag.y : tag.x)),
        step,
        stretch.to,
      );
      stretch.tags.forEach((tag, index) => {
        if (sideways) tag.y = apart[index];
        else tag.x = apart[index];
      });
    }
  }
  return tags;
}

/**
 * The viewport that puts a piece in the middle of the visible canvas. The
 * zoom is kept when the piece fits at it, and lowered just enough when not,
 * down to the canvas's least.
 */
export function viewportOnPiece(
  nodes: readonly MarkedNode[],
  viewport: CanvasViewport,
  area: Rect,
  padding: number,
): CanvasViewport {
  const bounds = union(nodes.map((node) => node.rect));
  // Never below what the canvas itself allows: a piece too large to fit at
  // that is shown about its middle.
  const zoom = Math.max(
    MIN_ZOOM,
    Math.min(
      viewport.zoom,
      Math.max(area.width - padding * 2, 1) / Math.max(bounds.width, 1),
      Math.max(area.height - padding * 2, 1) / Math.max(bounds.height, 1),
    ),
  );
  return {
    x: area.x + area.width / 2 - (bounds.x + bounds.width / 2) * zoom,
    y: area.y + area.height / 2 - (bounds.y + bounds.height / 2) * zoom,
    zoom,
  };
}
