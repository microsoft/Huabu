// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  verify,
} from 'node:crypto';

import { getConnectionToken } from '../../connection-token.js';

import type { EnrollmentKey } from '@huabu/shared';

export const randomSecret = () => randomBytes(32).toString('base64url');
export const digest = (input: string) =>
  createHash('sha256').update(input).digest('base64url');
export const thumbprint = ({ crv, kty, x, y }: EnrollmentKey) =>
  digest(JSON.stringify({ crv, kty, x, y }));

export function requireProof(
  key: EnrollmentKey,
  message: string,
  signature: string,
) {
  let valid = false;
  try {
    valid = verify(
      'sha256',
      Buffer.from(message),
      {
        key: createPublicKey({ format: 'jwk', key }),
        dsaEncoding: 'ieee-p1363',
      },
      Buffer.from(signature, 'base64url'),
    );
  } catch {
    // Includes off-curve coordinates.
  }
  if (!valid) throw credentialRefused();
}

export const credentialRefused = () =>
  Object.assign(new Error('Device credential refused'), { statusCode: 401 });
export const REFRESH_PREFIX = 'huabu-refresh.v2.';

function refreshMac(handle: string) {
  return createHmac('sha256', getConnectionToken())
    .update(handle)
    .digest('base64url');
}

/** Authenticated opaque handle lets an enrollment recognize its own superseded
 * tokens without keeping an unbounded history of digests. */
export function newRefreshToken(id: string) {
  const handle = REFRESH_PREFIX + id + '.' + randomSecret();
  return handle + '.' + refreshMac(handle);
}

export function refreshEnrollmentId(token: string) {
  const match =
    /^huabu-refresh\.v2\.([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.[\w-]{43}\.([\w-]{43})$/.exec(
      token,
    );
  if (
    !match ||
    !timingSafeEqual(
      Buffer.from(match[2]),
      Buffer.from(refreshMac(token.slice(0, -44))),
    )
  )
    throw credentialRefused();
  return match[1];
}

// Distinct key and authenticated context for each use of the durable host secret.
const retryKey = () =>
  Buffer.from(
    hkdfSync('sha256', getConnectionToken(), '', 'huabu-agentlet-retry-v2', 32),
  );
export function sealRetry(token: string, context: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', retryKey(), iv);
  cipher.setAAD(Buffer.from(context));
  return Buffer.concat([
    iv,
    cipher.update(token),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}
export function openRetry(sealed: Buffer, context: string) {
  const decipher = createDecipheriv(
    'aes-256-gcm',
    retryKey(),
    sealed.subarray(0, 12),
  );
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([
    decipher.update(sealed.subarray(12, -16)),
    decipher.final(),
  ]).toString();
}
