// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';

import {
  useRegisterPreviewSearchAdapter,
  type PreviewSearchAdapter,
} from '@/components/Panels/ExpandedNodePanel/PreviewSearchAdapterContext';
import { findProjectedRange, scheduleScrollToMatch } from '@/hooks/searchDom';
import { hashSearchSource } from '@/hooks/useSearchSource';
import { usePreviewSearchStore } from '@/store/previewSearchStore';

import { findPdfSourceMatch, findPdfTextMatches } from './pdfTextIndex';
import { usePdfTextIndex, type PdfIndexDocument } from './usePdfTextIndex';

import type { PdfViewerMode } from './browserPdfViewer';

type UsePdfPreviewSearchOptions = {
  /** Search target identity (`nodeId` for Space nodes, `targetKey` for file tabs). */
  searchId?: string;
  /** False when rendered inside an embedded canvas card without preview search. */
  enabled?: boolean;
  /** Current PDF viewer mode (`built-in` vs native `browser` iframe). */
  viewerMode: PdfViewerMode;
  /** Called when a search reveal request requires switching back to built-in mode. */
  onRequestBuiltInViewer?: () => void;
  /** Key identifying the current PDF source; resets forced page state on change. */
  sourceKey: string;
  /** Whether a PDF source exists (or is currently loading). */
  hasSource: boolean;
  /** Loaded PDF.js document proxy in built-in mode. */
  document: PdfIndexDocument | null;
  /** Whether the built-in PDF document metadata has finished loading. */
  docLoaded: boolean;
  /** Whether loading the PDF failed. */
  failed: boolean;
  /** Scroll viewport containing `[data-pdf-page-shell]` elements. */
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /** Optional aspect-ratio callback forwarded to `usePdfTextIndex`. */
  onPageAspectRatio?: (pageIndex: number, aspectRatio: number) => void;
  /** Optional extracted Markdown text for Canvas-search source offset resolution. */
  markdownContent?: string;
};

type UsePdfPreviewSearchResult = {
  /** Zero-based page index forced to mount so virtualized search jumps can land. */
  forcedPageIndex: number | null;
  /** Adapter to pass to `RegisterPdfPreviewSearch` when preview search is enabled. */
  searchAdapter: PreviewSearchAdapter | null;
};

export function RegisterPdfPreviewSearch({
  adapter,
}: {
  adapter: PreviewSearchAdapter | null;
}): null {
  useRegisterPreviewSearchAdapter(adapter);
  return null;
}

/**
 * Shared built-in PDF in-preview search and `PreviewSearchAdapter` registration
 * used by both Space `PDFPreview` and connected-device `DevicePdfPreview`.
 */
