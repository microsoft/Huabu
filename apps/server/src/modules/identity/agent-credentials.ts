// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createHmac, timingSafeEqual } from 'node:crypto';

import { getAgentletGateway } from '@agenetes/agentlet-host';
import { z } from 'zod';

import { tunnelHelloAuthSchema, enrollmentProofInput } from '@huabu/shared';

import {
  credentialRefused,
  digest,
  requireProof,
} from './enrollment-crypto.js';
import { personalSettingsOwner } from './personal-settings.js';
import {
  ensureConnectionTokenPersisted,
  getConnectionToken,
} from '../../connection-token.js';
import { createKeyedMutex } from '../../utils/keyed-mutex.js';
import {
  credentialVersionSchema as version,
  credentialVersionsSchema as versionsSchema,
  deviceOwnersSchema as ownersSchema,
} from '../server-record-shapes.js';
import { getServerRecords } from '../storage/index.js';

import type { DeviceEnrollments } from './device-enrollments.js';
import type { IdentityService } from './service.js';
import type { AgentletHelloContext } from '@agenetes/agentlet-host';
import type { FastifyInstance } from 'fastify';

/** The host-selected service, never inferred from a mutable process environment. */
let hostIdentity: IdentityService | undefined;

/**
 * Bind device admission to the same service as HTTP and bound revocation of
 * already connected devices. Ownership and reusable commands survive revocation.
 * Lookup failure or a lookup exceeding the revalidation interval disconnects
 * affected live devices. One stalled owner never blocks another owner's check.
 */
export function registerAgentIdentity(
  app: FastifyInstance,
  service: IdentityService,
  intervalMs: number,
  enrollments?: DeviceEnrollments,
): void {
  hostIdentity = service;
  app.addHook('onClose', async () => {
    if (hostIdentity === service) hostIdentity = undefined;
  });
  if (service.provider !== 'bubble') return;
  let closed = false;
  // Coalesce only this owner's pending lookup. Keep a timed-out lookup reserved
  // until it settles to avoid accumulating queries during a store outage;
  // any reconnection in the meantime is still refused by the sweep.
  const pending = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; timedOut: boolean }
  >();
  const revalidate = async () => {
    if (closed) return;
    const gateway = getAgentletGateway();
    const connections = [
      ...(gateway?.getSessions(undefined, { status: 'connected' }) ?? []),
      ...(gateway?.getAgentlets({ status: 'connected' }) ?? []),
    ];
    try {
      const owners = new Set(connections.map(connectedAgentletOwner));
      await Promise.all(
        [...owners].map(async (owner) => {
          if (!owner) {
            for (const connection of connections)
              if (!connectedAgentletOwner(connection))
                connection.disconnect('User device owner required');
            return;
          }
          const existing = pending.get(owner);
          if (existing) {
            if (existing.timedOut && !closed)
              disconnectAgentlets(owner, 'Device identity unavailable');
            return;
          }
          const check = {
            timedOut: false,
            timer: setTimeout(() => {
              check.timedOut = true;
              if (closed) return;
              try {
                disconnectAgentlets(owner, 'Device identity unavailable');
              } catch {
                // Ownership may have become unreadable while the lookup was
                // held. The captured connections must still fail closed.
                for (const connection of connections)
                  connection.disconnect('Device identity unavailable');
              }
            }, intervalMs),
          };
          check.timer.unref();
          pending.set(owner, check);
          try {
            const current = await service.resolvePrincipal?.(owner);
            if (enrollments && !closed && current?.member) {
              const snapshot = connections
                .filter((c) => connectedAgentletOwner(c) === owner)
                .map((c) => ({
                  agentletId: c.agentletId,
                  enrollmentId:
                    typeof c.metadata.enrollmentId === 'string'
                      ? c.metadata.enrollmentId
                      : undefined,
                }));
              const currentIds = await enrollments.generations(
                owner,
                snapshot.map((c) => c.agentletId),
                await credentialVersion(owner),
              );
              if (!closed)
                for (const { agentletId, enrollmentId } of snapshot) {
                  if (currentIds.get(agentletId) !== enrollmentId)
                    disconnectEnrollment(
                      owner,
                      agentletId,
                      enrollmentId,
                      'Device enrollment changed',
                    );
                }
            }
            if (!closed && !current?.member)
              disconnectAgentlets(owner, 'Device owner is not admitted');
          } catch {
            if (!closed)
              disconnectAgentlets(owner, 'Device identity unavailable');
          } finally {
            clearTimeout(check.timer);
            if (pending.get(owner) === check) pending.delete(owner);
          }
        }),
      );
    } catch {
      // An unreadable ownership map cannot make an existing device trusted.
      if (!closed)
        for (const connection of connections)
          connection.disconnect('Device identity unavailable');
    }
  };
  const timer = setInterval(() => {
    void revalidate().catch(() => {});
  }, intervalMs);
  timer.unref();
  app.addHook('preClose', async () => {
    closed = true;
    clearInterval(timer);
    for (const check of pending.values()) clearTimeout(check.timer);
    pending.clear();
  });
}

