// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Blob storage port — opaque bytes, not application records.
 *
 * The connection ({@link BlobStore}) is the primary object; it vends one
 * {@link SpaceBlobs} handle per Space, mirroring how `StructuredStore` vends
 * one {@link SpaceHandle} per Space. Both ports are reached the same way for
 * the same reason: a Space is the unit the application addresses, and a port
 * that made the caller assemble a descriptor first would be the odd one out.
 *
 * Artifact identity, ownership, MIME representation, and lifecycle are
 * application concerns; this port only moves bytes. Today the HTTP boundary
 * infers MIME from the blob name, matching the previous `sendFile()` behavior.
 * Nothing here exposes a permanent local path — see {@link BlobLease} for the
 * one bounded exception.
 *
 * See docs/proposals/multi-backend-storage.md §6.2.
 */

import type { StorageHealth } from './common.js';
import type { Readable } from 'node:stream';

/**
 * Backends with a blob adapter today.
 *
 * Like {@link StructuredBackendKind}, this names implemented adapters. Profile
 * requests and validation belong to `profile.ts`, which is where a deployment
 * selects one; both members are selectable today.
 *
 * Every member of that wider vocabulary is a **file system**: a local
 * directory or an object store. Bytes are not records, and a
 * structured backend is never asked to hold them — which is what lets a
 * deployment pair SQL records with ordinary files (proposal §6.2).
 */
export type BlobBackendKind = 'disk' | 'azure';

/**
 * Every area of one Space that holds bytes.
 *
 * One member per **user-visible area**, not one bag per Space. That
 * distinction is what keeps blob names flat: a Space's bytes live in several
 * places a user can tell apart — the artifacts the app writes, the guide they
 * author, the memory the agent keeps, the scratch an upload lands in — and the
 * alternative to naming those areas is hierarchical blob names, which §7.1
 * excluded for every backend. An area is a member here and one placement rule
 * per adapter; a path separator inside a name is a contract change.
 *
 * It also lets retention diverge later — scratch is not an artifact — without
 * moving any bytes a second time.
 */
export interface SpaceBlobs {
  /** Artifacts the application writes and the client fetches by key. */
  readonly artifacts: BlobScope;
  /** Retired root-guide blobs retained so Space deletion still cleans them. */
  readonly guide: BlobScope;
  /** The agent's private memory document for a Space. */
  readonly memory: BlobScope;
  /** Scratch an upload lands in before anything claims it. */
  readonly uploads: BlobScope;
  /**
   * Artifacts nothing uses any more, set aside before they are deleted.
   *
   * A blob keeps its artifact name here, so the sweep (or a person) can move
   * one back. Nothing is served from this area.
   */
  readonly held: BlobScope;
}

/**
 * Retired `guide` members kept in the storage contract for cleanup of existing
 * Disk and remote data. Product code must not read them as active guidance.
 */
export const SPACE_GUIDE_SKILL_NAME = 'skill.md';

export const SPACE_GUIDE_BLOB_NAMES: readonly string[] = [
  SPACE_GUIDE_SKILL_NAME,
];

/** The one blob in the `memory` area: the agent's memory document. */
export const SPACE_MEMORY_BLOB_NAME = 'space.md';

/**
 * Every area of a Space, as a list.
 *
 * Deletion has to sweep all of them, and an area added without being swept
 * would orphan bytes on a backend where dropping the Space does not remove the
 * place they sit in. Written once here, beside the interface it enumerates,
 * rather than restated by the saga.
 */
export function spaceBlobAreas(blobs: SpaceBlobs): readonly BlobScope[] {
  return [
    blobs.artifacts,
    blobs.guide,
    blobs.memory,
    blobs.uploads,
    blobs.held,
  ];
}

export interface BlobInfo {
  /** Scope-relative name, e.g. `artifact_abc123.png`. */
  name: string;
  size: number;
  /** Last modification time, ms since epoch. */
  updatedAt: number;
  /** Older managed holds are restorable but not eligible for automatic expiry. */
  restoreOnly?: boolean;
}

/** Inclusive byte offsets, matching HTTP Range semantics. */
export interface BlobRange {
  start?: number;
  end?: number;
}

export interface BlobRead {
  info: BlobInfo;
  body: Readable;
}

/**
 * A temporary real filesystem path for a blob, valid only until
 * {@link release} resolves.
 *
 * Only for consumers that hand a path to code we don't control (document
 * loaders, external binaries). Everything else should take bytes via
 * {@link BlobScope.read} or {@link BlobScope.open}.
 *
 * Two rules make the lease mean the same thing on every backend, because
 * this is where adapters would otherwise diverge invisibly:
 *
 * 1. **The path is read-only.** Both adapters materialize a disposable copy,
 *    so a path-only consumer cannot mutate authoritative bytes through it.
 * 2. **The path is invalid once {@link release} resolves.** Release removes
 *    the temporary copy, and accessing {@link path} afterwards throws.
 *
 * Use with `try`/`finally` — the repo targets ES2020, so `await using` is
 * not available. Build leases with {@link createBlobLease} rather than an
 * object literal, so both rules hold without each adapter restating them.
 */
export interface BlobLease {
  readonly path: string;
  release(): Promise<void>;
}

