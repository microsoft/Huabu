// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import clsx from 'clsx';
import { Highlighter, RefreshCw, Trash2 } from 'lucide-react';
import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Document } from 'react-pdf';

import { uploadImage } from '@/api/artifact';
import { Button } from '@/components/Common/Button';
import { Loading } from '@/components/Common/Loading';
import { toast } from '@/components/Common/Toast';
import { TextSelectionToolbar } from '@/components/Messages/TextSelectionToolbar';
import { FloatingDragHandle } from '@/components/Nodes/FloatingDragHandle';
import { containNoteWheel } from '@/components/Nodes/note/noteScroll';
import {
  usePreviewCanvasId,
  usePreviewCanWrite,
} from '@/components/Nodes/PreviewSpaceContext';
import { computeHighlightUpdate } from '@/handler/pdfHighlight/highlight';
import { handleCanvasNavigationKey } from '@/hooks/shortcuts/handleCanvasNavigationKey';
import { usePreviewScrollMemory } from '@/hooks/usePreviewScrollMemory';
import {
  loadDefaultAgentBinding,
  toastConversationStartError,
} from '@/store/acpProfilesStore';
import useCanvasStore from '@/store/canvasStore';
import { useChatStore } from '@/store/chatStore';
import { conversationViewForNode } from '@/store/conversationOwner';
import { usePanelStore } from '@/store/panelStore';
import { usePreviewSearchStore } from '@/store/previewSearchStore';
import {
  conversationInOtherGroup,
  findTabByTarget,
  groupOfTab,
  type PreviewTarget,
} from '@/store/previewWorkspace/model';
import {
  readPdfPreviewView,
  readPdfViewerMode,
  rememberPdfViewerMode,
} from '@/store/previewWorkspace/scrollMemory';
import { usePreviewWorkspaceStore } from '@/store/previewWorkspace/store';
import { addSpaceNode, getSpaceSnapshot } from '@/store/spaceDocumentStore';
import { useWorkspaceStore } from '@/store/workspaceStore';
import { setDragPayload } from '@/utils/io/dragDrop';
import { pageLifecycle } from '@/utils/pageLifecycle';
import { trackTextSelectionGesture } from '@/utils/textSelectionGesture';

import {
  isBrowserPdfViewerSupported,
  useBrowserPdfBlobUrl,
  usePdfBlobUrl,
  type PdfViewerMode,
} from './browserPdfViewer';
import {
  DEFAULT_PDF_PAGE_ASPECT_RATIO,
  updateRetainedPdfPages,
  updateVisiblePdfPages,
} from './pdfPageRendering';
import { NodeNotice } from '../NodeNotice';
import { PDFPageWithOverlay } from './PDFPageWithOverlay';
import {
  readPdfHighlightText,
  readPdfSelection,
  type PdfTextSelection,
} from './pdfSelection';
import { PDF_DOCUMENT_OPTIONS } from './pdfWorker';
import { usePdfDocumentLifecycle } from './usePdfDocumentLifecycle';
import {
  RegisterPdfPreviewSearch,
  usePdfPreviewSearch,
} from './usePdfPreviewSearch';
import { usePdfZoom } from './usePdfZoom';

import type { AreaCapturedEvent, NormalizedRect } from './PDFPageWithOverlay';
import type {
  ChatAttachment,
  PdfHighlight,
  QuotedComment,
} from '@huabu/shared';

type PendingCaptureDrag = {
  /** Text extracted from the captured region (empty string = none found) */
  text: string;
  imageUrl: string | null;
  capturing: boolean;
  position: { x: number; y: number };
  /** Which page the selection was drawn on (0-based) */
  pageIndex: number;
  /** The selection rectangle (normalized 0–1) to persist on the page */
  captureRect: NormalizedRect;
};

export interface PdfPreviewToolbarControls {
  effectiveViewerMode: PdfViewerMode;
  isBrowserMode: boolean;
  canUseBrowserViewer: boolean;
  toggleViewerMode: () => void;
  zoom: ReturnType<typeof usePdfZoom>;
  docLoaded: boolean;
  numPages: number | null;
  captureMode: boolean;
  canCapture: boolean;
  toggleCaptureMode: () => void;
}

