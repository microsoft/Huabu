// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { WorkspaceScope } from '../workspace/context.js';
import type {
  AdmissionSettings,
  IdentityPrincipal,
  IdentityResponse,
  Person,
  WorkspaceRole,
} from '@huabu/shared';

/** Supplied by a trusted transport, never copied from a request body. */
export interface IdentityCredentials {
  authorization?: string;
  loopback: boolean;
  /** Other request headers, for verifiers that read more than Authorization. */
  header?: (name: string) => string | undefined;
}

export interface ResolvedIdentity {
  principal: IdentityPrincipal;
  /** May use Huabu; every owner is a member. */
  member: boolean;
  /**
   * Administers the deployment (`huabu.admin`): settings, credentials, agent
   * configuration and folder Workspaces. Every Workspace and Space, too.
   */
  owner: boolean;
  /** What this caller may do with individual Workspaces and Spaces. */
  access: ResourceAccess;
}

/**
 * A Huabu resource whose access the identity provider decides; `id` is Huabu's.
 * A Space id always names the Space in the call's Workspace scope.
 */
export interface HuabuResource {
  type: 'workspace' | 'space';
  id: string;
}

/** `manage`: rename, delete, change a Space's parent, or grant roles on it. */
export type AccessLevel = 'read' | 'write' | 'manage';

export interface ResourceAccess {
  /** Resolve current account/admission and grants for each operation, even on a retained caller context. */
  can(level: AccessLevel, resource: HuabuResource): Promise<boolean>;
  /**
   * Optional provider batching: one fresh account/admission/grant snapshot for
   * this operation, never retained for the next batch. Results have the same
   * length/order as `resources`; a refused resource is false and lookup errors
   * reject the batch. Space targets bind to the Workspace at call entry.
   * Providers without batching retain the single-resource `can` behavior.
   */
  canMany?(
    level: AccessLevel,
    resources: readonly HuabuResource[],
  ): Promise<boolean[]>;
  /** As `canMany`, but preserves each resource's lookup error in the shared scope. */
  canManySettled?(
    level: AccessLevel,
    resources: readonly HuabuResource[],
  ): Promise<PromiseSettledResult<boolean>[]>;
  /** Make the caller the owner of a resource it has just created. */
  claim(resource: HuabuResource): Promise<void>;
  /**
   * The Workspaces the caller may enter, or `'all'` for a caller who may
   * enter any registered one.
   */
  workspaces(): Promise<readonly string[] | 'all'>;
  /**
   * For each of `workspaceIds`, whether it is another person's Workspace that
   * the caller reaches only as the deployment's administrator: someone else
   * holds a role in it, and the caller holds no role there and no Space
   * shared with them in it. False for the Server's default Workspace even
   * when it has been shared, for Workspaces nobody holds a role in, and
   * for callers without administrator authority. Results have the same
   * length and order as `workspaceIds`.
   *
   * Optional: providers without per-person grants omit it, and every
   * Workspace then counts as the caller's own.
   */
  adminAccessOnly?(workspaceIds: readonly string[]): Promise<boolean[]>;
}

/** Whether an answer from {@link ResourceAccess.workspaces} admits one. */
export function mayEnterWorkspace(
  allowed: readonly string[] | 'all',
  workspaceId: string,
): boolean {
  return allowed === 'all' || allowed.includes(workspaceId);
}

/**
 * For callers outside per-resource authorization: the local owner, and the
 * machine credential that already holds the whole RFS surface.
 */
export const UNRESTRICTED_ACCESS: ResourceAccess = {
  can: async () => true,
  claim: async () => {},
  workspaces: async () => 'all',
};

