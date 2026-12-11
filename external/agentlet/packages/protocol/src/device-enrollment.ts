// Device-side contract for key-bound Agentlet credentials.
//
// A host issues a one-time enrollment code to a signed-in person. The device
// redeems it with a P-256 public key, then renews a short-lived tunnel access
// token with a rotating refresh credential. Every request that uses a
// credential carries a signature by the enrolled key, so a copied token is
// useless on another machine. The host defines the HTTP routes and the
// lifetimes; this module defines only the bytes both sides must agree on.

/** Domain separator that starts every signed proof array. */
export const DEVICE_PROOF_DOMAIN = 'huabu-agentlet-v2';

/** `auth.scheme` of a challenged `agentlet/hello` or `agent/hello`. */
export const DEVICE_HELLO_SCHEME = 'es256-p256-v1';

/** Query value of `auth` that asks the Gateway for a socket challenge. */
export const DEVICE_AUTH_QUERY = 'v2';

/** One signed proof's fields after the domain separator. */
export type DeviceProofFields =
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
    ];

/**
 * The exact text a device signs: the UTF-8 bytes of this JSON array, without
 * whitespace or a trailing newline.
 *
 * - `origin` is the host's public origin serialized as a URL origin:
 *   lowercase scheme and host, default port omitted and no trailing slash,
 *   for example `https://huabu.example`.
 * - Every digest is unpadded base64url SHA-256 of the UTF-8 wire string.
 * - `jkt` is the RFC 7638 SHA-256 thumbprint of the public JWK.
 * - Signatures use ECDSA P-256 with SHA-256 and the 64-byte IEEE-P1363
 *   encoding (`r || s`), as unpadded base64url. DER is not accepted.
 */
export function deviceProofInput(...fields: DeviceProofFields): string {
  return JSON.stringify([DEVICE_PROOF_DOMAIN, ...fields]);
}

/** Public P-256 key with canonical unpadded base64url 32-byte coordinates. */
export interface DevicePublicKey {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
}

/** Body of the redeem request; `proof` signs the `enroll` fields. */
export interface RedeemEnrollmentRequest {
  code: string;
  agentletId: string;
  publicKey: DevicePublicKey;
  proof: string;
}

/** Body of a renewal challenge request. */
export interface RefreshChallengeRequest {
  enrollmentId: string;
}

/** A single-use renewal nonce bound to one enrollment. */
export interface RefreshChallengeResponse {
  nonce: string;
}

/**
 * Body of a renewal. `operationId` is a UUID that the device chooses and
 * keeps until it has stored the result, so an exact retry after a lost
 * response returns the same credential pair instead of revoking it.
 */
export interface RefreshEnrollmentRequest {
  refreshToken: string;
  operationId: string;
  nonce: string;
  proof: string;
}

/** Credential pair returned by redemption and renewal. */
export interface DeviceTokens {
  /** Credential generation, stable across renewals. */
  enrollmentId: string;
  /** Tunnel access for new hellos until `expiresAt`. Two renewals in the
   * same second may return the same value, so it is not a rotation signal. */
  accessToken: string;
  /** Rotating renewal credential; each successful renewal replaces it. */
  refreshToken: string;
  /** UTC ISO 8601 instant after which new hellos are refused. */
  expiresAt: string;
}
