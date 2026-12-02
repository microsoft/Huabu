// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import clsx from 'clsx';
import { Globe, Scan } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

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
import { PdfPreviewCore } from '@/components/Nodes/pdf/PdfPreviewCore';
import { PDFZoomControls } from '@/components/Nodes/pdf/PDFZoomControls';
import useCanvasStore, { selectCanWriteCanvas } from '@/store/canvasStore';
import {
  closePreviewFile,
  openFileReference,
} from '@/store/previewWorkspace/actions';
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

  const previewTarget = useMemo(() => {
    if (!canvasId) return undefined;
    if (id) return { kind: 'node', canvasId, nodeId: id } as const;
    return {
      kind: 'file',
      canvasId,
      agentletId,
      path,
      deviceName: reference.deviceName,
    } as const;
  }, [agentletId, canvasId, id, path, reference.deviceName]);

  const activePdfPath = activePdf?.path;
  const activePdfVersion = activePdf?.contentVersion;
  const buildCommentSource = useMemo(
    () =>
      activePdfPath && activePdfVersion
        ? (pages: number[], activeCanvasId: string) => ({
            kind: 'file-reference' as const,
            canvasId: activeCanvasId,
            ...(id ? { nodeId: id } : {}),
            agentletId,
            path: activePdfPath,
            contentVersion: activePdfVersion,
            pages,
          })
        : undefined,
    [activePdfPath, activePdfVersion, agentletId, id],
  );

  return (
    <PdfPreviewCore
      nodeId={id}
      searchNodeId={searchNodeId}
      scrollViewKey={scrollViewKey}
      previewTarget={previewTarget}
      sourceKey={sourceKey}
      hasSource={Boolean(activePdf) && !errorMessage}
      searchHasSource={!errorMessage && Boolean(activePdf || pending)}
      blob={activePdf && !errorMessage ? activePdf.blob : null}
      documentKey={sourceKey}
      externalFailed={Boolean(errorMessage)}
      onDocumentPassword={handlePassword}
      onDocumentLoadError={handleDocumentError}
      title={deviceFileName(path) || t('files.readOnlyPdf')}
      viewportAriaLabel={t('files.readOnlyPdf')}
      searchRenderer
      searchUnavailable={Boolean(errorMessage)}
      pageGapClassName="gap-2"
      enableSaveSelectionAsNote
      buildCommentSource={buildCommentSource}
      renderHeader={(controls) => (
        <>
          <div
            data-search-exclude
            className="border-edge-default flex shrink-0 flex-wrap items-center gap-2 border-b p-2 text-xs"
          >
            <span className="text-fg-muted min-w-0 flex-1 break-all">
              {reference.deviceName ?? agentletId} · {path}
            </span>
            {!controls.isBrowserMode &&
            controls.docLoaded &&
            controls.numPages ? (
              <span className="text-fg-subtle shrink-0 tabular-nums">
                {t('files.pdfPageCount', { count: controls.numPages })}
              </span>
            ) : null}
            {!controls.isBrowserMode ? (
              <>
                <PDFZoomControls
                  zoom={controls.zoom}
                  disabled={!controls.docLoaded || Boolean(errorMessage)}
                />
                {canWrite ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    aria-label={t('node.selectAreaToCapture')}
                    aria-pressed={controls.captureMode}
                    disabled={!controls.canCapture}
                    title={t('node.selectArea')}
                    className={clsx(
                      controls.captureMode &&
                        'text-info-fg bg-info-bg enabled:hover:bg-info-bg-hover',
                    )}
                    onClick={controls.toggleCaptureMode}
                  >
                    <Scan className="size-3.5" aria-hidden="true" />
                  </Button>
                ) : null}
              </>
            ) : null}
            {controls.canUseBrowserViewer ? (
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('node.browserPdfViewer')}
                aria-pressed={controls.isBrowserMode}
                disabled={!activePdf || Boolean(errorMessage)}
                title={
                  controls.isBrowserMode
                    ? t('node.switchToBuiltInPdfViewer')
                    : t('node.switchToBrowserPdfViewer')
                }
                className={clsx(
                  controls.isBrowserMode &&
                    'text-info-fg bg-info-bg enabled:hover:bg-info-bg-hover',
                )}
                onClick={controls.toggleViewerMode}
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
                    (previous.identity === fileIdentity ? previous.count : 0) +
                    1,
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
        </>
      )}
    />
  );
}
export default DevicePdfPreview;
