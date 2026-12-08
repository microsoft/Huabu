// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  enrollmentCodeRequest,
  enrollmentIdParams,
  redeemEnrollmentRequest,
  refreshChallengeRequest,
  refreshEnrollmentRequest,
} from '@huabu/shared';

import { requireRequestIdentity } from './request.js';

import type { DeviceEnrollments } from './device-enrollments.js';
import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw Object.assign(new Error('Invalid enrollment request'), {
      statusCode: 400,
    });
  return result.data;
}

export function mountEnrollmentRoutes(
  app: FastifyInstance,
  store: DeviceEnrollments,
) {
  let timer: NodeJS.Timeout | undefined;
  let pruning = false;
  app.addHook('onReady', async () => {
    await store.initialize();
    await store.pruneExpired();
    timer = setInterval(async () => {
      if (pruning) return;
      pruning = true;
      try {
        await store.pruneExpired();
      } catch {
        app.log.warn('Expired enrollment receipt cleanup failed');
      } finally {
        pruning = false;
      }
    }, 60_000);
    timer.unref();
  });
  app.addHook('preClose', async () => clearInterval(timer));
  app.addHook('onClose', () => store.close());
  app.register(
    async (routes) => {
      routes.addHook('onRequest', async (_req, reply) => {
        reply.header('Cache-Control', 'no-store');
      });
      const credential = { config: { identity: 'route-owned' as const } };
      routes.post('/enrollment-codes', async (req) =>
        store.issueCode(
          requireRequestIdentity(req).principal.principalId,
          parse(enrollmentCodeRequest, req.body).agentletId,
        ),
      );
      routes.post('/enrollments', credential, async (req) =>
        store.redeem(parse(redeemEnrollmentRequest, req.body)),
      );
      routes.post('/challenge', credential, async (req) =>
        store.challenge(parse(refreshChallengeRequest, req.body).enrollmentId),
      );
      routes.post('/token', credential, async (req) =>
        store.refresh(parse(refreshEnrollmentRequest, req.body)),
      );
      routes.get('/enrollments', async (req) =>
        store.list(requireRequestIdentity(req).principal.principalId),
      );
      routes.delete('/enrollments/:id', async (req, reply) => {
        await store.revoke(
          requireRequestIdentity(req).principal.principalId,
          parse(enrollmentIdParams, req.params).id,
        );
        return reply.code(204).send();
      });
    },
    { prefix: '/api/agentlet' },
  );
}
