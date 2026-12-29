// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  historyActionSchema,
  validatePathSchema,
  workspacePathSchema,
} from '@huabu/shared';

import {
  startMaintenance,
  supportsManagedMaintenance,
} from './agent/conversation/maintenance.js';
import {
  arrivedWithAgentCredential,
  getRequestWorkspaceChooser,
  requireRequestIdentity,
} from './identity/request.js';
import { resetPreprocessDispatcher } from './preprocessing/index.js';
import { isOwnerRequest } from './security/owner.js';
import { isLoopbackRequest } from './security/peer.js';
import {
  canWriteWorkspace,
  isRestrictedRequest,
} from './security/space-access.js';
import {
  materializesWorkspaces,
  resetStorageCache,
  storageServes,
  unavailableCapabilityMessage,
} from './storage/index.js';
import { runInProcessWorkspace } from './workspace/context.js';
import {
  activateWorkspacePath,
  WorkspaceActivationInProgressError,
  WorkspaceActivationTimeoutError,
} from './workspace-activation.js';
import { WorkspacePathError } from './workspace-path-error.js';
import { suggestWorkspacePath } from './workspace-suggestion.js';
import {
  getWorkspaceDirectory,
  getWorkspaceHandle,
  isManagedMode,
} from './workspace.js';

import type {
  ApiErrorBody,
  ApiResult,
  HistorySettings,
  PickFolderResult,
  ValidatePathRequest,
  ValidatePathResponse,
  WorkspaceInfo,
  WorkspacePathRequest,
} from '@huabu/shared';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

/**
 * Run a command and return its stdout (null when it printed nothing or
 * failed), and whether it could be started at all. A helper that is not
 * installed (`zenity`, `kdialog`) never starts.
 */
async function runCommand(
  cmd: string,
  args: string[],
): Promise<{ started: boolean; output: string | null }> {
  try {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    let started = true;
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    const code: number = await new Promise((resolve) => {
      child.on('close', (c) => resolve(c ?? 1));
      child.on('error', () => {
        started = false;
        resolve(1);
      });
    });
    // Remove the dialog's line ending, not whitespace belonging to the folder.
    return {
      started,
      output: code === 0 ? stdout.replace(/\r?\n$/, '') || null : null,
    };
  } catch {
    return { started: false, output: null };
  }
}

/**
 * Whether the server can actually display a native folder picker.
 * On headless Linux (no $DISPLAY) we short-circuit so the client can
 * fall back to a text-input UI immediately instead of waiting 120s.
 */
function canShowNativePicker(): boolean {
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return true;
  }
  return !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY;
}

/**
 * Open a native OS folder-picker dialog. Answers the chosen path, that the
 * person dismissed it, or that no picker could be started on this machine
 * (a Linux desktop with neither `zenity` nor `kdialog`).
 */
async function pickFolderNative(archive = false): Promise<PickFolderResult> {
  const title = archive
    ? 'Select Huabu conversation archive folder'
    : 'Select Huabu Home folder';
  const answer = (run: { started: boolean; output: string | null }) =>
    run.output
      ? ({ ok: true, path: run.output } as const)
      : ({
          ok: false,
          reason: run.started ? 'cancelled' : 'no-picker',
        } as const);
  if (process.platform === 'darwin') {
    const script = `POSIX path of (choose folder with prompt "${title}")`;
    return answer(await runCommand('osascript', ['-e', script]));
  }
  if (process.platform === 'win32') {
    // PowerShell FolderBrowserDialog. FolderBrowserDialog has no TopMost
    // property, so without an owner window it opens *behind* the active
    // window (e.g. the browser) and looks like nothing happened. We give
    // it a hidden, always-on-top owner form so the dialog surfaces to the
    // foreground.
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$owner = New-Object System.Windows.Forms.Form;',
      '$owner.TopMost = $true;',
      '$owner.ShowInTaskbar = $false;',
      '$owner.Opacity = 0;',
      '$owner.Show();',
      '$owner.Activate();',
      '$f = New-Object System.Windows.Forms.FolderBrowserDialog;',
      `$f.Description = "${title}";`,
      '$result = $f.ShowDialog($owner);',
      '$owner.Dispose();',
      'if ($result -eq "OK") { Write-Output $f.SelectedPath }',
    ].join(' ');
    return answer(
      await runCommand('powershell', ['-NoProfile', '-STA', '-Command', ps]),
    );
  }
  // Linux: try zenity then kdialog
  const zenity = await runCommand('zenity', [
    '--file-selection',
    '--directory',
    `--title=${title}`,
  ]);
  // Dismissing zenity is an answer; only a missing zenity falls through.
  if (zenity.started) return answer(zenity);
  const kdialog = await runCommand('kdialog', [
    '--getexistingdirectory',
    process.env.HOME ?? tmpdir(),
    '--title',
    title,
  ]);
  return answer(kdialog);
}

