// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';

import { resolveArtifactUrl } from '@/api/artifact';
import { getWebPage, getWebReader } from '@/api/web';
import { Button } from '@/components/Common/Button';
import { resolveEffectiveCanvasTool } from '@/components/Panels/Canvas/canvasInputPolicy';
import { useIsNotMouse } from '@/hooks/useInputMode';
import { useToolStore } from '@/store/toolStore';
import { normalizeSafeLinkHref } from '@/utils/safeLink';

import { PAGE_RETRY_DELAYS_MS } from './livePages';
import {
  attachPageFrame,
  carriesPageProbe,
  reportPageScroll,
  scrollPageBy,
  withPageProbe,
} from './pageProbe';
import { useParentPointerPressed } from './parentPointer';
import { ReaderFrame } from './ReaderFrame';
import { useInteractiveViewBridge } from './useInteractiveViewBridge';

interface WebReadingViewProps {
  nodeId: string;
  canvasId: string;
  src: string;
  interactive: boolean;
  isInteractiveView: boolean;
  /** Whether the Server has extracted this page's text yet. */
  hasContent: boolean;
  /** Shown for another site's page that has no reader view. */
  fallback: ReactNode;
  /** The page has loaded, or failed and shows why. */
  onReady?: () => void;
  /** Another load has begun: what `onReady` reported no longer holds. */
  onLoading?: () => void;
  /** Changes when the page may have become readable, e.g. once processed. */
  retryKey?: string;
}

/**
 * A web node at reading size on the Canvas.
 *
 * Another site's page is shown as its reader view — the text the Server
 * extracted — and never loaded here: the Canvas holds many nodes at once, and
 * none of them should run a third party's page inside the application. The
 * live page is one click away in the Preview panel.
 *
 * A page stored in the Space (an Agent's, or an upload) is shown live, and
 * reuses the expanded preview's capability bridge.
 *
 * Either is laid out at the node's authored size and scales with the Canvas
 * like any other node, so its layout never changes while zooming.
 */
