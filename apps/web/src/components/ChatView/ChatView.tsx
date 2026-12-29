// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { markdownLanguage } from '@codemirror/lang-markdown';
import { Component, createRef, memo, useState } from 'react';

import { Button } from '@/components/Common/Button';
import { copyToClipboard } from '@/utils/io/clipboard';

import { ReadingController } from './scroll';

import type { Block, DocumentPart } from './core';
import type { ReactNode } from 'react';

type Node = ReturnType<typeof markdownLanguage.parser.parse>['topNode'];

// Only render the supported inline/heading subset. Unknown markup stays text.
function markdown(node: Node, source: string): ReactNode {
  const children: ReactNode[] = [];
  let offset = node.from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    children.push(source.slice(offset, child.from));
    if (!['EmphasisMark', 'HeaderMark', 'CodeMark'].includes(child.name))
      children.push(markdown(child, source));
    offset = child.to;
  }
  children.push(source.slice(offset, node.to));
  switch (node.name) {
    case 'Document':
      return children;
    case 'ATXHeading2':
      return (
        <h2 key={node.from} className="text-lg font-semibold">
          {children}
        </h2>
      );
    case 'ATXHeading3':
      return (
        <h3 key={node.from} className="font-semibold">
          {children}
        </h3>
      );
    case 'Paragraph':
      return <p key={node.from}>{children}</p>;
    case 'StrongEmphasis':
      return <strong key={node.from}>{children}</strong>;
    case 'Emphasis':
      return <em key={node.from}>{children}</em>;
    case 'InlineCode':
      return <code key={node.from}>{children}</code>;
    default:
      return source.slice(node.from, node.to);
  }
}

const defaultLabels = {
  copy: 'Copy',
  copied: 'Copied',
  failed: 'Copy failed',
  code: 'Code',
};

export const ContentBlock = memo(function ContentBlock({
  block,
  complete,
  wrapCode = false,
  labels = defaultLabels,
}: {
  block: Block;
  complete: boolean;
  wrapCode?: boolean;
  labels?: typeof defaultLabels;
}) {
  const [copy, setCopy] = useState<'copy' | 'copied' | 'failed'>('copy');
  if (block.kind !== 'code')
    return (
      <div
        data-cv-block={block.id}
        data-cv-line={block.id}
        className="py-2 leading-6 wrap-anywhere"
      >
        {markdown(
          markdownLanguage.parser.parse(block.text).topNode,
          block.text,
        )}
      </div>
    );
  return (
    <section
      data-cv-block={block.id}
      className="bg-bg-default rounded-lg px-3 py-2"
    >
      <div
        className="text-fg-muted flex items-center justify-between text-xs"
        data-search-exclude
        data-cv-line={block.id}
      >
        {block.language || labels.code}
        <Button
          size="sm"
          variant="ghost"
          disabled={!block.closed && !complete}
          onClick={async () => {
            try {
              await copyToClipboard(block.text);
              setCopy('copied');
            } catch {
              setCopy('failed');
            }
          }}
        >
          {labels[copy]}
        </Button>
      </div>
      <pre
        className={`overflow-x-auto text-sm leading-6 ${wrapCode ? 'wrap-anywhere whitespace-pre-wrap' : ''}`}
      >
        <code>
          {block.text.length > 32768
            ? block.text
            : block.text.split('\n').map((line, i, lines) => (
                <span
                  key={i}
                  className="block min-h-6"
                  data-cv-line={`${block.id}/${i}`}
                >
                  {line}
                  {i < lines.length - 1 ? '\n' : null}
                </span>
              ))}
        </code>
      </pre>
    </section>
  );
});

export const profiles = {
  Reader: { toolDetails: false, showOrigin: false },
  Developer: { toolDetails: true, showOrigin: true },
};

type Profile = (typeof profiles)[keyof typeof profiles];

function Tool({ entry, profile }: { entry: DocumentPart; profile: Profile }) {
  const [override, setOverride] = useState<boolean>();
  const { part, id } = entry;
  if (part.kind !== 'tool') throw new Error('Expected a tool projection');
  const open = override ?? profile.toolDetails;
  return (
    <div
      data-cv-block={id}
      data-cv-line={id}
      className="border-edge-default rounded-md border px-3 py-1"
    >
      <Button
        variant="ghost"
        size="sm"
        aria-expanded={open}
        onClick={() => setOverride(!open)}
        className="tabular-nums"
      >
        {open ? '−' : '+'} <span>{part.title}</span>
      </Button>
      {open && (
        <div className="text-fg-muted px-2 pb-1 text-sm">
          <code>
            {part.command} · {part.status}
          </code>
          {profile.showOrigin && (
            <div className="text-xs">
              {id} · revision {entry.sequence}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const Part = memo(function Part({
  entry,
  profile,
}: {
  entry: DocumentPart;
  profile: Profile;
}) {
  const { part, id } = entry;
  if (part.kind === 'tool') return <Tool entry={entry} profile={profile} />;
  if (part.kind === 'permission')
    return (
      <p data-cv-block={id} data-cv-line={id} className="text-fg-muted py-2">
        {' '}
        {part.toolCall.title} ·{' '}
        {part.resolution ? 'Dismissed' : 'Waiting for a decision'}
      </p>
    );
  return entry.blocks.map((block) => (
    <ContentBlock key={block.id} block={block} complete={entry.complete} />
  ));
});

export interface ReadingRow {
  id: string;
  question?: string;
  parts: readonly DocumentPart[];
}

type Bookmark = ReturnType<ReadingController['bookmark']>;
interface Props {
  children?: ReactNode;
  rows: readonly ReadingRow[];
  profile: Profile;
  bookmark?: Bookmark;
  onLeave: (position: Bookmark) => void;
}

// Snapshot the old DOM before React mutates it, including prepends and reflows.
export class ChatView extends Component<Props> {
  private viewport = createRef<HTMLDivElement>();
  private content = createRef<HTMLDivElement>();
  controller?: ReadingController;

  componentDidMount() {
    const viewport = this.viewport.current,
      content = this.content.current;
    if (!viewport || !content) throw new Error('Missing reading viewport');
    this.controller = new ReadingController(viewport, content);
    if (this.props.bookmark !== undefined)
      this.controller.restore(this.props.bookmark);
    else this.controller.latest(true);
  }
  getSnapshotBeforeUpdate() {
    return this.controller?.beforeChange();
  }
  componentDidUpdate(_previous: Props, _state: unknown, finish?: () => void) {
    finish?.();
  }
  componentWillUnmount() {
    if (this.controller) {
      this.props.onLeave(this.controller.bookmark());
      this.controller.dispose();
    }
  }
  render() {
    return (
      <div
        ref={this.viewport}
        data-chat-thread-root
        role="log"
        aria-label="Conversation"
        aria-live="off"
        className="min-h-0 flex-1 [scrollbar-gutter:stable] overflow-y-auto [overflow-anchor:none]"
      >
        <div ref={this.content} className="px-4 pb-4 text-[15px]">
          {this.props.children}
          {this.props.rows.map((row) => (
            <article
              key={row.id}
              data-chat-message-id={row.id}
              className="pb-3"
            >
              {row.question !== undefined && (
                <p
                  className="bg-bg-default ml-auto w-fit rounded-xl px-4 py-3"
                  data-cv-block={row.id}
                  data-cv-line={row.id}
                >
                  {row.question}
                </p>
              )}
              {row.parts.map((entry) => (
                <Part
                  key={entry.id}
                  entry={entry}
                  profile={this.props.profile}
                />
              ))}
            </article>
          ))}
        </div>
      </div>
    );
  }
}
