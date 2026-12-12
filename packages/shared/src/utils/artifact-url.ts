// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Canvas-scoped artifact URL helpers.
 *
 * Pure runtime utilities — intentionally zod-free so the web bundle
 * can import them at runtime without dragging zod in. The matching
 * request schema (with zod) lives in `types/api/artifact.ts`.
 *
 * Canonical URL shape:
 *   `/api/canvas/<canvasId>/artifact/<key>`
 * where `<key>` is `<artifactId><ext>` (the on-disk filename).
 */

import {
  fromMarkdown,
  type Extension as FromMarkdownExtension,
} from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

/**
 * Regex capturing `(canvasId, key)` from a canvas-scoped artifact URL.
 * Matches both relative paths and absolute URLs that embed the same path.
 */
export const ARTIFACT_URL_REGEX =
  /\/api\/canvas\/([^/?#]+)\/artifact\/([^/?#]+)/;

/** Build the canonical relative URL for a stored artifact. */
export function artifactApiPath(canvasId: string, filename: string): string {
  return `/api/canvas/${canvasId}/artifact/${filename}`;
}

/** Match only sources the Note renderer resolves through Huabu's artifact API. */
export function resolveNoteImageArtifact(
  src: string,
  owningSpace: string,
): { canvasId: string; key: string } | null {
  const qualified =
    /^(?:https?:\/\/[^/?#]+)?\/api\/canvas\/([a-zA-Z0-9_-]+)\/artifact\/([^/?#]+)(?:[?#].*)?$/.exec(
      src,
    );
  const canvasId = qualified?.[1] ?? owningSpace;
  const encoded = qualified?.[2] ?? src;
  if (!encoded || /[/\\:?#]/.test(encoded)) return null;
  try {
    const key = decodeURIComponent(encoded);
    if (!key || key === '.' || key === '..' || /[/\\\0]/.test(key)) return null;
    return { canvasId, key };
  } catch {
    return null;
  }
}

/**
 * Parse a canvas-scoped artifact URL into its `(canvasId, key)` parts.
 * Returns `null` for unrelated URLs (data:, https://external, plain
 * paths). Accepts both relative paths and absolute URLs (the latter is
 * used by legacy data persisted with a hardcoded port).
 */
export function parseArtifactUrl(
  url: string,
): { canvasId: string; key: string } | null {
  if (!url || url.startsWith('data:')) return null;
  const match = ARTIFACT_URL_REGEX.exec(url);
  if (!match || !match[1] || !match[2]) return null;
  return { canvasId: match[1], key: match[2] };
}

/**
 * Node `data` field names that may carry a canvas-scoped artifact URL.
 * Single source of truth for paste-clone logic, legacy migration, and
 * any code path that needs to walk the artifact references attached to
 * a node. Kept narrow on purpose — adding a field here will broaden the
 * surface that the cross-canvas paste-clone treats as cloneable.
 * Video coverSourceSrc aliases src and must receive the same cloned key;
 * callers already memoize clones by source artifact identity.
 */
export const ARTIFACT_DATA_FIELDS = [
  'src',
  'coverUrl',
  'coverSourceSrc',
] as const;

/**
 * Node `data` field names, keyed by node type, whose value is a Markdown
 * body that may embed artifact references inline (`![alt](<key>)`)
 * rather than carrying them in a dedicated top-level field. Counterpart
 * of `ARTIFACT_DATA_FIELDS` for the paste-clone walk.
 *
 * Keyed by node type on purpose: `content` also exists on `text` and
 * `question` nodes, whose bodies are plain prose rather than Markdown.
 * Rewriting an image destination there would silently edit what the
 * user typed. Read this through `markdownArtifactFields`.
 */
const ARTIFACT_MARKDOWN_FIELDS_BY_TYPE: Readonly<
  Record<string, readonly string[]>
> = {
  note: ['content'],
};

/**
 * The Markdown-bearing `data` fields to walk for artifact references on
 * a node, given its `data`. Empty for node types whose body is not
 * Markdown — see `ARTIFACT_MARKDOWN_FIELDS_BY_TYPE`.
 */
export function markdownArtifactFields(
  data: Record<string, unknown>,
): readonly string[] {
  const type = data['type'];
  if (typeof type !== 'string') return [];
  return ARTIFACT_MARKDOWN_FIELDS_BY_TYPE[type] ?? [];
}

/**
 * Classify an artifact reference as persisted by the front-end.
 *
 * Accepts both the canonical bare key (`<artifactId><ext>`, canvas
 * implied by the owning node) and the legacy canvas-scoped URL, and
 * rejects anything the server-side clone cannot handle (`data:`,
 * `blob:`, external `http(s)` URLs, arbitrary paths).
 *
 * `canvasId` is `null` for a bare key — the caller decides which canvas
 * owns it (for paste-clone that is the clipboard's source canvas).
 */
export function parseArtifactRef(
  value: unknown,
): { canvasId: string | null; key: string } | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value.startsWith('data:') || value.startsWith('blob:')) return null;
  const parsed = parseArtifactUrl(value);
  if (parsed) return { canvasId: parsed.canvasId, key: parsed.key };
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  if (value.includes('/')) return null;
  return { canvasId: null, key: value };
}

interface MarkdownImageDestinationSpan {
  start: number;
  end: number;
  destination: string;
  /** The whole `![alt](destination "title")` node. */
  nodeStart: number;
  nodeEnd: number;
}

/** Strip the optional `<…>` wrapper from a Markdown link destination. */
function unwrapDestination(destination: string): string {
  return destination.startsWith('<') && destination.endsWith('>')
    ? destination.slice(1, -1)
    : destination;
}

/**
 * Locate raw destination slices (`[start, end)`) for real CommonMark/GFM
 * inline `image` nodes, skipping code spans, fenced/indented code blocks,
 * escaped `!\[`, links, and reference-style images.
 */
function findMarkdownImageDestinations(
  markdown: string,
): MarkdownImageDestinationSpan[] {
  if (!markdown || !markdown.includes('![')) return [];

  const destinationByNode = new WeakMap<
    object,
    { start: number; end: number }
  >();
  const captureDestinationSpan: FromMarkdownExtension = {
    exit: {
      resourceDestination(token) {
        const current = this.stack[this.stack.length - 1];
        if (current) {
          destinationByNode.set(current, {
            start: token.start.offset,
            end: token.end.offset,
          });
        }
      },
    },
  };

  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown(), captureDestinationSpan],
  });

  const spans: MarkdownImageDestinationSpan[] = [];
  type VisitedNode = {
    type: string;
    children?: unknown[];
    position?: {
      start: { offset?: number };
      end: { offset?: number };
    };
  };
  const visit = (node: VisitedNode): void => {
    if (node.type === 'image') {
      const range = destinationByNode.get(node);
      if (range && range.end > range.start) {
        const destination = unwrapDestination(
          markdown.slice(range.start, range.end),
        );
        if (destination) {
          spans.push({
            start: range.start,
            end: range.end,
            destination,
            nodeStart: node.position?.start.offset ?? range.start,
            nodeEnd: node.position?.end.offset ?? range.end,
          });
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (child && typeof child === 'object' && 'type' in child) {
          visit(child as VisitedNode);
        }
      }
    }
  };
  visit(tree as VisitedNode);
  spans.sort((a, b) => a.start - b.start);
  return spans;
}

export type MarkdownImageSegment = { text: string } | { image: string };

/**
 * A Markdown body split into its text and its artifact images, in order. An
 * image is a real CommonMark/GFM image node, as for
 * {@link collectMarkdownArtifactRefs}, and `image` is its raw (unwrapped)
 * destination; external and inline images stay in the text.
 */
export function splitMarkdownArtifactImages(
  markdown: string,
): MarkdownImageSegment[] {
  const segments: MarkdownImageSegment[] = [];
  let last = 0;
  for (const span of findMarkdownImageDestinations(markdown)) {
    if (!parseArtifactRef(span.destination)) continue;
    if (span.nodeStart > last) {
      segments.push({ text: markdown.slice(last, span.nodeStart) });
    }
    segments.push({ image: span.destination });
    last = span.nodeEnd;
  }
  if (last < markdown.length) segments.push({ text: markdown.slice(last) });
  return segments;
}

/**
 * Collect the distinct artifact references embedded in a Markdown body,
 * in their raw (unwrapped) source form. External and inline images are
 * skipped — see `parseArtifactRef`.
 */
export function collectMarkdownArtifactRefs(markdown: string): string[] {
  const spans = findMarkdownImageDestinations(markdown);
  if (spans.length === 0) return [];
  const refs = new Set<string>();
  for (const { destination } of spans) {
    if (parseArtifactRef(destination)) refs.add(destination);
  }
  return [...refs];
}

/** Image destinations as rendered by CommonMark/GFM, including references. */
export function collectMarkdownImageSources(markdown: string): string[] {
  if (!markdown.includes('![')) return [];
  type Node = {
    type: string;
    children?: Node[];
    url?: string;
    identifier?: string;
  };
  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  const definitions = new Map<string, string>();
  const images: Node[] = [];
  const stack: Node[] = [tree];
  while (stack.length) {
    const node = stack.pop();
    if (!node) break;
    if (
      node.type === 'definition' &&
      node.identifier &&
      node.url !== undefined
    ) {
      if (!definitions.has(node.identifier))
        definitions.set(node.identifier, node.url);
    } else if (node.type === 'image' || node.type === 'imageReference') {
      images.push(node);
    }
    if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i--)
        stack.push(node.children[i]);
    }
  }
  const sources = new Set<string>();
  for (const image of images) {
    const src = image.url ?? definitions.get(image.identifier ?? '');
    if (src) sources.add(src);
  }
  return [...sources];
}

/**
 * Rewrite embedded Markdown image destinations through `resolve`, which
 * receives the raw (unwrapped) destination and returns its replacement,
 * or `null` / `undefined` to leave it as-is.
 *
 * Only real CommonMark/GFM inline `image` nodes are rewritten — code
 * spans/blocks, reference-style images (`![alt][ref]`), and raw `<img>`
 * HTML are left untouched. The replacement is written unwrapped, so a
 * resolver must not return a destination containing whitespace or
 * parentheses (artifact keys never do).
 */
export function rewriteMarkdownArtifactRefs(
  markdown: string,
  resolve: (ref: string) => string | null | undefined,
): string {
  const spans = findMarkdownImageDestinations(markdown);
  if (spans.length === 0) return markdown;

  let cursor = 0;
  let output = '';
  for (const span of spans) {
    if (span.start < cursor) continue;
    const next = resolve(span.destination);
    if (!next) continue;
    output += markdown.slice(cursor, span.start) + next;
    cursor = span.end;
  }
  if (cursor === 0) return markdown;
  return output + markdown.slice(cursor);
}
