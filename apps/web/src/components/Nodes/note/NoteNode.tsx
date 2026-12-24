// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  type Node,
  type NodeProps,
  useStore,
  useStoreApi,
} from '@xyflow/react';
import clsx from 'clsx';
import { Download, Maximize2 } from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  lazy,
  Suspense,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { nodeRevisionOf } from '@huabu/shared/canvas-engine';

import { DropdownMenuItem } from '@/components/Common/DropdownMenu';
import { FloatingToolbar } from '@/components/Common/FloatingToolbar';
import {
  MilkdownPreview,
  type MilkdownPreviewSelection,
} from '@/components/Milkdown/MilkdownPreview';
import { NoteAnnotationMarks } from '@/components/Panels/Canvas/annotate/AnnotationMarks';
import { canvasReadability } from '@/config/canvasReadability';
import { useIsNotMouse } from '@/hooks/useInputMode';
import { useNodePresentation } from '@/hooks/useNodePresentation';
import { useEditLockHolder } from '@/store/canvasPresence/editLock';
import useCanvasStore, { selectCanWriteCanvas } from '@/store/canvasStore';
import { useGesturePreviewStore } from '@/store/gesturePreviewStore';
import { useNoteImageSizes } from '@/store/noteImageSizesStore';
import { openPreviewNode } from '@/store/previewWorkspace/actions';
import { useToolStore } from '@/store/toolStore';
import {
  canMoveHuabuPayload,
  canReadHuabuPayload,
  getHuabuPayload,
} from '@/utils/io/dragDrop';
import { triggerNoteDownload } from '@/utils/io/nodeDownload';
import { dragPayloadToMarkdown } from '@/utils/io/payloadToMarkdown';
import { parseNodeReferenceHref } from '@/utils/nodeDeepLink';
import { openDocumentLink } from '@/utils/openDocumentLink';
import { isMac } from '@/utils/platform';

import { MissingFileBanner } from '../MissingFileBanner';
import { NodeWrapper } from '../NodeWrapper';
import { useTrackNoteFixedHeight } from './heightMemory';
import { NoteContentViewport } from './NoteContentViewport';
import { NOTE_SURFACE_DESIGN_CONFIG } from './noteDesign';
import {
  canScrollNote,
  containNoteWheel,
  noteScrollIndicator,
} from './noteScroll';
import { NoteTruncationOverlay } from './NoteTruncationOverlay';
import { previewDesign, screenTitleFont } from '../design/farZoomDesign';
import { NODE_TYPOGRAPHY } from '../design/nodeTypography';
import { useFrameSuppressed } from '../frame/FrameZoomContext';
import { useDeferredHydration } from '../shared/nodeHydrationScheduler';
import { selectSelectedCount } from '../shared/selectedCount';

import type { CanvasNoteNodeData } from '../types';

export type NoteNodeType = Node<CanvasNoteNodeData, 'note'>;

const Comment = lazy(async () => ({
  default: (await import('@/components/Messages/SelectionCommentAction'))
    .SelectionCommentAction,
}));

function readableSize(native: number, floor: number) {
  return `max(${native}px, calc(${floor} * var(--note-screen-px)))`;
}

const typography = {
  '--node-h2-size': readableSize(
    NODE_TYPOGRAPHY.h2.size,
    canvasReadability.heading,
  ),
  '--node-h3-size': `max(${NODE_TYPOGRAPHY.h3.size}px, var(--node-body-size))`,
  '--node-h4-size': 'var(--node-body-size)',
  '--node-h5-size': 'var(--node-body-size)',
  '--node-h6-size': 'var(--node-body-size)',
  '--node-body-size': readableSize(
    NODE_TYPOGRAPHY.noteBody.size,
    canvasReadability.body,
  ),
};

function ZoomedTruncationOverlay() {
  const scale = useStore((s) => Math.min(3, Math.max(1, 1 / s.transform[2])));
  return <NoteTruncationOverlay counterZoomScale={scale} />;
}

/**
 * Join an existing note's Markdown with a newly-inserted Markdown
 * snippet, preserving block boundaries. Ensures the new snippet
 * starts on a fresh paragraph:
 *  - empty target → just the snippet (trimmed)
 *  - target ends with a blank line → single `\n` separator
 *  - otherwise → `\n\n` separator
 *
 * Trailing whitespace on the existing content is preserved so the
 * user's intentional spacing isn't clobbered.
 */