/**
 * Every credential names its owner's credential version: resetting it revokes
 * that person's device and reachback credentials, and nobody else's.
 */
const claimsSchema = z.discriminatedUnion('aud', [
  z.strictObject({
    aud: z.literal('tunnel'),
    principalId: z.string().min(1),
    agentletId: z.string().min(1),
    enrollmentId: z.uuid(),
    jkt: z.string().length(43),
    v: version,
    /** Unix seconds, exclusive upper bound for a new hello. */
    exp: z.number().int().positive(),
  }),
  z
    .object({
      aud: z.literal('device'),
      principalId: z.string().min(1),
      v: version,
    })
    .strict(),
  z
    .object({
      aud: z.literal('rfs'),
      principalId: z.string().min(1),
      v: version,
      workspaceId: z.string().min(1),
      canvasId: z.string().min(1),
      threadId: z.string().min(1),
    })
    .strict(),
]);
type Claims = z.infer<typeof claimsSchema>;
export type AgentReachback = Extract<Claims, { aud: 'rfs' }>;
const PREFIX = 'huabu-agent.v1.';
export const TUNNEL_PREFIX = 'huabu-tunnel.v2.';

/** `agentletId -> principalId` for every device that ever connected as a user's. */
const OWNERS = { owner: null, name: 'device-owners' } as const;
/** `principalId -> version`; absent means version 0. */
const VERSIONS = { owner: null, name: 'agent-credential-versions' } as const;

/**
 * Which devices one operation may use, decided against one view of device
 * ownership. Local mode retains its single-owner devices; Bubble users have
 * private ones.
 */
export interface DeviceAccess {
  /** The device's durable owner, or `null` for an unowned device. */
  owner(agentletId: string): string | null;
  /**
   * Whether the caller may use `agentletId`, and, when the caller asked for
   * `requestedId` and was placed on `agentletId`, whether both belong to the
   * same owner.
   */
  canUse(agentletId: string, requestedId?: string): boolean;
  /** @throws a 403 error when {@link canUse} refuses `agentletId`. */
  require(agentletId: string): void;
}

function deviceAccess(
  owner: (agentletId: string) => string | null,
): DeviceAccess {
  const canUse = (agentletId: string, requestedId?: string) => {
    const person = personalSettingsOwner();
    // Background recovery has no HTTP caller, but Bubble still requires a
    // durable owner. An old unowned workload must never receive the signing key.
    if (!person && hostIdentity?.provider === 'bubble') {
      const expected = owner(requestedId ?? agentletId);
      return expected !== null && owner(agentletId) === expected;
    }
    const expected = requestedId ? owner(requestedId) : null;
    if (!person && !expected) return true;
    const actual = owner(agentletId);
    return (!person || actual === person) && (!expected || actual === expected);
  };
  return {
    owner,
    canUse,
    require(agentletId) {
      if (canUse(agentletId)) return;
      const error = new Error('Device is unavailable to this user');
      Object.assign(error, { statusCode: 403, code: 'DEVICE_ACCESS_REQUIRED' });
      throw error;
    },
  };
}

