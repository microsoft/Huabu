// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { PureComponent, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { ContentBlock } from '@/components/ChatView/ChatView';
import { projectBlocks } from '@/components/ChatView/core';
import { findProjectedRange } from '@/hooks/searchDom';
import { registerSearchSource } from '@/hooks/useSearchSource';

import { MilkdownMessageCard } from './MilkdownMessageCard';

import type { DocumentPart } from '@/components/ChatView/core';
import type { ComponentProps } from 'react';

type Props = ComponentProps<typeof MilkdownMessageCard>;
type Snapshot = Pick<DocumentPart, 'blocks' | 'part'> & { id: string };

function Code({ block }: { block: Snapshot['blocks'][number] }) {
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
  return <ContentBlock block={block} labels={labels} />;
}

// Keep the projection local to a mounted row. React can discard speculative
// snapshots without advancing a shared document or mutating the host session.
export class ChatViewText extends PureComponent<Props, Snapshot> {
  static getDerivedStateFromProps(props: Props, previous?: Snapshot) {
    const id = String(props.segmentIndex);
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
    const { content, ...card } = this.props;
    const nodes = [];
    let start = 0;
    // Preserve Markdown context across adjacent prose (lists, tables, links).
    const prose = (end: number) => {
      const markdown = content.slice(start, end);
      if (!/\S/.test(markdown)) return;
      const key = `${this.state.id}:${start}`;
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
      nodes.push(<Code key={block.id} block={block} />);
      start = block.start + block.source.length;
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
            'markdown',
            (text, from, to) => findProjectedRange(root, text, from, to),
          );
        }}
      >
        {nodes}
      </div>
    );
  }
}