/**
 * Free-mode admin operations touch the host filesystem (folder picker,
 * arbitrary path validation). Restrict them to localhost so a LAN peer
 * cannot redirect storage to an arbitrary location on the host.
 *
 * In managed mode these endpoints remain registered but return 403.
 */
function isLocalhost(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

// ────────────────────────────────────────────────────────────────────
// Unified response shape
//
// Success bodies are returned as plain payloads (`WorkspaceInfo`,
// `ValidatePathResponse`, `PickFolderResult`). Errors use the shared
// `ApiErrorBody` envelope with HTTP 4xx status codes — the same shape
// the rest of the API uses, so the client's `apiFetch` handles them
// uniformly. `PickFolderResult` retains its own `{ ok }` discriminator
// because "cancelled" / "no-picker" are *business* outcomes returned
// with HTTP 200, not error conditions.
// ────────────────────────────────────────────────────────────────────

function sendError(
  reply: FastifyReply,
  status: number,
  message: string,
  code?: string,
  details?: unknown,
): FastifyReply {
  const body: ApiErrorBody = {
    message,
    ...(code ? { code } : {}),
    ...(details !== undefined ? { details } : {}),
  };
  return reply.status(status).send(body);
}

/**
 * How a caller whose access is decided per Workspace sees the one this call
 * runs in; `null` for a caller with unrestricted access.
 */
async function personalCaller(request: FastifyRequest) {
  return isRestrictedRequest(request)
    ? { canCreateSpaces: await canWriteWorkspace(request) }
    : null;
}

/** Build the canonical success payload describing the current workspace. */
async function buildWorkspaceState(
  personal: { canCreateSpaces: boolean } | null = null,
): Promise<WorkspaceInfo> {
  const managed = isManagedMode();
  const workspace = getWorkspaceHandle();
  const configured = workspace !== null;
  return {
    mode: managed ? 'managed' : 'free',
    configured,
    workspaceId: workspace?.workspaceId ?? null,
    // Free-mode active absolute path. Never exposed in managed mode.
    // Null in managed mode, and null wherever a Workspace has no folder at
    // all. The client already renders a Workspace with no path.
    path: workspace && !managed ? getWorkspaceDirectory() : null,
    // Persisted display label. Safe to send in either mode.
    name: workspace?.name ?? null,
    // Only the first-run guide reads it, and only where the caller chooses
    // a Workspace by its folder.
    ...(!configured && !managed && !personal && materializesWorkspaces()
      ? { suggestedPath: await suggestWorkspacePath() }
      : {}),
    capabilities: personal
      ? // Each person switches among, and creates, Workspaces of their own
        // by name, or opens any folder where Workspaces are Disk folders.
        {
          canChangeWorkspace: !managed,
          nativePicker: false,
          namedWorkspaces: true,
          folderWorkspaces: !managed && storageServes('workspace-directory'),
          canCreateSpaces: configured && personal.canCreateSpaces,
        }
      : {
          // Switching Workspaces means picking a folder in this API. A backend
          // that keeps Workspaces as rows has one already open and no folder to
          // offer, so the client stops showing a picker it could not honour.
          canChangeWorkspace: !managed && materializesWorkspaces(),
          nativePicker:
            !managed && materializesWorkspaces() && canShowNativePicker(),
        },
  };
}

async function canMaintainHistory(request: FastifyRequest) {
  if (
    !isOwnerRequest(request) ||
    arrivedWithAgentCredential(request) ||
    requireRequestIdentity(request).principal.kind !== 'user'
  )
    return false;
  if (isManagedMode())
    return (
      supportsManagedMaintenance() &&
      materializesWorkspaces() &&
      !!getWorkspaceHandle() &&
      canWriteWorkspace(request)
    );
  return (
    isLoopbackRequest(request) &&
    !isRestrictedRequest(request) &&
    canShowNativePicker()
  );
}

const workspaceRoutes: FastifyPluginAsync = async (app) => {
  const maintenance = startMaintenance(app);
  app.route<{ Reply: ApiResult<HistorySettings> }>({
    method: ['GET', 'POST'],
    url: '/conversation-maintenance',
    async handler(request, reply) {
      if (!(await canMaintainHistory(request)))
        return sendError(reply, 403, 'Workspace owner required');
      const parsed =
        request.method === 'POST'
          ? historyActionSchema.safeParse(request.body)
          : null;
      if (parsed && !parsed.success)
        return sendError(reply, 400, 'Invalid maintenance action');
      if (
        (parsed?.data.action === 'pick' && isManagedMode()) ||
        (parsed?.data.action === 'directory' && !isManagedMode())
      )
        return sendError(reply, 403, 'Folder selection unavailable');
      try {
        return await maintenance(() => pickFolderNative(true), parsed?.data);
      } catch {
        return sendError(
          reply,
          409,
          'Conversation maintenance unavailable. Check the folder and refresh settings.',
        );
      }
    },
  });
  // These routes pick folders on the Server and move the process-active
  // Workspace, so in Bubble mode only an administrator reaches them; a person
  // switches their own Workspace through `/api/workspaces`.
  app.addHook('preHandler', async (request, reply) => {
    if (
      request.method !== 'GET' &&
      !isOwnerRequest(request) &&
      isRestrictedRequest(request)
    ) {
      return reply.status(403).send({
        message: 'Forbidden: changing the Workspace requires an owner',
      });
    }
  });

  // ────────────────────────────────────────────────────────────────
  // GET /api/workspace — read-only state + capabilities
  // Always available (clients need to know the mode).
  // ────────────────────────────────────────────────────────────────
  app.get<{ Reply: ApiResult<WorkspaceInfo> }>('/', async (request) => {
    const state = await buildWorkspaceState(await personalCaller(request));
    if (isManagedMode() && (await canMaintainHistory(request)))
      state.capabilities.conversationMaintenance = true;
    return state;
  });

  // ────────────────────────────────────────────────────────────
  // The endpoints below mutate the active workspace and only exist
  // in free mode. Managed mode rejects them with 403.
  // ────────────────────────────────────────────────────────────

  app.post<{ Reply: ApiResult<PickFolderResult> }>(
    '/pick-folder',
    async (request, reply) => {
      if (isManagedMode()) {
        return sendError(reply, 403, 'Workspace is locked');
      }
      if (!storageServes('workspace-directory')) {
        return sendError(
          reply,
          409,
          unavailableCapabilityMessage('workspace-directory'),
          'STORAGE_CAPABILITY_UNAVAILABLE',
        );
      }
      if (!isLocalhost(request.ip)) {
        return sendError(
          reply,
          403,
          'Forbidden: workspace settings can only be changed from localhost',
        );
      }
      if (!canShowNativePicker()) {
        // Not a true error — the client falls back to a manual path input.
        return reply.send({ ok: false, reason: 'no-picker' as const });
      }
      return reply.send(await pickFolderNative());
    },
  );

  app.post<{
    Body: ValidatePathRequest;
    Reply: ApiResult<ValidatePathResponse>;
  }>('/validate-path', async (request, reply) => {
    if (isManagedMode()) {
      return sendError(reply, 403, 'Workspace is locked');
    }
    if (!isLocalhost(request.ip)) {
      return sendError(reply, 403, 'Forbidden');
    }
    if (!storageServes('workspace-directory')) {
      return sendError(
        reply,
        409,
        unavailableCapabilityMessage('workspace-directory'),
        'STORAGE_CAPABILITY_UNAVAILABLE',
      );
    }
    const parsed = validatePathSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(
        reply,
        400,
        parsed.error.issues[0]?.message ?? 'Invalid request body',
      );
    }
    const pathExists = existsSync(path.resolve(parsed.data.path));
    return reply.send({ path: parsed.data.path, exists: pathExists });
  });

  app.put<{
    Body: WorkspacePathRequest;
    Reply: ApiResult<WorkspaceInfo>;
  }>('/', async (request, reply) => {
    if (isManagedMode()) {
      return sendError(
        reply,
        403,
        'Workspace is locked by the server (managed mode). Change the Home directory with setup or HUABU_WORKSPACE and restart to switch.',
      );
    }
    if (!isLocalhost(request.ip)) {
      return sendError(
        reply,
        403,
        'Forbidden: workspace settings can only be changed from localhost',
      );
    }
    if (!storageServes('workspace-directory')) {
      return sendError(
        reply,
        409,
        unavailableCapabilityMessage('workspace-directory'),
        'STORAGE_CAPABILITY_UNAVAILABLE',
      );
    }
    const parsed = workspacePathSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(
        reply,
        400,
        parsed.error.issues[0]?.message ?? 'Invalid request body',
      );
    }
    try {
      // This moves the process-active Workspace, and answers for it, whatever
      // Workspace the request itself runs in.
      const state = await runInProcessWorkspace(async () => {
        await activateWorkspacePath(parsed.data.path);
        // Reset singletons that cache filesystem handles for the old workspace.
        resetStorageCache();
        resetPreprocessDispatcher();
        return buildWorkspaceState(await personalCaller(request));
      });
      // In Bubble mode the administrator who picked the folder works there
      // too; everybody else stays where they are.
      const choose = getRequestWorkspaceChooser(request);
      if (choose && state.workspaceId) await choose(state.workspaceId);
      return state;
    } catch (e) {
      if (e instanceof WorkspaceActivationTimeoutError) {
        return sendError(
          reply,
          504,
          e.message,
          'WORKSPACE_ACTIVATION_TIMEOUT',
          {
            seconds: e.timeoutSeconds,
          },
        );
      }
      if (e instanceof WorkspaceActivationInProgressError) {
        return sendError(
          reply,
          409,
          e.message,
          'WORKSPACE_ACTIVATION_IN_PROGRESS',
        );
      }
      return sendError(
        reply,
        400,
        (e as Error).message,
        e instanceof WorkspacePathError ? e.code : undefined,
      );
    }
  });
};

export default workspaceRoutes;
