// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Compartment, StateEffect } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { MessageSquare } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/Common/Button';
import { cn } from '@/components/Common/cn';
import { FloatingToolbar } from '@/components/Common/FloatingToolbar';
import { Popover } from '@/components/Common/Popover';
import { toast } from '@/components/Common/Toast';
import { FragmentSelectionActions } from '@/components/Messages/AIMessage/FragmentSelectionActions';
import {
  PreviewCommentEditor,
  type PreviewCommentCapture,
} from '@/components/Messages/PreviewCommentEditor';
import { usePressSettledIsNotMouse } from '@/hooks/useInputMode';
import { useTrackAttention } from '@/hooks/useTrackAttention';
import { useAnyGlobalModalOpen } from '@/store/globalModalUi';
import { addSpaceNode } from '@/store/spaceDocumentStore';
import { copyToClipboard } from '@/utils/io/clipboard';
import { releaseAnchor } from '@/utils/pointerAnchor';
import { resolveDockBoundary } from '@/utils/selectionDock';
import { trackTextSelectionGesture } from '@/utils/textSelectionGesture';

import type { FileReadResult } from '@huabu/shared';
import type { RefObject } from 'react';

import '@/components/Panels/Canvas/FloatingToolbars/NodeToolbar.css';

export function captureFileComment(
  view: EditorView,
  source: { canvasId: string; nodeId?: string; agentletId: string },
  file: FileReadResult,
): PreviewCommentCapture | null {
  const { doc, selection } = view.state;
  if (doc.toString() !== file.text.replace(/\r\n?/g, '\n')) return null;
  if (selection.ranges.length !== 1 || selection.main.empty) return null;
  const { from, to } = selection.main;
  const text = doc.sliceString(from, to);
  if (!text.trim()) return null;
  const rect = view.coordsAtPos(selection.main.head);
  const start = view.coordsAtPos(from, 1);
  const end = view.coordsAtPos(to, -1);
  if (!rect) return null;
  return {
    selection: {
      text,
      contextBefore: doc.sliceString(Math.max(0, from - 40), from),
      contextAfter: doc.sliceString(to, Math.min(doc.length, to + 40)),
      position: { x: rect.right, y: rect.bottom },
      selectionRect:
        start && end
          ? new DOMRect(
              Math.min(start.left, end.left),
              Math.min(start.top, end.top),
              Math.max(start.right, end.right) - Math.min(start.left, end.left),
              Math.max(start.bottom, end.bottom) - Math.min(start.top, end.top),
            )
          : undefined,
    },
    source: {
      kind: 'file-reference',
      ...source,
      path: file.path,
      contentVersion: file.contentVersion,
      offsetUnit: 'utf-16',
      from,
      to,
      loadedLength: doc.length,
      complete: !file.nextCursor,
    },
  };
}

