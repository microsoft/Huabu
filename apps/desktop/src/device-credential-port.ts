// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/** Largest device credential record the worker may store, in UTF-16 units. */
const MAX_RECORD_LENGTH = 64 * 1024;

/** Main-process record store; `DesktopSecureSecretStore` in production. */
export interface DeviceCredentialSlotStore {
  get(key: string): string | null;
  set(key: string, value: string | null): void;
}

export interface DeviceCredentialWorker {
  on(event: 'message', listener: (message: unknown) => void): unknown;
  postMessage(message: unknown): void;
}

/**
 * Answer the local Agent worker's device credential reads and writes from
 * one `safeStorage` slot chosen here, never by the worker.
 *
 * The worker (Agentlet with `--credential-store parent-process`) owns the
 * record's contents: its key, enrollment and rotation state. This process
 * only keeps it encrypted at rest. Every request first calls
 * `requireEncryption`, so an unavailable or Linux `basic_text` backend is
 * refused instead of storing the record without OS protection.
 */
export function serveDeviceCredential(
  worker: DeviceCredentialWorker,
  store: () => DeviceCredentialSlotStore,
  slot: string,
  requireEncryption: () => void,
): { retire(): void } {
  let retired = false;
  worker.on('message', (message) => {
    if (!message || typeof message !== 'object') return;
    const request = message as {
      type?: unknown;
      id?: unknown;
      value?: unknown;
    };
    if (
      (request.type !== 'agentlet:credential-read' &&
        request.type !== 'agentlet:credential-write') ||
      typeof request.id !== 'string'
    )
      return;
    let reply: { value?: string | null; error?: string };
    try {
      // A retired worker can no longer reach the slot, so a write still in
      // flight cannot restore a record that was just removed.
      if (retired)
        throw new Error(
          'This worker no longer has access to the device credential.',
        );
      requireEncryption();
      if (request.type === 'agentlet:credential-read') {
        reply = { value: store().get(slot) };
      } else {
        const { value } = request;
        if (
          value !== null &&
          (typeof value !== 'string' || value.length > MAX_RECORD_LENGTH)
        )
          throw new Error('Invalid device credential record.');
        store().set(slot, value);
        reply = {};
      }
    } catch (error) {
      reply = { error: error instanceof Error ? error.message : String(error) };
    }
    worker.postMessage({
      type: 'agentlet:credential-result',
      id: request.id,
      ...reply,
    });
  });
  return {
    retire() {
      retired = true;
    },
  };
}