export function WebReadingView({
  nodeId,
  canvasId,
  src,
  interactive,
  isInteractiveView,
  hasContent,
  fallback,
  onReady,
  onLoading,
  retryKey = '',
}: WebReadingViewProps) {
  const { t } = useTranslation();
  // The page takes the pointer only when it is the selected node, and never
  // while a gesture that began outside it is under way: a resize or a drag
  // would stall as soon as the pointer crossed the frame.
  // Nor while the Annotate tool is on: a rectangle is dragged over the page,
  // not inside it, so the page stays behind its shield.
  // Touch and pen have no Annotate tool: with them the saved mouse choice
  // does not apply, and the selected page takes the pointer as usual.
  const isNotMouse = useIsNotMouse();
  const annotating = useToolStore(
    (state) => resolveEffectiveCanvasTool(state, isNotMouse) === 'annotate',
  );
  const takesPointer =
    useParentPointerPressed() || annotating ? false : interactive;
  const remoteHref = normalizeSafeLinkHref(src);
  const [page, setPage] = useState<{
    src: string;
    snapshot: boolean;
    kind: 'url' | 'html';
    /** The page carries the page probe and can say what a rectangle covers. */
    probed: boolean;
  } | null>(null);
  const [failure, setFailure] = useState<'page' | 'interactive' | null>(null);
  const failed = failure !== null;
  const [retryAttempt, setRetryAttempt] = useState(0);
  // Lookups that failed since the last retry, each followed by a wait.
  const [lookupTries, setLookupTries] = useState(0);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const onBootstrapError = useCallback(() => setFailure('interactive'), []);
  const bridge = useInteractiveViewBridge({
    enabled:
      isInteractiveView &&
      !remoteHref &&
      page?.kind === 'html' &&
      !page.snapshot &&
      !failed,
    canvasId,
    nodeId,
    iframeRef,
    onBootstrapError,
  });

  // `undefined` while it is fetched; `null` when the page has none.
  const [reader, setReader] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (!remoteHref || !canvasId) return;
    if (!hasContent) {
      setReader(null);
      return;
    }
    let cancelled = false;
    setReader(undefined);
    void getWebReader({ canvasId, nodeId }).then(
      (result) => {
        if (!cancelled) setReader(result.html || null);
      },
      () => {
        if (!cancelled) setReader(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [canvasId, nodeId, remoteHref, hasContent]);

  useEffect(() => {
    // A remote page is never resolved to the server's MHTML snapshot.
    if (remoteHref || !canvasId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void getWebPage({ canvasId, nodeId }).then(
      (result) => {
        if (cancelled) return;
        const src =
          result.kind === 'url'
            ? (normalizeSafeLinkHref(result.src) ?? '')
            : resolveArtifactUrl(result.src, canvasId);
        // The Server adds the probe to the pages it serves; a page that is
        // its own address never reaches it, so the probe is added here.
        const inline =
          result.kind === 'html' && src.startsWith('data:')
            ? withPageProbe(src)
            : null;
        setPage({
          kind: result.kind,
          src: inline ?? src,
          snapshot: result.kind === 'html' && result.snapshot === true,
          probed: inline !== null || carriesPageProbe(src),
        });
      },
      () => {
        if (cancelled) return;
        // A node just created may not be stored yet: ask again a few times
        // before saying the page could not be loaded.
        const wait = PAGE_RETRY_DELAYS_MS[lookupTries];
        if (wait === undefined) setFailure('page');
        else timer = setTimeout(() => setLookupTries(lookupTries + 1), wait);
      },
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [canvasId, nodeId, remoteHref, retryAttempt, lookupTries]);

  // When the page finishes processing, look at once rather than wait, and
  // clear a failure that processing may have caused.
  const seenRetryKey = useRef(retryKey);
  const unresolved = !remoteHref && (page === null || failure === 'page');
  useEffect(() => {
    if (seenRetryKey.current === retryKey) return;
    seenRetryKey.current = retryKey;
    // A page already showing is left alone: loading it again would throw
    // away where the reader had scrolled to and whatever the page had done.
    if (!unresolved) return;
    setFailure(null);
    setLookupTries(0);
    setRetryAttempt((attempt) => attempt + 1);
    onLoading?.();
  }, [retryKey, unresolved, onLoading]);

  useEffect(() => {
    if (failed) onReady?.();
  }, [failed, onReady]);

  const pageSrc = page?.src;
  const snapshot = page?.snapshot;
  // A page that carries the probe can be asked what a rectangle covers.
  const probed = !failed && page?.probed === true;
  // Another site's page is read as its reader view, which the application
  // scrolls itself and which carries the probe too.
  const reading = !!remoteHref && !!reader;
  const readerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const frame = iframeRef.current;
    return probed && frame ? attachPageFrame(nodeId, frame) : undefined;
  }, [probed, nodeId, pageSrc, retryAttempt]);

  if (remoteHref && !reader) return <>{fallback}</>;

  return (
    <div
      className="bg-surface flex h-full min-h-0 w-full flex-col"
      data-web-reading
    >
      <div className="relative min-h-0 flex-1">
        {remoteHref && reader ? (
          <div
            className={`bg-surface h-full overflow-x-hidden overflow-y-auto ${takesPointer ? 'nodrag nopan nowheel' : 'pointer-events-none'}`}
            inert={!interactive}
            data-web-reader
            ref={readerRef}
            onScroll={(event) =>
              reportPageScroll(nodeId, {
                x: event.currentTarget.scrollLeft,
                y: event.currentTarget.scrollTop,
              })
            }
          >
            <ReaderFrame
              html={reader}
              title={t('node.readerView')}
              probe={nodeId}
            />
          </div>
        ) : failed ? (
          <div className="text-fg-subtle flex h-full flex-col items-center justify-center gap-2 text-sm">
            <span role="status">
              {t(
                failure === 'interactive'
                  ? 'node.failedInitializeInteractiveView'
                  : 'node.failedLoadPage',
              )}
            </span>
            <Button
              variant="ghost"
              tone="neutral"
              size="sm"
              className="nodrag nopan"
              onClick={(event) => {
                event.stopPropagation();
                setFailure(null);
                setLookupTries(0);
                setRetryAttempt((attempt) => attempt + 1);
                onLoading?.();
              }}
            >
              {t('messages.retry')}
            </Button>
          </div>
        ) : pageSrc ? (
          <iframe
            key={`${pageSrc}:${retryAttempt}`}
            ref={iframeRef}
            src={pageSrc}
            title={t('node.livePage')}
            // Never grant same-origin, including after redirects.
            sandbox={snapshot ? '' : 'allow-scripts allow-forms'}
            referrerPolicy="no-referrer"
            inert={!interactive}
            onLoad={() => {
              bridge.onLoad();
              onReady?.();
            }}
            onErrorCapture={() => setFailure('page')}
            className={`bg-surface block h-full w-full border-0 ${takesPointer ? 'nodrag nopan nowheel' : 'pointer-events-none'}`}
            style={snapshot ? { colorScheme: 'light' } : undefined}
          />
        ) : (
          <div className="text-fg-subtle flex h-full items-center justify-center text-sm">
            {t(page ? 'node.noSource' : 'status.loading')}
          </div>
        )}
        {(!interactive || annotating) && !failed ? (
          <div
            // Under Annotate the selected page still scrolls, as a selected
            // Note does: the wheel is passed on to it.
            className={
              interactive && (probed || reading)
                ? 'nowheel nopan absolute inset-0'
                : 'absolute inset-0'
            }
            aria-hidden="true"
            data-web-interaction-shield
            onWheel={
              interactive && (probed || reading)
                ? (event) => {
                    // A wheel may report lines or pages rather than pixels.
                    const unit =
                      event.deltaMode === 1
                        ? 16
                        : event.deltaMode === 2
                          ? event.currentTarget.clientHeight
                          : 1;
                    if (reading)
                      readerRef.current?.scrollBy(
                        event.deltaX * unit,
                        event.deltaY * unit,
                      );
                    else
                      scrollPageBy(
                        nodeId,
                        event.deltaX * unit,
                        event.deltaY * unit,
                      );
                  }
                : undefined
            }
          />
        ) : null}
      </div>
    </div>
  );
}
