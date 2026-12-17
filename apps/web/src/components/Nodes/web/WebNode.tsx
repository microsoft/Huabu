// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ArrowUpRight, Download, Maximize2 } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { getWebPreview } from '@/api/web';
import {
  DropdownMenuItem,
  DropdownMenuLink,
} from '@/components/Common/DropdownMenu';
import { Loading } from '@/components/Common/Loading';
import { WebAnnotationMarks } from '@/components/Panels/Canvas/annotate/AnnotationMarks';
import { openServerFileInDesktop } from '@/hooks/useElectron';
import { useNodePresentation } from '@/hooks/useNodePresentation';
import {
  canDownloadWebSource,
  triggerWebDownload,
} from '@/utils/io/nodeDownload';

import { isLocalWebSource } from './livePages';
import { usePageThumbnail } from './usePageThumbnail';
import { WebReadingView } from './WebReadingView';
import useCanvasStore from '../../../store/canvasStore.ts';
import { openPreviewNode } from '../../../store/previewWorkspace/actions.ts';
import { FloatingToolbar } from '../../Common/FloatingToolbar.tsx';
import { nodeLayoutBorderInset } from '../design/nodeBoundary';
import { getMissingFileKind, MissingFileBanner } from '../MissingFileBanner';
import { NodeWrapper } from '../NodeWrapper.tsx';
import {
  ViewportPreviewCard,
  usePreviewCardSize,
} from '../previewCard/PreviewCard';
import { useDeferredHydration } from '../shared/nodeHydrationScheduler.ts';

import type { CanvasWebNodeData } from '../types.ts';
import type { Node, NodeProps } from '@xyflow/react';

export type WebNodeType = Node<CanvasWebNodeData, 'web'>;

const REMOTE_URL_RE = /^https?:\/\//i;

function shortenForToolbar(src: string): string {
  if (!src) return 'Website';
  if (!REMOTE_URL_RE.test(src)) return src; // artifact key like `art_xxx.html`
  try {
    return new URL(src).hostname;
  } catch {
    return src;
  }
}

