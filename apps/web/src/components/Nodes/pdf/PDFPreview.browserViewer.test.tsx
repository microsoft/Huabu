// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Activity, act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PreviewHeaderSlotContext } from '@/components/Nodes/PreviewHeaderSlot';
import useCanvasStore from '@/store/canvasStore';
import { usePreviewSearchStore } from '@/store/previewSearchStore';

import { PDFPreview } from './PDFPreview';

import type * as ArtifactApi from '@/api/artifact';
import type * as ReactI18next from 'react-i18next';

const mocks = vi.hoisted(() => ({
  documentFiles: [] as unknown[],
  onLoadSuccess: null as
    | ((doc: { numPages: number; getPage: () => unknown }) => void)
    | null,
  t: (key: string) => key,
}));

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof ReactI18next>()),
  useTranslation: () => ({ t: mocks.t }),
}));

vi.mock('@/api/artifact', async (original) => ({
  ...(await original<typeof ArtifactApi>()),
  resolveArtifactUrl: (src: string) => `/api/artifacts/${src}`,
}));

vi.mock('@/components/Common/Loading', () => ({
  Loading: () => <div data-loading />,
}));

vi.mock('./pdfWorker', () => ({ PDF_DOCUMENT_OPTIONS: {} }));
vi.mock('./usePdfTextIndex', () => ({
  usePdfTextIndex: () => ({ pages: new Map(), isIndexing: false }),
}));

vi.mock('react-pdf', () => ({
  Document: (props: {
    file: unknown;
    children?: ReactNode;
    onLoadSuccess: (doc: { numPages: number; getPage: () => unknown }) => void;
  }) => {
    mocks.documentFiles.push(props.file);
    mocks.onLoadSuccess = props.onLoadSuccess;
    return <div data-testid="space-pdf-document">{props.children}</div>;
  },
}));

vi.mock('./PDFPageWithOverlay', () => ({
  PDFPageWithOverlay: ({ pageNumber }: { pageNumber: number }) => (
    <div data-testid={`space-pdf-page-${pageNumber}`} />
  ),
}));

const samplePdfBytes = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
]);
const nonPdfBytes = new TextEncoder().encode('<html>not a pdf</html>');

function PreviewWithHeaderSlot({
  embedded = false,
  src = 'paper.pdf',
}: {
  embedded?: boolean;
  src?: string;
}) {
  const [slotEl, setSlotEl] = useState<HTMLDivElement | null>(null);
  return (
    <div>
      <div ref={setSlotEl} data-testid="header-slot" />
      <PreviewHeaderSlotContext.Provider
        value={{ el: slotEl, leadingEl: null }}
      >
        <PDFPreview
          id="pdf-node-1"
          embedded={embedded}
          data={{ src, label: 'Attention Paper' }}
          scrollHeader={<div data-testid="pdf-properties">Properties</div>}
        />
      </PreviewHeaderSlotContext.Provider>
    </div>
  );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.documentFiles = [];
  mocks.onLoadSuccess = null;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  useCanvasStore.setState({ canvasId: 'canvas-1', nodes: [], edges: [] });
  usePreviewSearchStore.getState().close();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(window.navigator, 'pdfViewerEnabled');
  vi.unstubAllGlobals();
});