/**
 * Device access as recorded in storage, read once. Use it for devices that
 * may not be connected, and keep the result for the rest of one operation
 * rather than reading again per device.
 */
export async function readDeviceAccess(): Promise<DeviceAccess> {
  const owners = ownersSchema.parse(
    (await getServerRecords().get(OWNERS)) ?? {},
  );
  return deviceAccess((agentletId) =>
    Object.hasOwn(owners, agentletId) ? owners[agentletId] : null,
  );
}

/**
 * The owner a connection was admitted for. A handshake records the device's
 * owner, or refuses a credential that does not match it, before admitting
 * the connection, and ownership never changes, so this is the recorded owner
 * without reading it. `null` for a device that needs no owner, as in local
 * mode.
 */
export function connectedAgentletOwner(connection: {
  readonly metadata: Readonly<Record<string, unknown>>;
}): string | null {
  const principalId = connection.metadata['principalId'];
  return typeof principalId === 'string' ? principalId : null;
}

/**
 * Device access decided from the Gateway's live connections, without reading
 * storage. Only connected devices have an owner here, so use it only where
 * the devices in question are connected ones, such as placing work on a
 * connected device.
 */
export function connectedDeviceAccess(): DeviceAccess {
  const gateway = getAgentletGateway();
  return deviceAccess((agentletId) => {
    const connection = gateway?.getAgentlet(agentletId);
    return connection ? connectedAgentletOwner(connection) : null;
  });
}

/** Device ownership is durable and never changes on reconnect or role changes. */
export async function agentletOwner(
  agentletId: string,
): Promise<string | null> {
  return (await readDeviceAccess()).owner(agentletId);
}

/** {@link DeviceAccess.require} for one device, reading ownership once. */
export async function requireOwnAgentlet(agentletId: string): Promise<void> {
  (await readDeviceAccess()).require(agentletId);
}

export async function credentialVersion(principalId: string): Promise<number> {
  const versions = versionsSchema.parse(
    (await getServerRecords().get(VERSIONS)) ?? {},
  );
  return Object.hasOwn(versions, principalId) ? versions[principalId] : 0;
}

/**
 * Revoke every device and reachback credential `principalId` holds, and
 * disconnect their devices and running agents. They reconnect with a new
 * connection command; nobody else's devices are affected.
 *
 * Their devices stay theirs: a device's Profiles and conversations are
 * authorized through its owner, so handing the device on would hand them on.
 */
export async function resetAgentCredentials(
  principalId: string,
): Promise<void> {
  const reason = 'Device credentials were reset';
  let version = 0;
  // Ordered with this owner's first-time device claims, through commit: a
  // claim that committed first stands, and its device is disconnected
  // below like any other; one waiting behind the reset sees it and writes
  // nothing.
  await claimsAndResets(principalId, async () => {
    await getServerRecords().update(VERSIONS, (current) => {
      const versions = versionsSchema.parse(current ?? {});
      const previous = Object.hasOwn(versions, principalId)
        ? versions[principalId]
        : 0;
      version = previous + 1;
      return { ...versions, [principalId]: version };
    });
    // Only once the reset has committed, and still before any claim waiting
    // on the lock can commit: every admission in flight now carries a
    // credential this reset revoked.
    revokeAdmissions(principalId, reason);
  });
  disconnectAgentlets(principalId, reason, version);
}

/**
 * One owner's credential resets and first-time device claims, one at a time,
 * each through its commit. A device's ownership is immutable, so a claim
 * must never commit for an admission a reset has already overtaken.
 */
const claimsAndResets = createKeyedMutex<string>();

