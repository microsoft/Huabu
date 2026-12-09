// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/components/Common/Toast';
import {
  beginCanvasGesture,
  endCanvasGesture,
} from '@/handler/canvasGestureSession';
import { nodeIdAtScreenPoint } from '@/handler/canvasNodeAtPoint';
import { useAreaSelectionClickGuard } from '@/hooks/useAreaSelectionClickGuard';
import useCanvasStore from '@/store/canvasStore';
import { useToolStore } from '@/store/toolStore';

import {
  canStartRetainedSelectionMove,
  closestNodeElement,
} from '../canvasInputPolicy';
import {
  captureImageAnnotation,
  captureNoteAnnotation,
  type AnnotationOutcome,
} from './annotationCapture';
import { boxBetween, isClickSized, type Box } from './annotationGeometry';
import { usePendingAnnotation } from './annotationMarkStore';

import type { CanvasPointerRouterContext } from '@/handler/canvasPointerRouterContext';
import type { PointerRecognizer } from '@/handler/pointerRouter';
import type { CanvasTool } from '@/store/toolStore';
import type { RefObject } from 'react';

interface AnnotateSession {
  pointerId: number;
  /** The Image or Note that owns this gesture; null presses are swallowed. */
  nodeId: string | null;
  start: { x: number; y: number };
  cursor: { x: number; y: number };
}

const ANNOTATABLE = new Set(['image', 'note']);
/** Nodes a press passes through to reach what they are drawn over. */
const SEE_THROUGH = new Set(['sketch', 'frame']);

/** The Image or Note a press refers to, or null when it refers to neither. */
function annotatableNodeAt(event: PointerEvent): string | null {
  const nodes = useCanvasStore.getState().nodes;
  const pressed = closestNodeElement(event.target as Element | null)?.dataset
    .id;
  const pressedType = nodes.find((node) => node.id === pressed)?.type;
  if (pressed && pressedType && ANNOTATABLE.has(pressedType)) return pressed;
  if (pressed && !(pressedType && SEE_THROUGH.has(pressedType))) return null;
  // Look through only the see-through nodes; the first node left under the
  // point is what the press refers to, and it counts only if annotatable.
  const hit = nodeIdAtScreenPoint(event.clientX, event.clientY, {
    excludeNodeIds: new Set(
      nodes
        .filter((node) => node.type && SEE_THROUGH.has(node.type))
        .map((node) => node.id),
    ),
  });
  const hitType = nodes.find((node) => node.id === hit)?.type;
  return hit && hitType && ANNOTATABLE.has(hitType) ? hit : null;
}

function captureAt(
  nodeId: string,
  area: Box,
  start: { x: number; y: number },
): AnnotationOutcome {
  const { nodes, canvasId } = useCanvasStore.getState();
  const node = nodes.find((entry) => entry.id === nodeId);
  const nodeElement = document.querySelector(
    `.react-flow__node[data-id="${CSS.escape(nodeId)}"]`,
  );
  if (!node || !nodeElement || !canvasId) return { kind: 'unavailable' };
  const data = node.data as { label?: string; content?: string; src?: string };
  if (node.type === 'note') {
    return captureNoteAnnotation({
      canvasId,
      nodeId,
      nodeElement,
      label: data.label,
      content: data.content ?? '',
      area,
      start,
    });
  }
  if (node.type === 'image' && data.src) {
    return captureImageAnnotation({
      canvasId,
      nodeId,
      nodeElement,
      label: data.label?.trim() || 'Image',
      src: data.src,
      area,
    });
  }
  return { kind: 'unavailable' };
}

/**
 * The Annotate tool's pointer gesture. A press on an Image or a Note card
 * starts a rectangle; releasing it yields what the rectangle points at, for
 * the comment form. A click on an Image points at the whole image; a click on
 * a Note selects that Note so it can be scrolled. Every press the tool owns
 * is kept from React Flow, so nothing else is selected, deselected or moved,
 * including a press on empty Canvas.
 */
