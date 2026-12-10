// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useLayoutEffect, useState, type RefObject } from 'react';

import {
  parseArtifactRef,
  splitMarkdownArtifactImages,
  type ImageRegion,
} from '@huabu/shared';

import { cn } from '@/components/Common/cn';
import { usePageScroll } from '@/components/Nodes/web/pageProbe';

import {
  noteBlockElements,
  noteBlockText,
  notePassageRects,
} from './annotationCapture';
import { containedImageBox, findQuotedBlocks } from './annotationGeometry';
import {
  useAnnotationHighlight,
  useAnnotationMarks,
  type AnnotationMark,
} from './annotationMarkStore';

/**
 * Draws the comments that point at a Web node's page. Each region was
 * measured in the viewport the page showed when it was captured, so it is
 * kept at its place in the document: it moves as the live page scrolls and
 * leaves the node when its part of the page does. Rendered inside the node's
 * own box, whose pixels are the page's, so it pans and zooms with the node.
 */
export function WebAnnotationMarks({
  canvasId,
  nodeId,
}: {
  canvasId: string | null;
  nodeId: string;
}) {
  const marks = useAnnotationMarks(canvasId, nodeId);
  const highlighted = useAnnotationHighlight((state) => state.key);
  const scroll = usePageScroll(nodeId);
  const placed = marks.filter((mark) => mark.region && mark.page);
  if (placed.length === 0) return null;
  return (
    <div
      data-annotation-marks=""
      data-canvas-grounding-exclude=""
      className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]"
    >
      {placed.map((mark) =>
        mark.region && mark.page ? (
          <div
            key={mark.key}
            data-annotation-mark={mark.key === 'pending' ? 'pending' : 'staged'}
            data-annotation-highlighted={mark.key === highlighted || undefined}
            className={cn(
              'border-info absolute rounded-xs border-2 transition-colors',
              mark.key === highlighted
                ? 'bg-info/30'
                : 'bg-canvas-overlay-subtle',
            )}
            style={{
              left:
                mark.region.x * mark.page.width + mark.page.scrollX - scroll.x,
              top:
                mark.region.y * mark.page.height + mark.page.scrollY - scroll.y,
              width: mark.region.width * mark.page.width,
              height: mark.region.height * mark.page.height,
            }}
          />
        ) : null,
      )}
    </div>
  );
}

/**
 * Draws the comments that point at an Image over its painted bitmap. Rendered
 * inside the Image's own box, so it pans, zooms and resizes with the node.
 */
export function ImageAnnotationMarks({
  canvasId,
  nodeId,
  natural,
  src,
}: {
  canvasId: string | null;
  nodeId: string;
  /** The bitmap's natural size; marks wait for it. */
  natural: { width: number; height: number } | null;
  /** The Image's current source. */
  src: string;
}) {
  const marks = useAnnotationMarks(canvasId, nodeId, src);
  const highlighted = useAnnotationHighlight((state) => state.key);
  if (marks.length === 0 || !natural?.width || !natural.height) return null;
  const ratio = natural.width / natural.height;
  return (
    <div
      data-annotation-marks=""
      data-canvas-grounding-exclude=""
      className="pointer-events-none absolute inset-0 flex items-center justify-center"
      style={{ containerType: 'size' }}
    >
      {/* The box an `object-fit: contain` bitmap is painted in. */}
      <div
        className="relative"
        style={{
          width: `min(100cqw, calc(100cqh * ${ratio}))`,
          height: `min(100cqh, calc(100cqw / ${ratio}))`,
        }}
      >
        {marks.map((mark) =>
          mark.region ? (
            <div
              key={mark.key}
              data-annotation-mark={
                mark.key === 'pending' ? 'pending' : 'staged'
              }
              data-annotation-highlighted={
                mark.key === highlighted || undefined
              }
              className={cn(
                'border-info absolute rounded-xs border-2 transition-colors',
                mark.key === highlighted
                  ? 'bg-info/30'
                  : 'bg-canvas-overlay-subtle',
              )}
              style={{
                left: `${mark.region.x * 100}%`,
                top: `${mark.region.y * 100}%`,
                width: `${mark.region.width * 100}%`,
                height: `${mark.region.height * 100}%`,
              }}
            />
          ) : (
            <div
              key={mark.key}
              data-annotation-mark={
                mark.key === 'pending' ? 'pending' : 'staged'
              }
              data-annotation-highlighted={
                mark.key === highlighted || undefined
              }
              className={cn(
                'border-info absolute inset-0 border-2 transition-colors',
                mark.key === highlighted && 'bg-info/20',
              )}
            />
          ),
        )}
      </div>
    </div>
  );
}