function appendMarkdownBlock(existing: string, snippet: string): string {
  const trimmedSnippet = snippet.trim();
  if (trimmedSnippet === '') return existing;
  if (existing === '') return trimmedSnippet;
  // Already ends with a blank-line separator (e.g. "foo\n\n").
  if (/\n\s*\n\s*$/.test(existing)) return existing + trimmedSnippet;
  // Ends with a single newline → add one more to make a blank line.
  if (existing.endsWith('\n')) return existing + '\n' + trimmedSnippet;
  return existing + '\n\n' + trimmedSnippet;
}

export const NoteNode = memo(
  ({ id, data, selected, width, height }: NodeProps<NoteNodeType>) => {
    const { t } = useTranslation();
    const updateNodeData = useCanvasStore((s) => s.updateNodeData);
    const canWrite = useCanvasStore(selectCanWriteCanvas);
    const moveNoteBlockIntoNote = useCanvasStore(
      (s) => s.moveNoteBlockIntoNote,
    );
    // Needed to resolve artifact-key image srcs (e.g. `art_xxx.png`)
    // into fetchable HTTP URLs before they're written into the note's
    // markdown — without it the inserted `<img>` would silently fail
    // to load.
    const canvasId = useCanvasStore((s) => s.canvasId);
    const noteImageSizes = useNoteImageSizes(canvasId ?? undefined);
    const presentation = useNodePresentation(id, 'note', 'none');
    const suppressed = useFrameSuppressed(id);
    const visible = !suppressed && presentation.isVisible;
    const selectedCount = useCanvasStore((s) => selectSelectedCount(s.nodes));
    const [selection, setSelection] = useState<MilkdownPreviewSelection | null>(
      null,
    );
    const [commenting, setCommenting] = useState(false);
    const [scrollTop, setScrollTop] = useState(0);
    const exposed = visible && !data.contentMissing;
    const scrollingEnabled = canScrollNote({
      selected: selected === true,
      selectedCount,
      bodyVisible: exposed,
      missing: data.contentMissing === true,
    });
    const scrollViewportRef = useRef<HTMLDivElement>(null);
    const isNotMouse = useIsNotMouse();
    const readingRequested = useGesturePreviewStore(
      (s) => s.noteReadingNodeId === id,
    );
    const touchReading = readingRequested && scrollingEnabled && isNotMouse;
    const preserveReadingOffset = useRef(false);

    useLayoutEffect(() => {
      if (touchReading) preserveReadingOffset.current = true;
      if (!isNotMouse) preserveReadingOffset.current = false;
      if (readingRequested && !touchReading) {
        useGesturePreviewStore.setState({ noteReadingNodeId: null });
      }
    }, [touchReading, readingRequested, isNotMouse]);

    useEffect(
      () => () => {
        if (useGesturePreviewStore.getState().noteReadingNodeId === id) {
          useGesturePreviewStore.setState({ noteReadingNodeId: null });
        }
      },
      [id],
    );

    useLayoutEffect(() => {
      const viewport = scrollViewportRef.current;
      if (!scrollingEnabled) {
        if (!preserveReadingOffset.current || !exposed) {
          if (viewport) viewport.scrollTop = 0;
          setScrollTop(0);
        }
        return;
      }
      if (!viewport) return;
      viewport.addEventListener('wheel', containNoteWheel, {
        capture: true,
        passive: true,
      });
      return () =>
        viewport.removeEventListener('wheel', containNoteWheel, {
          capture: true,
        });
    }, [scrollingEnabled, exposed, isNotMouse]);

    const previewHostRef = useRef<HTMLDivElement>(null);

    const [hostHeight, setHostHeight] = useState(0);
    const [contentHeight, setContentHeight] = useState(0);
    const hydrated = useDeferredHydration(!exposed, true) && exposed;
    const selectTool = useToolStore((s) => s.mouseToolPreference === 'select');
    const selectable = scrollingEnabled && !isNotMouse && selectTool;
    useEffect(() => {
      if (!hydrated || (!selectable && !commenting)) setSelection(null);
      if (!hydrated) setCommenting(false);
    }, [hydrated, selectable, commenting]);
    const flow = useStoreApi();
    useLayoutEffect(() => {
      if (!selection || commenting) return;
      return flow.subscribe(({ transform }, previous) => {
        if (transform.some((value, i) => value !== previous.transform[i]))
          setSelection(null);
      });
    }, [flow, selection, commenting]);
    useLayoutEffect(() => {
      const host = previewHostRef.current;
      if (!host || !hydrated) return;
      for (const [name, value] of Object.entries(typography))
        host.style.setProperty(name, value);
      const update = (zoom: number) => {
        host.style.setProperty('--note-screen-px', `${1 / zoom}px`);
        const title = screenTitleFont(zoom);
        host.style.setProperty('--node-title-size', `${title / zoom}px`);
        const { borderWidth, contentPaddingBlock, contentPaddingInline } =
          NOTE_SURFACE_DESIGN_CONFIG;
        const preview = previewDesign(
          Math.max(0, (width ?? 0) - 2 * borderWidth) * zoom,
          Math.max(0, (height ?? 0) - 2 * borderWidth) * zoom,
          title,
        );
        // At native scale the document must still match its offscreen measurer.
        const floor = preview.descriptionFont / NODE_TYPOGRAPHY.noteBody.size;
        const native = Math.min(1, Math.max(0, (zoom - floor) / (1 - floor)));
        const blend = (screen: number, original: number) =>
          `${((1 - native) * screen) / zoom + native * original}px`;
        host.style.paddingInline = blend(
          preview.labelInsetInline,
          contentPaddingInline,
        );
        host.style.paddingBlock = blend(
          preview.labelInset,
          contentPaddingBlock,
        );
        host.style.setProperty(
          '--node-title-weight',
          String(
            zoom >= 1 ? NODE_TYPOGRAPHY.title.weight : preview.labelWeight,
          ),
        );
        host.style.setProperty(
          '--node-title-line',
          blend(
            preview.labelLine,
            NODE_TYPOGRAPHY.title.size * NODE_TYPOGRAPHY.title.lineHeight,
          ),
        );
        host.style.setProperty(
          '--node-body-line',
          blend(
            preview.descriptionLine,
            NODE_TYPOGRAPHY.noteBody.size * NODE_TYPOGRAPHY.noteBody.lineHeight,
          ),
        );
      };
      update(flow.getState().transform[2]);
      return flow.subscribe((state, previous) => {
        if (state.transform[2] !== previous.transform[2])
          update(state.transform[2]);
      });
    }, [flow, hydrated, width, height]);
    // Responsive measurements are scroll metrics, never intrinsic height hints.
    useEffect(() => {
      const host = previewHostRef.current;
      const viewport = scrollViewportRef.current;
      if (!host || !viewport || !hydrated) return;
      const measure = () => {
        setContentHeight(viewport.scrollHeight);
        setHostHeight(viewport.clientHeight);
      };
      const ro = new ResizeObserver(measure);
      ro.observe(host);
      ro.observe(viewport);
      measure();
      return () => ro.disconnect();
    }, [hydrated, data.contentMissing, scrollingEnabled]);

    // Session-scoped memory of "last pinned height" for this note. Lets a
    // "fixed → auto → fixed" round-trip restore the previous size instead
    // of snapping to the current rendered measurement. The hook owns the
    // recording side; `setNoteHeightMode` (called by every toggle entry
    // point) reads from the same shared map.
    useTrackNoteFixedHeight(id);

    const NoteActions = (
      <FloatingToolbar.ActionButton
        title={t('node.expand')}
        onClick={(e) => {
          e.stopPropagation();
          openPreviewNode(id);
        }}
      >
        <Maximize2 />
      </FloatingToolbar.ActionButton>
    );

    const markdown = typeof data.content === 'string' ? data.content : '';
    const isTruncated =
      contentHeight > 0 && hostHeight > 0 && contentHeight - hostHeight > 1;
    const scrollIndicator = touchReading
      ? noteScrollIndicator(scrollTop, hostHeight, contentHeight)
      : null;
    useLayoutEffect(() => {
      const viewport = scrollViewportRef.current;
      if (
        readingRequested &&
        viewport &&
        viewport.scrollHeight <= viewport.clientHeight + 1
      ) {
        useGesturePreviewStore.setState({ noteReadingNodeId: null });
      }
    }, [readingRequested, contentHeight, hostHeight]);

    // A missing sidecar is a write barrier even if stale content remains in
    // memory, so never expose editing or drop targets while it is absent.
    const isContentMissing = data.contentMissing === true;

    // ── Drop target: accept Huabu payloads (note blocks from
    // chat / other notes, image cards, web cards) and append the
    // payload's Markdown to this note's content. Locked notes opt
    // out so the gesture falls through to canvas's "create new
    // node" handler instead.
    // Another page editing this note also opts it out: a block appended
    // here would be saved against a body that page is about to replace.
    const editedElsewhere = useEditLockHolder(id) !== null;
    const isReadOnly = !canWrite || editedElsewhere;
    // We use a small counter to track dragenter / dragleave events so
    // hovering between child elements doesn't flicker the highlight.
    const dragCounterRef = useRef(0);
    const [isDropTarget, setIsDropTarget] = useState(false);
    // The card has no host navigation of its own: only in-app node links are
    // routed, every other link keeps opening externally.
    const handleCardLinkClick = useCallback((href: string) => {
      if (parseNodeReferenceHref(href, window.location.origin)) {
        openDocumentLink(href);
      } else {
        window.open(href, '_blank', 'noopener,noreferrer');
      }
    }, []);

    const handleNoteDragEnter = useCallback(
      (e: React.DragEvent) => {
        if (isReadOnly) return;
        if (!canReadHuabuPayload(e.dataTransfer)) return;
        dragCounterRef.current += 1;
        if (dragCounterRef.current === 1) setIsDropTarget(true);
      },
      [isReadOnly],
    );
    const handleNoteDragOver = useCallback(
      (e: React.DragEvent) => {
        if (isReadOnly) return;
        if (!canReadHuabuPayload(e.dataTransfer)) return;
        e.preventDefault();
        // Prevent the canvas-level `onDragOver` from also marking this
        // event as a "create new node" candidate — we are claiming
        // this gesture for "insert into this note".
        e.stopPropagation();
        // Platform-aware copy modifier: macOS uses Option (matches
        // Finder), Windows/Linux uses Ctrl (matches Explorer). Cmd is
        // deliberately NOT honored on macOS — the OS reserves Cmd for
        // a system-level drag operation, and reading it here would
        // conflict with the NSDragOperation and cause `drop` to never
        // fire (the gesture silently aborts).
        const isCopyModifier = isMac ? e.altKey : e.ctrlKey;
        const canMove = canMoveHuabuPayload(e.dataTransfer);
        e.dataTransfer.dropEffect =
          canMove && !isCopyModifier ? 'move' : 'copy';
      },
      [isReadOnly],
    );
    const handleNoteDragLeave = useCallback(
      (e: React.DragEvent) => {
        if (isReadOnly) return;
        if (!canReadHuabuPayload(e.dataTransfer)) return;
        dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
        if (dragCounterRef.current === 0) setIsDropTarget(false);
      },
      [isReadOnly],
    );
    const resetDragState = useCallback(() => {
      dragCounterRef.current = 0;
      setIsDropTarget(false);
    }, []);
    const handleNoteDrop = useCallback(
      (e: React.DragEvent) => {
        if (isReadOnly || !selectCanWriteCanvas(useCanvasStore.getState()))
          return;
        if (!canReadHuabuPayload(e.dataTransfer)) return;
        const payload = getHuabuPayload(e.dataTransfer);
        if (!payload) {
          resetDragState();
          return;
        }
        // Block dragged from this same note → ignore; let Crepe's
        // own block-handle / canvas-level handler decide. (Dropping
        // a note back onto its own tile is meaningless.)
        if (payload.kind === 'note' && payload.data.sourceNodeId === id) {
          resetDragState();
          return;
        }

        const snippet = dragPayloadToMarkdown(payload, { canvasId });
        if (!snippet) {
          resetDragState();
          return;
        }

        // Claim the gesture so the canvas's `onDrop` doesn't also fire
        // and create a brand-new note next to us.
        e.preventDefault();
        e.stopPropagation();

        const currentContent =
          typeof data.content === 'string' ? data.content : '';
        const targetContentAfterInsert = appendMarkdownBlock(
          currentContent,
          snippet,
        );

        const isCopyModifier = isMac ? e.altKey : e.ctrlKey;
        const sourceNodeId =
          payload.kind === 'note' ? payload.data.sourceNodeId : undefined;
        const sourceContentAfterMove =
          payload.kind === 'note'
            ? payload.data.sourceContentAfterMove
            : undefined;
        const canMove =
          typeof sourceNodeId === 'string' &&
          typeof sourceContentAfterMove === 'string';

        if (canMove && !isCopyModifier) {
          // Atomic cross-note move: one undo entry covers both source
          // and target updates.
          moveNoteBlockIntoNote({
            sourceNodeId: sourceNodeId as string,
            sourceContentAfterMove: sourceContentAfterMove as string,
            targetNodeId: id,
            targetContentAfterInsert,
          });
        } else {
          // COPY (modifier held) or external source (chat / image /
          // web) → only the target gets a content patch.
          updateNodeData(id, { content: targetContentAfterInsert });
        }

        resetDragState();
      },
      [
        canvasId,
        data.content,
        id,
        isReadOnly,
        moveNoteBlockIntoNote,
        resetDragState,
        updateNodeData,
      ],
    );

    const handleDownload = useCallback(() => {
      triggerNoteDownload({
        content: typeof data.content === 'string' ? data.content : '',
        label: data.label,
        missing: isContentMissing,
      });
    }, [data.content, data.label, isContentMissing]);

    return (
      <NodeWrapper
        id={id}
        data={data}
        type={'note'}
        selected={selected}
        actions={isContentMissing ? undefined : NoteActions}
        overflow={
          isContentMissing ? undefined : (
            <DropdownMenuItem icon={<Download />} onClick={handleDownload}>
              {t('node.download')}
            </DropdownMenuItem>
          )
        }
        keepAspectRatio={false}
        fillColor={isDropTarget ? 'var(--info-bg)' : undefined}
        className={clsx(
          'huabu-note-surface',
          isDropTarget &&
            'ring-info ring-4 [--note-surface-background:var(--info-bg)]',
        )}
      >
        {isContentMissing ? (
          <MissingFileBanner nodeId={id} name={data?.label} />
        ) : (
          <>
            <div
              className="relative h-full w-full overflow-hidden"
              onDragEnter={handleNoteDragEnter}
              onDragOver={handleNoteDragOver}
              onDragLeave={handleNoteDragLeave}
              onDrop={handleNoteDrop}
            >
              <NoteContentViewport
                scrollingEnabled={scrollingEnabled}
                nativeScrollbarVisible={scrollingEnabled && !isNotMouse}
                touchReading={touchReading}
                viewportRef={scrollViewportRef}
                contentHostRef={previewHostRef}
                onScroll={(event) =>
                  setScrollTop(event.currentTarget.scrollTop)
                }
              >
                {hydrated && (
                  <MilkdownPreview
                    previewMode
                    markdown={markdown}
                    mermaidMode="render-only"
                    linkActivation="modifier"
                    noteImageSizes={noteImageSizes ?? null}
                    onLinkClick={handleCardLinkClick}
                    onTextSelection={
                      selectable && !commenting ? setSelection : undefined
                    }
                    canvasId={canvasId ?? undefined}
                    className={clsx(
                      'w-full',
                      selectable
                        ? 'nodrag select-text'
                        : 'pointer-events-none select-none',
                    )}
                  />
                )}
                {visible && (
                  <div aria-hidden className="note-preview-loading" />
                )}
                {hydrated &&
                  (selectable || commenting) &&
                  selection?.selectionRect &&
                  canvasId &&
                  createPortal(
                    <div
                      className="nodrag bg-surface shadow-bottom fixed z-50 rounded-md"
                      style={{
                        left: selection.selectionRect.left,
                        top: Math.max(0, selection.selectionRect.top - 36),
                      }}
                    >
                      <Suspense fallback={null}>
                        <Comment
                          canvasId={canvasId}
                          boundary={scrollViewportRef.current}
                          selectionRect={selection.selectionRect}
                          capture={() => ({
                            quote: selection.text,
                            contextBefore: selection.contextBefore,
                            contextAfter: selection.contextAfter,
                            source: {
                              kind: 'note',
                              canvasId,
                              nodeId: id,
                              snapshotRevision: nodeRevisionOf({
                                content: selection.sourceMarkdown,
                              }),
                            },
                          })}
                          onEditingChange={setCommenting}
                          onDismiss={() => {
                            document.getSelection()?.removeAllRanges();
                            setSelection(null);
                          }}
                        />
                      </Suspense>
                    </div>,
                    document.body,
                  )}
                {hydrated ? (
                  <NoteAnnotationMarks
                    canvasId={canvasId}
                    nodeId={id}
                    hostRef={previewHostRef}
                    revision={markdown}
                  />
                ) : null}
              </NoteContentViewport>
              {touchReading && (
                <span role="status" className="sr-only">
                  {t('node.noteTouchReading')}
                </span>
              )}
              {scrollIndicator && (
                <div
                  data-note-touch-scrollbar
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-2 right-0.5 z-10 w-1"
                >
                  <div
                    className="bg-fg-subtle/45 absolute w-full rounded-full"
                    style={scrollIndicator}
                  />
                </div>
              )}
              {isTruncated && contentHeight - hostHeight - scrollTop > 1 && (
                <ZoomedTruncationOverlay />
              )}
            </div>
          </>
        )}
      </NodeWrapper>
    );
  },
);
