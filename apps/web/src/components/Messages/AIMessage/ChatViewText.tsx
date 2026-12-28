// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { PureComponent, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { ContentBlock } from '@/components/ChatView/ChatView';
import { projectBlocks } from '@/components/ChatView/core';
import { findProjectedRange } from '@/hooks/searchDom';
import {
  registerSearchSource,
  resolveMarkdownSlice,
} from '@/hooks/useSearchSource';
import { isPlainTextFence } from '@/utils/isPlainTextFence';

import { MilkdownMessageCard } from './MilkdownMessageCard';

import type { DocumentPart } from '@/components/ChatView/core';
import type { ComponentProps } from 'react';

type Props = ComponentProps<typeof MilkdownMessageCard> & { complete: boolean };
type Snapshot = Pick<DocumentPart, 'blocks' | 'part'> & { id: string };

function Code({
  block,
  complete,
}: {
  block: Snapshot['blocks'][number];
  complete: boolean;
}) {
  const { t } = useTranslation();
  const labels = useMemo(
    () => ({
      copy: t('settings.copyCode'),
      copied: t('settings.copied'),
      failed: t('files.copyFailed'),
      code: '</>',
    }),
    [t],
  );
  return (
    <ContentBlock
      block={block}
      labels={labels}
      complete={complete}
      wrapCode={!isPlainTextFence(block.language)}
    />
  );
}

// Keep the projection local to a mounted row. React can discard speculative
// snapshots without advancing a shared document or mutating the host session.
export class ChatViewText extends PureComponent<Props, Snapshot> {
  static getDerivedStateFromProps(props: Props, previous?: Snapshot): Snapshot {
    const id = String(props.segmentIndex);
    if (
      previous?.id === id &&
      previous.part.kind === 'text' &&
      previous.part.text === props.content
    )
      return previous;
    const part = { kind: 'text' as const, text: props.content };
    const { blocks } = projectBlocks(
      id,
      part,
      previous?.id === id ? previous : undefined,
    );
    return { id, part, blocks };
  }

  state = ChatViewText.getDerivedStateFromProps(this.props);

  render() {
    const { content, complete, ...card } = this.props;
    const nodes = [];
    const slices: { start: number; end: number; code: boolean }[] = [];
    let start = 0;
    // Preserve Markdown context across adjacent prose (lists, tables, links).
    const prose = (end: number) => {
      const markdown = content.slice(start, end);
      if (!/\S/.test(markdown)) return;
      const key = `${this.state.id}:${start}`;
      slices.push({ start, end, code: false });
      nodes.push(
        <div key={key} data-cv-block={key}>
          <MilkdownMessageCard {...card} content={markdown} />
        </div>,
      );
    };
    for (const block of this.state.blocks) {
      if (block.kind !== 'code' || block.language?.toLowerCase() === 'mermaid')
        continue;
      prose(block.start);
      nodes.push(<Code key={block.id} block={block} complete={complete} />);
      start = block.start + block.source.length;
      const body = block.source.indexOf('\n') + 1;
      const end = block.closed
        ? block.source.lastIndexOf('\n', block.source.length - 2) + 1
        : block.source.length;
      slices.push({
        start: body ? block.start + body : start,
        end: block.start + end,
        code: true,
      });
    }
    const split = start > 0;
    prose(content.length);
    // Unsplit segments already have a full-source registration in Milkdown.
    return (
      <div
        className="min-w-0 leading-relaxed"
        ref={(root) => {
          if (!root || !split) return;
          return registerSearchSource(
            root,
            content,
            'text',
            (text, from, to) => {
              const index = slices.findIndex(
                (slice) => from >= slice.start && to <= slice.end,
              );
              const slice = slices[index];
              const element = root.children[index];
              if (!slice || !(element instanceof HTMLElement)) return null;
              const resolve = slice.code
                ? findProjectedRange
                : resolveMarkdownSlice;
              return resolve(
                element,
                text.slice(slice.start, slice.end),
                from - slice.start,
                to - slice.start,
              );
            },
          );
        }}
      >
        {nodes}
      </div>
    );
  }
}
