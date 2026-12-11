// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Activity, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { DevicePdfLoadError } from '@/api/device-files';
import {
  clearDeviceFileCache,
  getCachedDeviceTextFile,
} from '@/api/deviceFileCache';
import useCanvasStore from '@/store/canvasStore';
import { usePreviewSearchStore } from '@/store/previewSearchStore';

import { FileReferencePreview } from './FileReferencePreview';

import type * as DeviceFilesApi from '@/api/device-files';
import type { MilkdownPreviewProps } from '@/components/Milkdown/MilkdownPreview';
import type * as PreviewWorkspaceActionsModule from '@/store/previewWorkspace/actions';
import type * as NodeDownloadModule from '@/utils/io/nodeDownload';
import type { FileReadResult } from '@huabu/shared';
import type * as ReactI18next from 'react-i18next';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  loadBytes: vi.fn(),
  triggerDownload: vi.fn(),
  openFileReference: vi.fn(),
  closePreviewFile: vi.fn(),
  viewer: vi.fn(),
  markdown: vi.fn(),
  t: (key: string, options?: Record<string, unknown>) =>
    options?.limitMiB !== undefined ? `${key}:${options.limitMiB}` : key,
}));
vi.mock('@/components/Milkdown/MilkdownPreview', () => ({
  MilkdownPreview: (props: MilkdownPreviewProps) => {
    mocks.markdown(props);
    return <article>{props.markdown}</article>;
  },
}));
vi.mock('@/api/device-files', async (original) => ({
  ...(await original<typeof DeviceFilesApi>()),
  readDeviceFile: mocks.read,
  loadDeviceFileBytes: mocks.loadBytes,
}));
vi.mock('@/utils/io/nodeDownload', async (original) => ({
  ...(await original<typeof NodeDownloadModule>()),
  triggerBlobDownload: mocks.triggerDownload,
}));
vi.mock('@/store/previewWorkspace/actions', async (original) => ({
  ...(await original<typeof PreviewWorkspaceActionsModule>()),
  openFileReference: mocks.openFileReference,
  closePreviewFile: mocks.closePreviewFile,
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof ReactI18next>()),
  useTranslation: () => ({ t: mocks.t }),
}));
vi.mock('@/components/CodeMirror/RawMarkdownEditor', () => ({
  default: (props: {
    value: string;
    readOnly: boolean;
    plainText: boolean;
  }) => {
    mocks.viewer(props);
    return <pre>{props.value}</pre>;
  },
}));
const reference = { agentletId: 'remote-device', path: '/source.tex' };
const result = (text: string): FileReadResult => ({
  path: '/source.tex',
  text,
  encoding: 'utf-8',
  byteLength: text.length,
  size: 400_000,
  contentVersion: 'a'.repeat(64),
  nextCursor: 'next',
});
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  clearDeviceFileCache();
  usePreviewSearchStore.getState().close();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const button = (label: string) => {
  const found = [...host.querySelectorAll('button')].find(
    (candidate) => candidate.textContent === label,
  );
  if (!found) throw new Error(`Missing ${label}`);
  return found;
};
async function open() {
  await act(async () =>
    root.render(
      <FileReferencePreview
        id="node-reference"
        data={{ fileReference: reference }}
      />,
    ),
  );
  await act(async () => {
    await vi.waitFor(() => expect(host.querySelector('pre')).not.toBeNull());
  });
}

it('reads source into a plain-text readonly viewer and never exceeds 256 KiB across UTF-8-sized chunks', async () => {
  mocks.read.mockImplementation(
    async (_device: string, args: { limitBytes?: number }) =>
      result('a'.repeat(Math.min(args.limitBytes ?? 65_536, 65_533))),
  );
  await open();
  expect(mocks.read.mock.calls[0]?.[0]).toBe('remote-device');
  for (let i = 0; i < 4; i++)
    await act(async () => button('files.readMore').click());
  expect(host.querySelector('pre')?.textContent?.length).toBe(262_144);
  expect(host.textContent).toContain('files.previewLimit');
  expect(mocks.read.mock.calls.at(-1)?.[1]).toMatchObject({ limitBytes: 12 });
  expect(mocks.viewer.mock.calls.at(-1)?.[0]).toMatchObject({
    readOnly: true,
    plainText: true,
  });
});

