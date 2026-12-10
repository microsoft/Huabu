// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Integration test exercising the real `react-pdf` `<Document>` reducer +
 * `FileReader` + `pdfjs.getDocument` transfer lifecycle under React `<Activity>`.
 *
 * When `<Document>` is given a raw `Blob`, `react-pdf` reads an `ArrayBuffer`
 * into `useReducer` state, `pdfjs.getDocument` transfers (detaches) that buffer,
 * and React `<Activity>` `hidden -> visible` reactivation synchronously re-runs
 * `loadDocument` against the stale detached `ArrayBuffer` before `RESET`
 * commits, throwing `TypeError: Cannot perform Construct on a detached ArrayBuffer`.
 * `DevicePdfPreview` must pass a scoped `blob:` URL string so `react-pdf`
 * takes its `{ url }` path and never retains a detached `ArrayBuffer`.
 */

import {
  Activity,
  act,
  useCallback,
  useEffect,
  useReducer,
  type ReactNode,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearDeviceFileCache } from '@/api/deviceFileCache';
import useCanvasStore from '@/store/canvasStore';

import { FileReferencePreview } from './FileReferencePreview';

import type * as DeviceFilesApi from '@/api/device-files';
import type * as ReactI18next from 'react-i18next';

const mocks = vi.hoisted(() => ({
  loadPdf: vi.fn(),
  getDocumentCalls: [] as Array<Record<string, unknown>>,
  liveObjectUrls: new Set<string>(),
}));

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/api/device-files', async (original) => {
  const actual = await original<typeof DeviceFilesApi>();
  return {
    ...actual,
    loadDevicePdfBytes: mocks.loadPdf,
  };
});

vi.mock('@/components/Common/Loading', () => ({
  Loading: () => <div data-loading />,
}));

vi.mock('@/components/Nodes/pdf/pdfWorker', () => ({
  PDF_DOCUMENT_OPTIONS: {},
}));

vi.mock('@/components/Nodes/pdf/PDFPageWithOverlay', () => ({
  PDFPageWithOverlay: ({ pageNumber }: { pageNumber: number }) => (
    <div data-testid={`overlay-page-${pageNumber}`} />
  ),
}));

type ResolverAction<T> = { type: 'RESOLVE'; value: T } | { type: 'RESET' };

function resolverReducer<T>(
  _state: T | undefined,
  action: ResolverAction<T>,
): T | undefined {
  return action.type === 'RESOLVE' ? action.value : undefined;
}

// Mirrors `react-pdf/dist/Document.js` useReducer + FileReader + pdfjs.getDocument
// effect ordering, where passing a `Blob` leaves a detached `ArrayBuffer` in
// `source` state when `<Activity>` transitions `hidden -> visible`.
vi.mock('react-pdf', () => ({
  pdfjs: { GlobalWorkerOptions: { workerSrc: '' } },
  Document: ({
    file,
    children,
    onLoadSuccess,
  }: {
    file?: unknown;
    children?: ReactNode;
    onLoadSuccess?: (doc: { numPages: number; destroy: () => void }) => void;
  }) => {
    const [source, sourceDispatch] = useReducer(
      resolverReducer<Record<string, unknown> | null>,
      undefined,
    );
    const [pdf, pdfDispatch] = useReducer(
      resolverReducer<{ numPages: number; destroy: () => void }>,
      undefined,
    );

    useEffect(() => {
      sourceDispatch({ type: 'RESET' });
    }, [file]);

    const findDocumentSource = useCallback(async () => {
      if (!file) return null;
      if (typeof file === 'string') return { url: file };
      if (file instanceof Blob) {
        const data = await file.arrayBuffer();
        return { data };
      }
      return file as Record<string, unknown>;
    }, [file]);

    useEffect(() => {
      let cancelled = false;
      void findDocumentSource().then((next) => {
        if (!cancelled) sourceDispatch({ type: 'RESOLVE', value: next });
      });
      return () => {
        cancelled = true;
      };
    }, [findDocumentSource]);

    useEffect(() => {
      pdfDispatch({ type: 'RESET' });
    }, [source]);

    useEffect(() => {
      if (!source) return;
      mocks.getDocumentCalls.push(source);
      if ('url' in source && typeof source.url === 'string') {
        // Exact browser `fetch(blobUrl)` semantics inside `pdfjs.getDocument`:
        // throws if `source.url` was already revoked during `<Activity>` hide!
        if (!mocks.liveObjectUrls.has(source.url)) {
          throw new Error(`Attempted to load revoked blob URL: ${source.url}`);
        }
      }
      if ('data' in source && source.data instanceof ArrayBuffer) {
        // Exact `pdfjs.getDocument` -> `getDataProp` + worker transfer semantics:
        // throws `TypeError: Cannot perform Construct on a detached ArrayBuffer`
        // if `source.data` was already transferred on a prior `<Activity>` turn!
        const view = new Uint8Array(source.data);
        structuredClone(view.buffer, { transfer: [view.buffer] });
      }
      let destroyed = false;
      const doc = { numPages: 2, destroy: vi.fn() };
      void Promise.resolve(doc).then((resolved) => {
        if (!destroyed) pdfDispatch({ type: 'RESOLVE', value: resolved });
      });
      return () => {
        destroyed = true;
      };
    }, [source]);

    useEffect(() => {
      if (pdf) onLoadSuccess?.(pdf);
    }, [pdf, onLoadSuccess]);

    return pdf ? <div data-testid="real-like-doc">{children}</div> : null;
  },
}));