/** Where Huabu's resources sit, as the provider needs to know to authorize them. */
export interface ResourceDirectory {
  workspaceExists(workspaceId: string): Promise<boolean>;
  /**
   * The Space's parent Space, or its Workspace when it is a root; `null` when
   * there is no such Space in that Workspace.
   */
  spaceParent(
    workspaceId: string,
    canvasId: string,
  ): Promise<HuabuResource | null>;
  /**
   * The Workspace holding a Space, for migrating grants that named none.
   * Null means unresolved (a registration may be offline); read errors reject.
   */
  workspaceOfSpace(canvasId: string): Promise<string | null>;
  /** A registered Workspace, opened for calls to run in; `null` if none. */
  openWorkspace(workspaceId: string): Promise<WorkspaceScope | null>;
  /**
   * Where a caller who may enter any Workspace lands first: the Server's own
   * Workspace, or `null` while it has none open.
   */
  defaultWorkspace(): Promise<WorkspaceScope | null>;
  /**
   * The one Workspace every request runs in when the deployment locks it
   * (managed mode); `null` when each person chooses their own.
   */
  lockedWorkspace(): Promise<WorkspaceScope | null>;
  /**
   * A new Workspace, wherever this backend keeps one, opened. `adopt` runs
   * before it is handed out, to give it an owner; if that fails the Workspace
   * is discarded, so none is left behind without one.
   */
  createWorkspace(
    name: string,
    adopt: (workspaceId: string) => Promise<void>,
  ): Promise<WorkspaceScope>;
}

/** Resolve afresh for each request so revocation is not hidden by a host cache. */
export interface IdentityService {
  readonly provider: IdentityResponse['provider'];
  /** Signing out also ends the identity provider's own session. */
  readonly providerSignOut?: boolean;
  readonly challenge: string;
  /**
   * Admits callers without any credential, as local mode does without Basic
   * Auth; the RFS surface then still requires the machine credential.
   */
  readonly credentialFree?: boolean;
  authenticate(
    credentials: IdentityCredentials,
  ): Promise<ResolvedIdentity | null>;
  /** Resolve a previously enrolled device owner, rechecking account and grants. */
  resolvePrincipal?(principalId: string): Promise<ResolvedIdentity | null>;
  /**
   * Whether the machine credential also carries owner authority. Local mode
   * keeps its loopback rule for it; without this the machine is never an owner.
   */
  machineOwner?(loopback: boolean): boolean;
  /**
   * The Workspace an admitted member's request runs in: their current one.
   * Present when each request runs in its caller's own Workspace (Bubble
   * mode); absent when the process-active Workspace serves everyone (local
   * mode).
   */
  selectWorkspace?(identity: ResolvedIdentity): Promise<WorkspaceScope | null>;
  /** Who may use Huabu and with which Workspace roles; Bubble mode only. */
  readonly people?: PeopleDirectory;
  /** Make a Workspace the caller's current one; `null` when refused. */
  chooseWorkspace?(
    identity: ResolvedIdentity,
    workspaceId: string,
  ): Promise<WorkspaceScope | null>;
}

export class IdentityError extends Error {
  constructor(
    readonly statusCode: 403 | 503,
    readonly code: 'IDENTITY_FORBIDDEN' | 'IDENTITY_UNAVAILABLE',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Administering people: admitting them to Huabu and giving them Workspace
 * roles. Only an administrator's routes use it; the provider decides nothing
 * here beyond storing the grants its policy then answers from.
 */
export interface PeopleDirectory {
  list(): Promise<Person[]>;
  /** Whether Bubble knows `principalId`, whatever their access or account state. */
  has(principalId: string): Promise<boolean>;
  /**
   * Admit or revoke system `member`; `false` when there is no such principal.
   * Revoking also blocks automatic admission for them, and admitting clears
   * that block.
   */
  setMember(principalId: string, member: boolean, by: string): Promise<boolean>;
  /** Whether people who sign in are admitted automatically, and through which providers. */
  admission(): Promise<AdmissionSettings>;
  /** Turn automatic admission on or off. Turning it off revokes nobody. */
  setAutomaticAdmission(automatic: boolean): Promise<AdmissionSettings>;
  /** `null` removes every Workspace role they hold there. */
  setWorkspaceRole(
    principalId: string,
    workspaceId: string,
    role: WorkspaceRole | null,
    by: string,
  ): Promise<boolean>;
}