it('keeps stale text visibly errored until manual refresh, drops the continuation cursor, and does not repopulate cache on Activity reactivation', async () => {
  mocks.read
    .mockResolvedValueOnce(result('\\documentclass{article}'))
    .mockRejectedValueOnce(new Error('File changed'))
    .mockResolvedValueOnce({ ...result('replacement'), nextCursor: undefined });
  await act(async () =>
    root.render(
      <Activity mode="visible">
        <FileReferencePreview
          id="node-reference"
          data={{ fileReference: reference }}
        />
      </Activity>,
    ),
  );
  await act(async () => {
    await vi.waitFor(() => expect(host.querySelector('pre')).not.toBeNull());
  });
  expect(getCachedDeviceTextFile('remote-device', '/source.tex')).toBeDefined();

  await act(async () => button('files.readMore').click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    'File changed',
  );
  expect(button('files.readMore').disabled).toBe(true);
  expect(host.querySelector('pre')?.textContent).toBe(
    '\\documentclass{article}',
  );
  expect(
    getCachedDeviceTextFile('remote-device', '/source.tex'),
  ).toBeUndefined();

  // Reactivating the retained tab via Activity must NOT write the invalidated prefix/cursor back into cache.
  await act(async () =>
    root.render(
      <Activity mode="hidden">
        <FileReferencePreview
          id="node-reference"
          data={{ fileReference: reference }}
        />
      </Activity>,
    ),
  );
  await act(async () =>
    root.render(
      <Activity mode="visible">
        <FileReferencePreview
          id="node-reference"
          data={{ fileReference: reference }}
        />
      </Activity>,
    ),
  );
  expect(
    getCachedDeviceTextFile('remote-device', '/source.tex'),
  ).toBeUndefined();
  expect(host.querySelector('pre')?.textContent).toBe(
    '\\documentclass{article}',
  );

  await act(async () => button('files.refresh').click());
  expect(mocks.read.mock.calls.at(-1)?.[1]).toEqual({ path: '/source.tex' });
  expect(host.querySelector('pre')?.textContent).toBe('replacement');
  expect(
    getCachedDeviceTextFile('remote-device', '/source.tex')?.result.text,
  ).toBe('replacement');
});

it('offers isolated reading for complete Markdown and keeps source actions in source mode', async () => {
  mocks.read.mockResolvedValue({
    ...result('# Heading'),
    nextCursor: undefined,
  });
  await act(async () =>
    root.render(
      <FileReferencePreview
        id="markdown"
        data={{ fileReference: { ...reference, path: '/README.md' } }}
      />,
    ),
  );
  await act(async () => {
    await vi.waitFor(() =>
      expect(host.querySelector('article')).not.toBeNull(),
    );
  });
  expect(mocks.markdown.mock.calls.at(-1)?.[0]).toMatchObject({
    markdown: '# Heading',
    singleFile: true,
  });
  await act(async () => button('files.source').click());
  expect(host.querySelector('article')).toBeNull();
  expect(mocks.viewer.mock.calls.at(-1)?.[0]).toMatchObject({
    readOnly: true,
    plainText: true,
    languageFilename: '/README.md',
  });
  expect(mocks.read).toHaveBeenCalledOnce();
});

it('never renders a Markdown prefix as a complete document or automatically reads the remainder', async () => {
  mocks.read.mockResolvedValue(result('| unfinished table'));
  await act(async () =>
    root.render(
      <FileReferencePreview
        id="partial"
        data={{ fileReference: { ...reference, path: '/README.md' } }}
      />,
    ),
  );
  await act(async () => {
    await vi.waitFor(() => expect(host.querySelector('pre')).not.toBeNull());
  });
  expect(host.textContent).toContain('files.partialMarkdown');
  expect(button('files.reading').disabled).toBe(true);
  expect(mocks.markdown).not.toHaveBeenCalled();
  expect(mocks.read).toHaveBeenCalledOnce();
});

it('reports Markdown rendering failures and returns to source without another device read', async () => {
  mocks.read.mockResolvedValue({
    ...result('# Heading'),
    nextCursor: undefined,
  });
  await act(async () =>
    root.render(
      <FileReferencePreview
        id="markdown"
        data={{ fileReference: { ...reference, path: '/README.md' } }}
      />,
    ),
  );
  await act(async () => {
    await vi.waitFor(() =>
      expect(host.querySelector('article')).not.toBeNull(),
    );
  });
  const props: MilkdownPreviewProps = mocks.markdown.mock.calls.at(-1)?.[0];
  if (!props?.onLoadError) throw new Error('Missing render failure handler');
  await act(async () => props.onLoadError?.(new Error('Renderer unavailable')));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    'Renderer unavailable',
  );
  expect(host.querySelector('article')).toBeNull();
  expect(host.querySelector('pre')?.textContent).toBe('# Heading');
  expect(button('files.reading').disabled).toBe(true);
  expect(mocks.read).toHaveBeenCalledOnce();
});

