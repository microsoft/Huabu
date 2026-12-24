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

// Reparse only the addressed projected part. Reuse unchanged block objects;
// this deliberately does not claim sublinear work within a giant active part.
export function blocksFor(id: string, part: AssistantPart): Block[] {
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
  let offset = 0;
  let index = 0;
  while (index < lines.length) {
    const start = offset;
    const first = lines[index];
    const fence = /^ {0,3}(`{3,}|~{3,})([^\n]*)\n?$/.exec(first);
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
        const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*\n?$/.exec(line);
        if (
          closing &&
          closing[1][0] === fence[1][0] &&
          closing[1].length >= fence[1].length
        ) {
          closed = true;
          break;
        }
        text += line;
      }
      if (text.endsWith('\n')) text = text.slice(0, -1);
    } else {
      while (
        index < lines.length &&
        !/^ {0,3}(`{3,}|~{3,})/.test(lines[index])
      ) {
        const line = lines[index++];
        raw += line;
        offset += line.length;
        if (line.trim() === '') break;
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
      language: fence?.[2]?.trim(),
    });
  }
  return result;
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
      const blocks = blocksFor(next.id, next.part).map((block, index) => {
        const old = previous?.blocks[index];
        return old?.id === block.id &&
          old.source === block.source &&
          old.closed === block.closed &&
          old.kind === block.kind
          ? old
          : block;
      });
      this.stats.parsedCharacters +=
        next.part.kind === 'text' || next.part.kind === 'thinking'
          ? next.part.text.length
          : 0;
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
