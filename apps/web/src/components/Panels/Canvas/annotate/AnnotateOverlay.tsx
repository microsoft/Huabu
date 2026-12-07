// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { DocumentCommentEditor } from '@/components/Messages/SelectionCommentAction';

import type { AnnotationCapture } from './annotationCapture';
import type { Box } from './annotationGeometry';
import type { RefObject } from 'react';

/**
 * The Annotate tool's transient chrome: the rectangle being dragged, and the
 * comment form for what the last gesture pointed at.
 */
export function AnnotateOverlay({
  wrapperRef,
  canvasId,
  preview,
  capture,
  onDismiss,
}: {
  wrapperRef: RefObject<HTMLDivElement | null>;
  canvasId: string | null;
  /** The rectangle in progress, in screen coordinates. */
  preview: Box | null;
  capture: AnnotationCapture | null;
  onDismiss: () => void;
}) {
  const bounds = preview ? wrapperRef.current?.getBoundingClientRect() : null;
  return (
    <>
      {preview && bounds ? (
        <div
          data-annotate-preview=""
          className="border-info bg-canvas-overlay-subtle pointer-events-none absolute z-50 rounded-xs border-2"
          style={{
            left: preview.left - bounds.left,
            top: preview.top - bounds.top,
            width: preview.right - preview.left,
            height: preview.bottom - preview.top,
          }}
        />
      ) : null}
      {capture && canvasId ? (
        <DocumentCommentEditor
          // A new gesture is a new form, even at the same place.
          key={`${capture.nodeId}:${capture.position.x}:${capture.position.y}:${capture.quote.quote}`}
          canvasId={canvasId}
          quote={capture.quote}
          position={capture.position}
          prepareQuote={capture.prepareQuote}
          onDismiss={onDismiss}
        />
      ) : null}
    </>
  );
}
