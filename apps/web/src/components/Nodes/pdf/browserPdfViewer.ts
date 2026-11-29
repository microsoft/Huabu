// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useState } from 'react';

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