export function FileCommentActions({
  view,
  surfaceRef,
  boundaryRef,
  canvasId,
  nodeId,
  agentletId,
  file,
  disabled,
}: {
  view: EditorView | null;
  surfaceRef: RefObject<HTMLElement | null>;
  boundaryRef?: RefObject<HTMLElement | null>;
  canvasId: string;
  /** Absent when the file is previewed without a node in the Space. */
  nodeId?: string;
  agentletId: string;
  file: FileReadResult | null;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const compartment = useRef(new Compartment()).current;
  const [selection, setSelection] = useState<PreviewCommentCapture | null>(
    null,
  );
  const [capture, setCapture] = useState<PreviewCommentCapture | null>(null);
  const [engaged, setEngaged] = useState(true);
  const [dismissed, setDismissed] = useState(false);
  const modalOpen = useAnyGlobalModalOpen();
  const toolbarOpen = Boolean(
    selection && !capture && !disabled && engaged && !modalOpen && !dismissed,
  );
  const docked = usePressSettledIsNotMouse(toolbarOpen || Boolean(capture));
  const activeBoundary = (boundaryRef ?? surfaceRef).current;
  const readSelection = () =>
    view && file && !disabled
      ? captureFileComment(view, { canvasId, nodeId, agentletId }, file)
      : null;
  const clearSelection = () => {
    if (view) {
      view.dispatch({ selection: { anchor: view.state.selection.main.head } });
    }
    setSelection(null);
  };
  useTrackAttention(
    (target) => surfaceRef.current?.contains(target) ?? false,
    setEngaged,
  );
  useEffect(() => {
    setSelection(null);
    if (!view || !file || disabled) return;
    let active = true;
    let selecting = false;
    const update = () => {
      view.requestMeasure({
        key: compartment,
        read: () =>
          active && !selecting
            ? captureFileComment(view, { canvasId, nodeId, agentletId }, file)
            : null,
        write: (next) => {
          if (active && !selecting) setSelection(next);
        },
      });
    };
    const listener = EditorView.updateListener.of((event) => {
      if (event.selectionSet || event.docChanged) setDismissed(false);
      if (event.selectionSet || event.docChanged || event.geometryChanged)
        update();
    });
    view.dispatch({
      effects:
        compartment.get(view.state) === undefined
          ? StateEffect.appendConfig.of(compartment.of(listener))
          : compartment.reconfigure(listener),
    });
    update();
    const stopGesture = trackTextSelectionGesture(
      view.dom,
      () => {
        selecting = true;
        setSelection(null);
      },
      () => {
        selecting = false;
        update();
      },
    );
    const onScroll = () => setSelection(null);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      active = false;
      stopGesture();
      view.dispatch({ effects: compartment.reconfigure([]) });
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [view, file, disabled, canvasId, nodeId, agentletId, compartment]);

  return (
    <>
      {selection &&
      !capture &&
      !disabled &&
      engaged &&
      !modalOpen &&
      !dismissed ? (
        <Popover
          position={selection.selection.position}
          referenceRect={
            docked
              ? undefined
              : releaseAnchor(selection.selection.selectionRect)
          }
          dock={
            docked
              ? { avoidRect: selection.selection.selectionRect }
              : undefined
          }
          placement="bottom-start"
          className={cn(
            'selection-context-toolbar border-0 bg-transparent p-0 shadow-none',
            docked && 'flex-nowrap items-center',
          )}
          boundary={
            docked ? resolveDockBoundary(activeBoundary) : activeBoundary
          }
          onDismiss={() => setDismissed(true)}
        >
          <FloatingToolbar className="canvas-context-toolbar">
            <FragmentSelectionActions
              onCopy={async () => {
                const next = readSelection();
                if (!next)
                  throw new Error(t('messages.commentSelectionUnavailable'));
                await copyToClipboard(next.selection.text);
              }}
              onCopied={clearSelection}
              saveAsNoteDisabled={!canvasId}
              onSaveAsNote={() => {
                if (!canvasId) return;
                const next = readSelection();
                if (!next) {
                  toast(t('messages.commentSelectionUnavailable'), {
                    tone: 'warning',
                  });
                  setSelection(null);
                  return;
                }
                addSpaceNode(canvasId, {
                  nodeType: 'note',
                  data: {
                    content: next.selection.text,
                    origin: { type: 'user-excerpt', excerptFromNodeId: nodeId },
                  },
                });
                clearSelection();
              }}
            />
          </FloatingToolbar>
          <FloatingToolbar className="canvas-context-toolbar">
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              title={t('messages.fragmentComment')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const next = readSelection();
                if (!next) {
                  toast(t('messages.commentSelectionUnavailable'), {
                    tone: 'warning',
                  });
                  setSelection(null);
                  return;
                }
                // The toolbar is hidden while the form is open; the form takes
                // the place it had, anchored by the same rule.
                setCapture({
                  ...next,
                  selection: {
                    ...next.selection,
                    selectionRect: releaseAnchor(next.selection.selectionRect),
                  },
                });
              }}
            >
              <MessageSquare />
            </Button>
          </FloatingToolbar>
        </Popover>
      ) : null}
      {capture ? (
        <PreviewCommentEditor
          capture={capture}
          boundary={activeBoundary}
          onDismiss={() => {
            setCapture(null);
            setDismissed(true);
          }}
        />
      ) : null}
    </>
  );
}
