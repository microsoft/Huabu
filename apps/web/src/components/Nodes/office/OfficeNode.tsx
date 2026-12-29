// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useStore } from '@xyflow/react';
import { clsx } from 'clsx';
import { Download, Maximize2 } from 'lucide-react';
import { memo, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { stripMarkdown } from '@huabu/shared/canvas-engine';

import { DropdownMenuItem } from '@/components/Common/DropdownMenu';
import { FloatingToolbar } from '@/components/Common/FloatingToolbar';
import { SummaryContent } from '@/components/Common/SummaryContent';
import { OFFICE_FORMAT_ICON } from '@/config/nodeIcons';
import useCanvasStore from '@/store/canvasStore';
import { openPreviewNode } from '@/store/previewWorkspace/actions';
import {
  canDownloadMediaSource,
  officeDefaultExtension,
  officeFallbackStem,
  triggerMediaDownload,
} from '@/utils/io/nodeDownload';

import { getAccentTokens } from '../design/accentTokens';
import { cardFonts, MIN_BODY_FONT } from '../design/farZoomDesign';
import { nodeAccentToken } from '../design/nodeAccentPolicy';
import { getMissingFileKind, MissingFileBanner } from '../MissingFileBanner';
import { NodeWrapper } from '../NodeWrapper';
import { noteSurfaceStyle } from '../note/noteDesign';

import type { CanvasOfficeNodeData } from '../types';
import type { OfficeFormat } from '@huabu/shared';
import type { Node, NodeProps } from '@xyflow/react';
import type { LucideIcon } from 'lucide-react';

export type OfficeNodeType = Node<CanvasOfficeNodeData, 'office'>;

interface FormatMeta {
  /** Lucide icon used on the canvas card + floating toolbar. */
  icon: LucideIcon;
  /** Short human label rendered under the icon when no title is set. */
  label: string;
  /** Default download filename when `data.label` is missing. */
  fallbackName: string;
  /** Default file extension for the download link. */
  ext: string;
}

// The `icon` field is sourced from {@link OFFICE_FORMAT_ICON} so the
// canvas card and every other surface that calls `getNodeIcon('office',
// data)` (layer panel sidebar, expanded preview breadcrumb, …) resolve
// to the same Lucide component. The label / fallbackName / ext pieces
// are UI-text specifics that only this card uses, so they stay local.
const FORMAT_META: Record<OfficeFormat, FormatMeta> = {
  docx: {
    icon: OFFICE_FORMAT_ICON.docx,
    label: 'Word',
    fallbackName: 'document.docx',
    ext: '.docx',
  },
  pptx: {
    icon: OFFICE_FORMAT_ICON.pptx,
    label: 'PowerPoint',
    fallbackName: 'presentation.pptx',
    ext: '.pptx',
  },
  xlsx: {
    icon: OFFICE_FORMAT_ICON.xlsx,
    label: 'Excel',
    fallbackName: 'workbook.xlsx',
    ext: '.xlsx',
  },
};

function getFormatMeta(format: OfficeFormat | undefined): FormatMeta {
  return FORMAT_META[format ?? 'docx'] ?? FORMAT_META.docx;
}

/**
 * Office node (Word / PowerPoint / Excel).
 *
 * The canvas card is text-only by design: we render a large
 * format-specific icon over an accent-tinted background plus the file
 * label and AI-generated summary. The full extracted markdown body
 * lives behind the expand button and is rendered by `OfficePreview`.
 */
export const OfficeNode = memo(
  ({ id, data, selected }: NodeProps<OfficeNodeType>) => {
    const { t } = useTranslation();
    const canvasId = useCanvasStore((s) => s.canvasId);
    const zoom = useStore((state) => Math.min(1, state.transform[2]));
    const fonts = cardFonts(zoom, 18, 16, 12);

    const src = typeof data.src === 'string' ? data.src : '';
    const missingFileKind = getMissingFileKind(data);
    const summary =
      typeof (data as { summary?: unknown }).summary === 'string'
        ? ((data as { summary?: string }).summary as string)
        : '';

    const format = (data.format as OfficeFormat | undefined) ?? 'docx';
    const meta = getFormatMeta(format);
    const FormatIcon = meta.icon;
    const title =
      (data.label as string) ||
      t('node.untitledTypedDocument', { label: meta.label });
    const farLabel = useMemo(
      () => ({
        title,
        description: stripMarkdown(summary).replace(/\s+/g, ' '),
      }),
      [title, summary],
    );

    // Accent tokens — mirror PreviewCard so the office card sits
    // visually consistent next to the rest of the node types.
    const resolvedAccent = nodeAccentToken('office', data.style?.accent);
    const accentTokens = resolvedAccent
      ? getAccentTokens(resolvedAccent)
      : null;
    const iconColor = accentTokens?.fg ?? 'var(--fg-muted)';
    const borderColor = accentTokens?.divider ?? 'var(--edge-default)';

    const canDownload = canDownloadMediaSource(src, Boolean(missingFileKind));
    const handleDownload = useCallback(() => {
      triggerMediaDownload({
        src,
        canvasId,
        label: typeof data.label === 'string' ? data.label : undefined,
        defaultExt: officeDefaultExtension(format),
        fallbackStem: officeFallbackStem(format),
        missing: Boolean(missingFileKind),
      });
    }, [src, data.label, canvasId, format, missingFileKind]);

    const OfficeActions = (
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

    return (
      <NodeWrapper
        id={id}
        data={data}
        type={'office'}
        selected={selected}
        farLabel={farLabel}
        actions={missingFileKind ? undefined : OfficeActions}
        overflow={
          canDownload ? (
            <DropdownMenuItem icon={<Download />} onClick={handleDownload}>
              {t('node.download')}
            </DropdownMenuItem>
          ) : undefined
        }
        resizable
        keepAspectRatio={false}
        className={clsx(
          !missingFileKind && 'bg-surface',
          'transition-all duration-300 ease-in-out',
        )}
      >
        {missingFileKind ? (
          <MissingFileBanner nodeId={id} name={data?.label} />
        ) : (
          <div className="relative flex h-full w-full flex-col overflow-hidden rounded-[inherit]">
            <div className="h-full w-full" data-office-content="">
              {src ? (
                <div
                  className="bg-surface relative flex h-full w-full flex-col overflow-hidden"
                  style={
                    resolvedAccent
                      ? noteSurfaceStyle(resolvedAccent)
                      : undefined
                  }
                >
                  {/* Cover area: large centered format icon over an
                    accent-tinted background. Acts as the visual
                    counterpart to PreviewCard's image slot for nodes
                    that don't have a render-time thumbnail. */}
                  <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden">
                    <div
                      className="flex max-h-full flex-col items-center gap-2"
                      style={{ color: iconColor }}
                    >
                      <FormatIcon
                        size={72}
                        strokeWidth={1.4}
                        aria-hidden="true"
                      />
                      <span
                        className="text-fg-muted font-medium tracking-wide uppercase"
                        style={{ fontSize: fonts.meta, lineHeight: 4 / 3 }}
                      >
                        {meta.label}
                      </span>
                    </div>
                  </div>

                  {/* Info footer mirrors PreviewCard's layout. */}
                  <div
                    className="flex max-h-[75%] flex-col overflow-hidden px-4 pt-2 pb-2"
                    style={{
                      borderTop: `2px solid ${borderColor}`,
                    }}
                  >
                    <div className="min-w-0 shrink-0">
                      <div
                        className="float-left mr-2 flex translate-y-1.75 items-center"
                        style={{ color: iconColor }}
                      >
                        <FormatIcon size={16} />
                      </div>
                      <span
                        className="min-w-0 font-medium wrap-anywhere"
                        data-office-title=""
                        style={{
                          color: iconColor,
                          fontSize: fonts.title,
                          lineHeight: 28 / 18,
                        }}
                      >
                        {title}
                      </span>
                    </div>
                    {summary ? (
                      <div
                        className="text-fg-muted mt-1 line-clamp-5 leading-relaxed"
                        style={{ fontSize: fonts.description }}
                      >
                        <SummaryContent summary={summary} />
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : (
                <div
                  className="text-fg-subtle flex h-full w-full items-center justify-center"
                  style={{ fontSize: Math.max(14, MIN_BODY_FONT / zoom) }}
                >
                  {t('node.noOfficeSource')}
                </div>
              )}
            </div>
          </div>
        )}
      </NodeWrapper>
    );
  },
);
