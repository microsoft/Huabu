import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import {
  DEVICE_HELLO_SCHEME,
  deviceProofInput,
  type AgentletHelloAuth,
  type DevicePublicKey,
  type DeviceTokens,
  type RefreshChallengeResponse,
} from '@agentlet/protocol';
import type { DeviceCredentialVault } from './credential-vault.js';

/**
 * The host no longer honors this device's credential, or the device was never
 * enrolled. Only a new enrollment code from the device's owner can fix it, so
 * retrying is pointless. The message is safe to show and log.
 */
export class DeviceAuthorizationError extends Error {}

/**
 * The host refused a renewal after a fresh challenge. A credential reset, lost
 * membership and some transient conditions look the same, so callers retry a
 * bounded number of times unless something else says the device is done.
 */
export class RenewalRefusedError extends Error {}

/** Renew access this long before it expires, so a hello never races expiry. */
const RENEW_MARGIN_MS = 60_000;
/** A host keeps refusing proven renewals (for example after a credential
 * reset); stop retrying after this many consecutive fresh-challenge refusals. */
const MAX_REFUSED_RENEWALS = 3;
const REQUEST_TIMEOUT_MS = 15_000;
const CODE_PATTERN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Durable record kept in the vault, replaced as a whole on every change.
 * Times are UTC ISO 8601 strings.
 */
interface StoredCredential {
  version: 1;
  /** Host origin that every proof names; the record is bound to it. */
  origin: string;
  /** Device ID that every proof names; the record is bound to it. */
  agentletId: string;
  /** Private P-256 JWK of the enrolled key. Absent before first enrollment. */
  key?: PrivateJwk;
  /** Current generation. Absent before first enrollment. */
  enrollment?: {
    id: string;
    refreshToken: string;
    accessToken: string;
    accessExpiresAt: string;
    /** Saved before a renewal is sent and cleared only when its result is
     * saved, so a lost response is recovered with the same operation. */
    pendingOperationId: string | null;
  };
  /** A redemption that may have reached the host. Retrying it needs the same
   * code and key; the host replays a lost result for a short time. */
  pendingEnrollment?: { code: string; key: PrivateJwk };
}

/** Access for new hellos, with the key that must sign them. */
export interface DeviceAccess {
  readonly accessToken: string;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
  readonly enrollmentId: string;
  /** Identifies the renewal generation; access tokens alone may repeat. */
  readonly refreshToken: string;
  readonly key: KeyObject;
}

export interface DeviceCredentialsOptions {
  /** Host enrollment API base, for example `https://huabu.example/api/agentlet`.
   * Its origin is the origin named in every proof. */
  enrollmentUrl: string;
  agentletId: string;
  vault: DeviceCredentialVault;
  /** Permit an `http:` enrollment URL (local development only). */
  allowInsecure?: boolean;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Private P-256 key as a JWK with unpadded base64url members. */
interface PrivateJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  d: string;
}

const digest = (input: string) =>
  createHash('sha256').update(input).digest('base64url');

function newPrivateKey(): PrivateJwk {
  const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .privateKey.export({ format: 'jwk' });
  if (jwk.x?.length !== 43 || jwk.y?.length !== 43 || !jwk.d)
    throw new Error('Generated device key has non-canonical coordinates');
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d };
}

function publicKey(jwk: PrivateJwk): DevicePublicKey {
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
}

function privateKey(jwk: PrivateJwk): KeyObject {
  return createPrivateKey({ key: { ...jwk }, format: 'jwk' });
}

function thumbprint(key: DevicePublicKey): string {
  // RFC 7638 member order for EC keys.
  return digest(
    JSON.stringify({ crv: key.crv, kty: key.kty, x: key.x, y: key.y }),
  );
}

