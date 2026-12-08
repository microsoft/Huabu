// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Activity, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DevicePdfLoadError } from '@/api/device-files';
import { clearDeviceFileCache } from '@/api/deviceFileCache';
import { RetainedPreviewTabScope } from '@/components/Nodes/pdf/browserPdfViewer';
import { PreviewSearchBody } from '@/components/Panels/ExpandedNodePanel/PreviewSearchBody';
import { useAcpProfilesStore } from '@/store/acpProfilesStore';
import useCanvasStore from '@/store/canvasStore';
import { useChatStore } from '@/store/chatStore';
import { useCommentDestinationMemory } from '@/store/commentDestinationMemory';
import { usePreviewSearchStore } from '@/store/previewSearchStore';
import { useWorkspaceStore } from '@/store/workspaceStore';

import { FileReferencePreview } from './FileReferencePreview';

import type * as DeviceFilesApi from '@/api/device-files';
import type * as PreviewWorkspaceActionsModule from '@/store/previewWorkspace/actions';
import type * as NodeDownloadModule from '@/utils/io/nodeDownload';
import type * as ReactI18next from 'react-i18next';

interface MockDocumentProps {
  file: unknown;
  children?: ReactNode;
  onLoadSuccess?: (doc: { numPages: number }) => void;
  onPassword?: (callback: (password: string) => void, reason: number) => void;
  onLoadError?: (error: Error) => void;
}

const mocks = vi.hoisted(() => ({
  readText: vi.fn(),
  loadPdf: vi.fn(),
  loadBytes: vi.fn(),
  triggerDownload: vi.fn(),
  openFileReference: vi.fn(),
  closePreviewFile: vi.fn(),
  documentProps: null as MockDocumentProps | null,
  pageProps: [] as Array<{ pageNumber: number; pageWidth?: number }>,
  t: (key: string, options?: Record<string, unknown>) =>
    options?.count !== undefined
      ? `${key}:${options.count}`
      : options?.limitMiB !== undefined
        ? `${key}:${options.limitMiB}`
        : key,
}));

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof ReactI18next>()),
  useTranslation: () => ({ t: mocks.t }),
}));

vi.mock('@/api/device-files', async (original) => {
  const actual = await original<typeof DeviceFilesApi>();
  return {
    ...actual,
    readDeviceFile: mocks.readText,
    loadDevicePdfBytes: mocks.loadPdf,
    loadDeviceFileBytes: mocks.loadBytes,
  };
});

vi.mock('@/utils/io/nodeDownload', async (original) => ({
  ...(await original<typeof NodeDownloadModule>()),
  triggerBlobDownload: mocks.triggerDownload,
}));

vi.mock('@/store/previewWorkspace/actions', async (original) => ({
  ...(await original<typeof PreviewWorkspaceActionsModule>()),
  openFileReference: mocks.openFileReference,
  closePreviewFile: mocks.closePreviewFile,
}));

vi.mock('@/components/Common/Loading', () => ({
  Loading: () => <div data-loading />,
}));

vi.mock('@/components/Nodes/pdf/pdfWorker', () => ({
  PDF_DOCUMENT_OPTIONS: {},
}));

vi.mock('@/api/acp', () => ({
  listAcpProfiles: vi.fn().mockResolvedValue({
    profiles: [],
    selectableProfileIds: [],
    agentlet: null,
    agentDefaults: null,
  }),
}));

vi.mock('react-pdf', () => ({
  Document: (props: MockDocumentProps) => {
    mocks.documentProps = props;
    return <div data-testid="pdf-document">{props.children}</div>;
  },
  Page: (props: { pageNumber: number; width?: number }) => {
    mocks.pageProps.push({
      pageNumber: props.pageNumber,
      pageWidth: props.width,
    });
    return (
      <div data-testid={`pdf-page-${props.pageNumber}`}>
        Theorem {props.pageNumber}: Scaled Dot-Product Attention
      </div>
    );
  },
  pdfjs: { GlobalWorkerOptions: { workerSrc: '' } },
}));

const samplePdfBytes = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
]);

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  clearDeviceFileCache();
  mocks.documentProps = null;
  mocks.pageProps = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe() {
        this.cb(
          [
            {
              contentRect: { width: 800, height: 1000 } as DOMRectReadOnly,
            } as ResizeObserverEntry,
          ],
          this as unknown as ResizeObserver,
        );
      }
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

