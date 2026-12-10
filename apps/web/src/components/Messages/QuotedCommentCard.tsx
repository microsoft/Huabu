// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { resolveArtifactUrl } from '@/api/artifact';
import { Button } from '@/components/Common/Button';
import { cn } from '@/components/Common/cn';
import { scrollTooltipOnKey } from '@/components/Common/scrollTooltipOnKey';
import { Tooltip } from '@/components/Common/Tooltip';
import { useSearchSource } from '@/hooks/useSearchSource';
import useCanvasStore from '@/store/canvasStore';
import { usePanelStore } from '@/store/panelStore';
import { openPreviewFile } from '@/store/previewWorkspace/actions';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { useSpaceDocumentStore } from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { buildNodeDeepLink } from '@/utils/nodeDeepLink';

import { quoteAsText, splitQuoteImages } from './quoteImages';

import type { QuotedComment } from '@huabu/shared';
import type { ReactNode, RefObject } from 'react';

type QuoteSource = NonNullable<QuotedComment['source']>;
type OpenableSource = Exclude<QuoteSource, { kind: 'chat' }>;
type ImageSource = Extract<QuoteSource, { kind: 'image' }>;

/** Height of the cropped image shown for an Image comment's region. */
const REGION_THUMB_HEIGHT = 32;

/**
 * A comment and what it is about: the selected content on one quiet line, the
 * comment beneath it, and one rule tying the two together. There is no source
 * name; the selected content itself opens its source, and its tooltip names it.
 */
export function QuotedCommentCard({
  comment,
  action,
  children,
}: {
  comment: QuotedComment;
  action?: ReactNode;
  children?: ReactNode;
}) {
  const quoteRef = useRef<HTMLButtonElement>(null);
  const commentRef = useRef<HTMLParagraphElement>(null);
  useSearchSource(quoteRef, comment.quote, 'text');
  useSearchSource(commentRef, comment.comment, 'text');
  const source = comment.source;
  const line = {
    quote: comment.quote,
    buttonRef: quoteRef,
    // Keeps the line clear of the action that appears over its end.
    reserveAction: Boolean(action),
  };
  return (
    <div
      data-quoted-comment
      className="group/quoted-comment bg-bg-default relative flex w-full max-w-full min-w-0 rounded-xl px-3 pt-3.5 pb-2.5"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {source && source.kind !== 'chat' ? (
          <SourceQuoteLine {...line} source={source} />
        ) : (
          <QuoteLine {...line} source={source} />
        )}
        {children ?? (
          <p
            ref={commentRef}
            className="text-fg-default text-sm wrap-anywhere whitespace-pre-wrap"
          >
            {comment.comment}
          </p>
        )}
      </div>
      {action ? (
        <div className="pointer-events-none absolute top-1.5 right-1.5 z-10 opacity-0 transition-opacity group-focus-within/quoted-comment:pointer-events-auto group-focus-within/quoted-comment:opacity-100 group-hover/quoted-comment:pointer-events-auto group-hover/quoted-comment:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
          {action}
        </div>
      ) : null}
    </div>
  );
}

interface QuoteLineProps {
  quote: string;
  source: QuoteSource | undefined;
  buttonRef: RefObject<HTMLButtonElement | null>;
  reserveAction: boolean;
  /** Present when the line opens the quotation's source. */
  onOpen?: () => void;
  /** What the tooltip says about where the quotation is from. */
  origin?: string;
}

/** A source in a Space or on a device: its line opens it. */
function SourceQuoteLine(props: QuoteLineProps & { source: OpenableSource }) {
  const { source } = props;
  const onOpen = useOpenQuoteSource(source);
  const title = useSourceTitle(source);
  const spaceTitle = useWorkspaceStore((s) => s.spaceTitles[source.canvasId]);
  const activeCanvasId = useCanvasStore((s) => s.canvasId);
  const isStudio = usePanelStore((s) => s.isStudio);
  const baseOrigin =
    source.kind === 'pdf'
      ? `${title ?? 'PDF'} · ${source.pages.join(', ')}`
      : source.kind === 'file-reference'
        ? 'pages' in source
          ? `${source.path} · PDF ${source.pages.join(', ')}`
          : source.path
        : title;
  const showSpaceBadge =
    Boolean(spaceTitle?.trim()) &&
    (isStudio ||
      (Boolean(activeCanvasId) && source.canvasId !== activeCanvasId));
  const origin = showSpaceBadge
    ? baseOrigin
      ? `${baseOrigin} · ${spaceTitle!.trim()}`
      : spaceTitle!.trim()
    : baseOrigin;
  return <QuoteLine {...props} onOpen={onOpen} origin={origin} />;
}

