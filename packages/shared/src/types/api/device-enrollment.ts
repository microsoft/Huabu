// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { z } from 'zod';

// Unpadded, canonical base64url: a 32-byte value has two unused final bits.
const bytes32 = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
const signature = z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/);
const agentletId = z.string().min(1).max(256);
export const enrollmentKeySchema = z.strictObject({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: bytes32,
  y: bytes32,
});
export type EnrollmentKey = z.infer<typeof enrollmentKeySchema>;

export const enrollmentCodeRequest = z.strictObject({
  agentletId: agentletId.optional(),
});
export const enrollmentCodeResponse = z.object({
  code: bytes32,
  expiresAt: z.iso.datetime(),
  /** The Server's public origin, which the redeeming device must use as its
   * enrollment and socket host and name in every proof. A client reached
   * through another allowed address learns from this that it cannot enroll
   * there. */
  origin: z.string(),
  /** The principal the code was issued to, from the same authenticated
   * request; only that principal's device can redeem it. A client that
   * keeps a code across restarts records this to resume it only for the
   * same signed-in person. */
  principalId: z.string().min(1),
});
export const redeemEnrollmentRequest = z.strictObject({
  code: bytes32,
  agentletId,
  publicKey: enrollmentKeySchema,
  proof: signature,
});
export const refreshChallengeRequest = z.strictObject({
  enrollmentId: z.uuid(),
});
export const refreshChallengeResponse = z.object({ nonce: bytes32 });
export const refreshEnrollmentRequest = z.strictObject({
  refreshToken: z.string().min(1).max(512),
  operationId: z.uuid(),
  nonce: bytes32,
  proof: signature,
});
export const enrollmentTokensSchema = z.object({
  enrollmentId: z.uuid(),
  accessToken: z.string(),
  refreshToken: z.string(),
  /** UTC ISO 8601 timestamp for new tunnel admissions. */
  expiresAt: z.iso.datetime(),
});
export const enrollmentListSchema = z.array(
  z.object({
    enrollmentId: z.uuid(),
    agentletId,
    createdAt: z.iso.datetime(),
    /** Set by owner revocation, replacement or proven refresh reuse. */
    revokedAt: z.iso.datetime().nullable(),
    /** Whether this generation can still renew and open tunnels: unrevoked
     * and issued under its owner's current credential version. A user-wide
     * credential reset leaves `revokedAt` null but makes this false. */
    active: z.boolean(),
  }),
);
export const enrollmentIdParams = z.strictObject({ id: z.uuid() });
export type EnrollmentTokens = z.infer<typeof enrollmentTokensSchema>;
export type EnrollmentList = z.infer<typeof enrollmentListSchema>;

export const tunnelHelloAuthSchema = z.strictObject({
  scheme: z.literal('es256-p256-v1'),
  accessToken: z.string().min(1).max(8192),
  signature,
});

/** Sign the UTF-8 bytes of this JSON array, without whitespace or a trailing newline.
 * `origin` is the server's HUABU_PUBLIC_ORIGIN serialized as a URL origin, as
 * `normalizePublicOrigin` returns it: lowercase scheme and host, default port
 * omitted and no trailing slash, for example `https://huabu.example`.
 * All digests are unpadded base64url SHA-256 of the UTF-8 wire string.
 * The public key identifier is its RFC 7638 SHA-256 JWK thumbprint. */
export function enrollmentProofInput(
  ...fields:
    | [
        purpose: 'enroll',
        origin: string,
        codeHash: string,
        agentletId: string,
        jkt: string,
      ]
    | [
        purpose: 'refresh',
        origin: string,
        nonce: string,
        tokenHash: string,
        agentletId: string,
        operationId: string,
      ]
    | [
        purpose: 'hello',
        origin: string,
        nonce: string,
        tokenHash: string,
        role: 'agentlet' | 'session',
        agentletId: string,
        sessionIdOrEmpty: string,
      ]
): string {
  return JSON.stringify(['huabu-agentlet-v2', ...fields]);
}
