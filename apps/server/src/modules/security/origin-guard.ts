// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Cross-origin write guard for state-changing requests.
 *
 * Threat model: a third-party page the user has open (e.g. `evil.com`)
 * tries to trigger writes against the local Huabu server using the
 * user's ambient credentials.
 *
 * Defence is layered, from strongest to weakest:
 *
 *   1. **Fetch Metadata (`Sec-Fetch-Site`)** — W3C / WHATWG-standard,
 *      shipped in all evergreen browsers since 2020. The header is on
 *      the "forbidden" list, so page JavaScript cannot set or remove
 *      it. We accept only `same-origin`, `same-site`, and `none`
 *      (direct navigation, refresh); `cross-site` is rejected
 *      outright. This is the OWASP-recommended primary CSRF defence.
 *   2. **`Origin` allowlist** — fallback for older browsers / WebViews
 *      that don't emit `Sec-Fetch-*`. `Origin` is also browser-set and
 *      not forgeable by JS, but lacks the explicit cross-site signal.
 *      We reuse {@link resolveAllowedHostnames} so the canonical public
 *      origin and optional additional aliases drive Host guard, CORS, and
 *      this check.
 *   3. Without browser signals, accept the direct loopback TCP peer or
 *      an explicit Bearer header without cookies. RFS and Service SDK
 *      clients use this form; the route still authenticates the token.
 */

import { resolveAllowedHostnames } from './host-guard.js';
import { isLoopbackRequest } from './peer.js';

import type { FastifyInstance } from 'fastify';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Fetch Metadata values that are safe for state-changing requests.
 * `cross-site` is the only value we reject; everything else means
 * either a same-origin call (Huabu's own UI), a same-registrable-
 * domain call (Vite dev server → API on a different port), or a
 * top-level user action (`none`: bookmark, refresh, address-bar).
 */
const SAFE_FETCH_SITES = new Set(['same-origin', 'same-site', 'none']);

/**
 * Pull the hostname out of an `Origin` value such as
 * `http://localhost:5173` or `https://[::1]:8080`. Returns `null` for
 * malformed input or the literal string `"null"` (which browsers send
 * for sandboxed iframes / file:// pages).
 */
function extractHostname(origin: string): string | null {
  if (origin === 'null') return null;
  try {
    const url = new URL(origin);
    return url.hostname;
  } catch {
    return null;
  }
}

export function registerOriginGuard(app: FastifyInstance): void {
  const allowed = resolveAllowedHostnames();
  app.addHook('onRequest', async (request, reply) => {
    if (SAFE_METHODS.has(request.method)) return;

    // ─ Layer 1: Fetch Metadata (preferred, JS-unforgeable). ─────────
    const site = request.headers['sec-fetch-site'];
    if (typeof site === 'string') {
      if (SAFE_FETCH_SITES.has(site)) return;
      return reply.status(403).send({
        message: 'Cross-site write blocked',
        code: 'CROSS_SITE_BLOCKED',
        details: {
          secFetchSite: site,
          hint: 'Open the app from HUABU_PUBLIC_ORIGIN or an additional HUABU_ALLOWED_HOSTS alias, or use a trusted client.',
        },
      });
    }

    // ─ Layer 2: Origin allowlist (older browsers, WebViews). ────────
    const origin = request.headers.origin;
    if (typeof origin === 'string') {
      const hostname = extractHostname(origin);
      if (hostname && allowed.has(hostname.toLowerCase())) return;
      return reply.status(403).send({
        message: 'Cross-origin write blocked',
        code: 'BAD_ORIGIN',
        details: {
          receivedOrigin: origin,
          hint: 'Use HUABU_PUBLIC_ORIGIN or add the hostname to HUABU_ALLOWED_HOSTS if this is an intentional alias.',
        },
      });
    }

    // ─ Layer 3: Caller without browser signals. ──────────────
    if (
      isLoopbackRequest(request) ||
      (request.headers.cookie === undefined &&
        /^Bearer +\S+$/i.test(request.headers.authorization ?? ''))
    )
      return;

    return reply.status(403).send({
      message:
        'Write rejected: no Sec-Fetch-Site or Origin header and request did not originate from loopback.',
      code: 'NO_ORIGIN_NON_LOCAL',
      details: {
        hint: 'Send an allowed Origin, use a cookie-free Bearer credential, or connect over loopback.',
      },
    });
  });
  app.log.info(
    '[security] Cross-origin write guard active (Sec-Fetch-Site → Origin → loopback or cookie-free Bearer)',
  );
}
