// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/components/Common/Toast';
import { releaseNotePassage } from '@/components/Nodes/note/notePassage';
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
  notePassageStart,
  noteTextAt,
  noteTextRects,
  type AnnotationOutcome,
} from './annotationCapture';
import { boxBetween, isClickSized, type Box } from './annotationGeometry';
import { usePendingAnnotation } from './annotationMarkStore';
import { captureWebAnnotation } from './webAnnotationCapture';

import type { PassageStart } from '@/components/Milkdown/createMilkdown';
import type { CanvasPointerRouterContext } from '@/handler/canvasPointerRouterContext';
import type { PointerRecognizer } from '@/handler/pointerRouter';
import type { CanvasTool } from '@/store/toolStore';
import type { RefObject } from 'react';

interface AnnotateSession {
  pointerId: number;
  /** The Image, Note or Web node that owns this gesture; null presses are swallowed. */
  nodeId: string | null;
  start: { x: number; y: number };
  cursor: { x: number; y: number };
  /**
   * Set when the press landed on text in a Note: where in its document. The
   * gesture then picks the passage from there to the pointer, as dragging
   * over text does, not a rectangle.
   */
  passageStart: PassageStart | null;
}

const ANNOTATABLE = new Set(['image', 'note', 'web']);
/** How far the pointer may move over text and still be clicking. */
const CLICK_SLOP_PX = 4;
/** Nodes a press passes through to reach what they are drawn over. */
const SEE_THROUGH = new Set(['sketch', 'frame']);

/** The Image, Note or Web node a press refers to, or null when it refers to none. */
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

const nodeElementOf = (nodeId: string) =>
  document.querySelector(`.react-flow__node[data-id="${CSS.escape(nodeId)}"]`);

function captureAt(
  nodeId: string,
  area: Box,
  start: { x: number; y: number },
  passage: { start: PassageStart; end: { x: number; y: number } } | undefined,
): AnnotationOutcome {
  const { nodes, canvasId } = useCanvasStore.getState();
  const node = nodes.find((entry) => entry.id === nodeId);
  const nodeElement = nodeElementOf(nodeId);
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
      passage,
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
 * The Annotate tool's pointer gesture. A press on an Image, a Note card or a
 * Web node's live page starts a rectangle; releasing it yields what the
 * rectangle points at, for the comment form. A click on an Image points at
 * the whole image; a click on a Note or a Web node selects it so it can be
 * scrolled. A Web node's page answers for itself, so its rectangle is
 * resolved after the release. Every press the tool owns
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
  // The rectangle in progress, or the lines of the passage being picked.
  const [preview, setPreview] = useState<Box | Box[] | null>(null);
  // The open form's annotation is shared so its node can mark what it points at.
  const capture = usePendingAnnotation((state) => state.capture);
  const setCapture = usePendingAnnotation((state) => state.set);
  const sessionRef = useRef<AnnotateSession | null>(null);
  // Counts presses and cancellations: a page that answers after either is
  // answering a rectangle nobody is waiting on.
  const generation = useRef(0);
  const suppressClick = useAreaSelectionClickGuard(wrapperRef, scopeKey);

  const finishGesture = useCallback(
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
      const owner = canvas.nodes.find((node) => node.id === session.nodeId);
      // A passage is picked along a line as well as across lines, so it is
      // a click only when the pointer has barely moved.
      const clicked =
        session.passageStart !== null
          ? Math.hypot(
              session.cursor.x - session.start.x,
              session.cursor.y - session.start.y,
            ) < CLICK_SLOP_PX
          : isClickSized(area);
      if (clicked && (owner?.type === 'note' || owner?.type === 'web')) {
        // A Note or a page is pointed at with a rectangle. A click selects
        // it, as it does under Select, so it can be scrolled into place
        // without leaving the tool.
        canvas.selectNodes([session.nodeId]);
        return;
      }
      const report = (outcome: AnnotationOutcome) => {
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
      };
      if (owner?.type === 'web') {
        const nodeElement = document.querySelector(
          `.react-flow__node[data-id="${CSS.escape(session.nodeId)}"]`,
        );
        if (!nodeElement || !canvas.canvasId) {
          report({ kind: 'unavailable' });
          return;
        }
        // The rectangle stays drawn while the page answers.
        const asked = generation.current;
        setPreview(area);
        const label = (owner.data as { label?: string }).label?.trim();
        void captureWebAnnotation({
          canvasId: canvas.canvasId,
          nodeId: session.nodeId,
          nodeElement,
          label: label || 'Web page',
          area,
        })
          .catch((): AnnotationOutcome => ({ kind: 'unavailable' }))
          .then((outcome) => {
            if (generation.current !== asked) return;
            setPreview(null);
            report(outcome);
          });
        return;
      }
      report(
        captureAt(
          session.nodeId,
          area,
          session.start,
          session.passageStart === null
            ? undefined
            : { start: session.passageStart, end: session.cursor },
        ),
      );
    },
    [setCapture, t, wrapperRef],
  );
  const finish = useCallback(
    (commit: boolean) => {
      const session = sessionRef.current;
      try {
        finishGesture(commit);
      } finally {
        if (session?.nodeId && session.passageStart !== null) {
          const node = nodeElementOf(session.nodeId);
          if (node) releaseNotePassage(node);
        }
      }
    },
    [finishGesture],
  );
  const cancel = useCallback(() => {
    // Also abandons a rectangle whose page has not answered yet.
    generation.current += 1;
    setPreview(null);
    finish(false);
  }, [finish]);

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
        // A page still answering an earlier rectangle is no longer waited on.
        generation.current += 1;
        const nodeId = annotatableNodeAt(event);
        const nodeElement = nodeId ? nodeElementOf(nodeId) : null;
        sessionRef.current = {
          pointerId: event.pointerId,
          nodeId,
          start,
          cursor: start,
          passageStart:
            nodeElement &&
            useCanvasStore.getState().nodes.find((node) => node.id === nodeId)
              ?.type === 'note' &&
            noteTextAt(nodeElement, start)
              ? notePassageStart(nodeElement, start)
              : null,
        };
        suppressClick();
        ctx.wrapper.setPointerCapture(event.pointerId);
        // The press is claimed without the browser's focus move, so focus would
        // stay on whatever held it (the toolbar, the page body). Keep it inside
        // the Canvas, as a Select press does, so Canvas keys such as Ctrl/Cmd
        // plus/minus keep working after pointing.
        if (!ctx.wrapper.contains(document.activeElement)) {
          ctx.wrapper.focus({ preventScroll: true });
        }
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
        if (session.passageStart !== null) {
          const nodeElement = nodeElementOf(session.nodeId);
          const lines = nodeElement
            ? noteTextRects(nodeElement, session.passageStart, session.cursor)
            : [];
          setPreview(lines.length ? lines : null);
          return;
        }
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

  // Nor is one that answers after the Canvas is gone.
  useEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );

  const dismiss = useCallback(() => setCapture(null), [setCapture]);
  return { recognizer, preview, capture, dismiss, cancel };
}
