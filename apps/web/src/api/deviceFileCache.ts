// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useWorkspaceStore } from '@/store/workspaceStore';

import type { FileReadResult } from '@huabu/shared';

export const MAX_DEVICE_FILE_CACHE_ENTRIES = 32;
export const MAX_DEVICE_FILE_CACHE_BYTES = 64 * 1024 * 1024;

export interface CachedDeviceTextFile {
  kind: 'text';
  result: FileReadResult;
  loadedBytes: number;
  byteSize: number;
}

export interface CachedDevicePdfFile {
  kind: 'pdf';
  blob: Blob;
  size: number;
  contentVersion: string;
  path: string;
  byteSize: number;
}

type CachedDeviceFileEntry = CachedDeviceTextFile | CachedDevicePdfFile;

export interface DeviceFileCacheWriteFence {
  readonly epoch: number;
  readonly key: string;
  readonly generation: number;
}

export type DeviceFileCacheExpectedFence = number | DeviceFileCacheWriteFence;

export interface DeviceFileCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
}

function deviceFileCacheKey(agentletId: string, path: string): string {
  return JSON.stringify([agentletId, path]);
}

export function createDeviceFileCache(options: DeviceFileCacheOptions = {}) {
  const maxEntries = options.maxEntries ?? MAX_DEVICE_FILE_CACHE_ENTRIES;
  const maxBytes = options.maxBytes ?? MAX_DEVICE_FILE_CACHE_BYTES;
  const entries = new Map<string, CachedDeviceFileEntry>();
  const keyGenerations = new Map<string, number>();
  let totalBytes = 0;
  let epoch = 0;

  const deleteByKey = (key: string): void => {
    const previous = entries.get(key);
    if (!previous) return;
    entries.delete(key);
    totalBytes = Math.max(0, totalBytes - previous.byteSize);
  };

  const promote = <T extends CachedDeviceFileEntry>(
    key: string,
    entry: T,
  ): T => {
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  };

  const upsert = (
    key: string,
    entry: CachedDeviceFileEntry,
    expectedFence?: DeviceFileCacheExpectedFence,
  ): void => {
    if (expectedFence !== undefined) {
      if (typeof expectedFence === 'number') {
        if (expectedFence !== epoch) return;
      } else if (
        expectedFence.epoch !== epoch ||
        expectedFence.key !== key ||
        expectedFence.generation !== (keyGenerations.get(key) ?? 0)
      ) {
        return;
      }
    }
    deleteByKey(key);
    if (maxEntries <= 0 || maxBytes < 0 || entry.byteSize > maxBytes) return;

    while (
      entries.size > 0 &&
      (entries.size >= maxEntries || totalBytes + entry.byteSize > maxBytes)
    ) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      deleteByKey(oldestKey);
    }

    entries.set(key, entry);
    totalBytes += entry.byteSize;
  };

  return {
    getText(
      agentletId: string,
      path: string,
    ): CachedDeviceTextFile | undefined {
      const key = deviceFileCacheKey(agentletId, path);
      const entry = entries.get(key);
      return entry?.kind === 'text' ? promote(key, entry) : undefined;
    },

    setText(
      agentletId: string,
      path: string,
      value: { result: FileReadResult; loadedBytes: number },
      expectedFence?: DeviceFileCacheExpectedFence,
    ): void {
      const loadedBytes = Math.max(0, value.loadedBytes);
      upsert(
        deviceFileCacheKey(agentletId, path),
        {
          kind: 'text',
          result: value.result,
          loadedBytes,
          byteSize: loadedBytes,
        },
        expectedFence,
      );
    },

    getPdf(agentletId: string, path: string): CachedDevicePdfFile | undefined {
      const key = deviceFileCacheKey(agentletId, path);
      const entry = entries.get(key);
      return entry?.kind === 'pdf' ? promote(key, entry) : undefined;
    },

    setPdf(
      agentletId: string,
      path: string,
      value: {
        blob: Blob;
        size: number;
        contentVersion: string;
        path: string;
      },
      expectedFence?: DeviceFileCacheExpectedFence,
    ): void {
      const byteSize = Math.max(0, value.blob.size);
      upsert(
        deviceFileCacheKey(agentletId, path),
        {
          kind: 'pdf',
          blob: value.blob,
          size: value.size,
          contentVersion: value.contentVersion,
          path: value.path,
          byteSize,
        },
        expectedFence,
      );
    },

    invalidate(agentletId: string, path: string): void {
      const key = deviceFileCacheKey(agentletId, path);
      keyGenerations.set(key, (keyGenerations.get(key) ?? 0) + 1);
      deleteByKey(key);
    },

    clear(): void {
      entries.clear();
      keyGenerations.clear();
      totalBytes = 0;
      epoch += 1;
    },

    captureWriteFence(
      agentletId: string,
      path: string,
    ): DeviceFileCacheWriteFence {
      const key = deviceFileCacheKey(agentletId, path);
      return {
        epoch,
        key,
        generation: keyGenerations.get(key) ?? 0,
      };
    },

    getEpoch(): number {
      return epoch;
    },

    stats(): { size: number; totalBytes: number } {
      return { size: entries.size, totalBytes };
    },
  };
}

const runtimeDeviceFileCache = createDeviceFileCache();

useWorkspaceStore.subscribe((next, previous) => {
  if (
    next.workspaceId !== previous.workspaceId ||
    next.workspacePath !== previous.workspacePath
  ) {
    // Clearing increments the epoch so in-flight reads from an earlier
    // Workspace activation cannot write into the newly active cache.
    runtimeDeviceFileCache.clear();
  }
});

export function getCachedDeviceTextFile(
  agentletId: string,
  path: string,
): CachedDeviceTextFile | undefined {
  return runtimeDeviceFileCache.getText(agentletId, path);
}

export function setCachedDeviceTextFile(
  agentletId: string,
  path: string,
  value: { result: FileReadResult; loadedBytes: number },
  expectedFence?: DeviceFileCacheExpectedFence,
): void {
  runtimeDeviceFileCache.setText(agentletId, path, value, expectedFence);
}

export function getCachedDevicePdfFile(
  agentletId: string,
  path: string,
): CachedDevicePdfFile | undefined {
  return runtimeDeviceFileCache.getPdf(agentletId, path);
}

export function setCachedDevicePdfFile(
  agentletId: string,
  path: string,
  value: {
    blob: Blob;
    size: number;
    contentVersion: string;
    path: string;
  },
  expectedFence?: DeviceFileCacheExpectedFence,
): void {
  runtimeDeviceFileCache.setPdf(agentletId, path, value, expectedFence);
}

export function invalidateCachedDeviceFile(
  agentletId: string,
  path: string,
): void {
  runtimeDeviceFileCache.invalidate(agentletId, path);
}

export function clearDeviceFileCache(): void {
  runtimeDeviceFileCache.clear();
}

export function captureDeviceFileCacheWriteFence(
  agentletId: string,
  path: string,
): DeviceFileCacheWriteFence {
  return runtimeDeviceFileCache.captureWriteFence(agentletId, path);
}

export function getDeviceFileCacheEpoch(): number {
  return runtimeDeviceFileCache.getEpoch();
}
