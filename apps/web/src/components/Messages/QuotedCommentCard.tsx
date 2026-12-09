// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/Common/Button';
import { Tooltip } from '@/components/Common/Tooltip';
import { useSearchSource } from '@/hooks/useSearchSource';
import useCanvasStore from '@/store/canvasStore';
import { usePanelStore } from '@/store/panelStore';
import { openPreviewFile } from '@/store/previewWorkspace/actions';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { buildNodeDeepLink } from '@/utils/nodeDeepLink';

import type { QuotedComment } from '@huabu/shared';
import type { ReactNode } from 'react';

export function QuotedCommentCard({
  comment,
  action,
  children,
}: {
  comment: QuotedComment;
  action?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const quoteRef = useRef<HTMLButtonElement>(null);
  const commentRef = useRef<HTMLParagraphElement>(null);
  useSearchSource(quoteRef, comment.quote, 'text');
  useSearchSource(commentRef, comment.comment, 'text');
  const source = comment.source;
  return (
    <div
      data-quoted-comment
      className="group/quoted-comment bg-hover/50 relative flex w-full max-w-full min-w-0 flex-col gap-1 rounded-lg p-2"
    >
      {source && source.kind !== 'chat' ? (
        <QuoteSourceButton source={source} />
      ) : null}
      <div className="flex min-w-0 items-center gap-1.5">
        <blockquote className="border-edge-default min-w-0 flex-1 border-l-2 pl-2">
          <Tooltip
            content={comment.quote}
            interactive
            wrapperClassName="block w-full min-w-0"
            contentClassName="max-h-[min(60dvh,24rem)] max-w-[min(90vw,24rem)] overflow-y-auto overscroll-contain wrap-anywhere whitespace-pre-wrap"
          >
            <Button
              ref={quoteRef}
              variant="ghost"
              size="sm"
              aria-label={t('messages.fragmentQuotedPassage')}
              className="text-fg-muted focus-visible:ring-info block w-full min-w-0 truncate px-0 py-0 text-left text-xs font-normal focus-visible:ring-1"
              onKeyDown={(event) => {
                if (event.altKey || event.ctrlKey || event.metaKey) return;
                const tooltipId =
                  event.currentTarget.getAttribute('aria-describedby');
                const tooltip = tooltipId
                  ? event.currentTarget.ownerDocument.getElementById(tooltipId)
                  : null;
                if (!tooltip || tooltip.scrollHeight <= tooltip.clientHeight)
                  return;
                const page = tooltip.clientHeight;
                const amounts: Record<string, number> = {
                  ArrowDown: 16,
                  ArrowUp: -16,
                  PageDown: page,
                  PageUp: -page,
                  Home: -tooltip.scrollHeight,
                  End: tooltip.scrollHeight,
                };
                const amount = amounts[event.key];
                if (amount === undefined) return;
                event.preventDefault();
                event.stopPropagation();
                tooltip.scrollBy({ top: amount });
              }}
            >
              {comment.quote}
            </Button>
          </Tooltip>
        </blockquote>
      </div>
      {action ? (
        <div className="pointer-events-none absolute top-1 right-1 z-10 opacity-0 transition-opacity group-focus-within/quoted-comment:pointer-events-auto group-focus-within/quoted-comment:opacity-100 group-hover/quoted-comment:pointer-events-auto group-hover/quoted-comment:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
          {action}
        </div>
      ) : null}
      {children ?? (
        <p
          ref={commentRef}
          className="text-fg-default text-sm wrap-anywhere whitespace-pre-wrap"
        >
          {comment.comment}
        </p>
      )}
    </div>
  );
}

function QuoteSourceButton({
  source,
}: {
  source: Exclude<NonNullable<QuotedComment['source']>, { kind: 'chat' }>;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const spaceTitle = useWorkspaceStore((s) => s.spaceTitles[source.canvasId]);
  const activeCanvasId = useCanvasStore((s) => s.canvasId);
  const isStudio = usePanelStore((s) => s.isStudio);
  const baseLabel =
    source.kind === 'pdf'
      ? `PDF · ${source.pages.join(', ')}`
      : source.kind === 'file-reference'
        ? 'pages' in source
          ? `${source.path} · PDF ${source.pages.join(', ')}`
          : source.path
        : 'Note';
  const showSpaceBadge =
    Boolean(spaceTitle?.trim()) &&
    (isStudio ||
      (Boolean(activeCanvasId) && source.canvasId !== activeCanvasId));

  return (
    <Button
      variant="ghost"
      size="sm"
      title={t('messages.quoteSource')}
      className="text-fg-muted w-fit max-w-full px-0 text-xs"
      onClick={() => {
        const canvasId = useCanvasStore.getState().canvasId;
        const studioActive = usePanelStore.getState().isStudio;
        if (source.kind === 'file-reference' && !source.nodeId) {
          // Captured from the file browser: the file lives on a device, not
          // in any Space, so it reopens here whichever Space it came from.
          openPreviewFile({ agentletId: source.agentletId, path: source.path });
          return;
        }
        const nodeId = source.nodeId;
        if (!nodeId) return;
        if (!studioActive && source.canvasId !== canvasId) {
          const url = new URL(
            buildNodeDeepLink(window.location.origin, source.canvasId, nodeId),
          );
          navigate(`${url.pathname}${url.search}`, {
            state: {
              returnToSpace: canvasId,
              workspaceId: useWorkspaceStore.getState().workspaceId,
            },
          });
          return;
        }
        usePanelStore.getState().requestOpenRightPanel();
        usePreviewWorkspaceStore.getState().openPreviewTarget({
          kind: 'node',
          canvasId: source.canvasId,
          nodeId,
        });
      }}
    >
      {showSpaceBadge ? `${baseLabel} · ${spaceTitle!.trim()}` : baseLabel}
    </Button>
  );
}