/**
 * One device admission: deciding, or decided and about to be registered.
 *
 * An admission reads the credential version and membership from storage, so
 * a reset or a revocation can land after its last read and before the
 * Gateway registers its connection, where no sweep of the Gateway sees it.
 * Each admission is therefore revoked on its own: one still deciding refuses
 * the handshake when it finishes, and one already decided has the connection
 * it registers closed. Nothing waits for other admissions, so a stalled
 * lookup delays only its own handshake, and an admission that starts later,
 * with a newer credential, is never caught by an older revocation.
 */
interface Admission {
  readonly agentletId: string;
  /** The credential version the handshake's token carries. */
  readonly version: number;
  /** Absent on legacy device admissions. */
  readonly enrollmentId?: string;
  /** Why the admission was revoked while in flight, or `null`. */
  revoked: string | null;
  /** Set once the admission has decided to admit, just before it returns. */
  decided: boolean;
}

/** Admissions in flight, by the owner their credential names. */
const admitting = new Map<string, Set<Admission>>();

/**
 * Track `admission` until the Gateway has registered what it admitted. The
 * Gateway registers a connection once its authentication resolves, with no
 * macrotask in between, so the admission stays visible to a revocation
 * until the next macrotask after it settles.
 */
function trackAdmission<T>(
  principalId: string,
  admission: Admission,
  decision: Promise<T>,
): Promise<T> {
  let pending = admitting.get(principalId);
  if (!pending) admitting.set(principalId, (pending = new Set()));
  pending.add(admission);
  const settle = () =>
    setImmediate(() => {
      pending.delete(admission);
      if (pending.size === 0 && admitting.get(principalId) === pending)
        admitting.delete(principalId);
    });
  decision.then(settle, settle);
  return decision;
}

/**
 * Revoke this owner's admissions in flight whose credential is older than
 * `below` (every one, by default). See {@link Admission}.
 */
function revokeAdmissions(
  principalId: string,
  reason: string,
  below = Number.POSITIVE_INFINITY,
  device?: { agentletId: string; enrollmentId?: string },
): void {
  for (const admission of admitting.get(principalId) ?? []) {
    if (admission.revoked !== null || admission.version >= below) continue;
    if (
      device &&
      (admission.agentletId !== device.agentletId ||
        admission.enrollmentId !== device.enrollmentId)
    )
      continue;
    admission.revoked = reason;
    if (admission.decided)
      setImmediate(() =>
        disconnectMatching(
          (connection) =>
            connection.agentletId === admission.agentletId &&
            connectedAgentletOwner(connection) === principalId &&
            (!device ||
              connection.metadata.enrollmentId === device.enrollmentId),
          reason,
        ),
      );
  }
}

function disconnectMatching(
  matches: (connection: {
    readonly agentletId: string;
    readonly metadata: Readonly<Record<string, unknown>>;
  }) => boolean,
  reason: string,
): void {
  const gateway = getAgentletGateway();
  for (const connection of [
    ...(gateway?.getSessions() ?? []),
    ...(gateway?.getAgentlets() ?? []),
  ])
    if (matches(connection)) connection.disconnect(reason);
}

/**
 * Disconnect this owner's current connections and revoke their admissions in
 * flight, without rotating credentials.
 *
 * @param below Revoke only admissions whose credential version is older,
 *   for a reset that wrote version `below`; by default every admission.
 */
export function disconnectAgentlets(
  principalId: string,
  reason: string,
  below?: number,
): void {
  disconnectMatching(
    (connection) => connectedAgentletOwner(connection) === principalId,
    reason,
  );
  revokeAdmissions(principalId, reason, below);
}

/** Fence this exact generation after its durable disposition, including the
 * admission that has decided but has yet to register a socket. */
