// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The `@` token the caret is in, if it starts a node mention. `@` must open
 * the text or follow whitespace or opening punctuation, so an address such as
 * `name@example.com` is never a mention.
 */
export function parseNodeMention(value: string, start: number, end = start) {
  if (start !== end || start < 0 || start > value.length) return null;
  const match =
    /(?:^|[\s([{"'，。！？：；、（【])@([^\s@,，。！？：；、()[\]{}]*)$/u.exec(
      value.slice(0, start),
    );
  if (!match) return null;
  const query = match[1];
  const tokenStart = start - query.length - 1;
  const suffix =
    /^[^\s@,，。！？：；、()[\]{}]*/u.exec(value.slice(start))?.[0] ?? '';
  return { start: tokenStart, end: start + suffix.length, query };
}

interface MentionableNode {
  data: Record<string, unknown>;
}

// Lower-cased bodies, kept per node object: an edit replaces only the edited
// node, so a keystroke in a large Space does not re-case every body.
const loweredContent = new WeakMap<object, string>();

function contentIncludes(node: MentionableNode, needle: string): boolean {
  let lowered = loweredContent.get(node);
  if (lowered === undefined) {
    const { content } = node.data;
    lowered = typeof content === 'string' ? content.toLocaleLowerCase() : '';
    loweredContent.set(node, lowered);
  }
  return lowered.includes(needle);
}

/**
 * Nodes matching a typed mention query, best first: title prefix, then title
 * substring, then — with `searchContent` — body text.
 */
export function rankNodeMentions<T extends MentionableNode>(
  nodes: readonly T[],
  query: string,
  untitledLabel: string,
  searchContent = false,
): Array<{ node: T; label: string }> {
  const needle = query.toLocaleLowerCase();
  const prefixes: Array<{ node: T; label: string }> = [];
  const substrings: Array<{ node: T; label: string }> = [];
  const bodies: Array<{ node: T; label: string }> = [];
  for (const node of nodes) {
    const label =
      typeof node.data.label === 'string' && node.data.label.trim()
        ? node.data.label
        : untitledLabel;
    const normalized = label.toLocaleLowerCase();
    if (normalized.startsWith(needle)) prefixes.push({ node, label });
    else if (normalized.includes(needle)) substrings.push({ node, label });
    else if (searchContent && contentIncludes(node, needle))
      bodies.push({ node, label });
  }
  return prefixes.concat(substrings, bodies);
}