function signText(key: KeyObject, text: string): string {
  return sign('sha256', Buffer.from(text), {
    key,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
}

function isTokens(value: unknown): value is DeviceTokens {
  const tokens = value as Partial<DeviceTokens> | null;
  return (
    typeof tokens?.enrollmentId === 'string' &&
    UUID_PATTERN.test(tokens.enrollmentId) &&
    typeof tokens.accessToken === 'string' &&
    !!tokens.accessToken &&
    typeof tokens.refreshToken === 'string' &&
    !!tokens.refreshToken &&
    typeof tokens.expiresAt === 'string' &&
    Number.isFinite(Date.parse(tokens.expiresAt))
  );
}

/** HTTP 401 from an enrollment endpoint; its meaning depends on the call. */
/** The origin a WebSocket URL connects to, as an HTTP(S) origin. */
export function socketOrigin(serverUrl: string): string {
  const url = new URL(serverUrl);
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:')
    throw new Error(`The server URL must use ws:// or wss:// (got ${url.protocol})`);
  return new URL(
    `${url.protocol === 'wss:' ? 'https:' : 'http:'}//${url.host}`,
  ).origin;
}

class RequestRefusedError extends Error {
  constructor(readonly status: number) {
    super(`The host refused the device credential request (HTTP ${status})`);
  }
}

/**
 * Sole owner of this device's key-bound credential for one host.
 *
 * - Enrollment generates a P-256 key, saves it with the code before the code
 *   is sent, and saves the returned pair as one record.
 * - Renewal runs once at a time per device across every local process. It
 *   rereads the record under the lock, so it never sends a refresh credential
 *   another process already rotated, and it saves the operation ID before the
 *   request so a lost response or process death is recovered exactly.
 * - Control and session sockets share one access token and sign each socket's
 *   challenge with the enrolled key.
 *
 * Nothing secret is logged or placed in an error message.
 */
export class DeviceCredentials {
  readonly origin: string;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private current: (DeviceAccess & { refused: boolean }) | null = null;
  private renewing: Promise<DeviceAccess> | null = null;
  private refusedRenewals = 0;

  constructor(private readonly options: DeviceCredentialsOptions) {
    const url = new URL(options.enrollmentUrl);
    if (
      url.protocol !== 'https:' &&
      !(options.allowInsecure && url.protocol === 'http:')
    )
      throw new Error(
        `The enrollment URL must use https:// (got ${url.protocol}). Use --allow-insecure for local development.`,
      );
    this.origin = url.origin;
    this.base = url.href.replace(/\/?$/, '/');
    // The host accepts enrollment only for IDs of this length.
    if (options.agentletId.length < 1 || options.agentletId.length > 256)
      throw new Error(
        'An enrolled device ID must be 1 to 256 characters; choose a shorter --agentlet-id.',
      );
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  get label(): string {
    return this.options.vault.label;
  }

  /**
   * Make the device ready to dial: finish a redemption that may have been
   * interrupted, redeem `code` when one is given, and load the record.
   * Throws {@link DeviceAuthorizationError} when no usable enrollment exists.
   */
  async prepare(code?: string): Promise<void> {
    if (code !== undefined && !CODE_PATTERN.test(code))
      throw new DeviceAuthorizationError(
        'The enrollment code is malformed. Copy the enrollment command again.',
      );
    await this.options.vault.exclusive(async () => {
      let state = await this.load();
      if (state.pendingEnrollment && state.pendingEnrollment.code !== code)
        state = code
          ? { ...state, pendingEnrollment: undefined }
          : await this.redeem(state);
      if (code) {
        if (!state.pendingEnrollment) {
          state = {
            ...state,
            pendingEnrollment: { code, key: newPrivateKey() },
          };
          await this.save(state);
        }
        state = await this.redeem(state);
      }
      this.adopt(state);
    });
  }

  /** Access valid for at least the renewal margin, renewing when needed. */
  async access(): Promise<DeviceAccess> {
    const current = this.current;
    if (
      current &&
      !current.refused &&
      current.expiresAt - this.now() > RENEW_MARGIN_MS
    )
      return current;
    this.renewing ??= this.options.vault.exclusive(() =>
      this.renewLocked(current),
    ).finally(() => {
      this.renewing = null;
    });
    return this.renewing;
  }

  /** A hello signed with this access was refused; renew before the next one. */
  refused(access: DeviceAccess): void {
    if (this.current?.refreshToken === access.refreshToken)
      this.current.refused = true;
  }

  /** Proof for one challenged socket. */
  helloAuth(
    access: DeviceAccess,
    nonce: string,
    role: 'agentlet' | 'session',
    sessionId = '',
  ): AgentletHelloAuth {
    if (typeof nonce !== 'string' || !nonce || nonce.length > 256)
      throw new Error('The host sent an invalid connection challenge');
    return {
      scheme: DEVICE_HELLO_SCHEME,
      accessToken: access.accessToken,
      signature: signText(
        access.key,
        deviceProofInput(
          'hello',
          this.origin,
          nonce,
          digest(access.accessToken),
          role,
          this.options.agentletId,
          sessionId,
        ),
      ),
    };
  }

  private async renewLocked(
    stale: (DeviceAccess & { refused: boolean }) | null,
  ): Promise<DeviceAccess> {
    let state = await this.load();
    for (let round = 0; ; round++) {
      const enrollment = this.requireEnrollment(state);
      const remaining = Date.parse(enrollment.accessExpiresAt) - this.now();
      // Another process may have renewed already; its access is as good as ours.
      const refusedHere =
        stale?.refused && stale.refreshToken === enrollment.refreshToken;
      if (
        !enrollment.pendingOperationId &&
        !refusedHere &&
        remaining > RENEW_MARGIN_MS
      )
        return this.adopt(state);
      // A recovered pair keeps its original expiry; rotate it once more.
      // A device clock far ahead of the host cannot be fixed by renewing.
      if (round >= 2) {
        if (remaining > 0) return this.adopt(state);
        throw new Error(
          'Renewed device access is already expired; check this computer’s clock.',
        );
      }
      state = await this.rotate(state);
    }
  }

  private async rotate(state: StoredCredential): Promise<StoredCredential> {
    const enrollment = this.requireEnrollment(state);
    if (!enrollment.pendingOperationId) {
      state = {
        ...state,
        enrollment: { ...enrollment, pendingOperationId: randomUUID() },
      };
      await this.save(state);
    }
    const { id, refreshToken, pendingOperationId } =
      this.requireEnrollment(state);
    const key = privateKey(state.key!);
    let challenge: Partial<RefreshChallengeResponse> | null;
    try {
      challenge = (await this.post('challenge', {
        enrollmentId: id,
      })) as Partial<RefreshChallengeResponse> | null;
    } catch (error) {
      // The host challenges only an active generation: this one was revoked,
      // replaced by another enrollment, or never existed there.
      if (error instanceof RequestRefusedError) throw this.noLongerAccepted();
      throw error;
    }
    if (typeof challenge?.nonce !== 'string' || !challenge.nonce)
      throw new Error('The host returned an invalid renewal challenge');
    let tokens: unknown;
    try {
      tokens = await this.post('token', {
        refreshToken,
        operationId: pendingOperationId,
        nonce: challenge.nonce,
        proof: signText(
          key,
          deviceProofInput(
            'refresh',
            this.origin,
            challenge.nonce,
            digest(refreshToken),
            this.options.agentletId,
            pendingOperationId!,
          ),
        ),
      });
    } catch (error) {
      if (!(error instanceof RequestRefusedError)) throw error;
      // Refused after a fresh challenge: a credential reset, lost membership
      // or a transient condition look the same. Retry a bounded number of
      // times; the operation stays saved so each retry is exact.
      if (++this.refusedRenewals < MAX_REFUSED_RENEWALS)
        throw new RenewalRefusedError(
          'The host refused a device credential renewal; retrying.',
        );
      throw this.noLongerAccepted();
    }
    if (!isTokens(tokens) || tokens.enrollmentId !== id)
      throw new Error('The host returned an invalid device credential');
    this.refusedRenewals = 0;
    state = {
      ...state,
      enrollment: {
        id,
        refreshToken: tokens.refreshToken,
        accessToken: tokens.accessToken,
        accessExpiresAt: tokens.expiresAt,
        pendingOperationId: null,
      },
    };
    await this.save(state);
    return state;
  }

  private async redeem(state: StoredCredential): Promise<StoredCredential> {
    const pending = state.pendingEnrollment!;
    const key = privateKey(pending.key);
    const jwk = publicKey(pending.key);
    let tokens: unknown;
    try {
      tokens = await this.post('enrollments', {
        code: pending.code,
        agentletId: this.options.agentletId,
        publicKey: jwk,
        proof: signText(
          key,
          deviceProofInput(
            'enroll',
            this.origin,
            digest(pending.code),
            this.options.agentletId,
            thumbprint(jwk),
          ),
        ),
      });
    } catch (error) {
      if (!(error instanceof RequestRefusedError)) throw error;
      // A used, expired or foreign code cannot succeed later; forget it so
      // the next start does not retry it.
      await this.save({ ...state, pendingEnrollment: undefined });
      throw new DeviceAuthorizationError(
        'The host refused the enrollment code. Codes work once and expire after a few minutes; ' +
          'copy a new enrollment command for this device and run it here.',
      );
    }
    if (!isTokens(tokens))
      throw new Error('The host returned an invalid device credential');
    const next: StoredCredential = {
      version: 1,
      origin: this.origin,
      agentletId: this.options.agentletId,
      key: pending.key,
      enrollment: {
        id: tokens.enrollmentId,
        refreshToken: tokens.refreshToken,
        accessToken: tokens.accessToken,
        accessExpiresAt: tokens.expiresAt,
        pendingOperationId: null,
      },
    };
    await this.save(next);
    this.refusedRenewals = 0;
    return next;
  }

  private noLongerAccepted(): DeviceAuthorizationError {
    return new DeviceAuthorizationError(
      'The host no longer accepts this device. Its access was revoked, replaced or reset. ' +
        'Copy a new enrollment command for this device from Settings and run it here.',
    );
  }

  private requireEnrollment(state: StoredCredential) {
    if (!state.enrollment || !state.key)
      throw new DeviceAuthorizationError(
        `This device is not enrolled with ${this.origin}. ` +
          'Copy an enrollment command from Settings and run it on this device.',
      );
    return state.enrollment;
  }

  private adopt(state: StoredCredential): DeviceAccess {
    const enrollment = this.requireEnrollment(state);
    this.current = {
      accessToken: enrollment.accessToken,
      expiresAt: Date.parse(enrollment.accessExpiresAt),
      enrollmentId: enrollment.id,
      refreshToken: enrollment.refreshToken,
      key: privateKey(state.key!),
      refused: false,
    };
    return this.current;
  }

  private async load(): Promise<StoredCredential> {
    const text = await this.options.vault.read();
    const empty: StoredCredential = {
      version: 1,
      origin: this.origin,
      agentletId: this.options.agentletId,
    };
    if (text === null) return empty;
    let value: StoredCredential;
    try {
      value = JSON.parse(text) as StoredCredential;
    } catch {
      value = {} as StoredCredential;
    }
    if (
      value?.version !== 1 ||
      value.origin !== this.origin ||
      value.agentletId !== this.options.agentletId
    )
      throw new DeviceAuthorizationError(
        `The saved device credential in the ${this.label} is unreadable or belongs to another host. ` +
          'Remove it, then copy a new enrollment command for this device.',
      );
    return value;
  }

  private save(state: StoredCredential): Promise<void> {
    return this.options.vault.write(JSON.stringify(state));
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(new URL(path, this.base), {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          // Remote (non-loopback) hosts refuse a credential-free POST
          // without a same-origin Origin header.
          Origin: this.origin,
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(
        `Could not reach ${this.origin} for the device credential: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (response.status === 401) {
      await response.body?.cancel();
      throw new RequestRefusedError(response.status);
    }
    if (response.status === 400) {
      await response.body?.cancel();
      // A malformed request fails the same way every time; do not retry it.
      throw new DeviceAuthorizationError(
        `${this.origin} rejected this device's request as invalid (HTTP 400). Update Agentlet, then copy a new enrollment command for this device.`,
      );
    }
    if (response.status === 403) {
      await response.body?.cancel();
      throw new DeviceAuthorizationError(
        `${this.origin} refused this device's request origin. The enrollment URL must use the host's public origin exactly.`,
      );
    }
    if (response.status === 404) {
      await response.body?.cancel();
      throw new DeviceAuthorizationError(
        `${this.origin} does not accept enrolled devices. Connect with a connection token, or ask its operator to enable device enrollment.`,
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        `The host could not process the device credential request (HTTP ${response.status})`,
      );
    }
    return response.json().catch(() => null);
  }
}