export function disconnectEnrollment(
  principalId: string,
  agentletId: string,
  enrollmentId: string | undefined,
  reason: string,
) {
  revokeAdmissions(principalId, reason, undefined, {
    agentletId,
    enrollmentId,
  });
  disconnectMatching(
    (c) =>
      connectedAgentletOwner(c) === principalId &&
      c.agentletId === agentletId &&
      c.metadata.enrollmentId === enrollmentId,
    reason,
  );
}

type Unsigned = {
  [A in Claims['aud']]: Omit<Extract<Claims, { aud: A }>, 'v'>;
}[Claims['aud']];

async function sign(claims: Unsigned, boundVersion?: number): Promise<string> {
  const payload = Buffer.from(
    JSON.stringify({
      ...claims,
      v: boundVersion ?? (await credentialVersion(claims.principalId)),
    }),
  ).toString('base64url');
  const message = (claims.aud === 'tunnel' ? TUNNEL_PREFIX : PREFIX) + payload;
  const signature = createHmac('sha256', getConnectionToken())
    .update(message)
    .digest('base64url');
  return `${message}.${signature}`;
}

/**
 * The claims of a credential this Server signed, whatever version it carries.
 * Legacy consumers check the version in readAgentCredential. Challenged
 * hellos additionally verify expiry, enrollment and proof of possession.
 */
