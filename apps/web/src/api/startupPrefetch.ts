// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Reads the page started before its scripts arrived.
 *
 * `startup-prefetch.inline.js` (inlined into `index.html`) begins the four
 * reads every Home or Space page makes first — identity, Workspace, Workspace
 * list, Space list — so they overlap the script download and each other
 * instead of queueing behind one another's round trips. This module decides
 * whether a response from that batch may still be believed.
 *
 * Rules, all enforced here:
 * - A response is handed out once; later reads go to the network.
 * - Nothing but the identity is used until the identity of the same batch
 *   arrived successfully, as a member. Anything else drops the whole batch.
 * - A session write (sign-in, renewal, sign-out here or in a peer tab) or a
 *   different principal on any later identity read drops the batch.
 * - A batch older than {@link STARTUP_PREFETCH_MAX_AGE_MS} is ignored.
 * - A failed response is never surfaced: the caller repeats the read the
 *   normal way, so an error, a 401 and its `AUTH_REQUIRED_EVENT` happen only
 *   for a request the app actually made.
 */

/** Paths the inline script starts, by key. Keep in sync with that script. */
export const STARTUP_PREFETCH_PATHS = {
  identity: '/api/identity',
  workspace: '/api/workspace',
  workspaces: '/api/workspaces',
  canvas: '/api/canvas',
} as const;

type PrefetchKey = keyof typeof STARTUP_PREFETCH_PATHS;

/** How long after page start a prefetched response may still be used. */
export const STARTUP_PREFETCH_MAX_AGE_MS = 15_000;

interface PrefetchBatch {
  /** `performance.now()` when the inline script ran. */
  startedAt: number;
  /** A session write was announced before the app could listen. */
  stale: boolean;
  /** Stops listening for that announcement. */
  close: () => void;
  requests: Partial<Record<PrefetchKey, Promise<Response | null>>>;
}

declare global {
  interface Window {
    __huabuStartupPrefetch?: PrefetchBatch;
  }
}

/** The principal the batch's own identity read vouched for. */
let verifiedPrincipal: string | null = null;

function isUsable(batch: PrefetchBatch | undefined): batch is PrefetchBatch {
  if (!batch || batch !== window.__huabuStartupPrefetch) return false;
  if (
    batch.stale ||
    performance.now() - batch.startedAt > STARTUP_PREFETCH_MAX_AGE_MS
  ) {
    invalidateStartupPrefetch();
    return false;
  }
  return true;
}

/** Forget every response not yet taken, as when the session changes. */
export function invalidateStartupPrefetch(): void {
  verifiedPrincipal = null;
  if (typeof window === 'undefined') return;
  window.__huabuStartupPrefetch?.close();
  delete window.__huabuStartupPrefetch;
}

/** Take one read out of the batch, remembering which batch it came from. */
function take(
  key: PrefetchKey,
): { batch: PrefetchBatch; request: Promise<Response | null> } | undefined {
  if (typeof window === 'undefined') return undefined;
  const batch = window.__huabuStartupPrefetch;
  if (!isUsable(batch)) return undefined;
  const request = batch.requests[key];
  if (!request) return undefined;
  delete batch.requests[key];
  return { batch, request };
}

/**
 * The batch's identity response, when it is a 200. Any other outcome (no
 * session, denial, a network failure) drops the batch: the caller then asks
 * again the normal way, which also owns the sign-in flow. A response that
 * arrives after its batch was dropped or grew too old is not used.
 */
export async function takeStartupIdentity(): Promise<Response | null> {
  const taken = take('identity');
  if (!taken) return null;
  const response = await taken.request;
  if (!response || response.status !== 200) {
    invalidateStartupPrefetch();
    return null;
  }
  return isUsable(taken.batch) ? response : null;
}

/**
 * Record what an identity read said, prefetched or not. The first prefetched
 * answer vouches for the batch; a later answer naming another principal, or
 * no member, withdraws it.
 */
export function settleStartupIdentity(
  identity: { member: boolean; principal: { principalId: string } },
  prefetched: boolean,
): void {
  const principal = identity.principal.principalId;
  if (!identity.member) return invalidateStartupPrefetch();
  if (prefetched) {
    if (window.__huabuStartupPrefetch) verifiedPrincipal = principal;
    return;
  }
  // An answer from the network can be compared with the batch's only once
  // the batch has vouched for someone. Before that, which of two overlapping
  // reads belongs to the live session is unknown, so the batch goes.
  if (verifiedPrincipal === null || verifiedPrincipal !== principal)
    invalidateStartupPrefetch();
}

/**
 * The batch's response for `url`, or null when there is none to use: not
 * started, already taken, expired, not vouched for by the identity, or not
 * a success.
 */
export async function takeStartupResponse(
  url: string,
): Promise<Response | null> {
  const key = (Object.keys(STARTUP_PREFETCH_PATHS) as PrefetchKey[]).find(
    (candidate) => STARTUP_PREFETCH_PATHS[candidate] === url,
  );
  if (!key || key === 'identity' || verifiedPrincipal === null) return null;
  const taken = take(key);
  if (!taken) return null;
  const response = await taken.request;
  // Re-check after waiting: the batch may have been dropped or aged out.
  if (verifiedPrincipal === null || !isUsable(taken.batch)) return null;
  return response?.ok ? response : null;
}