export interface PdfPreviewCoreProps {
  /** Backing Space node ID when previewing a Space `pdf` or `fileReference` node. */
  nodeId?: string;
  searchNodeId?: string;
  scrollViewKey?: string;
  /** Preview Workspace target used to pair Area Capture attachments with an adjacent conversation. */
  previewTarget?: PreviewTarget;
  /** Stable identity for zoom/scroll memory, document lifecycle, and text indexing. */
  sourceKey: string;
  /** Whether a renderable PDF source is currently available. */
  hasSource: boolean;
  /** Override for search adapter source readiness (for example while an async fetch is in flight). */
  searchHasSource?: boolean;
  /** Eagerly loaded PDF Blob (for example from `deviceFileCache`). */
  blob?: Blob | null;
  /** Direct URL fallback for Built-in `react-pdf` before any Blob has been fetched. */
  builtInFallbackUrl?: string;
  /** Cache key scoping lazy Browser-viewer Blob fetches (`loadBrowserBlob`). */
  blobCacheKey?: string;
  /** Lazy Blob loader invoked only when Browser PDF viewer mode is active and `blob` is absent. */
  loadBrowserBlob?: (signal: AbortSignal) => Promise<Blob>;
  /** Optional React key prefix for `<Document>`. */
  documentKey?: string;
  /** External terminal error flag (offline device, encrypted PDF, etc.) that hides `<Document>`. */
  externalFailed?: boolean;
  /** Additional failure flag forwarded to search adapter without hiding `<Document>`. */
  searchFailed?: boolean;
  /** Render inline Retry error UI inside Built-in `<Document>` and Browser viewer. */
  showInlineRetryError?: boolean;
  onDocumentPassword?: () => void;
  onDocumentLoadError?: (error?: Error) => void;
  /** Accessible title for the embedded reader or Browser `<iframe>`. */
  title: string;
  /** Optional `aria-label` on non-embedded Built-in / Browser viewports. */
  viewportAriaLabel?: string;
  /** Whether Browser viewer mode can be offered when supported by the host browser. */
  browserViewerAllowed?: boolean;
  embedded?: boolean;
  interactive?: boolean;
  /** Mark root as `[data-search-renderer]` and viewport as `[data-preview-search-content]`. */
  searchRenderer?: boolean;
  /** Mark root as `[data-search-unavailable]` when preview loading failed. */
  searchUnavailable?: boolean;
  markdownContent?: string;
  scrollHeader?: ReactNode;
  renderHeader?: (controls: PdfPreviewToolbarControls) => ReactNode;
  emptyState?: ReactNode;
  pageGapClassName?: string;
  /** Build `QuotedComment['source']` for 1-based selected page numbers. */
  buildCommentSource?: (
    pages: number[],
    canvasId: string,
  ) => NonNullable<QuotedComment['source']> | null;
  /** Show Copy + Add as note actions in the text selection toolbar. */
  enableSaveSelectionAsNote?: boolean;
  /** Render the persistent highlight toggle button in the text selection toolbar. */
  showHighlightButton?: boolean;
  highlights?: PdfHighlight[];
  onHighlightsChange?: (highlights: PdfHighlight[]) => void;
  onSetCover?: (imageUrl: string) => void;
}

const EMPTY_HIGHLIGHTS: PdfHighlight[] = [];

