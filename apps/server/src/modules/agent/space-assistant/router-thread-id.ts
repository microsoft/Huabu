// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The thread ids of the Space Assistant's routers.
 *
 * A router's conversation lives in its Space's namespace like any other, but
 * no Agent Node owns it and the router pool, not a turn lease, decides when
 * it runs. Code that looks at every conversation of a Space (the artifact
 * sweep) tells it apart by this id.
 */

const ROUTER_THREAD_PREFIX = 'space-router-';

/** The thread id of a router whose Profile and session options hash to `digest`. */
export function routerThreadIdFor(digest: string): string {
  return `${ROUTER_THREAD_PREFIX}${digest}`;
}

/** Whether a conversation is a Space Assistant router's. */
export function isSpaceRouterThread(threadId: string): boolean {
  return threadId.startsWith(ROUTER_THREAD_PREFIX);
}