function signedClaims(token: string): Claims | null {
  const prefix = token.startsWith(TUNNEL_PREFIX) ? TUNNEL_PREFIX : PREFIX;
  if (!token.startsWith(prefix) || token.length > 8192) return null;
  const parts = token.slice(prefix.length).split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  const expected = createHmac('sha256', getConnectionToken())
    .update(prefix + payload)
    .digest();
  const supplied = Buffer.from(signature, 'base64url');
  if (
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected)
  )
    return null;
  try {
    const claims = claimsSchema.safeParse(
      JSON.parse(Buffer.from(payload, 'base64url').toString()),
    );
    return claims.success &&
      (claims.data.aud === 'tunnel') === (prefix === TUNNEL_PREFIX)
      ? claims.data
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether `token` is a credential this Server signed, revoked or not. It
 * reads nothing and grants no access.
 */
export function isAgentCredential(token: string): boolean {
  return signedClaims(token) !== null;
}

/**
 * Purpose-separated credentials never expose the host's machine credential.
 * Reads the owner's current credential version on every call, so a reset
 * made by any process revokes the credential at its next use.
 */
export async function readAgentCredential(
  token: string,
): Promise<Claims | null> {
  const claims = signedClaims(token);
  return claims &&
    claims.aud !== 'tunnel' &&
    claims.v === (await credentialVersion(claims.principalId))
    ? claims
    : null;
}

/** Sign only the version recorded by the enrollment; a racing reset must
 * never upgrade an old generation while the response is being issued. */
export function issueTunnelToken(
  principalId: string,
  agentletId: string,
  enrollmentId: string,
  jkt: string,
  v: number,
  exp: number,
) {
  return sign(
    { aud: 'tunnel', principalId, agentletId, enrollmentId, jkt, exp },
    v,
  );
}

/** Why a device's credential is refused, in words its owner can act on. */
function refusedDeviceCredential(token: string): Error {
  return new Error(
    signedClaims(token)?.aud === 'device'
      ? 'Device credentials were reset; copy a new connection command from Devices and Agents'
      : 'User device credential required',
  );
}

export async function ownDeviceCredential(): Promise<string> {
  // The machine token, or a credential signed with it, goes to a device that
  // reconnects after a restart.
  await ensureConnectionTokenPersisted();
  const principalId = personalSettingsOwner();
  return principalId
    ? sign({ aud: 'device', principalId })
    : getConnectionToken();
}

async function claimOwner(
  principalId: string,
  agentletId: string,
  check: () => void,
) {
  await getServerRecords().update(OWNERS, (current) => {
    // Checked again as the claim is written: a membership removal
    // revokes the admission without a reset, and so without waiting
    // for the lock, so a claim it overtook writes nothing.
    check();
    const owners = ownersSchema.parse(current ?? {});
    if (Object.hasOwn(owners, agentletId) && owners[agentletId] !== principalId)
      throw new Error('Device belongs to another user');
    return { ...owners, [agentletId]: principalId };
  });
}

/** Ownership and reset share their original serialization boundary. The
 * caller holds the lock through its SQL commit. A retry of the immutable
 * write after interruption sees the same owner. */
export function claimDeviceForEnrollment<T>(
  principalId: string,
  agentletId: string,
  enrollmentId: string,
  version: number,
  check: () => Promise<void>,
  finish: (claim: () => Promise<void>) => Promise<T>,
) {
  const admission: Admission = {
    agentletId,
    enrollmentId,
    version,
    revoked: null,
    decided: false,
  };
  const requireCurrent = () => {
    if (admission.revoked) throw credentialRefused();
  };
  const decision = claimsAndResets(principalId, async () => {
    await check();
    requireCurrent();
    return finish(async () => {
      const owner = await agentletOwner(agentletId);
      requireCurrent();
      if (owner !== null && owner !== principalId) throw credentialRefused();
      if (owner === null)
        await claimOwner(principalId, agentletId, requireCurrent);
    });
  });
  return trackAdmission(principalId, admission, decision);
}

/**
 * Called by the Gateway's existing host-owned authentication port.
 *
 * A reset or revocation in this process revokes the handshake's
 * {@link Admission}: before it has decided, the handshake is refused; after,
 * the connection it registers is closed. A first-time device claim is
 * ordered with this owner's resets through commit, so either the claim
 * stands or it writes nothing. A reset in another process is seen through
 * the stored credential version, read again after each lookup and after
 * the claim.
 */
export function authenticateUserAgentlet(
  service: IdentityService,
  enrollments?: DeviceEnrollments,
  /** A Bubble without an origin can still have history from a previous boot. */
  hasDevice = (id: string) => enrollments?.hasDevice(id),
) {
  const admit = async (
    agentletId: string,
    token: string,
    admission: Admission | null,
  ) => {
    const refuseIfRevoked = () => {
      if (admission?.revoked) throw new Error(admission.revoked);
    };
    const admitted = await readAgentCredential(token);
    if (admitted?.aud !== 'device') throw refusedDeviceCredential(token);
    const identity = await service.resolvePrincipal?.(admitted.principalId);
    if (!identity?.member) throw new Error('Device owner is not admitted');
    // The credential may have been reset during the lookup.
    const claims = await readAgentCredential(token);
    if (claims?.aud !== 'device') throw refusedDeviceCredential(token);
    // An admission mutation may have completed while a handshake's initial
    // lookup was pending; reusable credentials alone do not admit its owner.
    if (!(await service.resolvePrincipal?.(claims.principalId))?.member)
      throw new Error('Device owner is not admitted');
    if (!(await readAgentCredential(token)))
      throw refusedDeviceCredential(token);
    const owner = await agentletOwner(agentletId);
    if (owner !== null && owner !== claims.principalId)
      throw new Error('Device belongs to another user');
    if (owner === null) {
      await claimsAndResets(claims.principalId, async () => {
        // No reset of this owner runs until the claim commits, so a claim
        // that passes these checks is never overtaken by one.
        refuseIfRevoked();
        if (!(await readAgentCredential(token)))
          throw refusedDeviceCredential(token);
        // Claims are serialized, so of two people racing for a new device
        // the second sees the first's claim here and is refused.
        await claimOwner(claims.principalId, agentletId, refuseIfRevoked);
      });
      // Another process's reset reaches this one only through storage.
      if (!(await readAgentCredential(token)))
        throw refusedDeviceCredential(token);
    }
    if (await hasDevice(agentletId)) throw credentialRefused();
    refuseIfRevoked();
    if (admission) admission.decided = true;
    return { metadata: { principalId: claims.principalId } };
  };
  return (
    agentletId: string,
    token: string,
    context?: AgentletHelloContext,
  ) => {
    if (context) {
      const auth = tunnelHelloAuthSchema.safeParse(context.auth);
      if (
        !enrollments ||
        token ||
        !auth.success ||
        !context.nonce ||
        typeof agentletId !== 'string' ||
        (context.role === 'session' && typeof context.sessionId !== 'string')
      )
        return Promise.reject(credentialRefused());
      const claims = signedClaims(auth.data.accessToken);
      if (
        claims?.aud !== 'tunnel' ||
        claims.agentletId !== agentletId ||
        claims.exp <= Date.now() / 1000
      )
        return Promise.reject(credentialRefused());
      const { principalId, enrollmentId } = claims;
      const admission: Admission = {
        agentletId,
        enrollmentId,
        version: claims.v,
        revoked: null,
        decided: false,
      };
      const decide = async () => {
        const row = await enrollments.active(enrollmentId);
        if (
          !row ||
          row.jkt !== claims.jkt ||
          row.agentlet_id !== agentletId ||
          row.principal_id !== principalId ||
          row.credential_version !== claims.v
        )
          throw credentialRefused();
        requireProof(
          row.public_jwk,
          enrollmentProofInput(
            'hello',
            enrollments.origin,
            context.nonce,
            digest(auth.data.accessToken),
            context.role,
            agentletId,
            context.sessionId ?? '',
          ),
          auth.data.signature,
        );
        if (
          (await agentletOwner(agentletId)) !== principalId ||
          !(await service.resolvePrincipal?.(principalId))?.member ||
          !(await enrollments.confirmHello(enrollmentId)) ||
          (await credentialVersion(principalId)) !== claims.v ||
          !(await service.resolvePrincipal?.(principalId))?.member ||
          claims.exp <= Date.now() / 1000 ||
          admission.revoked
        )
          throw credentialRefused();
        admission.decided = true;
        return { metadata: { principalId, enrollmentId } };
      };
      return trackAdmission(principalId, admission, decide());
    }
    const claims = signedClaims(token);
    if (!claims) return admit(agentletId, token, null);
    const admission: Admission = {
      agentletId,
      version: claims.v,
      revoked: null,
      decided: false,
    };
    return trackAdmission(
      claims.principalId,
      admission,
      admit(agentletId, token, admission),
    );
  };
}

/** Resolved at spawn time; credentials never enter a persisted workload spec. */
export async function agentReachbackEnvironment(spec: {
  agentletId?: string;
  env?: Record<string, string>;
}): Promise<Record<string, string> | undefined> {
  if (!spec.agentletId) return undefined;
  const access = await readDeviceAccess();
  const principalId = access.owner(spec.agentletId);
  access.require(spec.agentletId);
  if (
    hostIdentity?.provider === 'bubble' &&
    (!principalId ||
      !(await hostIdentity.resolvePrincipal?.(principalId))?.member)
  ) {
    const error = new Error('Device owner is not admitted');
    Object.assign(error, { statusCode: 403, code: 'DEVICE_ACCESS_REQUIRED' });
    throw error;
  }
  if (!principalId) {
    return { HUABU_RFS_TOKEN: getConnectionToken() };
  }
  const url = spec.env?.HUABU_RFS_URL;
  const threadId = spec.env?.HUABU_THREAD_ID;
  const path = url
    ? new URL(url).pathname.split('/').map(decodeURIComponent)
    : [];
  if (
    path.length !== 6 ||
    path[1] !== 'api' ||
    path[2] !== 'rfs' ||
    path[3] !== 'w' ||
    !threadId
  )
    throw new Error(
      'A personal agent must have a Workspace, Space and conversation',
    );
  return {
    HUABU_RFS_TOKEN: await sign({
      aud: 'rfs',
      principalId,
      workspaceId: path[4],
      canvasId: path[5],
      threadId,
    }),
  };
}