it('displays leading YAML frontmatter separately in reading mode while preserving full source text', async () => {
  const fullMarkdown =
    '---\ntitle: Guide\ntags:\n  - one\n  - two\n---\n\n# Heading\n\nBody';
  mocks.read.mockResolvedValue({
    ...result(fullMarkdown),
    path: '/guide.md',
    nextCursor: undefined,
  });
  await act(async () =>
    root.render(
      <FileReferencePreview
        id="markdown"
        data={{ fileReference: { ...reference, path: '/guide.md' } }}
      />,
    ),
  );
  await act(async () => {
    await vi.waitFor(() =>
      expect(host.querySelector('article')).not.toBeNull(),
    );
  });

  const section = host.querySelector('section[aria-label="files.frontmatter"]');
  expect(section).not.toBeNull();
  expect(section?.querySelector('pre')?.textContent).toBe(
    'title: Guide\ntags:\n  - one\n  - two',
  );
  expect(mocks.markdown.mock.calls.at(-1)?.[0]).toMatchObject({
    markdown: '\n# Heading\n\nBody',
    singleFile: true,
  });

  const toggle = button('files.frontmatter');
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  await act(async () => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(section?.querySelector('pre')).toBeNull();

  await act(async () => button('files.source').click());
  expect(
    host.querySelector('section[aria-label="files.frontmatter"]'),
  ).toBeNull();
  expect(mocks.viewer.mock.calls.at(-1)?.[0]).toMatchObject({
    value: fullMarkdown,
    readOnly: true,
    plainText: true,
    languageFilename: '/guide.md',
  });
});

it('handles empty frontmatter, frontmatter-only files, and unterminated opening dashes cleanly', async () => {
  mocks.read.mockResolvedValueOnce({
    ...result('---\n---\n# Empty Meta'),
    path: '/empty-meta.md',
    nextCursor: undefined,
  });
  await act(async () =>
    root.render(
      <FileReferencePreview
        id="markdown"
        data={{ fileReference: { ...reference, path: '/empty-meta.md' } }}
      />,
    ),
  );
  await act(async () => {
    await vi.waitFor(() =>
      expect(host.querySelector('article')).not.toBeNull(),
    );
  });
  expect(
    host.querySelector('section[aria-label="files.frontmatter"]')?.textContent,
  ).toContain('files.emptyFrontmatter');
  expect(mocks.markdown.mock.calls.at(-1)?.[0]).toMatchObject({
    markdown: '# Empty Meta',
  });

  mocks.markdown.mockClear();
  mocks.read.mockResolvedValueOnce({
    ...result('---\nid: sidecar-only\n---\n'),
    path: '/sidecar.md',
    nextCursor: undefined,
  });
  await act(async () =>
    root.render(
      <FileReferencePreview
        id="markdown"
        data={{ fileReference: { ...reference, path: '/sidecar.md' } }}
      />,
    ),
  );
  await act(async () => {
    await vi.waitFor(() =>
      expect(
        host.querySelector('section[aria-label="files.frontmatter"] pre')
          ?.textContent,
      ).toBe('id: sidecar-only'),
    );
  });
  expect(host.querySelector('article')).toBeNull();
  expect(mocks.markdown).not.toHaveBeenCalled();

  const unterminated = '---\ntitle: Unclosed\n\n# Body';
  mocks.read.mockResolvedValueOnce({
    ...result(unterminated),
    path: '/unterminated.md',
    nextCursor: undefined,
  });
  await act(async () =>
    root.render(
      <FileReferencePreview
        id="markdown"
        data={{ fileReference: { ...reference, path: '/unterminated.md' } }}
      />,
    ),
  );
  await act(async () => {
    await vi.waitFor(() =>
      expect(host.querySelector('article')?.textContent).toBe(unterminated),
    );
  });
  expect(
    host.querySelector('section[aria-label="files.frontmatter"]'),
  ).toBeNull();
});

it('downloads the full original file from the preview toolbar via fs-read-bytes even when preview text is capped at 256 KiB', async () => {
  mocks.read.mockResolvedValueOnce(result('\\documentclass{article}'));
  const fullBytes = new TextEncoder().encode('complete-file-bytes-400k');
  mocks.loadBytes.mockResolvedValueOnce({
    bytes: fullBytes,
    size: fullBytes.length,
    contentVersion: 'a'.repeat(64),
    path: '/source.tex',
  });
  await open();

  await act(async () => button('files.download').click());
  await vi.waitFor(() => expect(mocks.triggerDownload).toHaveBeenCalledOnce());
  expect(mocks.loadBytes).toHaveBeenCalledWith(
    'remote-device',
    '/source.tex',
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(mocks.triggerDownload.mock.calls[0]?.[0]).toBeInstanceOf(Blob);
  expect(mocks.triggerDownload.mock.calls[0]?.[1]).toBe('source.tex');

  mocks.loadBytes.mockRejectedValueOnce(
    new DevicePdfLoadError('too_large', 'Too large'),
  );
  await act(async () => button('files.download').click());
  await vi.waitFor(() =>
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'files.downloadTooLarge:32',
    ),
  );
});

it('preserves Source mode and loaded content across Activity hide/show without refetching, and re-reads on manual Refresh', async () => {
  mocks.read
    .mockResolvedValueOnce({
      ...result('# Initial Markdown'),
      path: '/README.md',
      nextCursor: undefined,
    })
    .mockResolvedValueOnce({
      ...result('# Updated Markdown'),
      path: '/README.md',
      nextCursor: undefined,
    });

  await act(async () =>
    root.render(
      <Activity mode="visible">
        <FileReferencePreview
          id="markdown"
          data={{ fileReference: { ...reference, path: '/README.md' } }}
        />
      </Activity>,
    ),
  );
  await act(async () => {
    await vi.waitFor(() =>
      expect(host.querySelector('article')?.textContent).toBe(
        '# Initial Markdown',
      ),
    );
  });
  await act(async () => button('files.source').click());
  expect(host.querySelector('pre')?.textContent).toBe('# Initial Markdown');
  expect(mocks.read).toHaveBeenCalledTimes(1);

  await act(async () =>
    root.render(
      <Activity mode="hidden">
        <FileReferencePreview
          id="markdown"
          data={{ fileReference: { ...reference, path: '/README.md' } }}
        />
      </Activity>,
    ),
  );
  await act(async () =>
    root.render(
      <Activity mode="visible">
        <FileReferencePreview
          id="markdown"
          data={{ fileReference: { ...reference, path: '/README.md' } }}
        />
      </Activity>,
    ),
  );

  // Source mode and loaded content remain intact with zero extra RPCs.
  expect(mocks.read).toHaveBeenCalledTimes(1);
  expect(host.querySelector('article')).toBeNull();
  expect(host.querySelector('pre')?.textContent).toBe('# Initial Markdown');

  await act(async () => button('files.refresh').click());
  await act(async () => {
    await vi.waitFor(() =>
      expect(host.querySelector('pre')?.textContent).toBe('# Updated Markdown'),
    );
  });
  expect(mocks.read).toHaveBeenCalledTimes(2);
});

it('hydrates expanded Read more content from the in-memory cache across cold remounts without caching errors', async () => {
  mocks.read.mockResolvedValueOnce(result('chunk-1\n')).mockResolvedValueOnce({
    ...result('chunk-2'),
    nextCursor: undefined,
  });

  await open();
  await act(async () => button('files.readMore').click());
  expect(host.querySelector('pre')?.textContent).toBe('chunk-1\nchunk-2');
  expect(mocks.read).toHaveBeenCalledTimes(2);

  // Cold unmount (e.g., 3+ tab eviction or Add to Space handoff) then remount:
  await act(async () => root.render(null));
  await act(async () =>
    root.render(
      <FileReferencePreview
        id="promoted-node"
        data={{ fileReference: reference }}
      />,
    ),
  );
  expect(host.querySelector('pre')?.textContent).toBe('chunk-1\nchunk-2');
  expect(mocks.read).toHaveBeenCalledTimes(2);

  // Failed reads on another file must never be cached.
  mocks.read
    .mockRejectedValueOnce(new Error('Device offline'))
    .mockResolvedValueOnce({
      ...result('recovered'),
      path: '/offline.ts',
      nextCursor: undefined,
    });
  await act(async () =>
    root.render(
      <FileReferencePreview
        data={{ fileReference: { ...reference, path: '/offline.ts' } }}
      />,
    ),
  );
  await vi.waitFor(() =>
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'Device offline',
    ),
  );
  await act(async () => root.render(null));
  await act(async () =>
    root.render(
      <FileReferencePreview
        data={{ fileReference: { ...reference, path: '/offline.ts' } }}
      />,
    ),
  );
  await vi.waitFor(() =>
    expect(host.querySelector('pre')?.textContent).toBe('recovered'),
  );
});

