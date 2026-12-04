// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { resolveArtifactUrl } from '@/api/artifact';
import { hasPdfMagicHeader } from '@/api/device-files';
import { dataUrlToBlob } from '@/utils/io/nodeDownload';

export type PdfViewerMode = 'built-in' | 'browser';

const PDF_MAGIC_SCAN_BYTES = 1024;

/**
 * Returns true when the current browser/WebView runtime advertises inline PDF
 * viewer support (`navigator.pdfViewerEnabled === true`).
 *
 * When false (for example when inline PDF viewing is disabled in browser
 * settings or unsupported by the host WebView), Huabu hides the browser-viewer
 * toggle and falls back to `react-pdf` so an `<iframe>` never triggers an
 * unexpected file-save dialog.
 */
export function isBrowserPdfViewerSupported(): boolean {
  return (
    typeof navigator !== 'undefined' && navigator.pdfViewerEnabled === true
  );
}

async function validateAndNormalizePdfBlob(blob: Blob): Promise<Blob> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (
    bytes.length < 5 ||
    !hasPdfMagicHeader(bytes.subarray(0, PDF_MAGIC_SCAN_BYTES))
  ) {
    throw new Error('Invalid PDF header');
  }
  return new Blob([bytes], { type: 'application/pdf' });
}

/**
 * Resolves a Space PDF source (`data:`, `blob:`, or `/api/artifacts/...` URL)
 * into a verified `application/pdf` `Blob` suitable for rendering in a
 * same-origin `blob:` `<iframe>` without relaxing server artifact CSP headers.
 */
export async function loadSpacePdfBlob(
  src: string,
  canvasId: string | undefined,
  signal?: AbortSignal,
): Promise<Blob> {
  if (src.startsWith('data:')) {
    const decoded = dataUrlToBlob(src);
    if (!decoded) {
      throw new Error('Invalid PDF data URL');
    }
    return validateAndNormalizePdfBlob(decoded);
  }

  const resolvedUrl = resolveArtifactUrl(src, canvasId);
  const response = await fetch(resolvedUrl, { signal });
  if (!response.ok) {
    throw new Error(`Failed to fetch PDF (${response.status})`);
  }

  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 5 || !hasPdfMagicHeader(bytes)) {
    throw new Error('Invalid PDF header');
  }
  return new Blob([bytes], { type: 'application/pdf' });
}

/**
 * Manages a temporary `blob:` object URL for an in-memory PDF `Blob`.
 *
 * Compatible with React `<Activity>` tab retention: when a warm preview tab is
 * hidden or unmounted, effect cleanup revokes the object URL while the caller
 * retains the underlying `Blob` in state; waking the tab mints a fresh `blob:`
 * URL from memory without re-downloading the PDF.
 */
