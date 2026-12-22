// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';

interface MarkdownNode {
  type: string;
  depth?: number;
  url?: string;
  identifier?: string;
  value?: string;
  alt?: string | null;
  checked?: boolean | null;
  ordered?: boolean | null;
  start?: number | null;
  children?: MarkdownNode[];
  position?: {
    start: { line: number; offset?: number };
    end: { line: number; offset?: number };
  };
}

const BLOCK_CONTAINERS = new Set(['root', 'blockquote', 'list', 'listItem']);

function plainText(node: MarkdownNode): string {
  if (node.type === 'html') {
    let text = node.value ?? '';
    let previous: string;
    // Removing a tag can join its surrounding text into another tag.
    do {
      previous = text;
      text = text.replace(/<\/?[a-z][^>]*>/gi, '');
    } while (text !== previous);
    return text;
  }
  if (node.type === 'definition' || node.type === 'thematicBreak') return '';
  if (node.type === 'break') return '\n';
  if (node.type === 'image' || node.type === 'imageReference')
    return node.alt ?? '';
  if (node.value !== undefined) return node.value;

  let text = '';
  let previous: MarkdownNode | undefined;
  for (const child of node.children ?? []) {
    const content = plainText(child);
    if (!content) continue;
    if (previous) {
      if (BLOCK_CONTAINERS.has(node.type)) {
        const lines =
          (child.position?.start.line ?? 0) -
          (previous.position?.end.line ?? 0);
        text += '\n'.repeat(Math.min(2, Math.max(1, lines)));
      } else if (node.type === 'table') text += '\n';
      else if (node.type === 'tableRow') text += '\t';
    }
    text += content;
    previous = child;
  }
  return node.type === 'listItem' && typeof node.checked === 'boolean'
    ? `[${node.checked ? 'x' : ' '}] ${text}`
    : text;
}

/**
 * Extract plain text for note conversion, excerpts, and thinking.
 * Parse code separately so identifiers, generics, and literal Markdown inside
 * code are not mistaken for formatting. Preserve source block spacing up to
 * one blank line; code content itself is left intact.
 * This is not an HTML sanitizer: literal code can contain HTML tags.
 */
export function stripMarkdown(input: string): string {
  if (!input) return '';
  return plainText(
    fromMarkdown(input, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    }),
  ).trim();
}

/** Flatten prose and list paragraphs without headings, block code, or list markers. */
export function markdownExcerptParagraphs(input: string): string[] {
  return markdownExcerptRows(input).map((row) => row.text);
}

export interface MarkdownExcerptRow {
  text: string;
  heading?: number;
  image?: string;
  alt?: string;
  marker?: string;
  runs?: { type: 'strong' | 'inlineCode' | 'text'; text: string }[];
}

// Links and emphasis can wrap both media and text. Split at the leaves so
// strong text on either side of an image keeps its formatting.
function* excerptInlines(
  node: MarkdownNode,
  strong = false,
): Generator<MarkdownNode> {
  if (node.children) {
    for (const child of node.children)
      yield* excerptInlines(child, strong || node.type === 'strong');
  } else if (strong && node.type === 'text') {
    yield { type: 'strong', children: [node] };
  } else {
    yield node;
  }
}