it('forwards searchNodeId to node-free source previews, excludes toolbar chrome, and closes active search on unrecoverable load failure', async () => {
  mocks.read.mockResolvedValueOnce({
    ...result('export const value = 42;'),
    path: '/index.ts',
    nextCursor: undefined,
  });

  await act(async () =>
    root.render(
      <FileReferencePreview
        searchNodeId="file:canvas-1:remote-device:/index.ts"
        data={{ fileReference: { ...reference, path: '/index.ts' } }}
      />,
    ),
  );
  await vi.waitFor(() =>
    expect(host.querySelector('pre')?.textContent).toBe(
      'export const value = 42;',
    ),
  );
  expect(mocks.viewer.mock.calls.at(-1)?.[0]).toMatchObject({
    searchNodeId: 'file:canvas-1:remote-device:/index.ts',
    readOnly: true,
    plainText: true,
  });
  expect(host.querySelector('[data-search-exclude]')?.textContent).toContain(
    '/index.ts',
  );
  expect(host.querySelector('[data-search-unavailable]')).toBeNull();

  // Binary / unsupported load failure with no text marks preview unavailable for Find and closes any open Find session for that target.
  usePreviewSearchStore
    .getState()
    .open('file:canvas-1:remote-device:/archive.bin');
  mocks.read.mockRejectedValueOnce(new Error('Binary file is not UTF-8'));
  await act(async () =>
    root.render(
      <FileReferencePreview
        searchNodeId="file:canvas-1:remote-device:/archive.bin"
        data={{ fileReference: { ...reference, path: '/archive.bin' } }}
      />,
    ),
  );
  await vi.waitFor(() =>
    expect(host.querySelector('[data-search-unavailable]')).not.toBeNull(),
  );
  expect(usePreviewSearchStore.getState().isOpen).toBe(false);
});