const samplePdfBytes = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
]);

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  clearDeviceFileCache();
  mocks.getDocumentCalls = [];
  mocks.liveObjectUrls.clear();
  let nextUrlId = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    nextUrlId += 1;
    const url = `blob:http://localhost/test-pdf-${nextUrlId}`;
    mocks.liveObjectUrls.add(url);
    return url;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    mocks.liveObjectUrls.delete(url);
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  useCanvasStore.setState({
    canvasId: 'space-1',
    canvasAccess: { canvasId: 'space-1', write: true, manage: true },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe('DevicePdfPreview real react-pdf Activity reactivation', () => {
  it('survives repeated Activity visible -> hidden -> visible tab switches without detached ArrayBuffer errors', async () => {
    mocks.loadPdf.mockResolvedValue({
      bytes: samplePdfBytes,
      size: samplePdfBytes.length,
      contentVersion: 'a'.repeat(64),
      path: '/papers/activity-switch.pdf',
    });

    const ref = {
      agentletId: 'dev-linux',
      path: '/papers/activity-switch.pdf',
    };

    await act(async () => {
      root.render(
        <Activity mode="visible">
          <FileReferencePreview data={{ fileReference: ref }} />
        </Activity>,
      );
    });
    await vi.waitFor(() =>
      expect(
        host.querySelector('[data-testid="overlay-page-1"]'),
      ).not.toBeNull(),
    );
    expect(mocks.getDocumentCalls).toHaveLength(1);
    expect(mocks.getDocumentCalls[0]?.url).toMatch(/^blob:/);
    expect(mocks.getDocumentCalls[0]?.data).toBeUndefined();

    // Switch away (hidden) and back (visible) twice: must not throw detached ArrayBuffer!
    for (let cycle = 0; cycle < 2; cycle += 1) {
      await act(async () => {
        root.render(
          <Activity mode="hidden">
            <FileReferencePreview data={{ fileReference: ref }} />
          </Activity>,
        );
      });
      await act(async () => {
        root.render(
          <Activity mode="visible">
            <FileReferencePreview data={{ fileReference: ref }} />
          </Activity>,
        );
      });
      await vi.waitFor(() =>
        expect(
          host.querySelector('[data-testid="overlay-page-1"]'),
        ).not.toBeNull(),
      );
    }

    expect(mocks.loadPdf).toHaveBeenCalledTimes(1);
    for (const call of mocks.getDocumentCalls) {
      expect(call.url).toMatch(/^blob:/);
      expect(call.data).toBeUndefined();
    }
  });
});
