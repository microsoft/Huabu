// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ChevronDown, ChevronRight } from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { TOPIC_ATTENTION_PRIORITY } from '@huabu/shared';

import { Button } from '../../Common/Button';
import { LayerNodeIcon } from '../CanvasLayerPanel/LayerNodeIcon';
import { TopicAttentionDot } from '../CanvasLayerPanel/QuestionStatusDot';
import { TreeRowItem } from '../CanvasLayerPanel/TreeRowItem';
import { useTreeKeyboardNav } from '../CanvasLayerPanel/useTreeKeyboardNav';
import { NodeActionMenuItems } from '../NodeActionMenuItems';

import type { TopicAttentionStatus } from '@huabu/shared';
import type { Node } from '@xyflow/react';

export interface StudioActiveAgent {
  canvasId: string;
  spaceTitle: string;
  node: Node;
  label: string;
  status: TopicAttentionStatus;
  sortStatus: TopicAttentionStatus;
  sortActivityAt: number;
  isSelected: boolean;
  canWrite: boolean;
}

const RECENT_LIMIT = 10;
const rowId = (item: StudioActiveAgent) => `${item.canvasId}:${item.node.id}`;

export function StudioActiveAgentsPanel({
  agents,
  onActivate,
  onRename,
  onMenuOpenChange,
}: {
  agents: StudioActiveAgent[];
  onActivate: (agent: StudioActiveAgent) => void;
  onRename: (
    agent: StudioActiveAgent,
    name: string,
  ) => boolean | Promise<boolean>;
  onMenuOpenChange: (agent: StudioActiveAgent, open: boolean) => void;
}) {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState(false);
  const contentId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => {
    const ordered = [...agents].sort(
      (a, b) =>
        TOPIC_ATTENTION_PRIORITY[b.sortStatus] -
          TOPIC_ATTENTION_PRIORITY[a.sortStatus] ||
        b.sortActivityAt - a.sortActivityAt ||
        rowId(a).localeCompare(rowId(b)),
    );
    return [
      {
        key: 'attention',
        title: t('topics.needsAttention'),
        items: ordered.filter(
          (item) => TOPIC_ATTENTION_PRIORITY[item.sortStatus] > 1,
        ),
      },
      {
        key: 'running',
        title: t('topics.runningAgents'),
        items: ordered.filter((item) => item.sortStatus === 'running'),
      },
      {
        key: 'recent',
        title: t('topics.recentAgents'),
        items: ordered
          .filter(
            (item) => item.sortStatus === 'idle' && item.sortActivityAt > 0,
          )
          .slice(0, RECENT_LIMIT),
      },
    ];
  }, [agents, t]);
  const visibleAgents = useMemo(
    () => groups.flatMap((group) => group.items),
    [groups],
  );
  const rows = useMemo(
    () =>
      collapsed
        ? []
        : visibleAgents.map((item) => ({
            id: rowId(item),
            parentId: null,
            collapsible: false,
            collapsed: false,
          })),
    [collapsed, visibleAgents],
  );
  const { tabIndexFor, setFocusedId, onRowKeyDown } = useTreeKeyboardNav({
    rows,
    containerRef: listRef,
    rowAttribute: 'data-active-agent-id',
    onActivate: (id) => {
      const item = visibleAgents.find((candidate) => rowId(candidate) === id);
      if (item) onActivate(item);
    },
    onSetCollapsed: () => {},
  });
  const attention = agents.reduce<TopicAttentionStatus>(
    (status, item) =>
      TOPIC_ATTENTION_PRIORITY[item.status] > TOPIC_ATTENTION_PRIORITY[status]
        ? item.status
        : status,
    'idle',
  );

  return (
    <section
      aria-label={t('topics.activeAgents')}
      className="border-edge-default flex max-h-[40%] min-h-0 shrink-0 flex-col border-b"
      data-testid="studio-active-agents"
    >
      <Button
        variant="ghost"
        size="sm"
        className="w-full shrink-0 justify-start rounded-none px-3 text-xs font-medium"
        aria-expanded={!collapsed}
        aria-controls={contentId}
        onClick={() => setCollapsed((prev) => !prev)}
      >
        {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
        <span className="relative">
          {t('topics.activeAgents')}
          <TopicAttentionDot status={attention} />
        </span>
        <span className="text-fg-subtle ml-auto">{visibleAgents.length}</span>
      </Button>
      <div
        id={contentId}
        ref={listRef}
        hidden={collapsed}
        role="tree"
        aria-label={t('topics.activeAgents')}
        className="min-h-0 overflow-x-hidden overflow-y-auto"
      >
        {visibleAgents.length === 0 ? (
          <div className="text-fg-subtle px-3 py-2 text-xs">
            {t('topics.noActiveAgents')}
          </div>
        ) : (
          groups.map((group) =>
            group.items.length > 0 ? (
              <div key={group.key} role="group" aria-label={group.title}>
                <div className="text-fg-subtle px-3 pt-1.5 pb-0.5 text-[11px]">
                  {group.title}
                </div>
                {group.items.map((item) => {
                  const id = rowId(item);
                  return (
                    <TreeRowItem
                      key={id}
                      depth={0}
                      role="treeitem"
                      aria-selected={item.isSelected}
                      data-active-agent-id={id}
                      data-testid={`active-agent-${item.canvasId}-${item.node.id}`}
                      tabIndex={tabIndexFor(id)}
                      onFocus={() => setFocusedId(id)}
                      onKeyDown={(event) => onRowKeyDown(id, event)}
                      icon={<LayerNodeIcon node={item.node} />}
                      label={item.label}
                      isSelected={item.isSelected}
                      editable={item.canWrite}
                      onRename={(name) => onRename(item, name)}
                      onMenuOpenChange={(open) => onMenuOpenChange(item, open)}
                      renderMenuItems={({
                        closeMenu,
                        anchorElement,
                        startRename,
                      }) => (
                        <NodeActionMenuItems
                          node={item.node}
                          canvasId={item.canvasId}
                          canWrite={item.canWrite}
                          surface="sidebar"
                          anchorElement={anchorElement}
                          onRequestRename={
                            item.canWrite ? startRename : undefined
                          }
                          onSelectAction={closeMenu}
                        />
                      )}
                      trailing={
                        <span
                          className="text-fg-subtle max-w-24 truncate text-[10px]"
                          title={item.spaceTitle}
                        >
                          {item.spaceTitle}
                        </span>
                      }
                      onClick={() => onActivate(item)}
                    />
                  );
                })}
              </div>
            ) : null,
          )
        )}
      </div>
    </section>
  );
}