it('keeps the file path readable with a non-zero flex basis and groups toolbar actions for narrow mobile/split containers', async () => {
  useCanvasStore.setState({
    canvasId: 'space-1',
    canvasAccess: { canvasId: 'space-1', write: true, manage: true },
  });
  const deepReference = {
    agentletId: 'remote-device',
    deviceName: 'Mobile Host',
    path: '/mnt/huabu/ext/dev/fix/issue-588/docs/guide.md',
  };
  mocks.read.mockResolvedValueOnce({
    ...result('# Mobile Layout'),
    path: deepReference.path,
    nextCursor: undefined,
  });

  await act(async () =>
    root.render(
      <FileReferencePreview data={{ fileReference: deepReference }} />,
    ),
  );
  await vi.waitFor(() => expect(host.querySelector('article')).not.toBeNull());

  const header = host.querySelector<HTMLElement>('[data-device-file-header]');
  const pathEl = host.querySelector<HTMLElement>('[data-device-file-path]');
  const actionsEl = host.querySelector<HTMLElement>(
    '[data-device-file-actions]',
  );
  expect(header).not.toBeNull();
  expect(header?.hasAttribute('data-search-exclude')).toBe(true);
  expect(pathEl?.textContent).toBe(
    'Mobile Host · /mnt/huabu/ext/dev/fix/issue-588/docs/guide.md',
  );
  expect(pathEl?.getAttribute('title')).toBe(
    'Mobile Host · /mnt/huabu/ext/dev/fix/issue-588/docs/guide.md',
  );
  expect(pathEl?.classList.contains('basis-60')).toBe(true);
  expect(pathEl?.classList.contains('grow')).toBe(true);
  expect(pathEl?.classList.contains('wrap-anywhere')).toBe(true);
  expect(pathEl?.classList.contains('flex-1')).toBe(false);
  expect(pathEl?.classList.contains('break-all')).toBe(false);

  const actionLabels = [...(actionsEl?.querySelectorAll('button') ?? [])].map(
    (candidate) => candidate.textContent,
  );
  expect(actionLabels).toEqual([
    'files.reading',
    'files.source',
    'files.addToSpace',
    'files.download',
    'files.refresh',
  ]);

  mocks.openFileReference.mockImplementationOnce(() => {
    throw new Error('Quota exceeded');
  });
  await act(async () => button('files.addToSpace').click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    'Quota exceeded',
  );

  await act(async () => button('files.addToSpace').click());
  expect(mocks.openFileReference).toHaveBeenLastCalledWith(
    'space-1',
    deepReference,
    'guide.md',
  );
  expect(mocks.closePreviewFile).toHaveBeenCalledWith(deepReference, 'space-1');
});
