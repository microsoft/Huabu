// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { AssistantPart } from '@huabu/shared';

export interface ProjectedPart {
  id: string;
  messageId: string;
  sequence: number;
  complete: boolean;
  part: AssistantPart;
}

export interface Block {
  id: string;
  kind: 'text' | 'code' | 'inert';
  source: string;
  text: string;
  start: number;
  language?: string;
  closed: boolean;
}

export interface DocumentPart extends ProjectedPart {
  blocks: readonly Block[];
}

type Listener = () => void;
const EMPTY_IDS: readonly string[] = [];

function openingFence(line: string) {
  const match = /^ {0,3}(`{3,}|~{3,})([^\n]*)\n?$/.exec(line);
  return match?.[1].startsWith('`') && match[2].includes('`') ? null : match;
}

function listFence(line: string) {
  const prefix = /^ {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}/.exec(line)?.[0];
  if (!prefix) return;
  const marker = openingFence(line.slice(prefix.length))?.[1];
  if (marker) return { marker, indent: ' '.repeat(prefix.length) };
}

function deindent(body: string, opening: string) {
  const indent = opening.length - opening.trimStart().length;
  return indent
    ? body.replace(/^ {1,3}/gm, (spaces) => spaces.slice(indent))
    : body;
}

function closes(line: string, delimiter: string) {
  const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?\n?$/.exec(line);
  return (
    closing &&
    closing[1][0] === delimiter[0] &&
    closing[1].length >= delimiter.length
  );
}

export function blocksFor(
  id: string,
  part: AssistantPart,
  offset = 0,
): Block[] {
  if (part.kind !== 'text' && part.kind !== 'thinking') {
    return [
      {
        id: `${id}:0`,
        kind: 'inert',
        source: JSON.stringify(part),
        text:
          part.kind === 'tool'
            ? `${part.variant}: ${part.title}`
            : part.kind === 'permission'
              ? `Inert permission: ${part.requestId}`
              : part.kind === 'status'
                ? `${part.status}: ${part.detail ?? ''}`
                : part.entries.map((entry) => entry.content).join('\n'),
        start: 0,
        closed: true,
      },
    ];
  }
  const source = part.text;
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const result: Block[] = [];
  let index = 0;
  while (index < lines.length) {
    const start = offset;
    const first = lines[index];
    const fence = openingFence(first);
    let raw = first;
    let text = first;
    let closed = true;
    offset += first.length;
    index++;
    if (fence) {
      text = '';
      closed = false;
      while (index < lines.length) {
        const line = lines[index++];
        raw += line;
        offset += line.length;
        if (closes(line, fence[1])) {
          closed = true;
          break;
        }

        text += line;
      }
      if (text.endsWith('\n')) text = text.slice(0, -1);
      text = deindent(text, first);
    } else {
      // Keep list-contained fences in Milkdown, including blank lines and the closer.
      let nested = listFence(first);
      while (index < lines.length) {
        const line = lines[index];
        if (nested && line.trim() && !line.startsWith(nested.indent))
          nested = undefined;
        if (!nested && openingFence(line)) break;
        index++;
        raw += line;
        offset += line.length;
        if (nested) {
          if (closes(line.slice(nested.indent.length), nested.marker))
            nested = undefined;
        } else {
          if (line.trim() === '') break;
          nested = listFence(line);
        }
      }
      text = raw.replace(/\n+$/, '');
    }
    result.push({
      id: `${id}:${start}`,
      kind: fence ? 'code' : 'text',
      source: raw,
      text,
      start,
      closed,
      language: fence?.[2]?.trim().split(/\s+/, 1)[0],
    });
  }
  return result;
}

// Only a verified append may reuse parser state. A host reconciliation can
// replace earlier bytes, including the opening delimiter.
export function projectBlocks(
  id: string,
  part: AssistantPart,
  previous?: Pick<DocumentPart, 'part' | 'blocks'>,
) {
  const text =
    part.kind === 'text' || part.kind === 'thinking' ? part.text : undefined;
  const last = previous?.blocks.at(-1);
  if (
    text === undefined ||
    !last ||
    !previous ||
    previous.part.kind !== part.kind ||
    (previous.part.kind !== 'text' && previous.part.kind !== 'thinking') ||
    !text.startsWith(previous.part.text)
  ) {
    return { blocks: blocksFor(id, part), parsed: text?.length ?? 0 };
  }
  const old = previous.part.text;
  if (text.length === old.length) return { blocks: previous.blocks, parsed: 0 };
  let start = last.start;
  const prefix = previous.blocks.slice(0, -1);
  let parsed = 0;
  if (last.kind === 'code' && last.closed && old.endsWith('\n')) {
    prefix.push(last);
    start = old.length;
  } else if (
    last.kind === 'code' &&
    !last.closed &&
    last.source.includes('\n')
  ) {
    const body = last.start + last.source.indexOf('\n') + 1;
    const opening = text.slice(last.start, body);
    const marker = openingFence(opening)?.[1];
    if (!marker) throw new Error('Invalid open fence');
    // A closing delimiter may straddle the snapshot boundary.
    let cursor = old.lastIndexOf('\n') + 1;
    const from = cursor;
    let closed = false;
    while (cursor < text.length) {
      const newline = text.indexOf('\n', cursor);
      const end = newline < 0 ? text.length : newline + 1;
      if (closes(text.slice(cursor, end), marker)) {
        closed = true;
        break;
      }
      cursor = end;
    }
    const end = closed ? text.indexOf('\n', cursor) : -1;
    start = end < 0 ? text.length : end + 1;
    parsed = start - from;
    // Reuse deindented complete lines, replacing only the unfinished line.
    const settled =
      from === body
        ? ''
        : old.endsWith('\n')
          ? last.text + '\n'
          : last.text.slice(0, last.text.lastIndexOf('\n') + 1);
    const code = opening.startsWith(' ')
      ? settled + deindent(text.slice(from, cursor), opening)
      : text.slice(body, cursor);
    prefix.push({
      ...last,
      closed,
      source: text.slice(last.start, start),
      text:
        cursor > body && text[cursor - 1] === '\n' ? code.slice(0, -1) : code,
    });
  }
  // A later backtick can turn an unfinished opener back into prose.
  const preceding = prefix.at(-1);
  if (
    last.kind === 'code' &&
    start === last.start &&
    preceding?.kind === 'text'
  ) {
    const newline = text.indexOf('\n', start);
    if (!openingFence(text.slice(start, newline < 0 ? undefined : newline))) {
      prefix.pop();
      start = preceding.start;
    }
  }
  const suffix = text.slice(start);
  const rest = blocksFor(id, { kind: 'text', text: suffix }, start);
  if (rest[0]?.source === last.source && rest[0].start === last.start)
    rest[0] = last;
  return {
    blocks: prefix.concat(rest),
    parsed: parsed + suffix.length,
  };
}
export class ChatDocument {
  private parts = new Map<string, DocumentPart>();
  private ids: readonly string[] = EMPTY_IDS;
  private orderListeners = new Set<Listener>();
  private listeners = new Map<string, Set<Listener>>();
  readonly stats = {
    updates: 0,
    parsedCharacters: 0,
    notifications: 0,
    updateMs: 0,
  };

  getIds = () => this.ids;
  get = (id: string) => this.parts.get(id);
  subscribeOrder = (listener: Listener) => {
    this.orderListeners.add(listener);
    return () => {
      this.orderListeners.delete(listener);
    };
  };
  subscribe = (id: string, listener: Listener) => {
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) this.listeners.delete(id);
    };
  };

  apply(input: readonly ProjectedPart[], prepend = false) {
    const started = performance.now();
    const added: string[] = [];
    const changed: string[] = [];
    const seen = new Set<string>();
    for (const next of input) {
      if (
        !next.id.trim() ||
        !next.messageId.trim() ||
        !Number.isSafeInteger(next.sequence) ||
        next.sequence < 0
      )
        throw new Error(
          'Projected parts require nonempty identities and a nonnegative safe sequence.',
        );
      if (seen.has(next.id))
        throw new Error(`Duplicate projection identity: ${next.id}`);
      seen.add(next.id);
      const previous = this.parts.get(next.id);
      if (previous && next.messageId !== previous.messageId)
        throw new Error(
          `Projection identity moved between messages: ${next.id}`,
        );
    }
    for (const next of input) {
      const previous = this.parts.get(next.id);
      if (previous && next.sequence <= previous.sequence) continue;
      const { blocks, parsed } = projectBlocks(next.id, next.part, previous);
      this.stats.parsedCharacters += parsed;
      this.parts.set(next.id, { ...next, blocks });
      if (!previous) added.push(next.id);
      changed.push(next.id);
      this.stats.updates++;
    }
    if (added.length) {
      this.ids = prepend ? [...added, ...this.ids] : [...this.ids, ...added];
      this.orderListeners.forEach((listener) => listener());
    }
    for (const id of changed) {
      this.listeners.get(id)?.forEach((listener) => {
        this.stats.notifications++;
        listener();
      });
    }
    this.stats.updateMs += performance.now() - started;
  }
}

export type Fixture =
  | 'single-code'
  | 'history-code'
  | 'single-plain'
  | 'history-plain';
export type Strategy = 'source' | 'tint' | 'contained';

export function syntheticParts(
  fixture: Fixture,
  count = 30,
  prefix = 'history',
): ProjectedPart[] {
  const code = fixture.endsWith('code');
  const single = fixture.startsWith('single');
  const sections = Array.from({ length: count }, (_, section) => {
    const lines = Array.from(
      { length: 20 },
      (_, line) =>
        `const line_${String(section).padStart(4, '0')}_${String(line).padStart(2, '0')} = "synthetic reading anchor ${section * 37 + line * 13}";`,
    ).join('\n');
    return code ? `\`\`\`ts\n${lines}\n\`\`\`\n` : `${lines}\n\n`;
  });
  return (single ? [sections.join('')] : sections).map((text, index) => ({
    id: `${prefix}/${index}/text`,
    messageId: `${prefix}/${index}`,
    sequence: 0,
    complete: true,
    part: { kind: 'text', text },
  }));
}

export function predictedHeight(block: Block): number {
  return Math.max(1, block.text.split('\n').length) * 22 + 24;
}
