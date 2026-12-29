// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Tiny shared HTTP client.
 *
 * Wraps `fetch` so each call site doesn't have to repeat:
 *   - prefixing the API base URL,
 *   - JSON encoding the request body,
 *   - checking `response.ok`,
 *   - parsing `ApiErrorBody` and throwing a real `Error` with a stable
 *     `.message`, `.status`, and (when available) `.code`.
 *
 * For non-JSON bodies (FormData, file uploads) pass `body: <FormData>`
 * directly — the helper sets the `Content-Type` header only for JSON.
 *
 * CSRF / cross-origin protection lives entirely on the server side:
 * it uses `Sec-Fetch-Site` (W3C Fetch Metadata) as the primary signal,
 * with an `Origin` allowlist fallback (see
 * `modules/security/origin-guard.ts`). Both headers are set by the
 * browser and cannot be forged by JS, so the client needs zero extra
 * plumbing here.
 */

import {
  invalidateStartupPrefetch,
  takeStartupResponse,
} from './startupPrefetch';
import { API_CONFIG } from '../config/api';

import type { ApiErrorBody } from '@huabu/shared';

export const RATE_LIMITED_EVENT = 'huabu:rate-limited';
/** A request was refused for want of a login, as when a session expires. */
export const AUTH_REQUIRED_EVENT = 'huabu:auth-required';

export interface RateLimitedEventDetail {
  retryAfterSeconds: number;
}

/** Strongly-typed runtime error raised when the server returns a non-2xx. */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(status: number, body: Partial<ApiErrorBody>, fallback: string) {
    super(body.message?.trim() ? body.message : fallback);
    this.name = 'ApiError';
    this.status = status;
    this.code = body.code;
    this.details = body.details;
  }
}

/** The server reported that the turn itself failed, as opposed to a lost connection. */
export class AgentTurnFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentTurnFailedError';
  }
}

export interface ApiFetchOptions extends Omit<RequestInit, 'body' | 'method'> {
  method?: RequestInit['method'];
  /** JSON-serialisable request body. Mutually exclusive with `formData`. */
  json?: unknown;
  /**
   * FormData payload — used for file uploads. The browser will set the
   * correct `multipart/form-data` boundary, so don't add a Content-Type.
   */
  formData?: FormData;
  /** Raw body. Use only when neither `json` nor `formData` fits. */
  body?: BodyInit | null;
  /** Custom fallback message when the server omits one. */
  fallbackMessage?: string;
  /** Disable JSON-decoding the response (e.g. blob downloads). */
  raw?: boolean;
}

/** Build the absolute URL from an API-relative path (e.g. `/canvas/abc`). */
export function apiUrl(path: string): string {
  return path.startsWith('http') ? path : `${API_CONFIG.API_URL}${path}`;
}

async function readErrorBody(
  response: Response,
): Promise<Partial<ApiErrorBody>> {
  try {
    const body = (await response.json()) as Partial<ApiErrorBody>;
    if (body && typeof body === 'object') return body;
  } catch {
    /* not JSON — fall through */
  }
  return {};
}

function retryAfterSeconds(
  response: Response,
  body: Partial<ApiErrorBody>,
): number {
  const headerValue = Number.parseInt(
    response.headers.get('retry-after') ?? '',
  );
  if (Number.isFinite(headerValue) && headerValue > 0) return headerValue;

  const detailValue =
    body.details &&
    typeof body.details === 'object' &&
    'retryAfterSeconds' in body.details
      ? Number(body.details.retryAfterSeconds)
      : Number.NaN;
  return Number.isFinite(detailValue) && detailValue > 0 ? detailValue : 60;
}

function notifyRateLimited(detail: RateLimitedEventDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<RateLimitedEventDetail>(RATE_LIMITED_EVENT, { detail }),
  );
}

export function getRateLimitRetryAfterSeconds(error: unknown): number | null {
  if (!(error instanceof ApiError) || error.status !== 429) return null;
  const value =
    error.details &&
    typeof error.details === 'object' &&
    'retryAfterSeconds' in error.details
      ? Number(error.details.retryAfterSeconds)
      : Number.NaN;
  return Number.isFinite(value) && value > 0 ? value : 60;
}

