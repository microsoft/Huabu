// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { Node } from '@xyflow/react';

/** Set on descendants of a locked Frame by the retired node lock. */
const INHERITED_LOCK_MARKER = '__dragDisabledByFrameLock';

/**
 * Forgets the retired node lock in memory.
 *
 * Locking a node used to write `data.locked`, and to make the node itself
 * non-draggable (`draggable: false` plus the `nopan` class) and every
 * descendant of a locked Frame too (`draggable: false` plus the
 * `__dragDisabledByFrameLock` marker). With the lock gone nothing could undo
 * that, so a Space saved with a locked node would keep it pinned in place.
 * Loading drops those fields and restores the default draggability; it does
 * not delete anything stored or persist a migration, and a `draggable: false`
 * that no lock put there is left alone. The `nopan` class goes with any lock
 * value, `locked: false` included: unlocking could leave it behind.
 */
export function stripLegacyNodeLocks(nodes: Node[]): Node[] {
  let changed = false;
  const next = nodes.map((node) => {
    const data = node.data as Record<string, unknown> | undefined;
    const hadLock = data?.locked !== undefined;
    const hadMarker = data?.[INHERITED_LOCK_MARKER] !== undefined;
    if (!hadLock && !hadMarker) return node;
    changed = true;

    const {
      locked,
      [INHERITED_LOCK_MARKER]: marker,
      ...restData
    } = data as Record<string, unknown>;
    const result: Node = { ...node, data: restData };
    // Only a lock that was in force put `draggable: false` there: a node that
    // is locked, or carries the marker as true. The stale keys go either way.
    if ((locked === true || marker === true) && node.draggable === false) {
      delete result.draggable;
    }
    // The retired unlock could leave `nopan` behind with `locked: false`, so
    // any lock value counts for the class, though only a node that is
    // actually locked or marked had `draggable: false` put there by a lock.
    if (hadLock && node.className) {
      const className = node.className
        .split(' ')
        .filter((name) => name && name !== 'nopan')
        .join(' ');
      if (className) result.className = className;
      else delete result.className;
    }
    return result;
  });
  return changed ? next : nodes;
}