/**
 * A bounded namespace of blobs — the read/write surface.
 *
 * `name` is a single path segment. Implementations normalize with
 * `path.basename()` and reject empty, `.`, and `..`, matching the contract
 * the disk layout has always enforced.
 */
export interface BlobScope {
  put(name: string, body: Readable | Buffer): Promise<BlobInfo>;

  /** Metadata for one blob, or null when absent. */
  head(name: string): Promise<BlobInfo | null>;

  /** Open a stream over one blob, or null when absent. */
  open(name: string, range?: BlobRange): Promise<BlobRead | null>;

  /** Whole-blob read, or null when absent. */
  read(name: string): Promise<Buffer | null>;

  /**
   * Return the normalized names that exist from a caller-supplied batch.
   *
   * Unlike {@link list}, this does not enumerate unrelated blobs. Callers
   * that already know the keys they care about should use this method so a
   * remote implementation can issue one bounded batch request.
   */
  hasMany(names: readonly string[]): Promise<ReadonlySet<string>>;

  /**
   * Every blob in this scope.
   */
  list(): Promise<BlobInfo[]>;

  /** Verify a maintenance candidate outside Canvas locks and pin its change stamp for the decision. */
  prepareTransfer?(
    blob: BlobInfo,
    operation?: 'copy-source' | 'verify',
  ): Promise<boolean>;

  /** A temporary real path for this blob, or null when absent. */
  materialize(name: string): Promise<BlobLease | null>;

  /**
   * Remove one blob. Resolves to whether it was there.
   *
   * The port removes the bytes it is told to and nothing more: whether a blob
   * is still used is decided by the caller, which is the artifact sweep
   * (`modules/artifact/sweep`). No other caller deletes by name.
   */
  delete(name: string): Promise<boolean>;

  /**
   * Remove one blob only if it was last written at `updatedAt`, the time
   * {@link list} or {@link head} reported. Resolves to whether it was removed:
   * `false` when it is absent or has been written since.
   *
   * The comparison and the removal are one step with respect to writes this
   * Server makes to the same name, so bytes written between a caller's look
   * and its removal are never removed unseen. Another process writing the
   * same name is not covered on Disk.
   */
  deleteIfUnchanged(name: string, updatedAt: number): Promise<boolean>;

  /** Remove every blob in this scope. Deleting a Space sweeps every area. */
  deleteAll(): Promise<void>;

  /**
   * Whether {@link moveIfUnchanged} into `to` costs no extra storage: the
   * bytes stay where they are and only their name changes. Absent on a
   * backend that cannot do that, and `false` when this Space's two areas are
   * on different file systems.
   */
  canMoveTo?(to: MovableBlobArea): Promise<boolean>;

  /**
   * Move one blob to the same name in another area of this Space, only if it
   * was last written at `updatedAt`. Resolves to whether it moved: `false`
   * when it is absent, has been written since, or cannot be moved in place.
   *
   * The comparison and the move are one step with respect to writes this
   * Server makes to the same name, like {@link deleteIfUnchanged}, and the
   * moved blob counts as written now. Only offered where {@link canMoveTo}
   * can say yes; it never copies.
   */
  moveIfUnchanged?(
    name: string,
    updatedAt: number,
    to: MovableBlobArea,
  ): Promise<boolean>;
}

/** The areas the artifact sweep moves blobs between. */
export type MovableBlobArea = 'artifacts' | 'held';

/** A connection to a blob backend. Process-wide; handles are derived. */
export interface BlobStore {
  readonly kind: BlobBackendKind;
  init(): Promise<void>;
  health(): Promise<StorageHealth>;
  close(): Promise<void>;
  /** The areas holding this Space's bytes. */
  space(canvasId: string): SpaceBlobs;
}

/** Thrown when a blob name is not a usable single path segment. */
export class BlobNameError extends Error {
  override name = 'BlobNameError';
}

/** Thrown when a released {@link BlobLease}'s path is used. */
export class BlobLeaseError extends Error {
  override name = 'BlobLeaseError';
}

/**
 * Build a lease with the semantics {@link BlobLease} promises.
 *
 * Shared by every adapter for the same reason as {@link normalizeBlobName}:
 * the behavior must not drift between backends. `onRelease` is whatever the
 * adapter has to do to give the path back — nothing for Disk, an unlink for a
 * backend that spooled a temp copy — and runs at most once.
 */
export function createBlobLease(
  path: string,
  onRelease: () => Promise<void>,
): BlobLease {
  let released = false;
  return {
    get path(): string {
      if (released) {
        throw new BlobLeaseError(
          'Blob lease has been released; materialize() again for a fresh path',
        );
      }
      return path;
    },
    async release(): Promise<void> {
      if (released) return;
      released = true;
      await onRelease();
    },
  };
}

/**
 * Normalize a caller-supplied blob name to a single safe segment.
 *
 * Shared by every adapter so name semantics can't drift between backends.
 * Mirrors `paths.ts::artifactPath()`: take the basename, reject the three
 * values that don't denote a file.
 */
export function normalizeBlobName(name: string): string {
  const base = name.split('/').pop()?.split('\\').pop() ?? '';
  if (!base || base === '.' || base === '..') {
    throw new BlobNameError(`Invalid blob name: "${name}"`);
  }
  return base;
}
