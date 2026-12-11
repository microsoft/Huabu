// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import clsx from 'clsx';
import { Download, Globe, Scan } from 'lucide-react';
import { useCallback, useMemo, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { resolveArtifactUrl } from '@/api/artifact';
import { PreviewHeaderButton } from '@/components/Nodes/PreviewHeaderButton';
import { usePreviewHeaderSlot } from '@/components/Nodes/PreviewHeaderSlot';
import { usePreviewCanvasId } from '@/components/Nodes/PreviewSpaceContext';
import {
  canDownloadMediaSource,
  triggerMediaDownload,
} from '@/utils/io/nodeDownload';

import { getMissingFileKind } from '../MissingFileBanner';
import { loadSpacePdfBlob } from './browserPdfViewer';
import { PdfPreviewCore } from './PdfPreviewCore';
import { PDFZoomControls } from './PDFZoomControls';

import type { PreviewComponentProps } from '../note/NotePreview';
import type { PdfHighlight } from '@huabu/shared';

type PDFPreviewProps = PreviewComponentProps & {
  scrollHeader?: ReactNode;
  /** Reuse the page renderer without Preview Workspace tools or state. */
  embedded?: boolean;
  /** Canvas readers accept input only while their node is solely selected. */
  interactive?: boolean;
};

export const PDFPreview = ({
  id,
  searchNodeId = id,
  data,
  scrollViewKey,
  scrollHeader,
  onDataChange,
  embedded = false,
  interactive = true,
}: PDFPreviewProps) => {
  const { t } = useTranslation();
  const src = typeof data.src === 'string' ? data.src : '';
  const canvasId = usePreviewCanvasId();
  const resolvedSrc = resolveArtifactUrl(src, canvasId);
  const isMissing = Boolean(getMissingFileKind(data));

  const loadBrowserBlob = useCallback(
    (signal: AbortSignal) => loadSpacePdfBlob(src, canvasId, signal),
    [canvasId, src],
  );

  const highlights: PdfHighlight[] = useMemo(
    () =>
      Array.isArray(data.highlights) ? (data.highlights as PdfHighlight[]) : [],
    [data.highlights],
  );

  const handleHighlightsChange = useMemo(
    () =>
      onDataChange
        ? (updated: PdfHighlight[]) => onDataChange({ highlights: updated })
        : undefined,
    [onDataChange],
  );

  const handleSetCover = useMemo(
    () =>
      onDataChange
        ? (imageUrl: string) => onDataChange({ coverUrl: imageUrl })
        : undefined,
    [onDataChange],
  );

  const previewTarget = useMemo(
    () =>
      id && canvasId
        ? ({ kind: 'node', canvasId, nodeId: id } as const)
        : undefined,
    [canvasId, id],
  );

  const buildCommentSource = useMemo(
    () =>
      id
        ? (pages: number[], activeCanvasId: string) => ({
            kind: 'pdf' as const,
            canvasId: activeCanvasId,
            nodeId: id,
            pages,
          })
        : undefined,
    [id],
  );

  const { el: headerSlotEl } = usePreviewHeaderSlot();
  const canDownload = canDownloadMediaSource(src, isMissing);
  const handleDownload = useCallback(() => {
    triggerMediaDownload({
      src,
      canvasId,
      label: typeof data.label === 'string' ? data.label : undefined,
      defaultExt: '.pdf',
      fallbackStem: 'document',
      missing: isMissing,
    });
  }, [src, canvasId, data.label, isMissing]);

  return (
    <PdfPreviewCore
      nodeId={id}
      searchNodeId={searchNodeId}
      scrollViewKey={scrollViewKey}
      previewTarget={previewTarget}
      sourceKey={src}
      hasSource={Boolean(src)}
      searchHasSource={Boolean(src) && !isMissing}
      builtInFallbackUrl={resolvedSrc}
      blobCacheKey={`${canvasId ?? ''}\0${src}`}
      loadBrowserBlob={src && !isMissing ? loadBrowserBlob : undefined}
      searchFailed={isMissing}
      showInlineRetryError
      title={String(data.label || t('node.untitledPdf'))}
      browserViewerAllowed={!isMissing && Boolean(src)}
      embedded={embedded}
      interactive={interactive}
      markdownContent={typeof data.content === 'string' ? data.content : ''}
      scrollHeader={scrollHeader}
      emptyState={
        <div className="text-fg-subtle flex w-full flex-1 items-center justify-center text-sm">
          {t('node.noPdfSource')}
        </div>
      }
      buildCommentSource={buildCommentSource}
      showHighlightButton={Boolean(id)}
      highlights={highlights}
      onHighlightsChange={handleHighlightsChange}
      onSetCover={handleSetCover}
      renderHeader={(controls) =>
        headerSlotEl
          ? createPortal(
              <>
                {controls.canUseBrowserViewer ? (
                  <PreviewHeaderButton
                    title={
                      controls.isBrowserMode
                        ? t('node.switchToBuiltInPdfViewer')
                        : t('node.switchToBrowserPdfViewer')
                    }
                    aria-label={t('node.browserPdfViewer')}
                    aria-pressed={controls.isBrowserMode}
                    className={clsx(
                      controls.isBrowserMode &&
                        'text-info-fg bg-info-bg enabled:hover:bg-info-bg-hover',
                    )}
                    onClick={controls.toggleViewerMode}
                  >
                    <Globe />
                  </PreviewHeaderButton>
                ) : null}
                {!controls.isBrowserMode ? (
                  <>
                    <PDFZoomControls
                      zoom={controls.zoom}
                      disabled={!controls.docLoaded}
                    />
                    <div
                      aria-hidden="true"
                      className="bg-edge-default mx-1 h-4 w-px shrink-0"
                    />
                    <PreviewHeaderButton
                      title={t('node.selectArea')}
                      aria-label={t('node.selectAreaToCapture')}
                      aria-pressed={controls.captureMode}
                      disabled={!controls.canCapture}
                      className={clsx(
                        controls.captureMode && 'text-info-fg bg-bg-default',
                      )}
                      onClick={controls.toggleCaptureMode}
                    >
                      <Scan />
                    </PreviewHeaderButton>
                  </>
                ) : null}
                {canDownload ? (
                  <PreviewHeaderButton
                    title={t('node.download')}
                    aria-label={t('node.download')}
                    onClick={handleDownload}
                  >
                    <Download />
                  </PreviewHeaderButton>
                ) : null}
              </>,
              headerSlotEl,
            )
          : null
      }
    />
  );
};
