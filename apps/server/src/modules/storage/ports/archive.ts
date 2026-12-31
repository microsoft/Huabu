// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { SpaceBlobs } from './blob.js';

/** Serializable binding shared with the event-log worker. */
export interface ArchiveTarget {
  directory: string;
  directoryId: string;
  workspace: string;
  canvasId: string;
}

type AttachmentScopes = Pick<SpaceBlobs, 'artifacts' | 'held'>;

/** Independent of Space deletion. Only Disk provides these capabilities today. */
export interface ArchiveStore {
  location(): string | null;
  prepare(
    root: string,
    expected: string,
    readOnly: boolean,
  ): Pick<ArchiveTarget, 'directory' | 'directoryId'>;
  attachments?: (
    target: ArchiveTarget,
  ) => AttachmentScopes & { legacy: AttachmentScopes };
  recordRetirement(copy: { dest: string; stamp: string }): Promise<void>;
  expireConversations(
    target: ArchiveTarget,
    cutoff: number,
    preview: boolean,
    signal: AbortSignal,
    tally: { count: number; bytes: number },
    fileStamp: (file: string) => string,
  ): Promise<void>;
}