export function usePdfBlobUrl(
  blob: Blob | null,
  enabled: boolean,
): string | null {
  const [entry, setEntry] = useState<{ blob: Blob; url: string } | null>(null);

  useEffect(() => {
    if (!enabled || !blob) {
      setEntry(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    if (!url.startsWith('blob:')) {
      URL.revokeObjectURL(url);
      setEntry(null);
      return;
    }
    setEntry({ blob, url });
    return () => {
      URL.revokeObjectURL(url);
      setEntry((prev) => (prev?.url === url ? null : prev));
    };
  }, [blob, enabled]);

  return enabled && blob && entry?.blob === blob ? entry.url : null;
}

interface RetainedBrowserPdfSlotEntry {
  blob: Blob;
  url: string;
}

interface RetainedPreviewTabContextValue {
  acquireSlotUrl: (slotId: string, blob: Blob) => string | null;
  markSlotHiddenOrUnmounted: (slotId: string, url: string) => void;
  releaseSlotUrl: (slotId: string, expectedUrl?: string) => void;
}

const RetainedPreviewTabContext =
  createContext<RetainedPreviewTabContextValue | null>(null);

export interface RetainedPreviewTabScopeProps {
  tabId: string;
  targetKey: string;
  isActive: boolean;
  onBrowserPdfActiveChange?: (
    tabId: string,
    targetKey: string,
    active: boolean,
  ) => void;
  children: ReactNode;
}

/**
 * Wraps a retained `<Activity>` preview tab outside `<Activity>` so browser-mode
 * PDF `blob:` URLs stay alive while `<Activity mode="hidden">` hides the tab
 * (preserving the native PDF viewer's scroll/zoom state), while guaranteeing
 * immediate revocation when the viewer leaves browser mode or the retained tab
 * itself is evicted or closed.
 */
export function RetainedPreviewTabScope({
  tabId,
  targetKey,
  isActive,
  onBrowserPdfActiveChange,
  children,
}: RetainedPreviewTabScopeProps) {
  const entriesRef = useRef(new Map<string, RetainedBrowserPdfSlotEntry>());
  const mountedSlotsRef = useRef(new Set<string>());
  const isActiveRef = useRef(isActive);
  const disposedRef = useRef(false);
  const metaRef = useRef({ tabId, targetKey, onBrowserPdfActiveChange });
  const notifiedActiveRef = useRef(false);

  const syncRegistration = () => {
    const nextActive = entriesRef.current.size > 0;
    if (notifiedActiveRef.current === nextActive) return;
    notifiedActiveRef.current = nextActive;
    const {
      tabId: currentTabId,
      targetKey: currentTargetKey,
      onBrowserPdfActiveChange: notify,
    } = metaRef.current;
    notify?.(currentTabId, currentTargetKey, nextActive);
  };

  // Update `isActiveRef` synchronously in the layout phase before child passive
  // `useEffect` cleanups run when `<Activity>` transitions `visible -> hidden`.
  useLayoutEffect(() => {
    isActiveRef.current = isActive;
    const prevMeta = metaRef.current;
    metaRef.current = { tabId, targetKey, onBrowserPdfActiveChange };
    if (
      notifiedActiveRef.current &&
      (prevMeta.tabId !== tabId || prevMeta.targetKey !== targetKey)
    ) {
      prevMeta.onBrowserPdfActiveChange?.(
        prevMeta.tabId,
        prevMeta.targetKey,
        false,
      );
      onBrowserPdfActiveChange?.(tabId, targetKey, true);
    }
  }, [isActive, onBrowserPdfActiveChange, tabId, targetKey]);

  const contextValue = useMemo<RetainedPreviewTabContextValue>(
    () => ({
      acquireSlotUrl: (slotId: string, blob: Blob) => {
        mountedSlotsRef.current.add(slotId);
        const existing = entriesRef.current.get(slotId);
        if (existing && existing.blob === blob) {
          syncRegistration();
          return existing.url;
        }
        if (existing) {
          URL.revokeObjectURL(existing.url);
          entriesRef.current.delete(slotId);
        }
        const url = URL.createObjectURL(blob);
        if (!url.startsWith('blob:')) {
          URL.revokeObjectURL(url);
          syncRegistration();
          return null;
        }
        entriesRef.current.set(slotId, { blob, url });
        syncRegistration();
        return url;
      },
      markSlotHiddenOrUnmounted: (slotId: string, url: string) => {
        mountedSlotsRef.current.delete(slotId);
        if (!isActiveRef.current) return;
        // Defer active-unmount revocation to a microtask so React 19 `<StrictMode>`
        // effect replays on `<Activity>` wake (`cleanup` -> synchronous `setup` in
        // the same commit) reuse the existing `blob:` URL without reloading the
        // native PDF `<iframe>` in development builds.
        queueMicrotask(() => {
          if (
            disposedRef.current ||
            !isActiveRef.current ||
            mountedSlotsRef.current.has(slotId)
          ) {
            return;
          }
          const existing = entriesRef.current.get(slotId);
          if (!existing || existing.url !== url) return;
          URL.revokeObjectURL(existing.url);
          entriesRef.current.delete(slotId);
          syncRegistration();
        });
      },
      releaseSlotUrl: (slotId: string, expectedUrl?: string) => {
        const existing = entriesRef.current.get(slotId);
        if (!existing) return;
        if (expectedUrl !== undefined && existing.url !== expectedUrl) return;
        URL.revokeObjectURL(existing.url);
        entriesRef.current.delete(slotId);
        syncRegistration();
      },
    }),
    [],
  );

  // When waking from `hidden -> visible`, child `useEffect`s run before this
  // parent effect and re-register their `slotId`s; sweep any orphaned slots.
  useEffect(() => {
    if (!isActive) return;
    for (const slotId of [...entriesRef.current.keys()]) {
      if (!mountedSlotsRef.current.has(slotId)) {
        const orphan = entriesRef.current.get(slotId);
        if (orphan) {
          URL.revokeObjectURL(orphan.url);
          entriesRef.current.delete(slotId);
        }
      }
    }
    syncRegistration();
  }, [isActive]);

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      mountedSlotsRef.current.clear();
      for (const entry of entriesRef.current.values()) {
        URL.revokeObjectURL(entry.url);
      }
      entriesRef.current.clear();
      if (notifiedActiveRef.current) {
        notifiedActiveRef.current = false;
        const {
          tabId: currentTabId,
          targetKey: currentTargetKey,
          onBrowserPdfActiveChange: notify,
        } = metaRef.current;
        notify?.(currentTabId, currentTargetKey, false);
      }
    };
  }, []);

  return createElement(
    RetainedPreviewTabContext.Provider,
    { value: contextValue },
    children,
  );
}

/**
 * Manages a `blob:` object URL for the browser-native `<iframe>` PDF viewer.
 *
 * Inside `RetainedPreviewTabScope`, the object URL remains alive while the tab
 * is hidden by React `<Activity>` so the browser PDF viewer preserves reading
 * position and zoom across tab switches, and is revoked as soon as browser mode
 * exits, the PDF `Blob` changes, or the retained tab unmounts. Outside a
 * retained tab scope, falls back to revoking on standard effect cleanup.
 */
export function useBrowserPdfBlobUrl(
  blob: Blob | null,
  enabled: boolean,
): string | null {
  const slotId = useId();
  const retainedTab = useContext(RetainedPreviewTabContext);
  const [entry, setEntry] = useState<{ blob: Blob; url: string } | null>(null);

  useEffect(() => {
    if (!retainedTab) {
      if (!enabled || !blob) {
        setEntry(null);
        return;
      }
      const url = URL.createObjectURL(blob);
      if (!url.startsWith('blob:')) {
        URL.revokeObjectURL(url);
        setEntry(null);
        return;
      }
      setEntry({ blob, url });
      return () => {
        URL.revokeObjectURL(url);
        setEntry((prev) => (prev?.url === url ? null : prev));
      };
    }

    if (!enabled || !blob) {
      retainedTab.releaseSlotUrl(slotId);
      setEntry(null);
      return;
    }

    const url = retainedTab.acquireSlotUrl(slotId, blob);
    if (!url) {
      setEntry(null);
      return;
    }
    setEntry((prev) =>
      prev?.blob === blob && prev.url === url ? prev : { blob, url },
    );

    return () => {
      retainedTab.markSlotHiddenOrUnmounted(slotId, url);
    };
  }, [blob, enabled, retainedTab, slotId]);

  return enabled && blob && entry?.blob === blob ? entry.url : null;
}
