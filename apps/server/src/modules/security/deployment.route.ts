// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  deploymentReadinessResponseSchema,
  type ApiResult,
  type DeploymentReadinessResponse,
} from '@huabu/shared';

import { deployedSha } from './canary-redeploy.js';
import { resolveDeploymentConfig } from './deployment-config.js';
import { isOwnerRequest } from './owner.js';
import { getDeploymentEnvironment } from '../../security/deployment-settings.js';
import { isSecretStoreWritable } from '../../security/secret-store.js';
import { resolveIdentityConfig } from '../identity/config.js';

import type { FastifyPluginAsync } from 'fastify';

export function buildDeploymentReadiness(input: {
  allowedHostsConfigured: boolean;
  basicAuthConfigured: boolean;
  authenticationDisabled?: boolean;
  bindHost: string;
  bindScope: 'loopback' | 'network';
  ownerAllowed: boolean;
  credentialStoreWritable: boolean;
  deviceEnrollment?: DeploymentReadinessResponse['deviceEnrollment'];
  ownerPolicy?: DeploymentReadinessResponse['owner']['policy'];
  /** The Git commit this Server runs, or null when unknown. */
  revision?: string | null;
}): DeploymentReadinessResponse {
  const issues: DeploymentReadinessResponse['issues'] = [];
  if (!input.credentialStoreWritable) {
    issues.push({
      code: 'CREDENTIAL_STORE_READ_ONLY',
      severity: 'warning',
    });
  }
  if (input.bindScope === 'network') {
    issues.push({
      code: 'REMOTE_HTTP_UNVERIFIED',
      severity: 'warning',
    });
    if (input.authenticationDisabled) {
      issues.push({
        code: 'REMOTE_LOGIN_DISABLED',
        severity: 'warning',
      });
    }
  }

  return deploymentReadinessResponseSchema.parse({
    bind: {
      host: input.bindHost,
      scope: input.bindScope,
    },
    access: {
      allowedHostsConfigured: input.allowedHostsConfigured,
      basicAuthConfigured: input.basicAuthConfigured,
    },
    owner: {
      policy:
        input.ownerPolicy ??
        (input.authenticationDisabled
          ? 'unauthenticated'
          : 'loopback-or-basic-auth'),
      allowedForRequest: input.ownerAllowed,
    },
    credentials: {
      writable: input.credentialStoreWritable,
      reason: input.credentialStoreWritable
        ? 'available'
        : 'secret-key-required',
    },
    transport: {
      status: 'operator-unverified',
    },
    deviceEnrollment: input.deviceEnrollment ?? 'local-mode',
    issues,
    revision: input.revision ?? null,
  });
}

const deploymentRoutes: FastifyPluginAsync<{
  deviceEnrollment: NonNullable<
    DeploymentReadinessResponse['deviceEnrollment']
  >;
}> = async (app, options) => {
  app.get<{ Reply: ApiResult<DeploymentReadinessResponse> }>(
    '/readiness',
    async (request) => {
      const config = resolveDeploymentConfig();
      const writable = isSecretStoreWritable();
      return buildDeploymentReadiness({
        ...config,
        deviceEnrollment: options.deviceEnrollment,
        ownerAllowed: isOwnerRequest(request),
        credentialStoreWritable: writable,
        revision: deployedSha(),
        ...(resolveIdentityConfig(getDeploymentEnvironment()).provider ===
        'bubble'
          ? { ownerPolicy: 'bubble-system-owner' as const }
          : {}),
      });
    },
  );
};

export default deploymentRoutes;