export function useCanvasAnnotate({
  wrapperRef,
  scopeKey,
  readTool,
  active,
}: {
  wrapperRef: RefObject<HTMLDivElement | null>;
  scopeKey: string | null;
  readTool: () => CanvasTool;
  active: boolean;
}) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<Box | null>(null);
  // The open form's annotation is shared so its node can mark what it points at.
  const capture = usePendingAnnotation((state) => state.capture);
  const setCapture = usePendingAnnotation((state) => state.set);
  const sessionRef = useRef<AnnotateSession | null>(null);
  const suppressClick = useAreaSelectionClickGuard(wrapperRef, scopeKey);

  const finish = useCallback(
    (commit: boolean) => {
      const session = sessionRef.current;
      if (!session) return;
      sessionRef.current = null;
      endCanvasGesture(session.pointerId);
      const wrapper = wrapperRef.current;
      if (wrapper?.hasPointerCapture(session.pointerId)) {
        wrapper.releasePointerCapture(session.pointerId);
      }
      setPreview(null);
      if (!commit || !session.nodeId) return;
      const area = boxBetween(session.start, session.cursor);
      const canvas = useCanvasStore.getState();
      if (
        isClickSized(area) &&
        canvas.nodes.find((node) => node.id === session.nodeId)?.type === 'note'
      ) {
        // A Note is pointed at with a rectangle. A click selects it, as it
        // does under Select, so its document can be scrolled into place
        // without leaving the tool.
        canvas.selectNodes([session.nodeId]);
        return;
      }
      const outcome = captureAt(session.nodeId, area, session.start);
      if (outcome.kind === 'captured') setCapture(outcome.capture);
      else {
        toast(
          t(
            outcome.kind === 'zoom-in'
              ? 'messages.annotateZoomIn'
              : 'messages.annotateUnavailable',
          ),
          { tone: 'warning' },
        );
      }
    },
    [setCapture, t, wrapperRef],
  );
  const cancel = useCallback(() => finish(false), [finish]);

  const recognizer = useMemo<
    PointerRecognizer<PointerEvent, CanvasPointerRouterContext>
  >(
    () => ({
      id: 'annotate',
      canClaim: (event) =>
        event.pointerType === 'mouse' &&
        event.isPrimary &&
        event.button === 0 &&
        !sessionRef.current &&
        useToolStore.getState().pendingNodeType === null &&
        readTool() === 'annotate' &&
        canStartRetainedSelectionMove(event.target as Element | null),
      onDown: (event, ctx) => {
        const start = { x: event.clientX, y: event.clientY };
        if (!beginCanvasGesture('annotate', event.pointerId, 'mouse', start)) {
          return 'pass';
        }
        sessionRef.current = {
          pointerId: event.pointerId,
          nodeId: annotatableNodeAt(event),
          start,
          cursor: start,
        };
        suppressClick();
        ctx.wrapper.setPointerCapture(event.pointerId);
        // Keep the compatibility mousedown from selecting or dragging.
        event.preventDefault();
        event.stopPropagation();
        return 'claim';
      },
      onMove: (event) => {
        const session = sessionRef.current;
        if (!session || session.pointerId !== event.pointerId) return;
        event.preventDefault();
        event.stopPropagation();
        if (!(event.buttons & 1)) {
          cancel();
          return;
        }
        session.cursor = { x: event.clientX, y: event.clientY };
        if (!session.nodeId) return;
        const box = boxBetween(session.start, session.cursor);
        setPreview(isClickSized(box) ? null : box);
      },
      onUp: (event) => {
        const session = sessionRef.current;
        if (
          !session ||
          session.pointerId !== event.pointerId ||
          event.button !== 0
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        session.cursor = { x: event.clientX, y: event.clientY };
        finish(readTool() === 'annotate');
      },
      onCancel: cancel,
    }),
    [cancel, finish, readTool, suppressClick],
  );

  // Escape abandons a rectangle in progress; with nothing in progress and no
  // form open it leaves the tool.
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (sessionRef.current) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
        return;
      }
      if (usePendingAnnotation.getState().capture) return;
      // Only an Escape addressed to the Canvas itself leaves the tool; a
      // menu, dialog or editor elsewhere keeps its own Escape.
      const target = event.target as Element | null;
      const wrapper = wrapperRef.current;
      if (
        target !== document.body &&
        !(wrapper && target && wrapper.contains(target))
      ) {
        return;
      }
      if (target?.closest('input, textarea, [contenteditable="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      useToolStore.getState().chooseCanvasTool('select', false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, cancel, wrapperRef]);

  // Leaving the tool or the Space abandons a gesture and an unconfirmed form.
  useEffect(() => {
    if (active) return;
    cancel();
    setCapture(null);
  }, [active, cancel, setCapture]);
  useEffect(() => {
    cancel();
    setCapture(null);
  }, [cancel, scopeKey, setCapture]);

  const dismiss = useCallback(() => setCapture(null), [setCapture]);
  return { recognizer, preview, capture, dismiss, cancel };
}