/** Keep display-only structure in the same traversal as the plain excerpt. */
export function markdownExcerptRows(
  input: string,
  options:
    | boolean
    | { includeImages?: boolean; includeHeadings?: boolean } = {},
): MarkdownExcerptRow[] {
  const { includeImages, includeHeadings } =
    typeof options === 'boolean'
      ? { includeImages: options, includeHeadings: false }
      : options;
  const tree = fromMarkdown(input, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  const definitions = new Map<string, string>();
  function collectDefinitions(node: MarkdownNode) {
    if (
      node.type === 'definition' &&
      node.identifier &&
      node.url &&
      !definitions.has(node.identifier)
    )
      definitions.set(node.identifier, node.url);
    if (BLOCK_CONTAINERS.has(node.type))
      node.children?.forEach(collectDefinitions);
  }
  if (includeImages) collectDefinitions(tree);
  function collect(node: MarkdownNode): MarkdownExcerptRow[] {
    if (node.type === 'code' || (node.type === 'heading' && !includeHeadings))
      return [];
    if (node.type === 'list') {
      return (node.children ?? []).flatMap((item, index) => {
        const rows = collect(item);
        if (rows[0] && !rows[0].marker) {
          rows[0].marker = node.ordered ? `${(node.start ?? 1) + index}.` : '•';
        }
        return rows;
      });
    }
    if (BLOCK_CONTAINERS.has(node.type)) {
      return (node.children ?? []).flatMap(collect);
    }
    if (includeImages && node.type === 'paragraph') {
      const rows: MarkdownExcerptRow[] = [];
      let children: MarkdownNode[] = [];
      for (const child of excerptInlines(node)) {
        if (child.type !== 'image' && child.type !== 'imageReference') {
          children.push(child);
          continue;
        }
        if (children.length)
          rows.push(...textRows({ type: 'paragraph', children }));
        children = [];
        const image = child.url ?? definitions.get(child.identifier ?? '');
        if (image) rows.push({ text: '', image, alt: child.alt ?? '' });
      }
      if (children.length)
        rows.push(...textRows({ type: 'paragraph', children }));
      return rows;
    }
    return textRows(node);
  }
  function textRows(node: MarkdownNode): MarkdownExcerptRow[] {
    const text = plainText(node).replace(/\s+/g, ' ').trim();
    if (!text) return [];
    const row: MarkdownExcerptRow = { text };
    if (node.type === 'heading') row.heading = node.depth;
    if (
      node.type === 'paragraph' &&
      node.children?.some(
        (child) => child.type === 'strong' || child.type === 'inlineCode',
      )
    ) {
      row.runs = node.children.map((child) => ({
        type:
          child.type === 'strong' || child.type === 'inlineCode'
            ? child.type
            : 'text',
        text: plainText(child).replace(/\s+/g, ' '),
      }));
    }
    return [row];
  }
  return collect(tree);
}

export type MarkdownSummaryBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'list'; ordered: boolean; start: number; items: string[] };

/** Lightweight previews retain paragraphs/lists, never HTML, media, or links. */
export function markdownSummaryBlocks(input: string): MarkdownSummaryBlock[] {
  const tree = fromMarkdown(input, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  return tree.children.flatMap((node): MarkdownSummaryBlock[] => {
    if (node.type === 'list') {
      const items = node.children
        .map((item) => plainText(item).trim())
        .filter(Boolean);
      return items.length
        ? [
            {
              type: 'list',
              ordered: !!node.ordered,
              start: node.start ?? 1,
              items,
            },
          ]
        : [];
    }
    const text = plainText(node).trim();
    return text ? [{ type: 'paragraph', text }] : [];
  });
}

/**
 * Resolve a literal source match into the parser's visible text projection.
 * Hidden syntax and transformations without an exact source mapping fail closed.
 */
export function markdownSearchTarget(
  source: string,
  offset: number,
  length: number,
): { text: string; start: number; end: number } | null {
  const tree: MarkdownNode = fromMarkdown(source, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  let text = '';
  let start: number | undefined;
  const visit = (node: MarkdownNode): void => {
    if (['definition', 'html', 'image', 'imageReference'].includes(node.type))
      return;
    if (node.value !== undefined) {
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      if (from !== undefined && to !== undefined && node.value) {
        const raw = source.slice(from, to);
        let contentOffset = raw === node.value ? 0 : -1;
        if (node.type === 'inlineCode') {
          const delimiter = raw.match(/^`+/)?.[0].length ?? 0;
          if (raw.slice(delimiter, -delimiter) === node.value)
            contentOffset = delimiter;
        } else if (node.type === 'code' && /^(?:`{3,}|~{3,})/.test(raw)) {
          const bodyStart = raw.indexOf('\n') + 1;
          if (
            raw.slice(bodyStart, bodyStart + node.value.length) === node.value
          )
            contentOffset = bodyStart;
        }
        const relative = offset - from - contentOffset;
        if (
          contentOffset >= 0 &&
          relative >= 0 &&
          relative + length <= node.value.length
        )
          start = text.length + relative;
      }
      text += node.value;
      return;
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return start === undefined ? null : { text, start, end: start + length };
}