interface NoteMarkBox {
  /** Unique among the boxes: one mark can cover several pictures and text. */
  id: string;
  mark: AnnotationMark;
  top: number;
  height: number;
  /**
   * Set on a mark over a picture or over part of a block's text; a mark of
   * whole blocks spans the document's width.
   */
  left?: number;
  width?: number;
  /** One line of a passage that is part of its blocks. */
  line?: true;
}

/**
 * Tints the blocks that staged comments quote in a Note card. Rendered inside
 * the Note's scrolling document host, so a mark scrolls with its block.
 * `revision` changes whenever the rendered document may have changed.
 */
export function NoteAnnotationMarks({
  canvasId,
  nodeId,
  hostRef,
  revision,
}: {
  canvasId: string | null;
  nodeId: string;
  hostRef: RefObject<HTMLDivElement | null>;
  revision: unknown;
}) {
  const marks = useAnnotationMarks(canvasId, nodeId);
  const highlighted = useAnnotationHighlight((state) => state.key);
  const [boxes, setBoxes] = useState<NoteMarkBox[]>([]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || marks.length === 0) {
      setBoxes((current) => (current.length ? [] : current));
      return;
    }
    const measure = () => {
      const nodeElement = host.closest('.react-flow__node');
      const blocks = nodeElement ? noteBlockElements(nodeElement) : null;
      if (!blocks) {
        setBoxes([]);
        return;
      }
      const hostRect = host.getBoundingClientRect();
      // Screen px per layout px: the host is drawn under the Canvas zoom.
      const zoom = host.offsetHeight ? hostRect.height / host.offsetHeight : 1;
      const texts = blocks.map(noteBlockText);
      const pictures = [
        ...host.querySelectorAll<HTMLImageElement>('.ProseMirror img[src]'),
      ];
      // A picture in the document, found by its artifact key, with the part of
      // it a mark covers, in the host's own pixels.
      const pictureBox = (
        src: string,
        region: ImageRegion = { x: 0, y: 0, width: 1, height: 1 },
      ) => {
        const keyOf = (value: string | null) =>
          (value === null ? null : parseArtifactRef(value)?.key) ?? value;
        const picture = pictures.find(
          (image) => keyOf(image.getAttribute('src')) === keyOf(src),
        );
        if (!picture) return null;
        const rect = picture.getBoundingClientRect();
        const painted = containedImageBox(
          {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
          },
          { width: picture.naturalWidth, height: picture.naturalHeight },
        );
        if (!painted) return null;
        const width = painted.right - painted.left;
        const height = painted.bottom - painted.top;
        return {
          left: (painted.left + region.x * width - hostRect.left) / zoom,
          top: (painted.top + region.y * height - hostRect.top) / zoom,
          width: (region.width * width) / zoom,
          height: (region.height * height) / zoom,
        };
      };
      const withoutPictures = (markdown: string) =>
        splitMarkdownArtifactImages(markdown)
          .map((segment) => ('image' in segment ? '' : segment.text))
          .join('');
      setBoxes(
        marks.flatMap((mark) => {
          if (mark.src !== undefined) {
            // A comment on a picture in the document: its region of the
            // painted bitmap, or the whole picture.
            const box = pictureBox(mark.src, mark.region);
            return box ? [{ id: mark.key, mark, ...box }] : [];
          }
          // A quotation can carry pictures in place of, or among, its text:
          // the pictures are marked whole and the text is matched to blocks.
          const pictureRefs = splitMarkdownArtifactImages(mark.quote).flatMap(
            (segment) => ('image' in segment ? [segment.image] : []),
          );
          const found = pictureRefs.flatMap((src, index) => {
            const box = pictureBox(src);
            return box ? [{ id: `${mark.key}:${index}`, mark, ...box }] : [];
          });
          const quote =
            pictureRefs.length > 0 ? withoutPictures(mark.quote) : mark.quote;
          if (pictureRefs.length > 0 && !quote.trim()) return found;
          const run = findQuotedBlocks(texts, quote, {
            before: withoutPictures(mark.contextBefore),
            after: withoutPictures(mark.contextAfter),
          });
          if (!run) return found;
          // A passage that is part of its blocks is marked line by line,
          // so the mark shows what was picked and not the paragraph.
          const lines = notePassageRects(
            blocks,
            run,
            quote,
            withoutPictures(mark.contextBefore),
          );
          if (lines)
            return [
              ...found,
              ...lines.map((rect, index) => ({
                id: `${mark.key}:line:${index}`,
                mark,
                line: true as const,
                left: (rect.left - hostRect.left) / zoom,
                top: (rect.top - hostRect.top) / zoom,
                width: rect.width / zoom,
                height: rect.height / zoom,
              })),
            ];
          const top = blocks[run.start].getBoundingClientRect().top;
          const bottom = blocks[run.end].getBoundingClientRect().bottom;
          return [
            ...found,
            {
              id: mark.key,
              mark,
              top: (top - hostRect.top) / zoom,
              height: (bottom - top) / zoom,
            },
          ];
        }),
      );
    };
    measure();
    // The document mounts and reflows after this effect; follow its size.
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    // Milkdown inserts and edits the document without changing the host's
    // size, so follow its DOM too, apart from the marks drawn here.
    const mutations = new MutationObserver((records) => {
      if (
        records.some(
          (record) =>
            !(
              record.target instanceof Element
                ? record.target
                : record.target.parentElement
            )?.closest('[data-annotation-marks]'),
        )
      ) {
        measure();
      }
    });
    mutations.observe(host, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      observer.disconnect();
      mutations.disconnect();
    };
  }, [hostRef, marks, revision]);

  if (boxes.length === 0) return null;
  return (
    <div
      data-annotation-marks=""
      data-canvas-grounding-exclude=""
      className="pointer-events-none absolute inset-0"
    >
      {boxes.map(({ id, mark, top, height, left, width, line }) =>
        line ? (
          <div
            key={id}
            data-annotation-mark={mark.key === 'pending' ? 'pending' : 'staged'}
            data-annotation-line=""
            data-annotation-highlighted={mark.key === highlighted || undefined}
            // A few words are a small target for the eye, so their mark is
            // stronger than the tint a whole block gets.
            className={cn(
              'absolute transition-colors',
              mark.key === highlighted ? 'bg-info/40' : 'bg-info/20',
            )}
            style={{ top, height, left, width }}
          />
        ) : left === undefined ? (
          <div
            key={id}
            data-annotation-mark={mark.key === 'pending' ? 'pending' : 'staged'}
            data-annotation-highlighted={mark.key === highlighted || undefined}
            className={cn(
              'absolute right-1 left-1 rounded-xs transition-colors',
              mark.key === highlighted
                ? 'bg-info/30'
                : 'bg-canvas-overlay-drop',
            )}
            style={{ top, height }}
          />
        ) : (
          <div
            key={id}
            data-annotation-mark={mark.key === 'pending' ? 'pending' : 'staged'}
            data-annotation-highlighted={mark.key === highlighted || undefined}
            className={cn(
              'border-info absolute rounded-xs border-2 transition-colors',
              mark.key === highlighted
                ? 'bg-info/30'
                : 'bg-canvas-overlay-subtle',
            )}
            style={{ top, height, left, width }}
          />
        ),
      )}
    </div>
  );
}