export async function apiErrorFromResponse(
  response: Response,
  fallback: string,
): Promise<ApiError> {
  const body = await readErrorBody(response);
  if (response.status === 429) {
    const seconds = retryAfterSeconds(response, body);
    body.code ??= 'RATE_LIMITED';
    body.details = { retryAfterSeconds: seconds };
    notifyRateLimited({ retryAfterSeconds: seconds });
  }
  if (
    response.status === 401 &&
    body.code === 'IDENTITY_REQUIRED' &&
    typeof window !== 'undefined'
  )
    window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
  return new ApiError(response.status, body, fallback);
}

/**
 * Perform a JSON request and parse the response.
 *
 * Throws `ApiError` for any non-2xx response. The error's `.message`
 * always matches the `ApiErrorBody.message` from the server when
 * present, otherwise falls back to a constructed string so the UI
 * always has *something* to show.
 */
export async function apiFetch<T>(
  path: string,
  options: ApiFetchOptions = {},
): Promise<T> {
  const {
    json,
    formData,
    body,
    fallbackMessage,
    raw,
    headers,
    method,
    ...rest
  } = options;

  const init: RequestInit = { ...rest };
  let mergedHeaders: HeadersInit | undefined;
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    mergedHeaders = {
      'Content-Type': 'application/json',
      ...(headers ?? {}),
    };
  } else if (formData) {
    init.body = formData;
    mergedHeaders = headers;
  } else if (body !== undefined) {
    init.body = body;
    mergedHeaders = headers;
  } else {
    mergedHeaders = headers;
  }
  init.method = method ?? (init.body ? 'POST' : 'GET');
  init.headers = mergedHeaders;

  const url = apiUrl(path);
  // A plain read, with no request options of its own, may already be on its
  // way from the page's first moments.
  // Any write may change what the page began to read, a Workspace switch most
  // of all, so what was read before it is not used after it.
  if (init.method !== 'GET') invalidateStartupPrefetch();
  const plainRead =
    init.method === 'GET' && !init.headers && Object.keys(rest).length === 0;
  const response =
    (plainRead ? await takeStartupResponse(url) : null) ??
    (await fetch(url, init));

  return readApiResponse<T>(response, path, fallbackMessage, raw);
}

/** Fetch has no upload progress events. Keep the same response and error handling for multipart POSTs. */
export async function apiUpload<T>(
  path: string,
  formData: FormData,
  fallbackMessage: string,
  onProgress?: (fraction: number) => void,
): Promise<T> {
  if (!onProgress) return apiFetch<T>(path, { formData, fallbackMessage });
  invalidateStartupPrefetch();
  const response = await new Promise<Response>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.upload.onprogress = ({ lengthComputable, loaded, total }) => {
      if (lengthComputable && total > 0) onProgress(loaded / total);
    };
    request.open('POST', apiUrl(path));
    request.onerror = request.onabort = () =>
      reject(new Error(fallbackMessage));
    request.onload = () => {
      const headers = new Headers();
      const retryAfter = request.getResponseHeader('retry-after');
      if (retryAfter) headers.set('retry-after', retryAfter);
      resolve(
        new Response(request.responseText || null, {
          status: request.status,
          statusText: request.statusText,
          headers,
        }),
      );
    };
    request.send(formData);
  });
  return readApiResponse<T>(response, path, fallbackMessage);
}

async function readApiResponse<T>(
  response: Response,
  path: string,
  fallbackMessage?: string,
  raw?: boolean,
): Promise<T> {
  if (!response.ok) {
    throw await apiErrorFromResponse(
      response,
      fallbackMessage ??
        `Request to ${path} failed: ${response.status} ${response.statusText}`,
    );
  }

  if (raw || response.status === 204) {
    return undefined as T;
  }

  // Empty body is a valid void response (e.g. fire-and-forget logging endpoints).
  const text = await response.text();
  if (!text) return undefined as T;
  return JSON.parse(text) as T;
}
