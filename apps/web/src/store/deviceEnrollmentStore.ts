// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { create } from 'zustand';

import { listDeviceEnrollments, revokeDeviceEnrollment } from '@/api/acp';

import type { EnrollmentList } from '@huabu/shared';

/**
 * Where one device's key-bound credential stands, from its newest generation:
 * - `active`: it can renew and connect; its access can be revoked.
 * - `revoked`: revoked by its owner, replaced or refused after reuse.
 * - `inactive`: unrevoked but issued before the owner's credential reset.
 * Devices with no enrollment history use the reusable credential instead.
 */
export type DeviceEnrollmentStatus = 'active' | 'revoked' | 'inactive';

export interface DeviceEnrollment {
  agentletId: string;
  status: DeviceEnrollmentStatus;
  /** The generation to revoke; present only while `status` is `active`. */
  activeEnrollmentId?: string;
}

/**
 * What a revocation achieved, from the enrollment list read after it:
 * - `revoked`: the device has no active generation any more.
 * - `replaced`: another generation is active now (the device enrolled
 *   again); its ID is the one to revoke if the owner confirms.
 * - `inactive`: the device had no active generation to revoke.
 * - `unverified`: the request may have been delivered but no authoritative
 *   list could be read afterwards.
 * - `unchanged`: a list read afterwards still shows the same generation
 *   active, so the request did not take effect; `reason` is its error.
 */
export type RevocationOutcome =
  | { outcome: 'revoked' }
  | { outcome: 'replaced'; enrollmentId: string }
  | { outcome: 'inactive' }
  | { outcome: 'unverified' }
  | { outcome: 'unchanged'; reason?: string };

interface DeviceEnrollmentState {
  /** Whether the Server enrolls devices; undefined until the first load. */
  available: boolean | undefined;
  /** One entry per enrolled device ID, from the newest generation. */
  devices: Map<string, DeviceEnrollment>;
  loading: boolean;
  /** The last load failure, shown until a later load succeeds. */
  error: string | null;
  /** Join the current list read unless a connection change requires a fresh snapshot. */
  load: (options?: { fresh?: boolean }) => Promise<void>;
  /**
   * Revoke `enrollmentId`, the generation the owner confirmed, if it is still
   * the device's active one, and report what a fresh list then shows. A
   * failure to read the list before revoking rejects without revoking.
   */
  revoke: (
    agentletId: string,
    enrollmentId: string,
  ) => Promise<RevocationOutcome>;
}

/** Collapse the generation history to each device's current standing. */
export function summarizeEnrollments(
  list: EnrollmentList,
): Map<string, DeviceEnrollment> {
  const devices = new Map<string, DeviceEnrollment>();
  // The Server lists generations oldest first, so the last one per ID wins.
  for (const entry of list) {
    devices.set(entry.agentletId, {
      agentletId: entry.agentletId,
      status: entry.active
        ? 'active'
        : entry.revokedAt
          ? 'revoked'
          : 'inactive',
      ...(entry.active ? { activeEnrollmentId: entry.enrollmentId } : {}),
    });
  }
  return devices;
}

export const useDeviceEnrollmentStore = create<DeviceEnrollmentState>((set) => {
  let pending: Promise<Map<string, DeviceEnrollment>> | null = null;

  // Only the most recently started GET can publish state. A revocation always
  // starts its own reads on either side of the DELETE.
  function readDevices(requireEnrollmentList = false) {
    const request = listDeviceEnrollments()
      .then((list) => {
        if (requireEnrollmentList && list === null)
          throw new Error('The list of enrolled devices is unavailable');
        const devices = summarizeEnrollments(list ?? []);
        if (pending === request)
          set({ devices, available: list !== null, error: null });
        return devices;
      })
      .catch((error: unknown) => {
        if (pending === request)
          set({
            error:
              error instanceof Error
                ? error.message
                : 'Failed to load enrolled devices',
          });
        throw error;
      })
      .finally(() => {
        if (pending === request) {
          pending = null;
          set({ loading: false });
        }
      });
    pending = request;
    set({ loading: true });
    return request;
  }

  return {
    available: undefined,
    devices: new Map(),
    loading: false,
    error: null,
    load: async (options) => {
      try {
        await (pending && !options?.fresh ? pending : readDevices());
      } catch {
        // readDevices exposes the error for retry in Settings.
      }
    },
    revoke: async (agentletId, enrollmentId) => {
      const read = async () =>
        (await readDevices(true)).get(agentletId)?.activeEnrollmentId;
      // The cached list may be stale: the device may have enrolled again.
      // A failure here rejects before anything was sent.
      const current = await read();
      if (!current) return { outcome: 'inactive' };
      if (current !== enrollmentId)
        return { outcome: 'replaced', enrollmentId: current };
      // A failed response may still have been delivered and committed, so
      // the result is always read back.
      let delivery: unknown;
      try {
        await revokeDeviceEnrollment(current);
      } catch (error) {
        delivery = error;
      }
      let after: string | undefined;
      try {
        after = await read();
      } catch {
        return { outcome: 'unverified' };
      }
      if (after === current)
        return {
          outcome: 'unchanged',
          ...(delivery instanceof Error ? { reason: delivery.message } : {}),
        };
      return after
        ? { outcome: 'replaced', enrollmentId: after }
        : { outcome: 'revoked' };
    },
  };
});
