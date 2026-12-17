// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Popover } from '@/components/Common/Popover';
import { NodeMentionMenu } from '@/components/Nodes/shared/NodeMentionMenu';
import { useSpaceNodes } from '@/store/spaceDocumentStore';
import { rankNodeMentions } from '@/utils/nodeMention';

import type { MilkdownInstance, MilkdownMention } from '@/components/Milkdown';

/**
 * Typing `@` in a Note lists the other nodes of its Space; accepting one
 * inserts the same `[title](#node-id)` link an agent writes.
 */
export function NoteNodeMention({
  editor,
  canvasId,
  nodeId,
}: {
  editor: MilkdownInstance;
  canvasId: string;
  nodeId: string;
}) {
  const { t } = useTranslation();
  const menuId = useId();
  const [mention, setMention] = useState<MilkdownMention | null>(null);
  const [highlight, setHighlight] = useState({ query: '', index: 0 });
  const open = mention !== null;
  const nodes = useSpaceNodes(open ? canvasId : null);
  const query = mention?.query ?? '';

  const matches = useMemo(
    () =>
      open
        ? rankNodeMentions(
            nodes.filter((node) => node.id !== nodeId),
            query,
            t('node.untitled'),
            true,
          ).map((match) => ({ ...match, canvasId }))
        : [],
    [canvasId, nodeId, nodes, open, query, t],
  );
  const activeIndex = Math.min(
    highlight.query === query ? highlight.index : 0,
    Math.max(0, matches.length - 1),
  );

  function accept(index: number) {
    const match = matches[index];
    if (match) editor.acceptMention(match.label, `#${match.node.id}`);
  }

  // With nothing to pick, every key stays with the document.
  function handleKeyDown(event: KeyboardEvent): boolean {
    if (!matches.length) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setHighlight({
        query,
        index: (activeIndex + delta + matches.length) % matches.length,
      });
      return true;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
      accept(activeIndex);
      return true;
    }
    return false;
  }
  const handleKeyDownRef = useRef(handleKeyDown);
  handleKeyDownRef.current = handleKeyDown;

  useEffect(() => {
    editor.setMentionHost({
      onChange: (next) => {
        setMention(next);
        // A choice belongs to one query of one open list.
        setHighlight((current) =>
          next && current.query === next.query
            ? current
            : { query: next?.query ?? '', index: 0 },
        );
      },
      onKeyDown: (event) => handleKeyDownRef.current(event),
    });
    return () => editor.setMentionHost(null);
  }, [editor]);

  const activeOptionId = matches.length
    ? `${menuId}-${activeIndex}`
    : undefined;
  useEffect(() => {
    if (open) editor.describeMentionList(menuId, activeOptionId);
  }, [activeOptionId, editor, menuId, open]);

  if (!mention) return null;
  return (
    <Popover
      referenceRect={mention.rect}
      placement="bottom-start"
      className="w-80"
    >
      <NodeMentionMenu
        mention={{
          query,
          matches,
          localMatchCount: matches.length,
          activeIndex,
          menuId,
          highlight: (index) => setHighlight({ query, index }),
          accept,
        }}
      />
    </Popover>
  );
}
