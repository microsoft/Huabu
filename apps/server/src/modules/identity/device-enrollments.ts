// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';

import { enrollmentProofInput } from '@huabu/shared';

import {
  agentletOwner,
  claimDeviceForEnrollment,
  credentialVersion,
  disconnectEnrollment,
  issueTunnelToken,
} from './agent-credentials.js';
import {
  credentialRefused,
  digest,
  newRefreshToken,
  openRetry,
  randomSecret,
  refreshEnrollmentId,
  requireProof,
  sealRetry,
  thumbprint,
} from './enrollment-crypto.js';

import type { IdentityService } from './service.js';
import type {
  EnrollmentKey,
  EnrollmentList,
  EnrollmentTokens,
  redeemEnrollmentRequest,
  refreshEnrollmentRequest,
} from '@huabu/shared';
import type { PoolClient } from 'pg';
import type { z } from 'zod';

const codes = 'huabu_identity.agentlet_enrollment_codes';
const enrollments = 'huabu_identity.agentlet_enrollments';
const challenges = 'huabu_identity.agentlet_refresh_challenges';

/** One credential generation. The immutable owner still lives in device-owners.
 * Times are PostgreSQL timestamptz. Only the current digest and the immediate
 * predecessor/operation retry receipt are retained. The initial receipt uses
 * the code digest and null operation until the first refresh. */
interface Enrollment {
  id: string;
  principal_id: string;
  agentlet_id: string;
  public_jwk: EnrollmentKey;
  jkt: string;
  credential_version: number;
  revoked_at: Date | null;
  refresh_hash: string;
  previous_hash: string;
  operation_id: string | null;
  sealed_successor: Buffer | null;
  issued_at: Date;
}
interface Code {
  principal_id: string;
  credential_version: number;
  agentlet_id: string;
  enrollment_id: string;
  consumed_at: Date | null;
  replaced_id: string | null;
}

/** Legacy admission consults the durable device history even on a loopback
 * Bubble restarted without a public origin. This reader never creates tables. */
export class DeviceEnrollmentHistory {
  protected readonly pool: Pool;
  constructor(url: string) {
    this.pool = new Pool({ connectionString: url });
    this.pool.on('error', () => {});
  }

  async tableExists(): Promise<boolean> {
    const { rows } = await this.pool.query<{ present: boolean }>(
      'SELECT to_regclass($1) IS NOT NULL AS present',
      [enrollments],
    );
    return rows[0].present;
  }

  async hasDevice(id: string) {
    return !!(
      await this.pool.query(
        `SELECT 1 FROM ${enrollments} WHERE agentlet_id=$1 LIMIT 1`,
        [id],
      )
    ).rowCount;
  }
  close() {
    return this.pool.end();
  }
}

/** Postgres owns consumption, rotation, and revocation. A reserved code pins
 * its device/key before a separate immutable ownership write, so a process
 * restart can safely repeat that write before completing this generation. */
export class DeviceEnrollments extends DeviceEnrollmentHistory {
  constructor(
    url: string,
    readonly origin: string,
    private readonly service: IdentityService,
  ) {
    super(url);
  }

  async initialize() {
    await this.pool.query(`
      CREATE SCHEMA IF NOT EXISTS huabu_identity;
      CREATE TABLE IF NOT EXISTS ${codes} (
        code_hash text PRIMARY KEY,
        principal_id text NOT NULL,
        credential_version integer NOT NULL,
        -- May be targeted at issuance. Otherwise first reservation fixes the device ID.
        agentlet_id text,
        jkt text,
        enrollment_id uuid UNIQUE,
        -- Repeat the exact post-commit disconnect if the commit acknowledgement was lost.
        replaced_id uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        consumed_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS ${enrollments} (
        id uuid PRIMARY KEY,
        principal_id text NOT NULL,
        agentlet_id text NOT NULL,
        public_jwk jsonb NOT NULL,
        jkt text NOT NULL,
        credential_version integer NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        revoked_at timestamptz,
        revoke_reason text,
        last_seen_at timestamptz,
        refresh_hash text NOT NULL,
        -- Initial issuance stores the code digest; rotation stores the previous refresh digest.
        previous_hash text NOT NULL,
        operation_id uuid,
        sealed_successor bytea,
        -- Anchors signed access expiry and the initial code receipt's retry window.
        issued_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS agentlet_active_generation ON ${enrollments}(agentlet_id) WHERE revoked_at IS NULL;
      CREATE INDEX IF NOT EXISTS agentlet_enrollment_by_device ON ${enrollments}(agentlet_id);
      CREATE TABLE IF NOT EXISTS ${challenges} (
        nonce text PRIMARY KEY,
        enrollment_id uuid NOT NULL REFERENCES ${enrollments}(id),
        expires_at timestamptz NOT NULL
      );
      `);
  }

