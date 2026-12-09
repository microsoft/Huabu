// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { authenticateUserAgentlet } from './agent-credentials.js';
import { resolveIdentityConfig } from './config.js';
import {
  DeviceEnrollmentHistory,
  DeviceEnrollments,
} from './device-enrollments.js';
import { createLocalIdentityService } from './local.js';
import { openPostgresWorkspacePreferences } from './preferences.js';
import { storageResourceDirectory } from './resources.js';
import { resolveConfiguredPublicOrigin } from '../security/public-origin.js';

import type { WorkspacePreferences } from './preferences.js';
import type { IdentityService, ResourceDirectory } from './service.js';
import type { BubbleAuthConfig } from '@octostaff/bubble';
import type { FastifyPluginAsync } from 'fastify';

export { registerIdentity } from './http.js';
export { getRequestIdentity } from './request.js';
export type {
  HuabuResource,
  IdentityService,
  ResolvedIdentity,
} from './service.js';

/** The selected provider, plus Bubble's own API when Bubble provides identity. */
export function createIdentity(
  env: NodeJS.ProcessEnv = process.env,
  resources: ResourceDirectory = storageResourceDirectory,
): {
  service: IdentityService;
  bubble?: FastifyPluginAsync;
  enrollments?: DeviceEnrollments;
  authenticateAgentlet?: ReturnType<typeof authenticateUserAgentlet>;
} {
  const config = resolveIdentityConfig(env);
  if (config.provider === 'local')
    return { service: createLocalIdentityService(config) };

  // Bubble is loaded and started only when a service needs it. Registering
  // the plugin opens it during startup, so a bad configuration fails there.
  const { authenticators, owner, postgresUrl } = config;
  let opening: ReturnType<typeof open> | undefined;
  async function open() {
    const bubble = await import('./bubble.js');
    const store = await bubble.openBubblePostgresStore(postgresUrl);
    let preferences: WorkspacePreferences;
    try {
      preferences = await openPostgresWorkspacePreferences(postgresUrl);
    } catch (error) {
      await store.close?.();
      throw error;
    }
    // From here the identity owns, and on failure closes, both.
    return bubble.openBubbleIdentity({
      authenticator: authenticators as BubbleAuthConfig,
      owner,
      store,
      preferences,
      resources,
    });
  }
  const service: IdentityService = {
    provider: 'bubble',
    challenge: 'Bearer realm="Huabu"',
    ...(config.providerSignOut ? { providerSignOut: true } : {}),
    authenticate: async (credentials) =>
      (await (opening ??= open())).service.authenticate(credentials),
    resolvePrincipal: async (principalId) =>
      (await (opening ??= open())).service.resolvePrincipal!(principalId),
    // Present from the start so routes can tell Bubble mode by it; each call
    // opens Bubble on demand like every other member here.
    people: {
      list: async () => (await (opening ??= open())).service.people.list(),
      has: async (principalId) =>
        (await (opening ??= open())).service.people.has(principalId),
      setMember: async (...args) =>
        (await (opening ??= open())).service.people.setMember(...args),
      admission: async () =>
        (await (opening ??= open())).service.people.admission(),
      setAutomaticAdmission: async (automatic) =>
        (await (opening ??= open())).service.people.setAutomaticAdmission(
          automatic,
        ),
      setWorkspaceRole: async (...args) =>
        (await (opening ??= open())).service.people.setWorkspaceRole(...args),
    },
    selectWorkspace: async (identity) =>
      (await (opening ??= open())).service.selectWorkspace(identity),
    chooseWorkspace: async (identity, workspaceId) =>
      (await (opening ??= open())).service.chooseWorkspace(
        identity,
        workspaceId,
      ),
  };
  const origin = resolveConfiguredPublicOrigin(env);
  const enrollments = origin
    ? new DeviceEnrollments(postgresUrl, origin, service)
    : undefined;
  // A fresh loopback installation needs no enrollment tables. If this
  // single-writer deployment used to enroll devices, its v1 fence survives.
  const history = enrollments ?? new DeviceEnrollmentHistory(postgresUrl);
  let hasHistoryTable = true;
  return {
    service,
    enrollments,
    authenticateAgentlet: authenticateUserAgentlet(
      service,
      enrollments,
      async (id) => hasHistoryTable && history.hasDevice(id),
    ),
    bubble: async (app, options) => {
      if (!enrollments) {
        app.addHook('onClose', () => history.close());
        hasHistoryTable = await history.tableExists();
        app.log.warn(
          'Agentlet enrollment unavailable: HUABU_PUBLIC_ORIGIN is not configured',
        );
      }
      await (await (opening ??= open())).plugin(app, options);
    },
  };
}