export function usePdfPreviewSearch({
  searchId,
  enabled = true,
  viewerMode,
  onRequestBuiltInViewer,
  sourceKey,
  hasSource,
  document: pdfDocument,
  docLoaded,
  failed,
  scrollContainerRef,
  onPageAspectRatio,
  markdownContent,
}: UsePdfPreviewSearchOptions): UsePdfPreviewSearchResult {
  const isBrowserMode = viewerMode === 'browser';

  const previewSearchNodeId = usePreviewSearchStore((s) =>
    enabled ? s.nodeId : null,
  );
  const searchQuery = usePreviewSearchStore((s) => (enabled ? s.query : ''));
  const isPreviewSearchOpen = usePreviewSearchStore((s) =>
    enabled ? s.isOpen : false,
  );
  const hasSearchNavigationRequest = usePreviewSearchStore(
    (s) =>
      enabled &&
      Boolean(searchId) &&
      s.isOpen &&
      s.nodeId === searchId &&
      s.navigationRequest !== null,
  );

  useEffect(() => {
    if (hasSearchNavigationRequest && viewerMode === 'browser') {
      onRequestBuiltInViewer?.();
    }
  }, [hasSearchNavigationRequest, onRequestBuiltInViewer, viewerMode]);

  const [forcedPageIndex, setForcedPageIndex] = useState<number | null>(null);
  const [prevSourceKey, setPrevSourceKey] = useState(sourceKey);
  if (prevSourceKey !== sourceKey) {
    setPrevSourceKey(sourceKey);
    setForcedPageIndex(null);
  }
  const [prevSearchQuery, setPrevSearchQuery] = useState(searchQuery);
  if (prevSearchQuery !== searchQuery) {
    setPrevSearchQuery(searchQuery);
    setForcedPageIndex(null);
  }

  const searchNavigationCancelRef = useRef<(() => void) | null>(null);
  useEffect(() => () => searchNavigationCancelRef.current?.(), []);

  const isPdfSearchActive =
    enabled &&
    !isBrowserMode &&
    isPreviewSearchOpen &&
    Boolean(searchId) &&
    previewSearchNodeId === searchId &&
    searchQuery.trim().length > 0;

  const textIndex = usePdfTextIndex({
    document: pdfDocument,
    enabled: isPdfSearchActive,
    onPageAspectRatio,
  });

  const searchMatches = useMemo(
    () => findPdfTextMatches(textIndex.pages.values(), searchQuery),
    [searchQuery, textIndex.pages],
  );

  const getSearchMatchRange = useCallback(
    (matchIndex: number): Range | null => {
      const match = searchMatches[matchIndex];
      if (!match) return null;
      const page = textIndex.pages.get(match.pageIndex);
      const shell = scrollContainerRef.current?.querySelector<HTMLElement>(
        `[data-pdf-page-shell="${match.pageIndex}"]`,
      );
      return page && shell
        ? findProjectedRange(
            shell.querySelector<HTMLElement>('.textLayer') ?? shell,
            page.text,
            match.start,
            match.end,
          )
        : null;
    },
    [scrollContainerRef, searchMatches, textIndex.pages],
  );

  const navigateToSearchMatch = useCallback(
    (
      matchIndex: number,
      onResult: (visible: boolean, range?: Range) => void,
    ) => {
      const match = searchMatches[matchIndex];
      const root = scrollContainerRef.current;
      if (!match || !root) {
        onResult(false);
        return;
      }

      searchNavigationCancelRef.current?.();
      setForcedPageIndex(match.pageIndex);
      const pageShell = root.querySelector<HTMLElement>(
        `[data-pdf-page-shell="${match.pageIndex}"]`,
      );
      pageShell?.scrollIntoView({ block: 'center', behavior: 'auto' });
      searchNavigationCancelRef.current = scheduleScrollToMatch(
        () =>
          root.querySelector<HTMLElement>(
            `[data-pdf-page-shell="${match.pageIndex}"]`,
          ),
        searchQuery.trim(),
        match.pageOccurrenceIndex,
        {
          fallbackToFirst: false,
          getMatchRange: () => getSearchMatchRange(matchIndex),
          onMatch: (range) => onResult(true, range),
          onTimeout: () => onResult(false),
        },
      );
      return searchNavigationCancelRef.current;
    },
    [getSearchMatchRange, scrollContainerRef, searchMatches, searchQuery],
  );

  useEffect(() => {
    return () => {
      searchNavigationCancelRef.current?.();
      searchNavigationCancelRef.current = null;
      setForcedPageIndex(null);
    };
  }, [searchQuery, sourceKey]);

  const searchAdapter = useMemo<PreviewSearchAdapter | null>(
    () =>
      isPdfSearchActive
        ? {
            query: searchQuery,
            matchCount: searchMatches.length,
            isSearching:
              !failed && hasSource && (!docLoaded || textIndex.isIndexing),
            canNavigate:
              !failed && hasSource && docLoaded && !textIndex.isIndexing,
            failed: failed || !hasSource,
            navigateToMatch: navigateToSearchMatch,
            getMatchRange: getSearchMatchRange,
            ...(markdownContent !== undefined
              ? {
                  resolveSourceMatch: async (source) => {
                    if (
                      !markdownContent ||
                      (await hashSearchSource(markdownContent)) !== source.hash
                    )
                      return null;
                    return findPdfSourceMatch(
                      textIndex.pages.values(),
                      searchQuery.trim(),
                      markdownContent,
                      source.offset,
                      source.length,
                    );
                  },
                }
              : {}),
          }
        : null,
    [
      docLoaded,
      failed,
      getSearchMatchRange,
      hasSource,
      isPdfSearchActive,
      markdownContent,
      navigateToSearchMatch,
      searchMatches.length,
      searchQuery,
      textIndex.isIndexing,
      textIndex.pages,
    ],
  );

  return { forcedPageIndex, searchAdapter };
}