export function PdfPreviewCore({
  nodeId,
  searchNodeId = nodeId,
  scrollViewKey,
  previewTarget,
  sourceKey,
  hasSource,
  searchHasSource = hasSource,
  blob = null,
  builtInFallbackUrl,
  blobCacheKey,
  loadBrowserBlob,
  documentKey,
  externalFailed = false,
  searchFailed = false,
  showInlineRetryError = false,
  onDocumentPassword,
  onDocumentLoadError,
  title,
  viewportAriaLabel,
  browserViewerAllowed = true,
  embedded = false,
  interactive = true,
  searchRenderer = false,
  searchUnavailable = false,
  markdownContent = '',
  scrollHeader,
  renderHeader,
  emptyState = null,
  pageGapClassName = 'gap-0',
  buildCommentSource,
  enableSaveSelectionAsNote = false,
  showHighlightButton = false,
  highlights = EMPTY_HIGHLIGHTS,
  onHighlightsChange,
  onSetCover,
}: PdfPreviewCoreProps) {
  const { t } = useTranslation();
  const canvasId = usePreviewCanvasId();
  const canWrite = usePreviewCanWrite();
  const panelStoreSelector = usePanelStore;
  const isStudio =
    typeof (panelStoreSelector as unknown) === 'function'
      ? panelStoreSelector((s) => s.isStudio)
      : Boolean(
          (
            panelStoreSelector as { getState?: () => { isStudio?: boolean } }
          ).getState?.()?.isStudio,
        );
  const canCapture = !embedded && canWrite && hasSource && !externalFailed;

  const canUseBrowserViewer =
    !embedded && browserViewerAllowed && isBrowserPdfViewerSupported();
  const [viewerMode, setViewerMode] = useState<PdfViewerMode>(
    () =>
      (!embedded ? readPdfViewerMode(scrollViewKey) : undefined) ?? 'built-in',
  );
  const prevScrollViewKeyRef = useRef(scrollViewKey);
  if (prevScrollViewKeyRef.current !== scrollViewKey) {
    prevScrollViewKeyRef.current = scrollViewKey;
    const savedMode = !embedded ? readPdfViewerMode(scrollViewKey) : undefined;
    setViewerMode(savedMode ?? 'built-in');
  }
  const effectiveViewerMode: PdfViewerMode = canUseBrowserViewer
    ? viewerMode
    : 'built-in';
  const isBrowserMode = effectiveViewerMode === 'browser';

  const requestBuiltInViewer = useCallback(() => {
    rememberPdfViewerMode(scrollViewKey, 'built-in');
    setViewerMode('built-in');
  }, [scrollViewKey]);

  const [failedSource, setFailedSource] = useState<string | null>(null);
  const internalLoadError = failedSource === sourceKey;
  const loadFailed = externalFailed || internalLoadError;
  const [loadAttempt, setLoadAttempt] = useState(0);

  const lazyBlobKey = `${blobCacheKey ?? sourceKey}\0${loadAttempt}`;
  const [lazyBlobState, setLazyBlobState] = useState<{
    key: string;
    blob: Blob;
  } | null>(null);
  const [browserErrorKey, setBrowserErrorKey] = useState<string | null>(null);
  const activeLazyBlob =
    lazyBlobState?.key === lazyBlobKey ? lazyBlobState.blob : null;
  const browserLoadError = browserErrorKey === lazyBlobKey;
  const effectiveBlob = blob ?? activeLazyBlob;

  useEffect(() => {
    if (
      !isBrowserMode ||
      !hasSource ||
      externalFailed ||
      effectiveBlob ||
      browserLoadError ||
      !loadBrowserBlob
    ) {
      return;
    }
    const controller = new AbortController();
    void loadBrowserBlob(controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        setLazyBlobState({ key: lazyBlobKey, blob: loaded });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setBrowserErrorKey(lazyBlobKey);
      });
    return () => controller.abort();
  }, [
    browserLoadError,
    effectiveBlob,
    externalFailed,
    hasSource,
    isBrowserMode,
    lazyBlobKey,
    loadBrowserBlob,
  ]);

  // Keep built-in `react-pdf` `<Document>` on an ephemeral `<Activity>`-scoped
  // `blob:` URL (avoiding detached `ArrayBuffer` reactivation crashes) while
  // keeping the browser-native `<iframe>` on a tab-retained `blob:` URL so
  // native reading position survives tab switches inside `RetainedPreviewTabScope`.
  const browserBlobUrl = useBrowserPdfBlobUrl(
    hasSource && !externalFailed ? effectiveBlob : null,
    !embedded &&
      isBrowserMode &&
      !browserLoadError &&
      hasSource &&
      !externalFailed,
  );
  const builtInBlobUrl = usePdfBlobUrl(
    hasSource && !externalFailed ? effectiveBlob : null,
    !embedded &&
      !isBrowserMode &&
      hasSource &&
      !externalFailed &&
      Boolean(effectiveBlob),
  );
  const builtInDocumentFile = effectiveBlob
    ? builtInBlobUrl
    : builtInFallbackUrl;

  const {
    document: pdfDocument,
    numPages,
    isLoaded: docLoaded,
    handleLoadSuccess: onDocumentLoadSuccess,
  } = usePdfDocumentLifecycle(
    sourceKey,
    !isBrowserMode && hasSource && !externalFailed,
  );

  const [visiblePageIndexes, setVisiblePageIndexes] = useState<
    ReadonlySet<number>
  >(() => new Set([0]));
  const [retainedPageIndexes, setRetainedPageIndexes] = useState<
    ReadonlySet<number>
  >(() => new Set([0]));
  const [pageAspectRatios, setPageAspectRatios] = useState<
    ReadonlyMap<number, number>
  >(() => {
    const saved = readPdfPreviewView(embedded ? undefined : scrollViewKey);
    return saved?.source === sourceKey
      ? new Map([[0, saved.aspectRatio]])
      : new Map();
  });
  const [naturalPageWidth, setNaturalPageWidth] = useState(() => {
    const saved = readPdfPreviewView(embedded ? undefined : scrollViewKey);
    return saved?.source === sourceKey ? saved.naturalWidth : 612;
  });

  useEffect(() => {
    setFailedSource(null);
    setVisiblePageIndexes(new Set([0]));
    setRetainedPageIndexes(new Set([0]));
    const saved = readPdfPreviewView(embedded ? undefined : scrollViewKey);
    setPageAspectRatios(
      saved?.source === sourceKey
        ? new Map([[0, saved.aspectRatio]])
        : new Map(),
    );
    setNaturalPageWidth(saved?.source === sourceKey ? saved.naturalWidth : 612);
  }, [sourceKey, embedded, scrollViewKey]);

  const [captureMode, setCaptureMode] = useState(false);
  const [pendingCapture, setPendingCapture] =
    useState<PendingCaptureDrag | null>(null);
  const [pendingTextSelection, setPendingTextSelection] =
    useState<PdfTextSelection | null>(null);
  const [editingComment, setEditingComment] = useState(false);
  const actingOnToolbarRef = useRef(false);

  useEffect(() => {
    setPendingTextSelection(null);
    setEditingComment(false);
    setPendingCapture(null);
    setCaptureMode(false);
  }, [sourceKey, nodeId]);

  useEffect(() => {
    if (!canCapture) {
      setCaptureMode(false);
      setPendingCapture(null);
    }
  }, [canCapture]);

  useEffect(() => {
    if (!hasSource || externalFailed) {
      setPendingTextSelection(null);
      setEditingComment(false);
    }
  }, [externalFailed, hasSource]);

  const highlightsRef = useRef(highlights);
  highlightsRef.current = highlights;
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const scrollHeaderRef = useRef<HTMLDivElement>(null);

  const openHighlight = useCallback(
    (highlight: PdfHighlight, position: { x: number; y: number }) => {
      const page = scrollContainerRef.current?.querySelector<HTMLElement>(
        `[data-pdf-page-index="${highlight.pageIndex}"]`,
      );
      if (!page) return;
      const text = readPdfHighlightText(page, highlight);
      if (!text)
        toast(t('messages.commentSelectionUnavailable'), { tone: 'warning' });
      const bounds = page.getBoundingClientRect();
      const left = Math.min(...highlight.rects.map((rect) => rect.x));
      const top = Math.min(...highlight.rects.map((rect) => rect.y));
      const right = Math.max(
        ...highlight.rects.map((rect) => rect.x + rect.width),
      );
      const bottom = Math.max(
        ...highlight.rects.map((rect) => rect.y + rect.height),
      );
      setPendingTextSelection({
        text,
        highlightId: highlight.id,
        rects: new Map([[highlight.pageIndex, highlight.rects]]),
        position,
        selectionRect: highlight.rects.length
          ? new DOMRect(
              bounds.left + left * bounds.width,
              bounds.top + top * bounds.height,
              (right - left) * bounds.width,
              (bottom - top) * bounds.height,
            )
          : undefined,
      });
    },
    [t],
  );

  usePreviewScrollMemory(
    scrollContainerRef,
    embedded || isBrowserMode ? undefined : scrollViewKey,
    scrollHeader ? scrollHeaderRef : undefined,
  );

  const zoom = usePdfZoom({
    containerRef: scrollContainerRef,
    headerRef: scrollHeader ? scrollHeaderRef : undefined,
    source: sourceKey,
    viewKey: scrollViewKey,
    embedded,
    enabled: !isBrowserMode,
    naturalWidth: naturalPageWidth,
    aspectRatio: pageAspectRatios.get(0) ?? DEFAULT_PDF_PAGE_ASPECT_RATIO,
  });
  const { pageWidth, renderedWidth, scaleFactor } = zoom;

  useEffect(() => {
    const viewport = scrollContainerRef.current;
    if (!embedded || !interactive || !viewport) return;
    viewport.addEventListener('wheel', containNoteWheel, {
      capture: true,
      passive: true,
    });
    return () => viewport.removeEventListener('wheel', containNoteWheel, true);
  }, [embedded, interactive]);

  useEffect(() => {
    const root = scrollContainerRef.current;
    if (
      isBrowserMode ||
      !root ||
      !numPages ||
      typeof IntersectionObserver === 'undefined'
    )
      return;

    const observer = new IntersectionObserver(
      (entries) => {
        const changes = entries.flatMap((entry) => {
          const pageIndex = Number(
            (entry.target as HTMLElement).dataset.pdfPageShell,
          );
          return Number.isInteger(pageIndex)
            ? [{ pageIndex, isVisible: entry.isIntersecting }]
            : [];
        });
        startTransition(() => {
          setVisiblePageIndexes((current) =>
            updateVisiblePdfPages(current, changes),
          );
          setRetainedPageIndexes((current) =>
            updateRetainedPdfPages(current, changes),
          );
        });
      },
      { root, rootMargin: '100% 0px' },
    );

    root
      .querySelectorAll<HTMLElement>('[data-pdf-page-shell]')
      .forEach((page) => observer.observe(page));
    return () => observer.disconnect();
  }, [isBrowserMode, numPages]);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !pendingCapture) return;
    const handleScroll = () => setPendingCapture(null);
    el.addEventListener('scroll', handleScroll, { passive: true });
    return () => el.removeEventListener('scroll', handleScroll);
  }, [pendingCapture]);

  // Native text selection and persisted-highlight activation.
  useEffect(() => {
    if (editingComment) return;
    if (
      embedded ||
      isBrowserMode ||
      captureMode ||
      !hasSource ||
      externalFailed
    ) {
      setPendingTextSelection(null);
      return;
    }
    const el = scrollContainerRef.current;
    if (!el) return;
    let selectionFrame: number | undefined;

    const handleMouseUp = (e: MouseEvent) => {
      if (
        e.target instanceof Element &&
        e.target.closest('[data-pdf-text-drag]')
      )
        return;
      if (selectionFrame !== undefined) cancelAnimationFrame(selectionFrame);
      selectionFrame = requestAnimationFrame(() => {
        selectionFrame = undefined;
        const selection = readPdfSelection(el, window.getSelection());
        if (selection) {
          setPendingTextSelection(selection);
          return;
        }
        const page = (
          e.target instanceof Element ? e.target : null
        )?.closest<HTMLElement>('[data-pdf-page-index]');
        if (!page) return;
        const bounds = page.getBoundingClientRect();
        const x = (e.clientX - bounds.left) / bounds.width;
        const y = (e.clientY - bounds.top) / bounds.height;
        const highlight = highlightsRef.current.find(
          (item) =>
            item.pageIndex === Number(page.dataset.pdfPageIndex) &&
            item.rects.some(
              (r) =>
                x >= r.x &&
                x <= r.x + r.width &&
                y >= r.y &&
                y <= r.y + r.height,
            ),
        );
        if (!highlight) return;
        openHighlight(highlight, { x: e.clientX, y: e.clientY });
      });
    };
    let selecting = false;
    const handleKeyUp = () => {
      const selection = readPdfSelection(el, window.getSelection());
      if (selection) setPendingTextSelection(selection);
    };
    const handleTouchOrRangeSelection = () => {
      if (selecting || editingComment) return;
      const native = window.getSelection();
      if (
        !native ||
        native.isCollapsed ||
        !native.anchorNode ||
        !native.focusNode ||
        !el.contains(native.anchorNode) ||
        !el.contains(native.focusNode)
      ) {
        return;
      }
      if (selectionFrame !== undefined) cancelAnimationFrame(selectionFrame);
      selectionFrame = requestAnimationFrame(() => {
        selectionFrame = undefined;
        if (selecting) return;
        const selection = readPdfSelection(el, window.getSelection());
        if (selection) setPendingTextSelection(selection);
      });
    };

    const stopGesture = trackTextSelectionGesture(
      el,
      () => {
        selecting = true;
        if (selectionFrame !== undefined) cancelAnimationFrame(selectionFrame);
        setPendingTextSelection(null);
      },
      (event) => {
        selecting = false;
        if (event) handleMouseUp(event);
      },
    );
    el.addEventListener('keyup', handleKeyUp);
    document.addEventListener('selectionchange', handleTouchOrRangeSelection);
    return () => {
      stopGesture();
      el.removeEventListener('keyup', handleKeyUp);
      document.removeEventListener(
        'selectionchange',
        handleTouchOrRangeSelection,
      );
      if (selectionFrame !== undefined) cancelAnimationFrame(selectionFrame);
    };
  }, [
    embedded,
    isBrowserMode,
    captureMode,
    hasSource,
    externalFailed,
    openHighlight,
    sourceKey,
    nodeId,
    editingComment,
  ]);

  useEffect(() => {
    if (!pendingTextSelection || editingComment) return;

    const handleSelectionChange = () => {
      if (
        actingOnToolbarRef.current ||
        document.activeElement?.closest('[data-floating-chrome]')
      )
        return;
      const text = window.getSelection()?.toString().trim();
      if (!text && !pendingTextSelection.highlightId)
        setPendingTextSelection(null);
    };
    document.addEventListener('selectionchange', handleSelectionChange);

    const el = scrollContainerRef.current;
    const handleScroll = () => setPendingTextSelection(null);
    el?.addEventListener('scroll', handleScroll, { passive: true });

    return () => {
      document.removeEventListener('selectionchange', handleSelectionChange);
      el?.removeEventListener('scroll', handleScroll);
    };
  }, [pendingTextSelection, editingComment]);

  const applyTextHighlight = useCallback(() => {
    if (!pendingTextSelection || !onHighlightsChange) return;
    const updated = pendingTextSelection.highlightId
      ? highlightsRef.current.filter(
          (item) => item.id !== pendingTextSelection.highlightId,
        )
      : computeHighlightUpdate(
          highlightsRef.current,
          pendingTextSelection.rects,
          'add',
        );
    onHighlightsChange(updated);
    setPendingTextSelection(null);
    window.getSelection()?.removeAllRanges();
  }, [onHighlightsChange, pendingTextSelection]);

  const handlePageAspectRatioResolved = useCallback(
    (pageIndex: number, aspectRatio: number, resolvedNaturalWidth?: number) => {
      if (!Number.isFinite(aspectRatio) || aspectRatio <= 0) return;
      if (pageIndex === 0 && resolvedNaturalWidth && resolvedNaturalWidth > 0) {
        setNaturalPageWidth((prev) =>
          Math.abs(resolvedNaturalWidth - prev) > 0.5
            ? resolvedNaturalWidth
            : prev,
        );
      }
      setPageAspectRatios((current) => {
        const previous = current.get(pageIndex);
        if (
          previous !== undefined &&
          Math.abs(previous - aspectRatio) < 0.001
        ) {
          return current;
        }
        const next = new Map(current);
        next.set(pageIndex, aspectRatio);
        return next;
      });
    },
    [],
  );

  const { forcedPageIndex, searchAdapter } = usePdfPreviewSearch({
    searchId: searchNodeId,
    enabled: !embedded,
    viewerMode,
    onRequestBuiltInViewer: requestBuiltInViewer,
    sourceKey,
    hasSource: searchHasSource,
    document: pdfDocument,
    docLoaded: hasSource && !externalFailed && docLoaded,
    failed: loadFailed || searchFailed,
    scrollContainerRef,
    onPageAspectRatio: handlePageAspectRatioResolved,
    markdownContent,
  });

  useEffect(() => {
    if (
      externalFailed &&
      searchNodeId &&
      usePreviewSearchStore.getState().nodeId === searchNodeId
    ) {
      usePreviewSearchStore.getState().close();
    }
  }, [externalFailed, searchNodeId]);

  const handleAreaCaptured = useCallback(
    ({
      position,
      getBlob,
      getText,
      pageIndex,
      captureRect,
    }: AreaCapturedEvent) => {
      const doCapture = async () => {
        setPendingCapture({
          text: '',
          imageUrl: null,
          capturing: true,
          position,
          pageIndex,
          captureRect,
        });

        try {
          await pageLifecycle.run('importing', async () => {
            const [capturedBlob, extractedText] = await Promise.all([
              getBlob(),
              getText(),
            ]);

            if (!capturedBlob) throw new Error('Canvas capture returned null');

            const file = new File([capturedBlob], 'pdf-capture.png', {
              type: 'image/png',
            });
            const spaceSnapshot = getSpaceSnapshot(canvasId);
            if (!canvasId || !spaceSnapshot.canWrite) {
              throw new Error('Cannot upload capture in a read-only Space');
            }
            const url = await uploadImage(file, canvasId);

            setPendingCapture((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                text: extractedText,
                imageUrl: url,
                capturing: false,
              };
            });
          });
        } catch (error) {
          console.error('[pdf] Could not capture area:', error);
          toast(error instanceof Error ? error.message : String(error), {
            tone: 'danger',
          });
          setPendingCapture((prev) => {
            if (!prev) return prev;
            return { ...prev, capturing: false };
          });
        }
      };

      void doCapture();
    },
    [canvasId],
  );

  const handleSendToChat = useCallback(
    async (attachment: ChatAttachment) => {
      if (!previewTarget || !canvasId) return;

      const chat = useChatStore.getState();
      const space = getSpaceSnapshot(canvasId);
      const pendingForks =
        typeof useCanvasStore.getState === 'function'
          ? (useCanvasStore.getState().pendingForkThreadIds ?? {})
          : {};
      const preview = usePreviewWorkspaceStore.getState();
      const workspaceId = useWorkspaceStore.getState().workspaceId;
      const isCurrent = () =>
        useWorkspaceStore.getState().workspaceId === workspaceId &&
        usePreviewWorkspaceStore.getState().workspace === preview.workspace;
      if (!isCurrent()) return;

      const adjacentConversation = conversationInOtherGroup(
        preview.workspace,
        previewTarget,
        (candidateNodeId) => {
          if (space.isLoading) return undefined;
          const node = space.nodes.find(
            (candidate) => candidate.id === candidateNodeId,
          );
          if (!node) return undefined;
          const threadId = conversationViewForNode(node, canvasId)
            ?.conversationOwner.threadId;
          return threadId && !pendingForks[threadId] ? threadId : undefined;
        },
      );

      usePanelStore.getState().requestOpenRightPanel();
      if (adjacentConversation) {
        chat.addPendingAttachment(adjacentConversation.threadId, attachment);
        preview.promoteTab(adjacentConversation.tabId);
        usePanelStore
          .getState()
          .requestFocusChatInput(adjacentConversation.threadId);
        return;
      }

      const target = previewTarget;
      async function attach(): Promise<void> {
        if (!isCurrent()) return;
        try {
          await pageLifecycle.run('updating', async () => {
            let fallbackThreadId = chat.threadMap[canvasId];
            if (!fallbackThreadId) {
              const binding = await loadDefaultAgentBinding();
              if (!isCurrent()) return;
              fallbackThreadId = chat.ensureCanvasThread(canvasId, binding);
            }
            const pdfTab = findTabByTarget(preview.workspace, target);
            const pdfGroup = pdfTab
              ? groupOfTab(preview.workspace, pdfTab.id)
              : null;
            chat.addPendingAttachment(fallbackThreadId, attachment);
            preview.openPreviewTarget(
              { kind: 'chat', canvasId, threadId: fallbackThreadId },
              { groupId: pdfGroup?.id, openToSide: true },
            );
            usePanelStore.getState().requestFocusChatInput(fallbackThreadId);
          });
        } catch (error) {
          toastConversationStartError(error, () => {
            void attach();
          });
        }
      }
      await attach();
    },
    [canvasId, previewTarget],
  );

  const toggleViewerMode = useCallback(() => {
    setViewerMode((prev) => {
      const next: PdfViewerMode = prev === 'browser' ? 'built-in' : 'browser';
      rememberPdfViewerMode(scrollViewKey, next);
      if (next === 'browser') {
        setCaptureMode(false);
        setPendingCapture(null);
        setPendingTextSelection(null);
        setEditingComment(false);
        if (
          searchNodeId &&
          usePreviewSearchStore.getState().nodeId === searchNodeId
        ) {
          usePreviewSearchStore.getState().close();
        }
      }
      return next;
    });
  }, [scrollViewKey, searchNodeId]);

  const toggleCaptureMode = useCallback(() => {
    if (!canCapture) return;
    setCaptureMode((prev) => {
      const next = !prev;
      if (!next) setPendingCapture(null);
      return next;
    });
  }, [canCapture]);

  const toolbarControls: PdfPreviewToolbarControls = {
    effectiveViewerMode,
    isBrowserMode,
    canUseBrowserViewer,
    toggleViewerMode,
    zoom,
    docLoaded: hasSource && !externalFailed && docLoaded,
    numPages,
    captureMode,
    canCapture,
    toggleCaptureMode,
  };

  const selectionCommentSource = useMemo(() => {
    if (
      !pendingTextSelection ||
      (!canvasId && !isStudio) ||
      !buildCommentSource
    )
      return null;
    const pages = [...pendingTextSelection.rects.keys()]
      .sort((a, b) => a - b)
      .map((index) => index + 1);
    if (pages.length === 0) return null;
    return buildCommentSource(pages, canvasId);
  }, [buildCommentSource, canvasId, isStudio, pendingTextSelection]);

  const dismissSelection = useCallback(() => {
    setEditingComment(false);
    setPendingTextSelection(null);
  }, []);

  const clearNativeSelection = useCallback(() => {
    window.getSelection()?.removeAllRanges();
    dismissSelection();
  }, [dismissSelection]);

  const handleSaveSelectionAsNote = useCallback(() => {
    if (!pendingTextSelection?.text.trim()) {
      toast(t('messages.commentSelectionUnavailable'), { tone: 'warning' });
      dismissSelection();
      return;
    }
    if (!canWrite || !canvasId) return;
    addSpaceNode(canvasId, {
      nodeType: 'note',
      data: {
        content: pendingTextSelection.text,
        origin: {
          type: 'user-excerpt',
          ...(nodeId ? { excerptFromNodeId: nodeId } : {}),
        },
      },
    });
    clearNativeSelection();
  }, [
    canWrite,
    canvasId,
    clearNativeSelection,
    dismissSelection,
    nodeId,
    pendingTextSelection,
    t,
  ]);

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- Event boundary only; the labelled scroll viewport below owns focus and native interaction.
    <div
      className={clsx(
        'relative flex h-full min-h-0 flex-col',
        embedded &&
          (interactive ? 'nodrag nopan' : 'pointer-events-none select-none'),
      )}
      data-pdf-reader={embedded ? 'embedded' : 'preview'}
      data-pdf-viewer-mode={!embedded ? effectiveViewerMode : undefined}
      data-search-renderer={searchRenderer ? '' : undefined}
      data-search-unavailable={searchUnavailable ? '' : undefined}
      data-keyboard-interactive={embedded && interactive ? '' : undefined}
      inert={embedded && !interactive}
      onKeyDown={
        embedded && interactive ? handleCanvasNavigationKey : undefined
      }
      onDoubleClick={
        embedded && interactive ? (event) => event.stopPropagation() : undefined
      }
    >
      {!embedded && <RegisterPdfPreviewSearch adapter={searchAdapter} />}
      {!embedded && renderHeader ? renderHeader(toolbarControls) : null}
      {isBrowserMode ? (
        <div
          aria-label={!embedded ? viewportAriaLabel : undefined}
          className="bg-surface relative flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {scrollHeader ? (
            <div
              ref={scrollHeaderRef}
              className="border-edge-default max-h-[40%] shrink-0 overflow-y-auto has-[>:not([hidden])]:border-b"
            >
              {scrollHeader}
            </div>
          ) : null}
          {!hasSource || externalFailed ? (
            emptyState
          ) : browserLoadError && showInlineRetryError ? (
            <div className="min-h-0 flex-1">
              <NodeNotice
                name={title}
                status={t('node.errorLoadingPdf')}
                actions={[
                  {
                    label: t('messages.retry'),
                    icon: RefreshCw,
                    onClick: () => {
                      setBrowserErrorKey(null);
                      setFailedSource(null);
                      setLoadAttempt((attempt) => attempt + 1);
                    },
                  },
                ]}
              />
            </div>
          ) : browserBlobUrl ? (
            <iframe
              src={browserBlobUrl}
              title={title}
              className="bg-surface block min-h-0 w-full flex-1 border-0"
            />
          ) : (
            <Loading layout="overlay" variant="skeleton" />
          )}
        </div>
      ) : (
        <>
          {hasSource && !docLoaded && !loadFailed && (
            <Loading layout="overlay" variant="skeleton" />
          )}
          <div
            ref={scrollContainerRef}
            data-pdf-scroll-viewport
            data-preview-search-content={searchRenderer ? '' : undefined}
            onDragStart={(event) => {
              if (embedded || captureMode || !canWrite) return;
              const selection = readPdfSelection(
                event.currentTarget,
                window.getSelection(),
              );
              if (!selection) return;
              setDragPayload(event, {
                kind: 'note',
                origin: {
                  type: 'user-excerpt',
                  ...(nodeId ? { excerptFromNodeId: nodeId } : {}),
                },
                data: { content: selection.text },
              });
              event.dataTransfer.setData('text/plain', selection.text);
              setPendingTextSelection(null);
            }}
            onDragEnd={() => setPendingTextSelection(null)}
            role={embedded ? 'region' : undefined}
            aria-label={embedded ? title : viewportAriaLabel}
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The selected document viewport supports native keyboard scrolling.
            tabIndex={embedded && interactive ? 0 : undefined}
            className={clsx(
              'bg-surface relative min-h-0 flex-1 overflow-x-auto overflow-y-auto p-1',
              !embedded && 'pl-8',
              embedded && interactive && 'overscroll-contain',
            )}
          >
            <div className="flex min-h-full flex-col">
              {scrollHeader && (
                <div ref={scrollHeaderRef} className="-mr-1 -ml-8 shrink-0">
                  {scrollHeader}
                </div>
              )}
              {hasSource && !externalFailed && builtInDocumentFile ? (
                <div
                  className="mx-auto shrink-0"
                  style={{
                    width: pageWidth > 0 ? pageWidth : undefined,
                    minWidth: '100%',
                  }}
                >
                  <Document
                    key={
                      documentKey
                        ? `${documentKey}\0${loadAttempt}`
                        : loadAttempt
                    }
                    file={builtInDocumentFile}
                    options={PDF_DOCUMENT_OPTIONS}
                    onLoadSuccess={onDocumentLoadSuccess}
                    onPassword={onDocumentPassword}
                    onLoadError={(error) => {
                      setFailedSource(sourceKey);
                      onDocumentLoadError?.(error);
                    }}
                    onSourceError={(error) => {
                      setFailedSource(sourceKey);
                      onDocumentLoadError?.(error);
                    }}
                    loading=""
                    error={
                      showInlineRetryError ? (
                        // The notice sizes itself from its container, and
                        // this slot has no height of its own.
                        <div className="h-40 w-full">
                          <NodeNotice
                            name={title}
                            status={t('node.errorLoadingPdf')}
                            actions={[
                              {
                                label: t('messages.retry'),
                                icon: RefreshCw,
                                onClick: () => {
                                  setFailedSource(null);
                                  setLoadAttempt((attempt) => attempt + 1);
                                },
                              },
                            ]}
                          />
                        </div>
                      ) : (
                        ''
                      )
                    }
                    className={clsx(
                      'flex flex-col items-center',
                      // Pages centre at their own width, but the error
                      // message has none: stretch it across the document.
                      // (Matched by attribute because Tailwind reads the
                      // underscores in the library's class name as spaces.)
                      '[&>[class*=message--error]]:self-stretch',
                      pageGapClassName,
                    )}
                  >
                    {Array.from(new Array(numPages ?? 0), (_el, index) => (
                      <div
                        key={`page_${index + 1}`}
                        data-pdf-page-shell={index}
                        className={clsx(
                          'bg-bg-default shrink-0',
                          embedded && 'overflow-hidden',
                        )}
                        style={{
                          width: pageWidth > 0 ? pageWidth : '100%',
                          aspectRatio:
                            pageAspectRatios.get(index) ??
                            pageAspectRatios.get(0) ??
                            DEFAULT_PDF_PAGE_ASPECT_RATIO,
                        }}
                      >
                        {visiblePageIndexes.has(index) ||
                        retainedPageIndexes.has(index) ||
                        forcedPageIndex === index ? (
                          <div
                            style={{
                              width:
                                renderedWidth > 0 ? renderedWidth : undefined,
                              transformOrigin: 'top left',
                              transform: `scale(${scaleFactor})`,
                            }}
                          >
                            <PDFPageWithOverlay
                              pageNumber={index + 1}
                              pageIndex={index}
                              pageWidth={
                                renderedWidth > 0 ? renderedWidth : undefined
                              }
                              captureEnabled={
                                !embedded && captureMode && canCapture
                              }
                              onAreaCaptured={handleAreaCaptured}
                              persistedRect={
                                pendingCapture &&
                                pendingCapture.pageIndex === index
                                  ? pendingCapture.captureRect
                                  : undefined
                              }
                              highlights={highlights.filter(
                                (h) => h.pageIndex === index,
                              )}
                              textSelection={
                                !embedded &&
                                !captureMode &&
                                !editingComment &&
                                selectionCommentSource &&
                                pendingTextSelection &&
                                !pendingTextSelection.highlightId &&
                                !pendingCapture
                                  ? {
                                      text: pendingTextSelection.text,
                                      rects:
                                        pendingTextSelection.rects.get(index) ??
                                        [],
                                      excerptFromNodeId: nodeId,
                                      canDragToCanvas: canWrite,
                                    }
                                  : undefined
                              }
                              selectionScale={scaleFactor}
                              onHighlightActivate={
                                !embedded && !captureMode && showHighlightButton
                                  ? openHighlight
                                  : undefined
                              }
                              onAspectRatioResolved={
                                handlePageAspectRatioResolved
                              }
                            />
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </Document>
                </div>
              ) : (
                emptyState
              )}
            </div>
          </div>
        </>
      )}

      {/* ── Floating drag handle (area capture) */}
      {!embedded && pendingCapture && (
        <FloatingDragHandle
          excerptFromNodeId={nodeId}
          text={pendingCapture.text}
          imageUrl={pendingCapture.imageUrl}
          capturing={pendingCapture.capturing}
          canDragToCanvas={canWrite}
          position={pendingCapture.position}
          onDismiss={() => setPendingCapture(null)}
          onSendToChat={previewTarget ? handleSendToChat : undefined}
          onSetCover={onSetCover}
        />
      )}

      {/* ── Native text selection actions */}
      {!embedded &&
        canvasId &&
        selectionCommentSource &&
        pendingTextSelection &&
        !pendingCapture && (
          <TextSelectionToolbar
            canvasId={canvasId}
            boundary={scrollContainerRef.current}
            position={pendingTextSelection.position}
            selectionRect={pendingTextSelection.selectionRect}
            quote={{
              quote: pendingTextSelection.text,
              contextBefore: '',
              contextAfter: '',
              source: selectionCommentSource,
            }}
            onSaveAsNote={
              enableSaveSelectionAsNote ? handleSaveSelectionAsNote : undefined
            }
            saveAsNoteDisabled={!canWrite}
            onBegin={() => {
              actingOnToolbarRef.current = true;
              window.setTimeout(() => {
                actingOnToolbarRef.current = false;
              }, 250);
            }}
            onEditingChange={(editing) => {
              actingOnToolbarRef.current = false;
              setEditingComment(editing);
            }}
            onDismiss={() => {
              actingOnToolbarRef.current = false;
              dismissSelection();
            }}
          >
            {showHighlightButton ? (
              <Button
                variant="ghost"
                iconOnly
                size="sm"
                title={t(
                  pendingTextSelection.highlightId
                    ? 'messages.removeHighlight'
                    : 'node.highlightText',
                )}
                disabled={!onHighlightsChange}
                onClick={applyTextHighlight}
              >
                {pendingTextSelection.highlightId ? (
                  <Trash2 />
                ) : (
                  <Highlighter />
                )}
              </Button>
            ) : null}
          </TextSelectionToolbar>
        )}
    </div>
  );
}