export const WebNode = memo(
  ({ id, data, selected, width, height }: NodeProps<WebNodeType>) => {
    const { t } = useTranslation();
    const cardSize = usePreviewCardSize(id, 'web', width, height);
    const presentation = useNodePresentation(id, 'web', 'none');
    const isMinimalLOD = presentation.mode === 'minimal';
    const canvasId = useCanvasStore((s) => s.canvasId);
    const ingestion = useCanvasStore((state) => state.ingestionByNodeId[id]);

    const [preview, setPreview] = useState<Awaited<
      ReturnType<typeof getWebPreview>
    > | null>(null);
    const [previewLoading, setPreviewLoading] = useState(false);
    const [previewError, setPreviewError] = useState<string | null>(null);
    const [retryAttempt, setRetryAttempt] = useState(0);
    // The request that last failed. Leaving and re-entering minimal LOD or
    // reselecting the node re-runs the effect below; asking the Server again
    // for the same request would only repeat the failure.
    const failedRequestRef = useRef<string | null>(null);

    const handleRetry = useCallback(() => {
      setPreviewError(null);
      setPreviewLoading(true);
      setRetryAttempt((attempt) => attempt + 1);
    }, []);

    // Defer the per-node preview fetch through the shared per-frame
    // hydration scheduler. Without this, every WebNode on a freshly-
    // opened canvas would fire its `/api/web/preview` request in the
    // same tick and trigger a setState storm as each result lands
    // ~simultaneously. Minimal LOD skips the queue entirely; once the node
    // returns to full LOD, the hook grants one node per frame so requests +
    // paints stream in. See `../shared/nodeHydrationScheduler`.
    const webHydrated = useDeferredHydration(isMinimalLOD && !selected);

    const src = typeof data?.src === 'string' ? data.src : '';
    const missingFileKind = getMissingFileKind(data);
    const isRemoteUrl = REMOTE_URL_RE.test(src);
    // A page stored in the Space is shown live or as a still image of
    // itself; the summary card stands in only for remote sites.
    const isLocalPage = isLocalWebSource(src);

    const isInteractiveView =
      data.interactiveView !== null && typeof data.interactiveView === 'object';
    const showReading =
      !!src && presentation.mode === 'reading' && presentation.isVisible;

    // URL surfaced as the "open externally" link in the floating toolbar.
    // Only remote http(s) URLs have a meaningful destination — uploaded
    // HTML artifacts live under our same-origin `/api/canvas/...` path
    // and `data:` URLs are self-contained, so there's no point opening
    // either in the system browser.
    const externalHref = useMemo(
      () => (isRemoteUrl ? src : ''),
      [isRemoteUrl, src],
    );

    useEffect(() => {
      if (ingestion?.status === 'pending') {
        // A run in progress may repair the content, so its result is asked for.
        failedRequestRef.current = null;
        setPreview(null);
        setPreviewError(null);
        setPreviewLoading(false);
        return;
      }

      if (!src || !canvasId) {
        setPreview(null);
        setPreviewError(null);
        setPreviewLoading(false);
        return;
      }

      // Stagger the preview fetch through the shared hydration
      // scheduler so a canvas full of web nodes doesn't fire N
      // /api/web/preview requests + N React setState bursts in the
      // same frame on first mount. The hook returns `true` once this
      // node is granted a slot; subsequent re-runs (ingestion status
      // changes, src updates) re-enter this effect with `webHydrated`
      // already true, so the staggering cost is paid exactly once per
      // node lifetime. Minimal LOD also suppresses the request; entering it
      // while a request is in flight runs this effect's cleanup and ignores
      // the eventual result.
      if (isMinimalLOD && !selected) return;
      if (!webHydrated) return;

      const requestKey = `${canvasId}:${id}:${src}:${ingestion?.status}:${retryAttempt}`;
      if (failedRequestRef.current === requestKey) return;

      let cancelled = false;
      setPreviewLoading(true);
      setPreviewError(null);

      void (async () => {
        try {
          const result = await getWebPreview({ canvasId, nodeId: id });
          if (cancelled) return;
          setPreview(result);
        } catch (error) {
          if (cancelled) return;
          failedRequestRef.current = requestKey;
          // 404 here is normal — happens when the node markdown hasn't
          // been written yet (first render before preprocessing has
          // persisted anything). The next effect run (when ingestion
          // transitions out of pending) will retry.
          setPreview(null);
          setPreviewError(
            error instanceof Error ? error.message : String(error),
          );
        } finally {
          if (!cancelled) setPreviewLoading(false);
        }
      })();

      return () => {
        cancelled = true;
      };
    }, [
      src,
      canvasId,
      ingestion?.status,
      id,
      isMinimalLOD,
      selected,
      webHydrated,
      retryAttempt,
    ]);

    const summary =
      preview?.summary ??
      (typeof data.summary === 'string' ? data.summary : undefined);
    const title = preview?.label || data?.label || src;
    const favicon = preview?.favicon;
    const fallbackImage = preview?.image;
    const siteName = preview?.siteName;
    // A stored page has no layout border: the node's size is its viewport.
    const borderInset = nodeLayoutBorderInset('web', data);
    const thumbnail = usePageThumbnail({
      enabled: isLocalPage && !missingFileKind && presentation.isVisible,
      canvasId,
      nodeId: id,
      src,
      width: Math.max(0, Math.round(cardSize.width - borderInset * 2)),
      height: Math.max(0, Math.round(cardSize.height - borderInset * 2)),
      // A page still being processed has nothing to read yet.
      retryKey: ingestion?.status,
    });
    // The still image stays over a page that is loading, so going live never
    // shows an empty frame in between. Readiness belongs to one reader: a
    // page that replaces it, or reading entered again, starts covered.
    const readerKey = `${canvasId}:${id}:${src}:${isInteractiveView}`;
    const [readyReader, setReadyReader] = useState<string | null>(null);
    const readyFrames = useRef<number[]>([]);
    useEffect(() => {
      const frames = readyFrames.current;
      return () => {
        for (const frame of frames.splice(0)) cancelAnimationFrame(frame);
        setReadyReader(null);
      };
    }, [showReading, readerKey]);
    const handlePageReady = useCallback(() => {
      const frames = readyFrames.current;
      // Two frames: one for the page to paint, one for it to reach the screen.
      frames.push(
        requestAnimationFrame(() =>
          frames.push(requestAnimationFrame(() => setReadyReader(readerKey))),
        ),
      );
    }, [readerKey]);
    // The reader starts over (a retry): cover it again until it reports.
    const handlePageLoading = useCallback(() => {
      for (const frame of readyFrames.current.splice(0))
        cancelAnimationFrame(frame);
      setReadyReader(null);
    }, []);
    const pageReady = showReading && readyReader === readerKey;
    const still = thumbnail.url ? (
      <img
        key="still"
        src={thumbnail.url}
        alt={typeof title === 'string' ? title : ''}
        draggable={false}
        // Takes the pointer itself: while it covers a page that is loading,
        // a click must not reach a control of that page nobody can see.
        className="bg-surface absolute inset-0 block h-full w-full rounded-[inherit] object-cover object-left-top"
        data-web-thumbnail
      />
    ) : null;
    const canDownload = canDownloadWebSource({
      src,
      mhtmlArtifact: preview?.mhtmlArtifact,
      missing: Boolean(missingFileKind),
    });
    const downloadLabel =
      typeof data?.label === 'string' && data.label.trim().length > 0
        ? data.label
        : preview?.label;
    const handleDownload = useCallback(() => {
      triggerWebDownload({
        src,
        mhtmlArtifact: preview?.mhtmlArtifact,
        canvasId,
        label: downloadLabel,
        missing: Boolean(missingFileKind),
      });
    }, [src, preview?.mhtmlArtifact, canvasId, downloadLabel, missingFileKind]);

    const WebActions = (
      <>
        <FloatingToolbar.ActionButton
          title={t('node.openLargeView')}
          onClick={(e) => {
            e.stopPropagation();
            openPreviewNode(id);
          }}
        >
          <Maximize2 />
        </FloatingToolbar.ActionButton>
      </>
    );

    const WebOverflow =
      !missingFileKind && (canDownload || externalHref) ? (
        <>
          {canDownload && (
            <DropdownMenuItem icon={<Download />} onClick={handleDownload}>
              {t('node.download')}
            </DropdownMenuItem>
          )}
          {externalHref && (
            <DropdownMenuLink
              to={externalHref}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => {
                if (openServerFileInDesktop(externalHref))
                  event.preventDefault();
              }}
              icon={<ArrowUpRight />}
            >
              {t('toolbar.openOriginalUrl')}
            </DropdownMenuLink>
          )}
        </>
      ) : undefined;

    const overview = (
      <div className="bg-surface relative flex h-full w-full flex-col rounded-[inherit]">
        {!src ? (
          <div className="text-fg-subtle flex h-full w-full items-center justify-center text-base">
            {t('node.invalidUrl')}
          </div>
        ) : (
          <ViewportPreviewCard
            {...cardSize}
            accent={data.style?.accent}
            minimal={
              presentation.standIn === 'minimal' || isMinimalLOD || isLocalPage
            }
            image={fallbackImage}
            imageAlt={title}
            nodeType="web"
            favicon={favicon}
            source={isRemoteUrl ? shortenForToolbar(src) : siteName || 'HTML'}
            title={title}
            summary={isLocalPage ? undefined : summary}
            loading={
              !isMinimalLOD &&
              (ingestion?.status === 'pending' ||
                previewLoading ||
                (!webHydrated && !preview && !previewError))
            }
            error={previewError}
            onRetry={handleRetry}
          />
        )}
      </div>
    );

    return (
      <NodeWrapper
        id={id}
        data={data}
        type={'web'}
        selected={selected}
        actions={missingFileKind ? undefined : WebActions}
        overflow={WebOverflow}
        resizable
        keepAspectRatio={false}
      >
        <div className="relative h-full w-full rounded-[inherit]">
          {missingFileKind ? (
            <MissingFileBanner nodeId={id} name={data?.label} />
          ) : showReading || still ? (
            // One list, so the still image is the same element whether it
            // stands alone or covers the page loading beneath it.
            [
              showReading ? (
                <WebReadingView
                  key={readerKey}
                  nodeId={id}
                  canvasId={canvasId}
                  src={src}
                  interactive={presentation.isSoleSelected}
                  isInteractiveView={isInteractiveView}
                  hasContent={
                    typeof data.content === 'string' && data.content.length > 0
                  }
                  fallback={overview}
                  onReady={handlePageReady}
                  onLoading={handlePageLoading}
                  retryKey={ingestion?.status}
                />
              ) : null,
              showReading && pageReady ? null : still,
            ]
          ) : isLocalPage && !thumbnail.unavailable ? (
            // Its still image is being drawn. That takes tens of
            // milliseconds, so the skeleton waits before it shows: the usual
            // case goes straight from the surface to the image.
            <div
              className="bg-surface relative h-full w-full overflow-hidden rounded-[inherit]"
              role="status"
              aria-label={t('status.loading')}
              data-web-thumbnail-pending
            >
              <Loading layout="overlay" variant="skeleton" defer />
            </div>
          ) : (
            overview
          )}
          {/* A stored page's marks also sit on its still image, which is the
              same page from its top. Another site's are places in its reader
              view, and mean nothing over the summary card that stands in for
              it when the node is too small to read. */}
          {!missingFileKind && (isLocalPage || showReading) ? (
            <WebAnnotationMarks canvasId={canvasId} nodeId={id} />
          ) : null}
        </div>
      </NodeWrapper>
    );
  },
);