describe('DevicePdfPreview via FileReferencePreview', () => {
  it('renders a node-free PDF preview without UTF-8 reads or Space mutations, and hands Add to Space over to a fileReference node', async () => {
    mocks.loadPdf.mockResolvedValue({
      bytes: samplePdfBytes,
      size: samplePdfBytes.length,
      contentVersion: 'a'.repeat(64),
      path: '/papers/attention.PDF',
    });

    const reference = {
      agentletId: 'dev-linux',
      path: '/papers/attention.PDF',
      deviceName: 'Workstation',
    };

    await act(async () => {
      root.render(<FileReferencePreview data={{ fileReference: reference }} />);
    });
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="pdf-document"]')).not.toBeNull(),
    );
    await act(async () => {});

    expect(mocks.readText).not.toHaveBeenCalled();
    expect(mocks.loadPdf).toHaveBeenCalledWith(
      'dev-linux',
      '/papers/attention.PDF',
      expect.objectContaining({ maxBytes: 33_554_432 }),
    );
    expect(typeof mocks.documentProps?.file).toBe('string');
    expect(String(mocks.documentProps?.file)).toMatch(/^blob:/);

    await act(async () => {
      mocks.documentProps?.onLoadSuccess?.({ numPages: 3 });
    });

    const pathEl = host.querySelector<HTMLElement>('[data-device-file-path]');
    const actionsEl = host.querySelector<HTMLElement>(
      '[data-device-file-actions]',
    );
    expect(pathEl?.textContent).toBe('Workstation · /papers/attention.PDF');
    expect(pathEl?.classList.contains('basis-60')).toBe(true);
    expect(pathEl?.classList.contains('grow')).toBe(true);
    expect(pathEl?.classList.contains('wrap-anywhere')).toBe(true);
    expect(pathEl?.classList.contains('flex-1')).toBe(false);
    expect(pathEl?.classList.contains('break-all')).toBe(false);
    expect(actionsEl?.textContent).toContain('files.pdfPageCount:3');
    expect(host.querySelector('[data-testid="pdf-page-1"]')).not.toBeNull();
    // No node-only capture/excerpt/highlight UI is mounted.
    expect(host.querySelector('[data-pdf-text-drag]')).toBeNull();

    const addButton = [...host.querySelectorAll('button')].find(
      (button) => button.textContent === 'files.addToSpace',
    );
    expect(addButton).toBeDefined();
    await act(async () => {
      addButton?.click();
    });
    expect(mocks.openFileReference).toHaveBeenCalledWith(
      'space-1',
      reference,
      'attention.PDF',
    );
    expect(mocks.closePreviewFile).toHaveBeenCalledWith(reference);
  });

  it('allows read-only Space browsing while hiding Add to Space when Space is read-only or already backed by a fileReference node', async () => {
    mocks.loadPdf.mockResolvedValue({
      bytes: samplePdfBytes,
      size: samplePdfBytes.length,
      contentVersion: 'b'.repeat(64),
      path: '/papers/spec.pdf',
    });
    useCanvasStore.setState({
      canvasId: 'space-ro',
      canvasAccess: { canvasId: 'space-ro', write: false, manage: false },
    });

    await act(async () => {
      root.render(
        <FileReferencePreview
          data={{
            fileReference: {
              agentletId: 'dev-linux',
              path: '/papers/spec.pdf',
            },
          }}
        />,
      );
    });
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="pdf-document"]')).not.toBeNull(),
    );
    expect(
      [...host.querySelectorAll('button')].some(
        (button) => button.textContent === 'files.addToSpace',
      ),
    ).toBe(false);

    // Even in a writable Space, an existing fileReference node omits Add to Space.
    useCanvasStore.setState({
      canvasId: 'space-1',
      canvasAccess: { canvasId: 'space-1', write: true, manage: true },
    });
    await act(async () => {
      root.render(
        <FileReferencePreview
          id="existing-file-ref"
          data={{
            fileReference: {
              agentletId: 'dev-linux',
              path: '/papers/spec.pdf',
            },
          }}
        />,
      );
    });
    expect(
      [...host.querySelectorAll('button')].some(
        (button) => button.textContent === 'files.addToSpace',
      ),
    ).toBe(false);
  });

  it('fails informatively on password-protected PDFs without calling window.prompt', async () => {
    const promptSpy = vi.fn();
    vi.stubGlobal('prompt', promptSpy);
    mocks.loadPdf.mockResolvedValue({
      bytes: samplePdfBytes,
      size: samplePdfBytes.length,
      contentVersion: 'c'.repeat(64),
      path: '/papers/secret.pdf',
    });

    await act(async () => {
      root.render(
        <FileReferencePreview
          id="node-ref"
          data={{
            fileReference: {
              agentletId: 'dev-linux',
              path: '/papers/secret.pdf',
            },
          }}
        />,
      );
    });
    await vi.waitFor(() => expect(mocks.documentProps).not.toBeNull());

    await act(async () => {
      mocks.documentProps?.onPassword?.(vi.fn(), 1);
    });

    expect(promptSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'files.pdfEncrypted',
    );
    expect(host.querySelector('[data-testid="pdf-document"]')).toBeNull();
  });

  it.each([
    [new DevicePdfLoadError('too_large', 'Too large'), 'files.pdfTooLarge:32'],
    [
      new DevicePdfLoadError('proxy_incompatible', 'Update Agentlet'),
      'files.pdfProxyIncompatible',
    ],
    [new DevicePdfLoadError('offline', 'Offline'), 'files.offline'],
    [new DevicePdfLoadError('invalid_pdf', 'Invalid'), 'files.pdfInvalid'],
  ])('renders explicit alert for %o', async (failure, expectedAlert) => {
    mocks.loadPdf.mockRejectedValueOnce(failure);

    await act(async () => {
      root.render(
        <FileReferencePreview
          data={{
            fileReference: { agentletId: 'dev-linux', path: '/papers/bad.pdf' },
          }}
        />,
      );
    });
    await vi.waitFor(() =>
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(
        expectedAlert,
      ),
    );
  });

  it('aborts in-flight binary reads when switching to another file', async () => {
    let firstSignal: AbortSignal | undefined;
    mocks.loadPdf
      .mockImplementationOnce(
        (
          _agentletId: string,
          _path: string,
          options?: { signal?: AbortSignal },
        ) => {
          firstSignal = options?.signal;
          return new Promise(() => {});
        },
      )
      .mockResolvedValueOnce({
        bytes: samplePdfBytes,
        size: samplePdfBytes.length,
        contentVersion: 'e'.repeat(64),
        path: '/papers/second.pdf',
      });

    await act(async () => {
      root.render(
        <FileReferencePreview
          data={{
            fileReference: {
              agentletId: 'dev-linux',
              path: '/papers/first.pdf',
            },
          }}
        />,
      );
    });
    await vi.waitFor(() => expect(firstSignal).toBeDefined());
    expect(firstSignal?.aborted).toBe(false);

    await act(async () => {
      root.render(
        <FileReferencePreview
          data={{
            fileReference: {
              agentletId: 'dev-linux',
              path: '/papers/second.pdf',
            },
          }}
        />,
      );
    });
    expect(firstSignal?.aborted).toBe(true);
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="pdf-document"]')).not.toBeNull(),
    );
    expect(host.textContent).toContain('/papers/second.pdf');
  });

  it('downloads the already-loaded PDF Blob immediately without re-fetching from the device', async () => {
    mocks.loadPdf.mockResolvedValue({
      bytes: samplePdfBytes,
      size: samplePdfBytes.length,
      contentVersion: 'f'.repeat(64),
      path: '/papers/attention.PDF',
    });

    await act(async () => {
      root.render(
        <FileReferencePreview
          data={{
            fileReference: {
              agentletId: 'dev-linux',
              path: '/papers/attention.PDF',
            },
          }}
        />,
      );
    });
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="pdf-document"]')).not.toBeNull(),
    );

    const downloadButton = [...host.querySelectorAll('button')].find(
      (candidate) => candidate.textContent === 'files.download',
    );
    expect(downloadButton).toBeDefined();
    await act(async () => {
      downloadButton?.click();
    });

    expect(mocks.loadBytes).not.toHaveBeenCalled();
    expect(mocks.triggerDownload).toHaveBeenCalledOnce();
    expect(mocks.triggerDownload.mock.calls[0]?.[0]).toBeInstanceOf(Blob);
    expect(mocks.triggerDownload.mock.calls[0]?.[1]).toBe('attention.pdf');
  });

  it('passes a scoped blob: URL (never a raw Blob) to Document across Activity hide/show and cold remounts, revoking on hide and invalidating cache on Refresh or encryption error', async () => {
    let urlCounter = 0;
    const createdBlobs: Blob[] = [];
    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation((obj: Blob | MediaSource) => {
        createdBlobs.push(obj as Blob);
        urlCounter += 1;
        return `blob:mock-pdf-${urlCounter}`;
      });
    const revokeUrlSpy = vi
      .spyOn(URL, 'revokeObjectURL')
      .mockImplementation(() => undefined);

    const updatedPdfBytes = new Uint8Array([
      0x25, 0x50, 0x44, 0x46, 0x2d, 0x32, 0x2e, 0x30,
    ]);
    mocks.loadPdf
      .mockResolvedValueOnce({
        bytes: samplePdfBytes,
        size: samplePdfBytes.length,
        contentVersion: 'v1'.repeat(32),
        path: '/papers/cached.pdf',
      })
      .mockResolvedValueOnce({
        bytes: updatedPdfBytes,
        size: updatedPdfBytes.length,
        contentVersion: 'v2'.repeat(32),
        path: '/papers/cached.pdf',
      })
      .mockResolvedValueOnce({
        bytes: samplePdfBytes,
        size: samplePdfBytes.length,
        contentVersion: 'v3'.repeat(32),
        path: '/papers/cached.pdf',
      });

    const ref = { agentletId: 'dev-linux', path: '/papers/cached.pdf' };

    await act(async () => {
      root.render(
        <Activity mode="visible">
          <FileReferencePreview data={{ fileReference: ref }} />
        </Activity>,
      );
    });
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="pdf-document"]')).not.toBeNull(),
    );
    expect(mocks.documentProps?.file).toBe('blob:mock-pdf-1');
    const firstBlob = createdBlobs[0];
    expect(firstBlob).toBeInstanceOf(Blob);
    expect(mocks.loadPdf).toHaveBeenCalledTimes(1);

    // Warm tab switch (Activity visible -> hidden -> visible) revokes the hidden URL
    // and mints a fresh blob: URL from the same cached Blob without re-fetching.
    await act(async () => {
      root.render(
        <Activity mode="hidden">
          <FileReferencePreview data={{ fileReference: ref }} />
        </Activity>,
      );
    });
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:mock-pdf-1');

    await act(async () => {
      root.render(
        <Activity mode="visible">
          <FileReferencePreview data={{ fileReference: ref }} />
        </Activity>,
      );
    });
    expect(mocks.loadPdf).toHaveBeenCalledTimes(1);
    expect(mocks.documentProps?.file).toBe('blob:mock-pdf-2');
    expect(createdBlobs[1]).toBe(firstBlob);

    // Cold unmount + remount as a Space fileReference node hits cache without RPC.
    await act(async () => {
      root.render(null);
    });
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:mock-pdf-2');

    await act(async () => {
      root.render(
        <FileReferencePreview id="space-node" data={{ fileReference: ref }} />,
      );
    });
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="pdf-document"]')).not.toBeNull(),
    );
    expect(mocks.loadPdf).toHaveBeenCalledTimes(1);
    expect(mocks.documentProps?.file).toBe('blob:mock-pdf-3');
    expect(createdBlobs[2]).toBe(firstBlob);

    // Manual Refresh invalidates cache and loads updated bytes from disk.
    const refreshButton = [...host.querySelectorAll('button')].find(
      (candidate) => candidate.textContent === 'files.refresh',
    );
    await act(async () => {
      refreshButton?.click();
    });
    await vi.waitFor(() => expect(mocks.loadPdf).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(mocks.documentProps?.file).toBe('blob:mock-pdf-4'),
    );
    expect(createdBlobs[3]).not.toBe(firstBlob);

    // Encrypted PDF detected during react-pdf parsing evicts the cached Blob
    // and Activity hide -> show reactivation must NOT repopulate it.
    await act(async () => {
      root.render(
        <Activity mode="visible">
          <FileReferencePreview id="space-node" data={{ fileReference: ref }} />
        </Activity>,
      );
    });
    await act(async () => {
      mocks.documentProps?.onPassword?.(vi.fn(), 1);
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'files.pdfEncrypted',
    );
    await act(async () => {
      root.render(
        <Activity mode="hidden">
          <FileReferencePreview id="space-node" data={{ fileReference: ref }} />
        </Activity>,
      );
    });
    await act(async () => {
      root.render(
        <Activity mode="visible">
          <FileReferencePreview id="space-node" data={{ fileReference: ref }} />
        </Activity>,
      );
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'files.pdfEncrypted',
    );
    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      root.render(
        <FileReferencePreview id="space-node" data={{ fileReference: ref }} />,
      );
    });
    await vi.waitFor(() => expect(mocks.loadPdf).toHaveBeenCalledTimes(3));

    createUrlSpy.mockRestore();
    revokeUrlSpy.mockRestore();
  });

  it('toggles between built-in and browser PDF viewer modes reusing the loaded Blob, preserves the browser iframe across Activity tab switches, and revokes on hidden eviction', async () => {
    mocks.loadPdf.mockResolvedValue({
      bytes: samplePdfBytes,
      size: samplePdfBytes.length,
      contentVersion: 'b'.repeat(64),
      path: '/papers/browser-toggle.pdf',
    });
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const createObjectURLSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => {
        const next = `blob:http://localhost/pdf-${createdUrls.length + 1}`;
        createdUrls.push(next);
        return next;
      });
    const revokeObjectURLSpy = vi
      .spyOn(URL, 'revokeObjectURL')
      .mockImplementation((url) => {
        revokedUrls.push(url);
      });

    try {
      Object.defineProperty(window.navigator, 'pdfViewerEnabled', {
        value: false,
        configurable: true,
      });
      const ref = {
        agentletId: 'dev-linux',
        path: '/papers/browser-toggle.pdf',
      };

      await act(async () => {
        root.render(<FileReferencePreview data={{ fileReference: ref }} />);
      });
      await vi.waitFor(() =>
        expect(
          host.querySelector('[data-testid="pdf-document"]'),
        ).not.toBeNull(),
      );
      expect(
        host.querySelector('button[aria-label="node.browserPdfViewer"]'),
      ).toBeNull();

      Object.defineProperty(window.navigator, 'pdfViewerEnabled', {
        value: true,
        configurable: true,
      });
      const renderInScope = (isActive: boolean) => (
        <RetainedPreviewTabScope
          tabId="tab-device-pdf"
          targetKey='["file","dev-linux","/papers/browser-toggle.pdf"]'
          isActive={isActive}
        >
          <Activity mode={isActive ? 'visible' : 'hidden'}>
            <FileReferencePreview data={{ fileReference: ref }} />
          </Activity>
        </RetainedPreviewTabScope>
      );

      await act(async () => {
        root.render(renderInScope(true));
      });

      const toggleButton = host.querySelector<HTMLButtonElement>(
        'button[aria-label="node.browserPdfViewer"]',
      );
      expect(toggleButton).not.toBeNull();
      expect(toggleButton?.getAttribute('aria-pressed')).toBe('false');
      expect(mocks.loadPdf).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(mocks.documentProps?.file).toBe('blob:http://localhost/pdf-2'),
      );
      expect(revokedUrls).toEqual(['blob:http://localhost/pdf-1']);

      await act(async () => {
        toggleButton?.click();
      });
      await vi.waitFor(() =>
        expect(host.querySelector('iframe')?.getAttribute('src')).toBe(
          'blob:http://localhost/pdf-3',
        ),
      );
      expect(revokedUrls).toEqual([
        'blob:http://localhost/pdf-1',
        'blob:http://localhost/pdf-2',
      ]);
      const initialIframe = host.querySelector('iframe');
      expect(initialIframe).not.toBeNull();
      expect(toggleButton?.getAttribute('aria-pressed')).toBe('true');
      expect(host.querySelector('[data-testid="pdf-document"]')).toBeNull();
      expect(host.querySelector('iframe')?.hasAttribute('sandbox')).toBe(false);
      expect(mocks.loadPdf).toHaveBeenCalledTimes(1);

      // Activity hide inside RetainedPreviewTabScope keeps the exact iframe DOM node and unrevoked blob URL so reading position survives tab switches.
      await act(async () => {
        root.render(renderInScope(false));
      });
      expect(revokedUrls).toEqual([
        'blob:http://localhost/pdf-1',
        'blob:http://localhost/pdf-2',
      ]);
      expect(host.querySelector('iframe')).toBe(initialIframe);
      expect(host.querySelector('iframe')?.getAttribute('src')).toBe(
        'blob:http://localhost/pdf-3',
      );

      // Activity wake preserves the identical iframe and blob URL without extra device reads.
      await act(async () => {
        root.render(renderInScope(true));
      });
      expect(host.querySelector('iframe')).toBe(initialIframe);
      expect(host.querySelector('iframe')?.getAttribute('src')).toBe(
        'blob:http://localhost/pdf-3',
      );
      expect(mocks.loadPdf).toHaveBeenCalledTimes(1);

      // Switching back to built-in revokes the browser blob URL and mints an Activity-safe built-in blob URL without extra reads.
      const visibleToggle = host.querySelector<HTMLButtonElement>(
        'button[aria-label="node.browserPdfViewer"]',
      );
      await act(async () => {
        visibleToggle?.click();
      });
      expect(revokedUrls).toEqual([
        'blob:http://localhost/pdf-1',
        'blob:http://localhost/pdf-2',
        'blob:http://localhost/pdf-3',
      ]);
      expect(host.querySelector('iframe')).toBeNull();
      expect(host.querySelector('[data-testid="pdf-document"]')).not.toBeNull();
      await vi.waitFor(() =>
        expect(mocks.documentProps?.file).toBe('blob:http://localhost/pdf-4'),
      );
      expect(mocks.loadPdf).toHaveBeenCalledTimes(1);

      // Switch back to browser mode, hide the tab, then evict/unmount the scope while hidden: revokes the retained browser blob URL immediately.
      await act(async () => {
        visibleToggle?.click();
      });
      await vi.waitFor(() =>
        expect(host.querySelector('iframe')?.getAttribute('src')).toBe(
          'blob:http://localhost/pdf-5',
        ),
      );
      await act(async () => {
        root.render(renderInScope(false));
      });
      expect(revokedUrls).toEqual([
        'blob:http://localhost/pdf-1',
        'blob:http://localhost/pdf-2',
        'blob:http://localhost/pdf-3',
        'blob:http://localhost/pdf-4',
      ]);
      await act(async () => {
        root.render(null);
      });
      expect(revokedUrls).toEqual([
        'blob:http://localhost/pdf-1',
        'blob:http://localhost/pdf-2',
        'blob:http://localhost/pdf-3',
        'blob:http://localhost/pdf-4',
        'blob:http://localhost/pdf-5',
      ]);
    } finally {
      createObjectURLSpy.mockRestore();
      revokeObjectURLSpy.mockRestore();
      Reflect.deleteProperty(window.navigator, 'pdfViewerEnabled');
    }
  });

  it('supports indexed in-preview search across virtualized pages for node-free PDF tabs, closes Find when switching to Browser viewer, and marks unavailable on error', async () => {
    mocks.loadPdf.mockResolvedValueOnce({
      bytes: samplePdfBytes,
      size: samplePdfBytes.length,
      contentVersion: 's'.repeat(64),
      path: '/papers/searchable.pdf',
    });
    const searchTargetKey = 'file:canvas-1:dev-linux:/papers/searchable.pdf';
    Object.defineProperty(window.navigator, 'pdfViewerEnabled', {
      value: true,
      configurable: true,
    });

    try {
      await act(async () => {
        root.render(
          <PreviewSearchBody
            searchId={searchTargetKey}
            hasFocusPriority
            requiresAdapter
          >
            <FileReferencePreview
              searchNodeId={searchTargetKey}
              data={{
                fileReference: {
                  agentletId: 'dev-linux',
                  path: '/papers/searchable.pdf',
                },
              }}
            />
          </PreviewSearchBody>,
        );
      });
      await vi.waitFor(() =>
        expect(
          host.querySelector('[data-testid="pdf-document"]'),
        ).not.toBeNull(),
      );

      // Simulate a 3-page PDF where "quantum" appears on page 1 and page 3.
      await act(async () => {
        mocks.documentProps?.onLoadSuccess?.({
          numPages: 3,
          getPage: async (pageNum: number) => ({
            getViewport: () => ({ width: 600, height: 800 }),
            getTextContent: async () => ({
              items:
                pageNum === 2
                  ? [{ str: 'background section', hasEOL: false }]
                  : [{ str: `quantum result ${pageNum}`, hasEOL: false }],
            }),
          }),
        } as unknown as { numPages: number });
      });

      await act(async () => {
        usePreviewSearchStore.getState().open(searchTargetKey);
        usePreviewSearchStore.getState().setQuery('quantum');
      });

      await vi.waitFor(() => expect(host.textContent).toContain('1/2'));
      expect(
        host.querySelector('[data-preview-search-content]'),
      ).not.toBeNull();
      expect(
        host.querySelector('[data-search-exclude]')?.textContent,
      ).toContain('/papers/searchable.pdf');

      // Switching to Browser viewer mode closes the Huabu Find bar so native browser Find owns Ctrl+F.
      const toggleButton = host.querySelector<HTMLButtonElement>(
        'button[aria-label="node.browserPdfViewer"]',
      );
      await act(async () => {
        toggleButton?.click();
      });
      expect(usePreviewSearchStore.getState().isOpen).toBe(false);
      expect(
        host
          .querySelector('[data-pdf-viewer-mode="browser"]')
          ?.getAttribute('data-pdf-viewer-mode'),
      ).toBe('browser');

      // Terminal PDF load error marks data-search-unavailable and closes active Find for that target.
      const brokenTargetKey = 'file:canvas-1:dev-linux:/papers/broken.pdf';
      usePreviewSearchStore.getState().open(brokenTargetKey);
      mocks.loadPdf.mockRejectedValueOnce(
        new DevicePdfLoadError('invalid_pdf', 'Corrupt PDF'),
      );
      await act(async () => {
        root.render(
          <PreviewSearchBody
            searchId={brokenTargetKey}
            hasFocusPriority
            requiresAdapter
          >
            <FileReferencePreview
              searchNodeId={brokenTargetKey}
              data={{
                fileReference: {
                  agentletId: 'dev-linux',
                  path: '/papers/broken.pdf',
                },
              }}
            />
          </PreviewSearchBody>,
        );
      });
      await vi.waitFor(() =>
        expect(host.querySelector('[data-search-unavailable]')).not.toBeNull(),
      );
      expect(usePreviewSearchStore.getState().isOpen).toBe(false);
    } finally {
      usePreviewSearchStore.getState().close();
      Reflect.deleteProperty(window.navigator, 'pdfViewerEnabled');
    }
  });

  it('stages selection comments for both node-free and fileReference PDF previews, and gates write-only actions in read-only Spaces', async () => {
    const contentVersion = 'd'.repeat(64);
    mocks.loadPdf.mockResolvedValue({
      bytes: samplePdfBytes,
      size: samplePdfBytes.length,
      contentVersion,
      path: '/papers/commentable.pdf',
    });

    useWorkspaceStore.setState({
      workspaceId: 'ws-pdf-comments',
      isSyncing: false,
    });
    useCanvasStore.setState({
      canvasId: 'space-1',
      isLoading: false,
      pendingForkThreadIds: {},
      canvasAccess: { canvasId: 'space-1', write: true, manage: true },
      nodes: [
        {
          id: 'node-q1',
          type: 'question',
          position: { x: 0, y: 0 },
          data: { label: 'PDF Review Thread', threadId: 'thread-q1' },
        },
      ],
    });
    useChatStore.setState({ threadsById: {}, threadMap: {} });
    useAcpProfilesStore.setState({
      loaded: true,
      error: null,
      profiles: [],
      selectableProfileIds: [],
      agentDefaults: null,
      defaultsError: null,
      recentConversationProfileId: null,
    });
    useCommentDestinationMemory.setState({
      lastComment: {
        kind: 'agent',
        destination: { nodeId: 'node-q1', threadId: 'thread-q1' },
      },
    });

    const selectFirstPageText = async () => {
      const pageEl = host.querySelector<HTMLElement>(
        '[data-pdf-page-index="0"]',
      );
      const textHost = host.querySelector<HTMLElement>(
        '[data-testid="pdf-page-1"]',
      );
      const textNode = textHost?.firstChild;
      if (!pageEl || !textNode) throw new Error('Missing PDF page text node');
      pageEl.getBoundingClientRect = () => new DOMRect(0, 0, 600, 800);
      const range = document.createRange();
      range.selectNodeContents(textNode);
      range.getClientRects = () =>
        [new DOMRect(40, 80, 220, 20)] as unknown as DOMRectList;
      range.getBoundingClientRect = () => new DOMRect(40, 80, 220, 20);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      const viewport = host.querySelector<HTMLElement>(
        '[data-pdf-scroll-viewport]',
      );
      await act(async () => {
        viewport?.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
      });
    };

    const reference = {
      agentletId: 'dev-linux',
      path: '/papers/commentable.pdf',
      deviceName: 'Workstation',
    };

    // 1. Node-free PDF preview (opened from File Explorer): stages without nodeId.
    await act(async () => {
      root.render(<FileReferencePreview data={{ fileReference: reference }} />);
    });
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid="pdf-document"]')).not.toBeNull(),
    );
    await act(async () => {
      mocks.documentProps?.onLoadSuccess?.({ numPages: 2 });
    });

    expect(
      host.querySelector('button[aria-label="node.selectAreaToCapture"]'),
    ).not.toBeNull();
    await selectFirstPageText();

    expect(host.querySelector('[data-pdf-text-drag]')).not.toBeNull();
    expect(
      document.body.querySelector('button[aria-label="node.highlightText"]'),
    ).toBeNull();
    const copyButton = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="messages.copy"]',
    );
    const saveNoteButton = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="messages.addAsNote"]',
    );
    const commentButton = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="messages.commentSelection"]',
    );
    expect(copyButton).not.toBeNull();
    expect(saveNoteButton?.disabled).toBe(false);
    expect(commentButton).not.toBeNull();

    await act(async () => {
      commentButton?.click();
    });
    expect(document.body.textContent).toContain(
      'messages.commentCapturedFile · /papers/commentable.pdf',
    );
    const textarea =
      document.body.querySelector<HTMLTextAreaElement>('textarea');
    expect(textarea).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(textarea, 'Verify scaling');
      textarea?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const confirmButton = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="messages.addCommentToInput"]',
    );
    expect(confirmButton?.disabled).toBe(false);
    await act(async () => {
      confirmButton?.click();
    });

    const stagedNodeFree =
      useChatStore.getState().threadsById['thread-q1']?.pendingQuotedComments;
    expect(stagedNodeFree).toHaveLength(1);
    expect(stagedNodeFree?.[0]).toMatchObject({
      quote: 'Theorem',
      comment: 'Verify scaling',
      source: {
        kind: 'file-reference',
        canvasId: 'space-1',
        agentletId: 'dev-linux',
        path: '/papers/commentable.pdf',
        contentVersion,
        pages: [1],
      },
    });
    expect(
      (stagedNodeFree?.[0]?.source as { nodeId?: string } | undefined)?.nodeId,
    ).toBeUndefined();

    // 2. Backed by a fileReference node in a read-only Space: stages with nodeId while gating write actions.
    useCanvasStore.setState({
      canvasAccess: { canvasId: 'space-1', write: false, manage: false },
    });
    await act(async () => {
      root.render(
        <FileReferencePreview
          id="node-file-pdf"
          data={{ fileReference: reference }}
        />,
      );
    });
    await act(async () => {
      mocks.documentProps?.onLoadSuccess?.({ numPages: 2 });
    });

    expect(
      host.querySelector('button[aria-label="node.selectAreaToCapture"]'),
    ).toBeNull();
    await selectFirstPageText();
    expect(
      host.querySelector('[data-pdf-text-selection-outline]'),
    ).not.toBeNull();
    expect(host.querySelector('[data-pdf-text-drag]')).toBeNull();
    expect(
      document.body.querySelector<HTMLButtonElement>(
        'button[aria-label="messages.addAsNote"]',
      )?.disabled,
    ).toBe(true);

    const nodeCommentButton = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="messages.commentSelection"]',
    );
    await act(async () => {
      nodeCommentButton?.click();
    });
    const nodeTextarea =
      document.body.querySelector<HTMLTextAreaElement>('textarea');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(nodeTextarea, 'Check node-backed PDF');
      nodeTextarea?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const nodeConfirm = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="messages.addCommentToInput"]',
    );
    await act(async () => {
      nodeConfirm?.click();
    });

    const stagedWithNode =
      useChatStore.getState().threadsById['thread-q1']?.pendingQuotedComments;
    expect(stagedWithNode).toHaveLength(2);
    expect(stagedWithNode?.[1]?.source).toEqual({
      kind: 'file-reference',
      canvasId: 'space-1',
      nodeId: 'node-file-pdf',
      agentletId: 'dev-linux',
      path: '/papers/commentable.pdf',
      contentVersion,
      pages: [1],
    });
    window.getSelection()?.removeAllRanges();
  });
});
