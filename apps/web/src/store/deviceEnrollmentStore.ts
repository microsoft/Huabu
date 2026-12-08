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

interface DeviceEnrollmentState {
  /** Whether the Server enrolls devices; undefined until the first load. */
  available: boolean | undefined;
  /** One entry per enrolled device ID, from the newest generation. */
  devices: Map<string, DeviceEnrollment>;
  loading: boolean;
  /** The last load failure, shown until a later load succeeds. */
  error: string | null;
  load: () => Promise<void>;
  /** Revoke the device's active generation, then reload the list. */
  revoke: (agentletId: string) => Promise<void>;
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

let loading: Promise<void> | null = null;

export const useDeviceEnrollmentStore = create<DeviceEnrollmentState>(
  (set, get) => ({
    available: undefined,
    devices: new Map(),
    loading: false,
    error: null,
    load: () => {
      // Join a load already in flight.
      loading ??= (async () => {
        set({ loading: true });
        try {
          const list = await listDeviceEnrollments();
          set({
            available: list !== null,
            devices: list ? summarizeEnrollments(list) : new Map(),
            error: null,
          });
        } catch (error) {
          set({
            error:
              error instanceof Error
                ? error.message
                : 'Failed to load enrolled devices',
          });
        } finally {
          set({ loading: false });
          loading = null;
        }
      })();
      return loading;
    },
    revoke: async (agentletId) => {
      const enrollmentId = get().devices.get(agentletId)?.activeEnrollmentId;
      if (!enrollmentId) return;
      await revokeDeviceEnrollment(enrollmentId);
      // A load that started before the revocation would report it active.
      await loading;
      await get().load();
    },
  }),
);