function QuoteLine({
  quote,
  source,
  buttonRef,
  reserveAction,
  onOpen,
  origin,
}: QuoteLineProps) {
  const { t } = useTranslation();
  const image =
    source?.kind === 'image' && source.region
      ? { src: source.src, canvasId: source.canvasId, region: source.region }
      : null;
  // A passage from a Note can hold images; they show as images, not as the
  // Markdown that refers to them.
  const imageCanvasId = useCanvasStore((state) => state.canvasId);
  const segments = splitQuoteImages(quote);
  const hasImages = segments.some((segment) => 'image' in segment);
  const plainQuote = hasImages
    ? quoteAsText(quote, t('messages.quotedImage'))
    : quote;
  const quoteContent = hasImages ? (
    <QuoteSegments
      segments={segments}
      canvasId={source?.canvasId ?? imageCanvasId ?? ''}
    />
  ) : (
    quote
  );
  return (
    <blockquote className={cn('min-w-0', reserveAction && 'pr-7')}>
      <Tooltip
        content={
          origin ? (
            <>
              <span className="mb-1 block">{origin}</span>
              {image ? null : plainQuote}
            </>
          ) : (
            plainQuote
          )
        }
        interactive
        wrapperClassName="block w-full min-w-0"
        contentClassName="max-h-[min(60dvh,24rem)] max-w-[min(90vw,24rem)] overflow-y-auto overscroll-contain wrap-anywhere whitespace-pre-wrap"
      >
        <Button
          ref={buttonRef}
          variant="ghost"
          size="sm"
          // A line that opens its source says so and names the source; a
          // plain one keeps its text as its name.
          aria-label={
            onOpen
              ? `${t('messages.quoteSource')}: ${origin ? `${origin} - ` : ''}${plainQuote}`
              : t('messages.fragmentQuotedPassage')
          }
          // Plain text at rest. A line that opens its source gets a hand
          // cursor and a slightly darker tone on hover; the rule beside it
          // turns blue with the card. It is deliberately not styled as a link.
          className={cn(
            'text-fg-subtle focus-visible:ring-info block w-full min-w-0 px-0 py-0 text-left text-xs font-normal focus-visible:ring-1 enabled:hover:bg-transparent',
            image ? 'overflow-hidden' : 'truncate',
            onOpen
              ? 'enabled:hover:text-fg-muted cursor-pointer'
              : 'cursor-default',
          )}
          onClick={onOpen}
          onKeyDown={scrollTooltipOnKey}
        >
          {image ? (
            <>
              <RegionThumb {...image} />
              {/* Keeps the node's title as the control's name and search text. */}
              <span className="sr-only">{quote}</span>
            </>
          ) : (
            quoteContent
          )}
        </Button>
      </Tooltip>
    </blockquote>
  );
}

/** A quotation's text with its images shown inline at the line's height. */
function QuoteSegments({
  segments,
  canvasId,
}: {
  segments: ReturnType<typeof splitQuoteImages>;
  canvasId: string;
}) {
  return (
    <>
      {segments.map((segment, index) =>
        'image' in segment ? (
          <img
            key={index}
            src={resolveArtifactUrl(segment.image, canvasId)}
            alt=""
            data-quoted-image
            className="border-edge-default mx-0.5 inline-block h-5 max-w-24 rounded-sm border object-cover align-text-bottom"
          />
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  );
}

/** The part of an image a comment points at, cropped from the displayed bitmap. */
function RegionThumb({
  src,
  canvasId,
  region,
}: {
  src: string;
  canvasId: string;
  region: NonNullable<ImageSource['region']>;
}) {
  const url = resolveArtifactUrl(src, canvasId);
  const [ratio, setRatio] = useState<number | null>(null);
  useEffect(() => {
    // The crop's shape needs the bitmap's natural size, which is not stored.
    let current = true;
    const bitmap = new Image();
    bitmap.onload = () => {
      if (!current || !bitmap.naturalWidth || !bitmap.naturalHeight) return;
      setRatio(
        (region.width * bitmap.naturalWidth) /
          (region.height * bitmap.naturalHeight),
      );
    };
    bitmap.src = url;
    return () => {
      current = false;
      bitmap.onload = null;
    };
  }, [url, region.width, region.height]);
  // Shifts a window of `size` through the image so it starts at `offset`.
  const position = (offset: number, size: number) =>
    size >= 1 ? 0 : (offset / (1 - size)) * 100;
  return (
    <span
      aria-hidden="true"
      data-quoted-region
      className={cn(
        'border-edge-default block rounded-sm border bg-no-repeat',
        // Holds the line's height while the bitmap loads, so nothing shifts.
        ratio === null && 'bg-hover w-16',
      )}
      style={{
        height: REGION_THUMB_HEIGHT,
        maxWidth: '100%',
        ...(ratio === null
          ? undefined
          : {
              width: Math.round(REGION_THUMB_HEIGHT * ratio),
              backgroundImage: `url("${url}")`,
              backgroundSize: `${100 / region.width}% ${100 / region.height}%`,
              backgroundPosition: `${position(region.x, region.width)}% ${position(region.y, region.height)}%`,
            }),
      }}
    />
  );
}

/**
 * The source node's current title, when that node is on the open Canvas. A
 * source in another Space, or one that was deleted, has none.
 */
function useSourceTitle(source: OpenableSource): string | undefined {
  const primaryLabel = useCanvasStore((state) => {
    if (!source.nodeId || state.canvasId !== source.canvasId) return undefined;
    const label = state.nodes.find((node) => node.id === source.nodeId)?.data
      .label;
    return typeof label === 'string' && label.trim() ? label.trim() : undefined;
  });
  const pooledLabel = useSpaceDocumentStore((state) => {
    if (!source.nodeId) return undefined;
    const label = state.documents[source.canvasId]?.nodes.find(
      (node) => node.id === source.nodeId,
    )?.data.label;
    return typeof label === 'string' && label.trim() ? label.trim() : undefined;
  });
  return primaryLabel ?? pooledLabel;
}

/** Opens a quotation's source: a device file, or a node in its own Space. */
function useOpenQuoteSource(source: OpenableSource): () => void {
  const navigate = useNavigate();
  return () => {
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
  };
}
