// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Download, Maximize2, Image as ImageIcon } from 'lucide-react';
import { memo, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { resolveArtifactUrl } from '@/api/artifact';
import { DropdownMenuItem } from '@/components/Common/DropdownMenu';
import { FloatingToolbar } from '@/components/Common/FloatingToolbar';
import { ImageAnnotationMarks } from '@/components/Panels/Canvas/annotate/AnnotationMarks';
import { useEditLockHolder } from '@/store/canvasPresence/editLock';
import useCanvasStore from '@/store/canvasStore.ts';
import { openPreviewNode } from '@/store/previewWorkspace/actions';
import {
  canDownloadMediaSource,
  triggerMediaDownload,
} from '@/utils/io/nodeDownload';

import { getMissingFileKind, MissingFileBanner } from '../MissingFileBanner';
import { NodeWrapper } from '../NodeWrapper';

import type { CanvasImageNodeData } from '../types';
import type { Node, NodeProps } from '@xyflow/react';

export type ImageNodeType = Node<CanvasImageNodeData, 'image'>;

/**
 * "An image is on its way": a centered, gently pulsing image icon shown
 * while the bytes of a known source are in flight.
 */
function ImageLoading() {
  return (
    <div
      className="bg-surface pointer-events-none absolute inset-0 flex items-center justify-center rounded-[inherit]"
      // `container-type: size` exposes the node's dimensions to CSS `cqmin`
      // units below so the icon scales with the smaller of width/height
      // instead of staying a fixed size regardless of node size.
      style={{ containerType: 'size' }}
      aria-hidden
    >
      <ImageIcon
        className="text-fg-subtle animate-pulse"
        // 70% of the node's shorter side, clamped between 48px (tiny
        // thumbnails) and 200px (huge nodes).
        style={{
          width: 'clamp(48px, 70cqmin, 200px)',
          height: 'clamp(48px, 70cqmin, 200px)',
        }}
        strokeWidth={1.5}
      />
    </div>
  );
}

export const ImageNode = memo(
  ({ id, data, selected }: NodeProps<ImageNodeType>) => {
    const { t } = useTranslation();
    const canvasId = useCanvasStore((s) => s.canvasId);

    // Track whether the underlying `<img>` element has finished loading
    // (or failed). While the bytes are still in flight we show a
    // centered, gently pulsing image icon — semantically signals
    // "image goes here" without competing with the surrounding canvas.
    const src = data?.src;
    const missingFileKind = getMissingFileKind(data);
    const [imgLoaded, setImgLoaded] = useState(false);
    const [natural, setNatural] = useState<{
      width: number;
      height: number;
    } | null>(null);
    useEffect(() => {
      // Reset loading state whenever the source changes so the
      // placeholder re-appears for the new image.
      setImgLoaded(false);
    }, [src]);

    // An Agent holds a node it created as a placeholder until it sets the
    // source (see agent-write-presence on the server).
    const beingGenerated = useEditLockHolder(id)?.kind === 'agent';

    const ImageActions = (
      <FloatingToolbar.ActionButton
        title={t('node.openLargeView')}
        onClick={(e) => {
          e.stopPropagation();
          openPreviewNode(id);
        }}
      >
        <Maximize2 />
      </FloatingToolbar.ActionButton>
    );

    const canDownload = canDownloadMediaSource(src, Boolean(missingFileKind));
    const handleDownload = useCallback(() => {
      triggerMediaDownload({
        src,
        canvasId,
        label: data?.label,
        defaultExt: '.png',
        fallbackStem: 'image',
        missing: Boolean(missingFileKind),
      });
    }, [src, canvasId, data?.label, missingFileKind]);

    return (
      <NodeWrapper
        id={id}
        data={data}
        type={'image'}
        selected={selected}
        actions={missingFileKind ? undefined : ImageActions}
        overflow={
          canDownload ? (
            <DropdownMenuItem icon={<Download />} onClick={handleDownload}>
              {t('node.download')}
            </DropdownMenuItem>
          ) : undefined
        }
        keepAspectRatio={true}
      >
        {missingFileKind ? (
          <MissingFileBanner nodeId={id} name={data?.label} />
        ) : (
          <div className="flex h-full flex-col rounded-[inherit]">
            <div className="relative h-full w-full overflow-hidden rounded-[inherit]">
              {src ? (
                <>
                  <img
                    src={resolveArtifactUrl(src, canvasId)}
                    alt={data?.label || t('node.nodeImage')}
                    className="pointer-events-none h-full w-full rounded-[inherit] border-0 object-contain"
                    onLoad={(event) => {
                      setImgLoaded(true);
                      setNatural({
                        width: event.currentTarget.naturalWidth,
                        height: event.currentTarget.naturalHeight,
                      });
                    }}
                    onError={() => setImgLoaded(true)}
                    style={imgLoaded ? undefined : { visibility: 'hidden' }}
                  />
                  {!imgLoaded && <ImageLoading />}
                  <ImageAnnotationMarks
                    canvasId={canvasId}
                    nodeId={id}
                    natural={natural}
                    src={src}
                  />
                </>
              ) : beingGenerated ? (
                // An Agent created this node ahead of its image and has
                // not brought it yet. No icon and no words: the drifting
                // colour (`.image-generating` in index.css) says an image
                // is being made here, not fetched.
                <div
                  data-image-generating
                  className="image-generating pointer-events-none absolute inset-0 rounded-[inherit]"
                  aria-hidden
                />
              ) : (
                <div className="text-fg-subtle flex h-full w-full items-center justify-center text-sm">
                  {t('node.noImageSource')}
                </div>
              )}
            </div>
          </div>
        )}
      </NodeWrapper>
    );
  },
);
