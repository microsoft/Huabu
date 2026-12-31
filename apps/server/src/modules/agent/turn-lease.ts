// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { threadIdentityKey } from '@agenetes/runtime';

import type { Namespace } from '@agenetes/protocol';

export class AgentThreadBusyError extends Error {
  constructor(threadId: string) {
    super(`Another turn is already running for thread ${threadId}`);
    this.name = 'AgentThreadBusyError';
  }
}

interface TurnLease {
  released: Promise<void>;
  resolveReleased: () => void;
  excludeControls: boolean;
}

const activeThreads = new Map<string, TurnLease>();
const activeSessionControls = new Map<string, Set<() => void>>();

export function isConversationBusy(
  threadId: string,
  namespace: Namespace,
): boolean {
  const key = threadIdentityKey({ threadId, namespace });
  return activeThreads.has(key) || activeSessionControls.has(key);
}

/**
 * Acquire exclusive execution for one live thread.
 *
 * Move also excludes ACP session controls for the thread. Returns an
 * idempotent release callback, or `null` when admission is busy.
 */
export function acquireAgentTurn(
  threadId: string,
  namespace?: Namespace,
  { excludeControls = false }: { excludeControls?: boolean } = {},
): (() => void) | null {
  const key = threadIdentityKey({ threadId, namespace });
  if (
    activeThreads.has(key) ||
    (excludeControls && activeSessionControls.has(key))
  ) {
    return null;
  }

  let resolveReleased: (() => void) | undefined;
  const lease: TurnLease = {
    released: new Promise<void>((resolve) => {
      resolveReleased = resolve;
    }),
    resolveReleased: () => resolveReleased?.(),
    excludeControls,
  };
  activeThreads.set(key, lease);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (activeThreads.get(key) === lease) {
      activeThreads.delete(key);
    }
    lease.resolveReleased();
  };
}

/** Allow session controls to share a live thread until Move reserves it. */
export function acquireAgentSessionControl(
  threadId: string,
  namespace: Namespace,
): (() => void) | null {
  const key = threadIdentityKey({ threadId, namespace });
  if (activeThreads.get(key)?.excludeControls) return null;

  const controls = activeSessionControls.get(key) ?? new Set<() => void>();
  const release = () => {
    if (controls.delete(release) && controls.size === 0) {
      activeSessionControls.delete(key);
    }
  };
  controls.add(release);
  activeSessionControls.set(key, controls);
  return release;
}

export function currentTurnRelease(threadId: string, namespace?: Namespace) {
  return activeThreads.get(threadIdentityKey({ threadId, namespace }))
    ?.released;
}

/**
 * Wait until the current turn releases, resolving immediately when idle.
 *
 * Bounded by `timeoutMs`: a wedged turn that never releases must not hang a
 * replacement request forever. On timeout the promise still resolves, letting
 * the caller fall through to `acquireAgentTurn` (which returns `null` — and a
 * `409` — while the lease is genuinely still held).
 */
export async function waitForAgentTurnRelease(
  threadId: string,
  timeoutMs = 5000,
  namespace?: Namespace,
): Promise<void> {
  const released = currentTurnRelease(threadId, namespace);
  if (!released) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([released, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