describe('PDFPreview browser-native PDF viewer toggle', () => {
  it('omits the toggle when navigator.pdfViewerEnabled is false or when embedded on canvas', async () => {
    Object.defineProperty(window.navigator, 'pdfViewerEnabled', {
      value: false,
      configurable: true,
    });
    await act(async () => {
      root.render(<PreviewWithHeaderSlot />);
    });
    expect(
      container.querySelector('button[aria-label="node.browserPdfViewer"]'),
    ).toBeNull();

    Object.defineProperty(window.navigator, 'pdfViewerEnabled', {
      value: true,
      configurable: true,
    });
    await act(async () => {
      root.render(<PreviewWithHeaderSlot embedded />);
    });
    expect(
      container.querySelector('button[aria-label="node.browserPdfViewer"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="space-pdf-document"]'),
    ).not.toBeNull();
  });

  it('fetches the PDF Blob once, renders a same-origin blob iframe, reuses the Blob across mode switches, and returns to built-in on search reveal', async () => {
    Object.defineProperty(window.navigator, 'pdfViewerEnabled', {
      value: true,
      configurable: true,
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(samplePdfBytes, {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const createObjectURLSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => {
        const next = `blob:http://localhost/space-pdf-${createdUrls.length + 1}`;
        createdUrls.push(next);
        return next;
      });
    const revokeObjectURLSpy = vi
      .spyOn(URL, 'revokeObjectURL')
      .mockImplementation((url) => {
        revokedUrls.push(url);
      });

    try {
      await act(async () => {
        root.render(
          <Activity mode="visible">
            <PreviewWithHeaderSlot />
          </Activity>,
        );
      });

      const toggleButton = container.querySelector<HTMLButtonElement>(
        'button[aria-label="node.browserPdfViewer"]',
      );
      expect(toggleButton).not.toBeNull();
      expect(
        container.querySelector(
          'button[aria-label="node.selectAreaToCapture"]',
        ),
      ).not.toBeNull();

      await act(async () => {
        toggleButton?.click();
      });
      await vi.waitFor(() =>
        expect(container.querySelector('iframe')?.getAttribute('src')).toBe(
          'blob:http://localhost/space-pdf-1',
        ),
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/artifacts/paper.pdf');
      expect(
        container.querySelector(
          'button[aria-label="node.selectAreaToCapture"]',
        ),
      ).toBeNull();
      expect(
        container.querySelector('button[aria-label="node.download"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="pdf-properties"]'),
      ).not.toBeNull();

      // Switch back to built-in: revokes blob URL and passes the cached Blob to Document without re-fetching.
      await act(async () => {
        toggleButton?.click();
      });
      expect(revokedUrls).toEqual(['blob:http://localhost/space-pdf-1']);
      expect(mocks.documentFiles.at(-1)).toBeInstanceOf(Blob);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Switch to browser mode a second time: reuses in-memory Blob with zero network requests.
      await act(async () => {
        toggleButton?.click();
      });
      await vi.waitFor(() =>
        expect(container.querySelector('iframe')?.getAttribute('src')).toBe(
          'blob:http://localhost/space-pdf-2',
        ),
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Canvas-wide search reveal targeting this PDF node automatically switches back to built-in mode.
      await act(async () => {
        usePreviewSearchStore.getState().reveal('pdf-node-1', 'attention', 0);
      });
      await vi.waitFor(() =>
        expect(
          container.querySelector('[data-testid="space-pdf-document"]'),
        ).not.toBeNull(),
      );
      expect(container.querySelector('iframe')).toBeNull();
      expect(revokedUrls).toEqual([
        'blob:http://localhost/space-pdf-1',
        'blob:http://localhost/space-pdf-2',
      ]);
    } finally {
      createObjectURLSpy.mockRestore();
      revokeObjectURLSpy.mockRestore();
    }
  });

  it('rejects non-PDF bytes without creating an unsandboxed blob URL, and recovers on Retry', async () => {
    Object.defineProperty(window.navigator, 'pdfViewerEnabled', {
      value: true,
      configurable: true,
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(nonPdfBytes, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(samplePdfBytes, {
          status: 200,
          headers: { 'Content-Type': 'application/pdf' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const createObjectURLSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:http://localhost/recovered-pdf');
    const revokeObjectURLSpy = vi
      .spyOn(URL, 'revokeObjectURL')
      .mockImplementation(() => {});

    try {
      await act(async () => {
        root.render(<PreviewWithHeaderSlot />);
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="node.browserPdfViewer"]',
          )
          ?.click();
      });
      await vi.waitFor(() =>
        expect(container.textContent).toContain('node.errorLoadingPdf'),
      );
      expect(createObjectURLSpy).not.toHaveBeenCalled();
      expect(container.querySelector('iframe')).toBeNull();

      const retryButton = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'messages.retry',
      );
      await act(async () => {
        retryButton?.click();
      });
      await vi.waitFor(() =>
        expect(container.querySelector('iframe')?.getAttribute('src')).toBe(
          'blob:http://localhost/recovered-pdf',
        ),
      );
      expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    } finally {
      createObjectURLSpy.mockRestore();
      revokeObjectURLSpy.mockRestore();
    }
  });
});
