// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import clsx from 'clsx';
import { Globe } from 'lucide-react';
import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Document } from 'react-pdf';

import {
  DevicePdfLoadError,
  loadDevicePdfBytes,
  MAX_DEVICE_PDF_BYTES,
  type DevicePdfErrorKind,
} from '@/api/device-files';
import {
  getCachedDevicePdfFile,
  getDeviceFileCacheEpoch,
  invalidateCachedDeviceFile,
  setCachedDevicePdfFile,
} from '@/api/deviceFileCache';
import { Button } from '@/components/Common/Button';
import { Loading } from '@/components/Common/Loading';
import {
  isBrowserPdfViewerSupported,
  useBrowserPdfBlobUrl,
  usePdfBlobUrl,
  type PdfViewerMode,
} from '@/components/Nodes/pdf/browserPdfViewer';
import {
  DEFAULT_PDF_PAGE_ASPECT_RATIO,
  updateRetainedPdfPages,
  updateVisiblePdfPages,
} from '@/components/Nodes/pdf/pdfPageRendering';
import { PDFPageWithOverlay } from '@/components/Nodes/pdf/PDFPageWithOverlay';
import { PDF_DOCUMENT_OPTIONS } from '@/components/Nodes/pdf/pdfWorker';
import { PDFZoomControls } from '@/components/Nodes/pdf/PDFZoomControls';
import { usePdfDocumentLifecycle } from '@/components/Nodes/pdf/usePdfDocumentLifecycle';
import {
  RegisterPdfPreviewSearch,
  usePdfPreviewSearch,
} from '@/components/Nodes/pdf/usePdfPreviewSearch';
import { usePdfZoom } from '@/components/Nodes/pdf/usePdfZoom';
import { usePreviewScrollMemory } from '@/hooks/usePreviewScrollMemory';
import useCanvasStore, { selectCanWriteCanvas } from '@/store/canvasStore';
import { usePreviewSearchStore } from '@/store/previewSearchStore';
import {
  closePreviewFile,
  openFileReference,
} from '@/store/previewWorkspace/actions';
import {
  readPdfPreviewView,
  readPdfViewerMode,
  rememberPdfViewerMode,
} from '@/store/previewWorkspace/scrollMemory';
import { deviceFileName } from '@/utils/deviceFile';
import {
  downloadDeviceFile,
  formatDeviceDownloadError,
  resolveDeviceDownloadFilename,
} from '@/utils/io/deviceFileDownload';
import { triggerBlobDownload } from '@/utils/io/nodeDownload';

import type { FileReference } from '@huabu/shared';

type PdfViewerErrorKind = DevicePdfErrorKind | 'encrypted';