  /** Codes, challenges and initial code receipts expire by time. A rotation
   * receipt survives cleanup until another rotation replaces it or revocation clears it. */
  async pruneExpired() {
    await this.pool.query(`
      DELETE FROM ${codes} WHERE expires_at<=now() AND (consumed_at IS NULL OR consumed_at+interval '60 seconds'<=now());
      UPDATE ${enrollments} SET sealed_successor=NULL WHERE operation_id IS NULL AND sealed_successor IS NOT NULL AND issued_at+interval '60 seconds'<=now();
      DELETE FROM ${challenges} WHERE expires_at<=now();
    `);
  }
  private async transaction<T>(
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        broken = true;
      }
      throw error;
    } finally {
      client.release(broken);
    }
  }

  async issueCode(principalId: string, agentletId?: string) {
    if (agentletId) {
      const owner = await agentletOwner(agentletId);
      if (owner !== null && owner !== principalId) throw credentialRefused();
    }
    const version = await credentialVersion(principalId);
    return this.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(453, hashtext($1))', [
        principalId,
      ]);
      const code = randomSecret();
      const result = await client.query<{ expires_at: Date }>(
        `INSERT INTO ${codes}
        (code_hash, principal_id, credential_version, agentlet_id, expires_at)
        SELECT $1,$2,$3,$4,clock_timestamp() + interval '10 minutes'
        WHERE (SELECT count(*) FROM ${codes} WHERE principal_id=$2 AND consumed_at IS NULL AND expires_at>clock_timestamp()) < 10
        RETURNING expires_at`,
        [digest(code), principalId, version, agentletId],
      );
      if (!result.rows[0])
        throw Object.assign(
          new Error('Too many outstanding enrollment codes'),
          { statusCode: 429 },
        );
      return {
        code,
        expiresAt: result.rows[0].expires_at.toISOString(),
        origin: this.origin,
        principalId,
      };
    });
  }

  async redeem({
    code,
    agentletId,
    publicKey,
    proof,
  }: z.infer<typeof redeemEnrollmentRequest>): Promise<EnrollmentTokens> {
    const hash = digest(code);
    const jkt = thumbprint(publicKey);
    requireProof(
      publicKey,
      enrollmentProofInput('enroll', this.origin, hash, agentletId, jkt),
      proof,
    );
    // This committed reservation survives failure of either store. Only this
    // key and ID can resume it, and an expired or reset code cannot finish.
    const reserved = await this.pool.query<Code>(
      `UPDATE ${codes}
      SET agentlet_id=$2, jkt=$3, enrollment_id=coalesce(enrollment_id,$4)
      WHERE code_hash=$1 AND (consumed_at IS NOT NULL OR expires_at>clock_timestamp()) AND (agentlet_id IS NULL OR agentlet_id=$2)
      AND (jkt IS NULL OR jkt=$3) RETURNING *`,
      [hash, agentletId, jkt, randomUUID()],
    );
    const row = reserved.rows[0];
    if (!row) throw credentialRefused();
    const id = row.enrollment_id;
    const owner = row.principal_id;
    const check = () =>
      this.requireMemberVersion(owner, row.credential_version);
    const result = await claimDeviceForEnrollment(
      owner,
      agentletId,
      id,
      row.credential_version,
      check,
      (claim) =>
        this.transaction(async (client) => {
          const locked = await client.query<Code>(
            `SELECT * FROM ${codes} WHERE code_hash=$1 AND (consumed_at IS NOT NULL OR expires_at>clock_timestamp()) FOR UPDATE`,
            [hash],
          );
          if (!locked.rows[0]) throw credentialRefused();
          if (locked.rows[0].consumed_at) {
            const retry = await client.query<Enrollment>(
              `SELECT * FROM ${enrollments} WHERE id=$1 AND revoked_at IS NULL
          AND operation_id IS NULL AND previous_hash=$2 AND issued_at+interval '60 seconds'>clock_timestamp() FOR UPDATE`,
              [id, hash],
            );
            const sealed = retry.rows[0]?.sealed_successor;
            if (!sealed) throw credentialRefused();
            return {
              token: openRetry(sealed, hash),
              issuedAt: retry.rows[0].issued_at,
              prior: locked.rows[0].replaced_id,
            };
          }
          await claim();
          const replaced = await client.query<{ id: string }>(
            `UPDATE ${enrollments} SET revoked_at=clock_timestamp(),revoke_reason='replaced',sealed_successor=NULL
        WHERE agentlet_id=$1 AND revoked_at IS NULL RETURNING id`,
            [agentletId],
          );
          const token = newRefreshToken(id);
          const inserted = await client.query<{ issued_at: Date }>(
            `INSERT INTO ${enrollments} (id, principal_id, agentlet_id, public_jwk, jkt, credential_version,refresh_hash,previous_hash,sealed_successor)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING issued_at`,
            [
              id,
              owner,
              agentletId,
              publicKey,
              jkt,
              row.credential_version,
              digest(token),
              hash,
              sealRetry(token, hash),
            ],
          );
          const consumed = await client.query(
            `UPDATE ${codes} SET consumed_at=clock_timestamp(),replaced_id=$2 WHERE code_hash=$1 AND consumed_at IS NULL AND expires_at>clock_timestamp() RETURNING code_hash`,
            [hash, replaced.rows[0]?.id],
          );
          if (!consumed.rowCount) throw credentialRefused();
          await check();
          return {
            token,
            issuedAt: inserted.rows[0].issued_at,
            prior: replaced.rows[0]?.id,
          };
        }),
    );
    // Only the generation actually replaced and legacy sockets for this device.
    disconnectEnrollment(owner, agentletId, undefined, 'Device enrolled');
    if (result.prior)
      disconnectEnrollment(
        owner,
        agentletId,
        result.prior,
        'Device enrollment replaced',
      );
    return this.tokens(
      id,
      owner,
      agentletId,
      jkt,
      row.credential_version,
      result.token,
      result.issuedAt,
    );
  }

  async challenge(id: string) {
    const nonce = randomSecret();
    const created = await this.pool.query(
      `INSERT INTO ${challenges} (nonce,enrollment_id,expires_at)
      SELECT $2,id,clock_timestamp()+interval '60 seconds' FROM ${enrollments} WHERE id=$1 AND revoked_at IS NULL`,
      [id, nonce],
    );
    if (!created.rowCount) throw credentialRefused();
    return { nonce };
  }

  async refresh({
    refreshToken,
    operationId,
    nonce,
    proof,
  }: z.infer<typeof refreshEnrollmentRequest>) {
    const id = refreshEnrollmentId(refreshToken);
    const hash = digest(refreshToken);
    // PostgreSQL compares UUIDs case-insensitively. Bind the receipt to that
    // same identity while the signature covers the operation ID as sent.
    const normalizedOperationId = operationId.toLowerCase();
    const context = hash + '.' + normalizedOperationId;
    const { row, token, issuedAt } = await this.transaction(async (client) => {
      const row = (
        await client.query<Enrollment>(
          `SELECT * FROM ${enrollments} WHERE id=$1 AND revoked_at IS NULL FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!row) throw credentialRefused();
      requireProof(
        row.public_jwk,
        enrollmentProofInput(
          'refresh',
          this.origin,
          nonce,
          hash,
          row.agentlet_id,
          operationId,
        ),
        proof,
      );
      const used = await client.query(
        `DELETE FROM ${challenges} WHERE nonce=$1 AND enrollment_id=$2 AND expires_at>clock_timestamp() RETURNING nonce`,
        [nonce, id],
      );
      if (!used.rowCount) throw credentialRefused();
      await this.requireMemberVersion(row.principal_id, row.credential_version);
      if (row.refresh_hash === hash) {
        const token = newRefreshToken(id);
        const rotated = await client.query<{ issued_at: Date }>(
          `UPDATE ${enrollments} SET refresh_hash=$2, previous_hash=$3, operation_id=$4,
          sealed_successor=$5, issued_at=clock_timestamp() WHERE id=$1 AND refresh_hash=$3 RETURNING issued_at`,
          [id, digest(token), hash, operationId, sealRetry(token, context)],
        );
        if (!rotated.rowCount) throw credentialRefused();
        return { row, token, issuedAt: rotated.rows[0].issued_at };
      }
      if (
        row.previous_hash === hash &&
        row.operation_id === normalizedOperationId
      ) {
        // An unavailable exact receipt cannot establish reuse.
        if (!row.sealed_successor) throw credentialRefused();
        return {
          row,
          issuedAt: row.issued_at,
          token: openRetry(row.sealed_successor, context),
        };
      }
      await client.query(
        `UPDATE ${enrollments} SET revoked_at=clock_timestamp(),revoke_reason='refresh reuse',sealed_successor=NULL WHERE id=$1`,
        [id],
      );
      return { row, token: null, issuedAt: row.issued_at };
    });
    if (!token) {
      disconnectEnrollment(
        row.principal_id,
        row.agentlet_id,
        id,
        'Refresh credential reused',
      );
      throw credentialRefused();
    }
    return this.tokens(
      id,
      row.principal_id,
      row.agentlet_id,
      row.jkt,
      row.credential_version,
      token,
      issuedAt,
    );
  }

  private async tokens(
    id: string,
    owner: string,
    agentletId: string,
    jkt: string,
    version: number,
    refreshToken: string,
    issuedAt: Date,
  ): Promise<EnrollmentTokens> {
    const exp = Math.floor(issuedAt.getTime() / 1000) + 600;
    return {
      enrollmentId: id,
      refreshToken,
      accessToken: await issueTunnelToken(
        owner,
        agentletId,
        id,
        jkt,
        version,
        exp,
      ),
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  private async requireMemberVersion(owner: string, version: number) {
    if (
      !(await this.service.resolvePrincipal?.(owner))?.member ||
      (await credentialVersion(owner)) !== version
    )
      throw credentialRefused();
  }

  async list(owner: string): Promise<EnrollmentList> {
    // A reset invalidates generations through the version record alone.
    const version = await credentialVersion(owner);
    const result = await this.pool.query<{
      id: string;
      agentlet_id: string;
      created_at: Date;
      revoked_at: Date | null;
      credential_version: number;
    }>(
      `SELECT id,agentlet_id,created_at,revoked_at,credential_version FROM ${enrollments} WHERE principal_id=$1 ORDER BY created_at,id`,
      [owner],
    );
    return result.rows.map((row) => ({
      enrollmentId: row.id,
      agentletId: row.agentlet_id,
      createdAt: row.created_at.toISOString(),
      revokedAt: row.revoked_at?.toISOString() ?? null,
      active: !row.revoked_at && row.credential_version === version,
    }));
  }

  async revoke(owner: string, id: string) {
    const result = await this.pool.query<{ id: string; agentlet_id: string }>(
      `UPDATE ${enrollments} SET revoked_at=coalesce(revoked_at,clock_timestamp()),revoke_reason=coalesce(revoke_reason,'owner'),sealed_successor=NULL
      WHERE id=$1 AND principal_id=$2 RETURNING id,agentlet_id`,
      [id, owner],
    );
    const row = result.rows[0];
    if (!row)
      throw Object.assign(new Error('Enrollment unavailable'), {
        statusCode: 404,
      });
    // PostgreSQL matches any UUID spelling; the in-memory fence and socket
    // metadata hold its canonical text, so fence with the stored ID.
    disconnectEnrollment(
      owner,
      row.agentlet_id,
      row.id,
      'Device enrollment revoked',
    );
  }

  /** One snapshot for an owner's connected IDs. Missing means legacy only,
   * null means retired/reset, and a UUID identifies the admitted generation. */
  async generations(owner: string, deviceIds: string[], version: number) {
    const { rows } = await this.pool.query<{
      agentlet_id: string;
      active_id: string | null;
    }>(
      `SELECT agentlet_id,max(id::text) FILTER (WHERE revoked_at IS NULL AND credential_version=$3) AS active_id
       FROM ${enrollments} WHERE principal_id=$1 AND agentlet_id=ANY($2) GROUP BY agentlet_id`,
      [owner, deviceIds, version],
    );
    return new Map(rows.map((row) => [row.agentlet_id, row.active_id]));
  }

  async active(id: string) {
    return (
      await this.pool.query<
        Pick<
          Enrollment,
          | 'principal_id'
          | 'agentlet_id'
          | 'jkt'
          | 'public_jwk'
          | 'credential_version'
        >
      >(
        `SELECT principal_id,agentlet_id,jkt,public_jwk,credential_version FROM ${enrollments} WHERE id=$1 AND revoked_at IS NULL`,
        [id],
      )
    ).rows[0];
  }
  async confirmHello(id: string) {
    return !!(
      await this.pool.query(
        `UPDATE ${enrollments} SET last_seen_at=clock_timestamp() WHERE id=$1 AND revoked_at IS NULL RETURNING id`,
        [id],
      )
    ).rowCount;
  }
}
