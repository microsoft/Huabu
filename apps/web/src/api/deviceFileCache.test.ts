// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { beforeEach, describe, expect, it } from 'vitest';

import { useWorkspaceStore } from '@/store/workspaceStore';

import {
  captureDeviceFileCacheWriteFence,
  clearDeviceFileCache,
  createDeviceFileCache,
  getCachedDevicePdfFile,
  getCachedDeviceTextFile,
  getDeviceFileCacheEpoch,
  invalidateCachedDeviceFile,
  setCachedDevicePdfFile,
  setCachedDeviceTextFile,
} from './deviceFileCache';

import type { FileReadResult } from '@huabu/shared';

function makeTextResult(path: string, text: string): FileReadResult {
  return {
    path,
    text,
    encoding: 'utf-8',
    byteLength: text.length,
    size: text.length,
    contentVersion: `ver-${path}-${text.length}`,
  };
}

describe('deviceFileCache', () => {
  beforeEach(() => {
    clearDeviceFileCache();
    useWorkspaceStore.setState({
      workspaceId: 'ws-1',
      workspacePath: '/spaces/one',
    });
    clearDeviceFileCache();
  });

  it('evicts least-recently-used entries when exceeding maxEntries and promotes hits', () => {
    const cache = createDeviceFileCache({ maxEntries: 2, maxBytes: 10_000 });
    cache.setText('dev-1', '/a.ts', {
      result: makeTextResult('/a.ts', 'alpha'),
      loadedBytes: 5,
    });
    cache.setText('dev-1', '/b.ts', {
      result: makeTextResult('/b.ts', 'bravo'),
      loadedBytes: 5,
    });

    // Touch /a.ts so /b.ts becomes LRU.
    expect(cache.getText('dev-1', '/a.ts')?.result.text).toBe('alpha');

    cache.setText('dev-1', '/c.ts', {
      result: makeTextResult('/c.ts', 'charlie'),
      loadedBytes: 7,
    });

    expect(cache.getText('dev-1', '/a.ts')?.result.text).toBe('alpha');
    expect(cache.getText('dev-1', '/b.ts')).toBeUndefined();
    expect(cache.getText('dev-1', '/c.ts')?.result.text).toBe('charlie');
    expect(cache.stats()).toEqual({ size: 2, totalBytes: 12 });
  });

  it('enforces cumulative byte budget across text and PDF Blob entries and skips oversized items', () => {
    const cache = createDeviceFileCache({ maxEntries: 10, maxBytes: 100 });
    cache.setText('dev-1', '/notes.md', {
      result: makeTextResult('/notes.md', 'x'.repeat(40)),
      loadedBytes: 40,
    });
    cache.setPdf('dev-1', '/first.pdf', {
      blob: new Blob([new Uint8Array(50)], { type: 'application/pdf' }),
      size: 50,
      contentVersion: 'v1',
      path: '/first.pdf',
    });
    expect(cache.stats()).toEqual({ size: 2, totalBytes: 90 });

    // Oversized item (> maxBytes) is ignored without evicting existing entries.
    cache.setPdf('dev-1', '/huge.pdf', {
      blob: new Blob([new Uint8Array(120)], { type: 'application/pdf' }),
      size: 120,
      contentVersion: 'v-huge',
      path: '/huge.pdf',
    });
    expect(cache.getPdf('dev-1', '/huge.pdf')).toBeUndefined();
    expect(cache.stats()).toEqual({ size: 2, totalBytes: 90 });

    // Adding a 30-byte PDF evicts the oldest entry (40-byte /notes.md) to stay <= 100 bytes.
    cache.setPdf('dev-1', '/second.pdf', {
      blob: new Blob([new Uint8Array(30)], { type: 'application/pdf' }),
      size: 30,
      contentVersion: 'v2',
      path: '/second.pdf',
    });
    expect(cache.getText('dev-1', '/notes.md')).toBeUndefined();
    expect(cache.getPdf('dev-1', '/first.pdf')?.size).toBe(50);
    expect(cache.getPdf('dev-1', '/second.pdf')?.size).toBe(30);
    expect(cache.stats()).toEqual({ size: 2, totalBytes: 80 });

    cache.invalidate('dev-1', '/first.pdf');
    expect(cache.getPdf('dev-1', '/first.pdf')).toBeUndefined();
    expect(cache.stats()).toEqual({ size: 1, totalBytes: 30 });
  });

  it('clears cached entries and fences stale epoch writes when switching Workspaces', () => {
    const initialEpoch = getDeviceFileCacheEpoch();
    setCachedDeviceTextFile(
      'dev-1',
      '/readme.md',
      { result: makeTextResult('/readme.md', '# Hello'), loadedBytes: 7 },
      initialEpoch,
    );
    setCachedDevicePdfFile(
      'dev-1',
      '/doc.pdf',
      {
        blob: new Blob([new Uint8Array(16)], { type: 'application/pdf' }),
        size: 16,
        contentVersion: 'v-pdf',
        path: '/doc.pdf',
      },
      initialEpoch,
    );
    expect(getCachedDeviceTextFile('dev-1', '/readme.md')).toBeDefined();
    expect(getCachedDevicePdfFile('dev-1', '/doc.pdf')).toBeDefined();

    useWorkspaceStore.setState({
      workspaceId: 'ws-2',
      workspacePath: '/spaces/two',
    });

    expect(getDeviceFileCacheEpoch()).toBeGreaterThan(initialEpoch);
    expect(getCachedDeviceTextFile('dev-1', '/readme.md')).toBeUndefined();
    expect(getCachedDevicePdfFile('dev-1', '/doc.pdf')).toBeUndefined();

    // Late write carrying an earlier Workspace epoch must be ignored.
    setCachedDeviceTextFile(
      'dev-1',
      '/stale.md',
      { result: makeTextResult('/stale.md', 'stale'), loadedBytes: 5 },
      initialEpoch,
    );
    expect(getCachedDeviceTextFile('dev-1', '/stale.md')).toBeUndefined();
  });

  it('fences pre-invalidation concurrent writes per key without blocking unrelated keys or fresh fences', () => {
    const preRefreshTextFence = captureDeviceFileCacheWriteFence(
      'dev-1',
      '/shared.ts',
    );
    const unrelatedFence = captureDeviceFileCacheWriteFence(
      'dev-1',
      '/other.ts',
    );

    // Refresh invalidates /shared.ts and writes fresh bytes under a post-Refresh fence.
    invalidateCachedDeviceFile('dev-1', '/shared.ts');
    const postRefreshFence = captureDeviceFileCacheWriteFence(
      'dev-1',
      '/shared.ts',
    );
    setCachedDeviceTextFile(
      'dev-1',
      '/shared.ts',
      {
        result: makeTextResult('/shared.ts', 'fresh-after-refresh'),
        loadedBytes: 19,
      },
      postRefreshFence,
    );

    // Concurrent read started before Refresh finishes later: must NOT overwrite the refreshed entry.
    setCachedDeviceTextFile(
      'dev-1',
      '/shared.ts',
      {
        result: makeTextResult('/shared.ts', 'stale-before-refresh'),
        loadedBytes: 20,
      },
      preRefreshTextFence,
    );
    expect(getCachedDeviceTextFile('dev-1', '/shared.ts')?.result.text).toBe(
      'fresh-after-refresh',
    );

    // Unrelated key's in-flight fence remains valid.
    setCachedDeviceTextFile(
      'dev-1',
      '/other.ts',
      { result: makeTextResult('/other.ts', 'other-ok'), loadedBytes: 8 },
      unrelatedFence,
    );
    expect(getCachedDeviceTextFile('dev-1', '/other.ts')?.result.text).toBe(
      'other-ok',
    );

    // Same per-key generation fence applies to PDF Blob writes.
    const preRefreshPdfFence = captureDeviceFileCacheWriteFence(
      'dev-1',
      '/paper.pdf',
    );
    invalidateCachedDeviceFile('dev-1', '/paper.pdf');
    setCachedDevicePdfFile(
      'dev-1',
      '/paper.pdf',
      {
        blob: new Blob([new Uint8Array(12)], { type: 'application/pdf' }),
        size: 12,
        contentVersion: 'stale-pdf',
        path: '/paper.pdf',
      },
      preRefreshPdfFence,
    );
    expect(getCachedDevicePdfFile('dev-1', '/paper.pdf')).toBeUndefined();
  });
});