function formatByteSize(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

export interface DevicePdfPreviewProps {
  id?: string;
  searchNodeId?: string;
  reference: FileReference;
  scrollViewKey?: string;
}

export function DevicePdfPreview({
  id,
  searchNodeId = id,
  reference,
  scrollViewKey,
}: DevicePdfPreviewProps) {
  const { t } = useTranslation();
  const { agentletId, path } = reference;
  const fileIdentity = `${agentletId}\0${path}`;
  const canvasId = useCanvasStore((state) => state.canvasId);
  const canWrite = useCanvasStore(selectCanWriteCanvas);

  const [refreshState, setRefreshState] = useState<{
    identity: string;
    count: number;
  }>({ identity: fileIdentity, count: 0 });
  const refresh =
    refreshState.identity === fileIdentity ? refreshState.count : 0;
  const [pending, setPending] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [progress, setProgress] = useState<{
    loadedBytes: number;
    totalBytes: number;
  } | null>(null);
  const [loadedPdf, setLoadedPdf] = useState<{
    identity: string;
    refresh: number;
    blob: Blob;
    contentVersion: string;
    size: number;
    path: string;
  } | null>(() => {
    const cached = getCachedDevicePdfFile(agentletId, path);
    return cached
      ? {
          identity: fileIdentity,
          refresh: 0,
          blob: cached.blob,
          contentVersion: cached.contentVersion,
          size: cached.size,
          path: cached.path,
        }
      : null;
  });
  const loadedPdfRef = useRef(loadedPdf);
  loadedPdfRef.current = loadedPdf;
  const [errorState, setErrorState] = useState<{
    identity: string;
    kind: PdfViewerErrorKind;
    detail?: string;
  } | null>(null);

  const generation = useRef(0);
  const downloadController = useRef<AbortController | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    downloadController.current?.abort();
    downloadController.current = null;
    setDownloading(false);
    setDownloadError(null);
    return () => {
      downloadController.current?.abort();
      downloadController.current = null;
    };
  }, [fileIdentity]);

  const activePdf = loadedPdf?.identity === fileIdentity ? loadedPdf : null;
  const activeError = errorState?.identity === fileIdentity ? errorState : null;

  const sourceKey = activePdf
    ? `${fileIdentity}\0${activePdf.contentVersion}`
    : fileIdentity;

  const canUseBrowserViewer = isBrowserPdfViewerSupported();
  const [viewerMode, setViewerMode] = useState<PdfViewerMode>(
    () => readPdfViewerMode(scrollViewKey) ?? 'built-in',
  );
  const prevScrollViewKeyRef = useRef(scrollViewKey);
  if (prevScrollViewKeyRef.current !== scrollViewKey) {
    prevScrollViewKeyRef.current = scrollViewKey;
    setViewerMode(readPdfViewerMode(scrollViewKey) ?? 'built-in');
  }
  const effectiveViewerMode: PdfViewerMode = canUseBrowserViewer
    ? viewerMode
    : 'built-in';
  const isBrowserMode = effectiveViewerMode === 'browser';
  const requestBuiltInViewer = useCallback(() => {
    rememberPdfViewerMode(scrollViewKey, 'built-in');
    setViewerMode('built-in');
  }, [scrollViewKey]);

  const {
    document: pdfDocument,
    numPages,
    isLoaded: docLoaded,
    handleLoadSuccess: onDocumentLoadSuccess,
  } = usePdfDocumentLifecycle(sourceKey, !isBrowserMode);

  const [visiblePageIndexes, setVisiblePageIndexes] = useState<
    ReadonlySet<number>
  >(() => new Set([0]));
  const [retainedPageIndexes, setRetainedPageIndexes] = useState<
    ReadonlySet<number>
  >(() => new Set([0]));
  const [pageAspectRatios, setPageAspectRatios] = useState<
    ReadonlyMap<number, number>
  >(() => {
    const saved = readPdfPreviewView(scrollViewKey);
    return saved?.source === sourceKey
      ? new Map([[0, saved.aspectRatio]])
      : new Map();
  });
  const [naturalPageWidth, setNaturalPageWidth] = useState(() => {
    const saved = readPdfPreviewView(scrollViewKey);
    return saved?.source === sourceKey ? saved.naturalWidth : 612;
  });

  useEffect(() => {
    setVisiblePageIndexes(new Set([0]));
    setRetainedPageIndexes(new Set([0]));
    const saved = readPdfPreviewView(scrollViewKey);
    setPageAspectRatios(
      saved?.source === sourceKey
        ? new Map([[0, saved.aspectRatio]])
        : new Map(),
    );
    setNaturalPageWidth(saved?.source === sourceKey ? saved.naturalWidth : 612);
  }, [sourceKey, scrollViewKey]);

  usePreviewScrollMemory(
    scrollContainerRef,
    isBrowserMode ? undefined : scrollViewKey,
  );

  const zoom = usePdfZoom({
    containerRef: scrollContainerRef,
    source: sourceKey,
    viewKey: scrollViewKey,
    embedded: false,
    enabled: !isBrowserMode,
    naturalWidth: naturalPageWidth,
    aspectRatio: pageAspectRatios.get(0) ?? DEFAULT_PDF_PAGE_ASPECT_RATIO,
  });
  const { pageWidth, renderedWidth, scaleFactor } = zoom;

  useEffect(() => {
    const root = scrollContainerRef.current;
    if (
      isBrowserMode ||
      !root ||
      !numPages ||
      typeof IntersectionObserver === 'undefined'
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        const changes = entries.flatMap((entry) => {
          const pageIndex = Number(
            (entry.target as HTMLElement).dataset.pdfPageShell,
          );
          return Number.isInteger(pageIndex)
            ? [{ pageIndex, isVisible: entry.isIntersecting }]
            : [];
        });
        startTransition(() => {
          setVisiblePageIndexes((current) =>
            updateVisiblePdfPages(current, changes),
          );
          setRetainedPageIndexes((current) =>
            updateRetainedPdfPages(current, changes),
          );
        });
      },
      { root, rootMargin: '100% 0px' },
    );
    root
      .querySelectorAll<HTMLElement>('[data-pdf-page-shell]')
      .forEach((page) => observer.observe(page));
    return () => observer.disconnect();
  }, [isBrowserMode, numPages]);

  useEffect(() => {
    const current = ++generation.current;
    const abort = new AbortController();
    const cleanup = () => {
      generation.current = current + 1;
      abort.abort();
    };
    const currentLoaded = loadedPdfRef.current;
    if (
      currentLoaded?.identity === fileIdentity &&
      currentLoaded.refresh === refresh
    ) {
      if (!getCachedDevicePdfFile(agentletId, path)) {
        setCachedDevicePdfFile(agentletId, path, {
          blob: currentLoaded.blob,
          size: currentLoaded.size,
          contentVersion: currentLoaded.contentVersion,
          path: currentLoaded.path,
        });
      }
      setPending(false);
      setProgress(null);
      return cleanup;
    }
    if (refresh === 0) {
      const cached = getCachedDevicePdfFile(agentletId, path);
      if (cached) {
        setErrorState(null);
        setProgress(null);
        setPending(false);
        setLoadedPdf({
          identity: fileIdentity,
          refresh: 0,
          blob: cached.blob,
          contentVersion: cached.contentVersion,
          size: cached.size,
          path: cached.path,
        });
        return cleanup;
      }
    }
    const cacheEpoch = getDeviceFileCacheEpoch();
    setLoadedPdf(null);
    setErrorState(null);
    setProgress(null);
    setPending(true);

    void loadDevicePdfBytes(agentletId, path, {
      signal: abort.signal,
      maxBytes: MAX_DEVICE_PDF_BYTES,
      onProgress: (loadedBytes, totalBytes) => {
        if (current !== generation.current) return;
        setProgress({ loadedBytes, totalBytes });
      },
    })
      .then((value) => {
        if (current !== generation.current || abort.signal.aborted) return;
        const blob = new Blob([value.bytes], { type: 'application/pdf' });
        setCachedDevicePdfFile(
          agentletId,
          path,
          {
            blob,
            size: value.size,
            contentVersion: value.contentVersion,
            path: value.path,
          },
          cacheEpoch,
        );
        setLoadedPdf({
          identity: fileIdentity,
          refresh,
          blob,
          contentVersion: value.contentVersion,
          size: value.size,
          path: value.path,
        });
      })
      .catch((failure: unknown) => {
        if (current !== generation.current || abort.signal.aborted) return;
        if (failure instanceof DevicePdfLoadError) {
          setErrorState({
            identity: fileIdentity,
            kind: failure.kind,
            detail: failure.message,
          });
          return;
        }
        setErrorState({
          identity: fileIdentity,
          kind: 'failed',
          detail: failure instanceof Error ? failure.message : undefined,
        });
      })
      .finally(() => {
        if (current === generation.current) {
          setPending(false);
          setProgress(null);
        }
      });

    return cleanup;
  }, [agentletId, fileIdentity, path, refresh]);

  const handleAspectRatioResolved = useCallback(
    (pageIndex: number, aspectRatio: number, resolvedNaturalWidth?: number) => {
      if (!Number.isFinite(aspectRatio) || aspectRatio <= 0) return;
      if (
        pageIndex === 0 &&
        resolvedNaturalWidth &&
        resolvedNaturalWidth > 0 &&
        Math.abs(resolvedNaturalWidth - naturalPageWidth) > 0.5
      ) {
        setNaturalPageWidth(resolvedNaturalWidth);
      }
      setPageAspectRatios((current) => {
        const previous = current.get(pageIndex);
        if (
          previous !== undefined &&
          Math.abs(previous - aspectRatio) < 0.001
        ) {
          return current;
        }
        const next = new Map(current);
        next.set(pageIndex, aspectRatio);
        return next;
      });
    },
    [naturalPageWidth],
  );

  const handlePassword = useCallback(() => {
    invalidateCachedDeviceFile(agentletId, path);
    setErrorState({ identity: fileIdentity, kind: 'encrypted' });
  }, [agentletId, fileIdentity, path]);

  const handleDocumentError = useCallback(
    (error?: Error) => {
      if (
        error?.name === 'AbortException' ||
        /Transport destroyed|Worker was destroyed/i.test(error?.message ?? '')
      ) {
        return;
      }
      invalidateCachedDeviceFile(agentletId, path);
      const isPasswordError =
        error?.name === 'PasswordException' ||
        /password/i.test(error?.message ?? '');
      setErrorState({
        identity: fileIdentity,
        kind: isPasswordError ? 'encrypted' : 'invalid_pdf',
        detail: error?.message,
      });
    },
    [agentletId, fileIdentity, path],
  );

  const errorMessage = useMemo(() => {
    if (!activeError) return null;
    const limitMiB = Math.round(MAX_DEVICE_PDF_BYTES / 1_048_576);
    switch (activeError.kind) {
      case 'offline':
        return t('files.offline');
      case 'proxy_incompatible':
        return t('files.pdfProxyIncompatible');
      case 'not_found':
        return t('files.pdfNotFound');
      case 'permission_denied':
        return t('files.pdfPermissionDenied');
      case 'too_large':
        return t('files.pdfTooLarge', { limitMiB });
      case 'changed':
        return t('files.changed');
      case 'encrypted':
        return t('files.pdfEncrypted');
      case 'invalid_pdf':
        return t('files.pdfInvalid');
      case 'failed':
        return activeError.detail || t('files.failed');
    }
  }, [activeError, t]);

  // Keep built-in `react-pdf` `<Document>` on an ephemeral `<Activity>`-scoped
  // `blob:` URL (avoiding detached `ArrayBuffer` reactivation crashes) while
  // keeping the browser-native `<iframe>` on a tab-retained `blob:` URL so
  // native reading position survives tab switches inside `RetainedPreviewTabScope`.
  const builtInBlobUrl = usePdfBlobUrl(
    activePdf && !errorMessage ? activePdf.blob : null,
    !isBrowserMode && Boolean(activePdf && !errorMessage),
  );
  const browserBlobUrl = useBrowserPdfBlobUrl(
    activePdf && !errorMessage ? activePdf.blob : null,
    isBrowserMode && Boolean(activePdf && !errorMessage),
  );

  const { forcedPageIndex, searchAdapter } = usePdfPreviewSearch({
    searchId: searchNodeId,
    viewerMode,
    onRequestBuiltInViewer: requestBuiltInViewer,
    sourceKey,
    hasSource: !errorMessage && Boolean(activePdf || pending),
    document: pdfDocument,
    docLoaded: Boolean(activePdf) && docLoaded,
    failed: Boolean(errorMessage),
    scrollContainerRef,
    onPageAspectRatio: handleAspectRatioResolved,
  });

  useEffect(() => {
    if (
      errorMessage &&
      searchNodeId &&
      usePreviewSearchStore.getState().nodeId === searchNodeId
    ) {
      usePreviewSearchStore.getState().close();
    }
  }, [errorMessage, searchNodeId]);

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-search-renderer
      data-pdf-viewer-mode={effectiveViewerMode}
      data-search-unavailable={errorMessage ? '' : undefined}
    >
      <RegisterPdfPreviewSearch adapter={searchAdapter} />
      <div
        data-search-exclude
        className="border-edge-default flex shrink-0 flex-wrap items-center gap-2 border-b p-2 text-xs"
      >
        <span className="text-fg-muted min-w-0 flex-1 break-all">
          {reference.deviceName ?? agentletId} · {path}
        </span>
        {!isBrowserMode && docLoaded && numPages ? (
          <span className="text-fg-subtle shrink-0 tabular-nums">
            {t('files.pdfPageCount', { count: numPages })}
          </span>
        ) : null}
        {!isBrowserMode ? (
          <PDFZoomControls
            zoom={zoom}
            disabled={!docLoaded || Boolean(errorMessage)}
          />
        ) : null}
        {canUseBrowserViewer ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('node.browserPdfViewer')}
            aria-pressed={isBrowserMode}
            disabled={!activePdf || Boolean(errorMessage)}
            title={
              isBrowserMode
                ? t('node.switchToBuiltInPdfViewer')
                : t('node.switchToBrowserPdfViewer')
            }
            className={clsx(
              isBrowserMode &&
                'text-info-fg bg-info-bg enabled:hover:bg-info-bg-hover',
            )}
            onClick={() =>
              setViewerMode((prev) => {
                const next: PdfViewerMode =
                  prev === 'browser' ? 'built-in' : 'browser';
                rememberPdfViewerMode(scrollViewKey, next);
                if (
                  next === 'browser' &&
                  searchNodeId &&
                  usePreviewSearchStore.getState().nodeId === searchNodeId
                ) {
                  usePreviewSearchStore.getState().close();
                }
                return next;
              })
            }
          >
            <Globe className="size-3.5" aria-hidden="true" />
            {t('node.browserPdfViewerShort')}
          </Button>
        ) : null}
        {id || !canWrite || !canvasId ? null : (
          // Opened straight from the file browser: nothing is in the Space yet.
          // Adding a reference hands this Preview over to the new fileReference node.
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              try {
                openFileReference(
                  canvasId,
                  reference,
                  deviceFileName(reference.path),
                );
                closePreviewFile(reference);
              } catch (failure) {
                setErrorState({
                  identity: fileIdentity,
                  kind: 'failed',
                  detail:
                    failure instanceof Error
                      ? failure.message
                      : t('files.creationFailed'),
                });
              }
            }}
          >
            {t('files.addToSpace')}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={downloading}
          onClick={() => {
            if (downloading) return;
            setDownloadError(null);
            if (activePdf) {
              triggerBlobDownload(
                activePdf.blob,
                resolveDeviceDownloadFilename(path),
              );
              return;
            }
            downloadController.current?.abort();
            const abort = new AbortController();
            downloadController.current = abort;
            setDownloading(true);
            void downloadDeviceFile(agentletId, path, {
              signal: abort.signal,
              mimeType: 'application/pdf',
            })
              .catch((failure: unknown) => {
                if (!abort.signal.aborted) {
                  setDownloadError(formatDeviceDownloadError(failure, t));
                }
              })
              .finally(() => {
                if (downloadController.current === abort) {
                  downloadController.current = null;
                  setDownloading(false);
                }
              });
          }}
        >
          {downloading ? t('files.downloading') : t('files.download')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() => {
            invalidateCachedDeviceFile(agentletId, path);
            setDownloadError(null);
            setRefreshState((previous) => ({
              identity: fileIdentity,
              count:
                (previous.identity === fileIdentity ? previous.count : 0) + 1,
            }));
          }}
        >
          {t('files.refresh')}
        </Button>
      </div>
      {errorMessage ? (
        <div role="alert" className="text-danger p-3 text-xs">
          {errorMessage}
        </div>
      ) : downloadError ? (
        <div role="alert" className="text-danger p-3 text-xs">
          {downloadError}
        </div>
      ) : null}
      {pending ? (
        <div role="status" className="text-fg-muted p-2 text-xs">
          {progress && progress.totalBytes > 0
            ? t('files.pdfLoadingProgress', {
                loaded: formatByteSize(progress.loadedBytes),
                total: formatByteSize(progress.totalBytes),
              })
            : t('files.loading')}
        </div>
      ) : null}
      {isBrowserMode ? (
        <div
          aria-label={t('files.readOnlyPdf')}
          className="bg-surface relative flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {activePdf && !errorMessage ? (
            browserBlobUrl ? (
              <iframe
                src={browserBlobUrl}
                title={deviceFileName(path) || t('files.readOnlyPdf')}
                className="bg-surface block min-h-0 w-full flex-1 border-0"
              />
            ) : (
              <Loading layout="overlay" variant="skeleton" />
            )
          ) : null}
        </div>
      ) : (
        <div
          ref={scrollContainerRef}
          data-pdf-scroll-viewport
          data-preview-search-content
          aria-label={t('files.readOnlyPdf')}
          className="bg-surface relative min-h-0 flex-1 overflow-x-auto overflow-y-auto p-2"
        >
          {activePdf && !errorMessage ? (
            <>
              {!docLoaded ? (
                <Loading layout="overlay" variant="skeleton" />
              ) : null}
              {builtInBlobUrl ? (
                <div
                  className="mx-auto shrink-0"
                  style={{
                    width: pageWidth > 0 ? pageWidth : undefined,
                    minWidth: '100%',
                  }}
                >
                  <Document
                    key={sourceKey}
                    file={builtInBlobUrl}
                    options={PDF_DOCUMENT_OPTIONS}
                    onLoadSuccess={onDocumentLoadSuccess}
                    onPassword={handlePassword}
                    onLoadError={handleDocumentError}
                    onSourceError={handleDocumentError}
                    loading=""
                    error=""
                    className="flex flex-col items-center gap-2"
                  >
                    {Array.from({ length: numPages ?? 0 }, (_unused, index) => (
                      <div
                        key={`page_${index + 1}`}
                        data-pdf-page-shell={index}
                        className="bg-bg-default shrink-0"
                        style={{
                          width: pageWidth > 0 ? pageWidth : '100%',
                          aspectRatio:
                            pageAspectRatios.get(index) ??
                            pageAspectRatios.get(0) ??
                            DEFAULT_PDF_PAGE_ASPECT_RATIO,
                        }}
                      >
                        {visiblePageIndexes.has(index) ||
                        retainedPageIndexes.has(index) ||
                        forcedPageIndex === index ? (
                          <div
                            style={{
                              width:
                                renderedWidth > 0 ? renderedWidth : undefined,
                              transformOrigin: 'top left',
                              transform: `scale(${scaleFactor})`,
                            }}
                          >
                            <PDFPageWithOverlay
                              pageNumber={index + 1}
                              pageIndex={index}
                              pageWidth={
                                renderedWidth > 0 ? renderedWidth : undefined
                              }
                              selectionScale={scaleFactor}
                              onAspectRatioResolved={handleAspectRatioResolved}
                            />
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </Document>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
export default DevicePdfPreview;
