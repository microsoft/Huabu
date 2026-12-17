// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Huabu Electron main process.
 *
 * Responsibilities:
 *   1. Pick a free TCP port.
 *   2. Launch the Fastify server as a Node.js utility process with
 *      all required environment variables injected.
 *   3. Wait for the server to accept connections, then open the BrowserWindow.
 *   4. Gracefully shut down the server on app quit.
 *
 * The web UI (apps/web) is a static SPA served by the Fastify server
 * itself (via WEB_DIST_PATH). No separate renderer Vite dev server is
 * used in production — the BrowserWindow simply loads
 * `http://127.0.0.1:<port>`.
 *
 * Development shortcut:
 *   WEB_DEV_SERVER_URL env var can be set to `http://localhost:5173` to
 *   load the Vite dev server instead, giving live HMR for web code while
 *   the Electron shell is being iterated on. Run `pnpm dev:web` in a
 *   separate terminal first.
 *
 * Note: the npm/pnpm package name remains `@huabu/desktop` for monorepo
 * tooling continuity, but the product is branded as "Huabu" everywhere a
 * user can see it (window title, installer, Start Menu entry, log dir, etc.).
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import nodeNet from 'node:net';
import { release as getOsRelease } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  net as electronNet,
  Notification,
  safeStorage,
  session,
  shell,
} from 'electron';
import {
  utilityProcess,
  type SaveDialogOptions,
  type UtilityProcess,
} from 'electron';

import {
  DesktopCloseCancelledError,
  DesktopTabs,
  registerDesktopTabsIpc,
} from './desktop-tabs.js';
import { serveDeviceCredential } from './device-credential-port.js';
import { manageDownloads, type DownloadHost } from './downloads.js';
import {
  readEulaAcceptance,
  recordEulaAcceptance,
  type EulaAcceptance,
} from './eula-consent.js';
import { dismissEula, showEula } from './eula-overlay.js';
import { LocalAgentManager, type LocalAgentCredential } from './local-agent.js';
import {
  applyApplicationMenu,
  registerMenuIpc,
  setMenuLocked,
} from './mac-menu.js';
import { registerPagePreviewIpc } from './page-previews.js';
import {
  promptForRemoteBasicAuth,
  registerRemoteBasicAuth,
} from './remote-basic-auth.js';
import {
  DesktopSecureSecretStore,
  isDesktopSecretId,
} from './secure-secrets.js';
import { openServerFile } from './server-files.js';
import {
  isSameOrigin,
  parseServerOption,
  probeRemoteServer,
  type BasicAuthCredentials,
} from './server-target.js';
import { ensureShellPath } from './shell-path.js';
import { WINDOWS_TITLE_BAR_OVERLAY } from './title-bar.js';
import { registerUpdaterIpc, startAutoUpdateChecks } from './updater.js';
import { guardSession, sendLaunchToken } from './web-guards.js';

import type * as DesktopAgentRuntime from '@huabu/client-runtime/desktop' with {
  'resolution-mode': 'import',
};

// ── Constants ────────────────────────────────────────────────────────

const IS_DEV = !app.isPackaged;

/**
 * Whether this is the full HMR dev orchestrator (`pnpm dev:desktop`, via
 * `scripts/dev-desktop.mjs`), as opposed to `pnpm start:desktop` (an
 * unpackaged run of the fully built production bundle) or a packaged
 * install. `dev-desktop.mjs` is the only caller that sets
 * `EXTERNAL_SERVER_URL` — see `resolveExternalServerUrl()` below — so its
 * presence is a reliable signal distinct from `app.isPackaged`, which is
 * false for BOTH `dev:desktop` and `start:desktop`.
 */
const IS_DEV_ORCHESTRATOR = Boolean(process.env.EXTERNAL_SERVER_URL?.trim());

/**
 * Resolve the user-facing Electron app name — the value that anchors
 * `app.getPath('userData' | 'logs' | 'sessionData')` AND the key behind
 * `requestSingleInstanceLock()` (see below).
 *
 * - Packaged install / `start:desktop` → always `Huabu`. A single global
 *   instance is intentional: these share one `<userData>/data` tree, so
 *   two of them at once fight over port 3001 and the same Workspace registry
 *   (the exact failure the single-instance lock guards against).
 *
 * - `dev:desktop` (HMR orchestrator) → `Huabu Dev`, OPTIONALLY suffixed
 *   with a per-instance tag from `HUABU_INSTANCE`. This lets several
 *   working copies (different repo checkouts) run `dev:desktop` in
 *   PARALLEL: each distinct tag yields a distinct app name, hence a
 *   distinct userData tree AND a distinct single-instance lock, so they
 *   no longer collide. `scripts/dev-desktop.mjs` defaults the tag to the
 *   repo folder name; unset (e.g. bare `electron .`) falls back to plain
 *   `Huabu Dev`, preserving the prior behaviour.
 *
 * The tag is sanitised to a filesystem/display-safe subset so it can be
 * embedded in a directory name without surprises.
 */
function resolveAppName(): string {
  if (!IS_DEV_ORCHESTRATOR) return 'Huabu';
  const rawTag = process.env.HUABU_INSTANCE?.trim();
  if (!rawTag) return 'Huabu Dev';
  const safeTag = rawTag.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '');
  return safeTag ? `Huabu Dev (${safeTag})` : 'Huabu Dev';
}

/**
 * Set the user-facing Electron app name, which also anchors
 * `app.getPath('logs' | 'userData' | 'sessionData')`.
 *
 * Only the HMR dev orchestrator (`pnpm dev:desktop`) gets a different name.
 * Its tsx-watch server and Vite HMR are actively-changing code, so we keep
 * its Chromium storage and Electron logs / crash dumps isolated from a real
 * install. (Its LLM/integration secrets are a separate
 * concern that's ALSO isolated, but not by this name split: with
 * `EXTERNAL_SERVER_URL` set we skip the `safeStorage`-backed
 * `DesktopSecureSecretStore` below entirely, and the tsx-watch server
 * persists secrets to `apps/server/data/encrypted-secrets.json` via
 * `HUABU_SECRET_KEY` instead.)
 *
 * `pnpm start:desktop`, by contrast, runs the exact same bundled server /
 * web build a packaged install would run — it's typically used as a final
 * smoke test before shipping, so it intentionally shares `Huabu`'s on-disk
 * state with the installed app: same Workspace registry, and the same
 * `safeStorage`-encrypted `<userData>/data/secure-secrets.json` (so secrets
 * already configured in the installed app are reused) rather than starting
 * from an empty slate.
 *
 * - Packaged install / `start:desktop` → `Huabu`     (e.g. `~/Library/Application Support/Huabu`)
 * - `dev:desktop` (HMR orchestrator)   → `Huabu Dev` (e.g. `.../Huabu Dev`)
 *
 * Naming it explicitly here also stops dev from falling back to the npm
 * package name `@huabu/desktop` (what `app.getName()` would otherwise
 * report when running via `electron .`), which would leak into dialogs
 * and filesystem paths.
 *
 * Note: this partitions the Electron-owned `userData` tree. The server's
 * own data dir follows separately, already scoped the same way —
 * `start:desktop` derives it from `<userData>/data` (inheriting `Huabu`),
 * while `dev:desktop` overrides it to the in-repo `apps/server/data`.
 *
 * Must be invoked before `app.whenReady()` to take effect.
 */
app.setName(resolveAppName());

/**
 * Enforce a single running instance per app-name scope.
 *
 * Without this, launching Huabu again (double-clicking the installed app
 * a second time, or running `start:desktop` while the installed app is
 * open) forks a SECOND Fastify server. The two servers then fight over
 * the preferred port (3001) and, worse, share the same
 * `<userData>/data` tree — same Workspace registry, same canvas DB. When
 * one instance later shuts its server down, any window still pointed at
 * `127.0.0.1:3001` starts getting `503 (server closing)` and then
 * `ERR_CONNECTION_REFUSED`.
 *
 * The lock is keyed on `app.getName()`, so it isolates by scope
 * automatically: a packaged install / `start:desktop` (`Huabu`) and the
 * HMR dev orchestrator (`Huabu Dev`) hold DIFFERENT locks and can still
 * run side by side. A second instance in the SAME scope fails to get the
 * lock and quits immediately, after asking the primary to surface its
 * window (see the `second-instance` handler below).
 *
 * Must run before `app.whenReady()` so the redundant instance exits
 * before doing any startup work (port allocation, server fork, etc.).
 */
const gotSingleInstanceLock = app.requestSingleInstanceLock();
let startupPending = true;
if (!gotSingleInstanceLock) {
  app.quit();
}

/**
 * Resolve the on-disk path to a runtime icon asset.
 *
 * `electron-builder`'s `build-resources/icon.*` files only embed themselves
 * into the packaged executable — they do NOT set the running window/dock
 * icon. We have to point Electron at the file ourselves at runtime.
 *
 * In dev, the files live in the repo at `apps/desktop/build-resources/`.
 * In prod, they are shipped via `extraResources` to `Resources/icons/`.
 *
 * Returns `undefined` if the file is missing — Electron will then fall back
 * to its default icon rather than crashing.
 */
function resolveIconPath(filename: string): string | undefined {
  const candidate = IS_DEV
    ? join(__dirname, '../build-resources', filename)
    : join(process.resourcesPath, 'icons', filename);
  return existsSync(candidate) ? candidate : undefined;
}
const PREFERRED_PORT = 3001;

/**
 * How much of the server's stderr to keep in memory at any given time.
 * On non-zero exit we dump this ring buffer to a `crash-<ts>-exit<code>.log`
 * file under `app.getPath('logs')/crashes/` for post-mortem investigation.
 *
 * 256 KB easily covers a typical Node stack trace + a few hundred lines
 * of pino JSON leading up to the failure, while keeping idle memory cost
 * trivial. The on-disk crash file is also bounded to this size.
 */
const STDERR_RING_BYTES = 256 * 1024;

/**
 * Cap on retained `crash-*.log` files. After each crash dump we prune
 * the oldest beyond this count so a flapping server can't fill the disk.
 */
const MAX_CRASH_FILES = 10;

// Last-resort safety net: log EIO/EPIPE on stdio so the main process
// doesn't die silently when its parent terminal closes. Anything else
// still surfaces via Electron's default crash dialog.
process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
  if (err && (err.code === 'EIO' || err.code === 'EPIPE')) {
    return;
  }
  throw err;
});

// ── Server process ───────────────────────────────────────────────────

let serverProcess: UtilityProcess | null = null;
let serverPort = 0;
let applicationUrl: string | null = null;
let remoteServerOrigin: string | null = null;
let localAgentManager: LocalAgentManager | null = null;

/**
 * Explanation shown before the Keychain is first used to save something, by
 * language. Reading what was already saved gets none: that user has seen it
 * and the system prompt names the Keychain item itself.
 */
const KEYCHAIN_NOTICE = {
  en: {
    message: 'Huabu will save your keys',
    detail:
      'The API keys and sign-in credentials you enter are encrypted and stored on this Mac. The encryption key is kept in your macOS Keychain.',
    button: 'Continue',
  },
  zh: {
    message: 'Huabu 要保存你的密钥',
    detail:
      '你填写的 API Key 和登录凭据会加密后存放在这台电脑上，加密用的钥匙放在 macOS 钥匙串里。',
    button: '继续',
  },
} as const;

/**
 * Whether the OS can protect credentials, asked only where the answer can be
 * "no": Linux, where Secret Service may be missing or fall back to plain text.
 * On macOS `isEncryptionAvailable()` itself reads the Keychain, which shows its
 * password prompt on every launch; macOS and Windows always have a store, and
 * `encryptString` / `decryptString` throw when it is unavailable, so a use
 * still fails closed.
 */
function linuxCredentialProtection(): 'unavailable' | 'basic_text' | null {
  if (process.platform !== 'linux') return null;
  if (!safeStorage.isEncryptionAvailable()) return 'unavailable';
  return safeStorage.getSelectedStorageBackend() === 'basic_text'
    ? 'basic_text'
    : null;
}

/** The explanation is shown once, ever; this file records that it was. */
const keychainNoticeMarker = (): string =>
  join(app.getPath('userData'), 'keychain-notice-shown');

function keychainNoticePending(): boolean {
  return process.platform === 'darwin' && !existsSync(keychainNoticeMarker());
}

function keychainNoticeOptions(): Electron.MessageBoxOptions {
  const text = KEYCHAIN_NOTICE[app.getLocale().startsWith('zh') ? 'zh' : 'en'];
  return {
    type: 'info',
    title: 'Huabu',
    message: text.message,
    detail: text.detail,
    buttons: [text.button],
    noLink: true,
  };
}

function markKeychainNoticeShown(): void {
  try {
    writeFileSync(keychainNoticeMarker(), '');
  } catch (err) {
    // Shown again next time rather than blocking what the user asked for.
    console.warn('[desktop] could not record the Keychain notice', err);
  }
}

/** Whether this run has already read or written through the Keychain. */
let keychainUsedThisRun = false;

let keychainNoticeInFlight: Promise<void> | null = null;

/**
 * Explain the Keychain prompt before it first appears. Asynchronous, so the
 * caller can tell the Server to keep waiting while it is open.
 */
async function showKeychainNotice(): Promise<void> {
  if (!keychainNoticePending()) return;
  keychainNoticeInFlight ??= dialog
    .showMessageBox(keychainNoticeOptions())
    .then(markKeychainNoticeShown)
    .finally(() => {
      keychainNoticeInFlight = null;
    });
  await keychainNoticeInFlight;
}

function showKeychainNoticeSync(): void {
  if (!keychainNoticePending()) return;
  dialog.showMessageBoxSync(keychainNoticeOptions());
  markKeychainNoticeShown();
}

function registerLocalAgent(origin: string): void {
  let secrets: DesktopSecureSecretStore | undefined;
  const getSecrets = (): DesktopSecureSecretStore =>
    (secrets ??= new DesktopSecureSecretStore(
      join(app.getPath('userData'), 'remote-agent'),
      {
        // Explain the Keychain when it is about to be used, not when the vault
        // is opened: an empty vault is opened (and read) without touching it.
        encryptString: (value) => {
          showKeychainNoticeSync();
          return safeStorage.encryptString(value);
        },
        decryptString: (value) => {
          return safeStorage.decryptString(value);
        },
      },
    ));
  const key = createHash('sha256').update(origin).digest('hex');
  const bundleDir = IS_DEV
    ? join(__dirname, '../../server/dist-bundle')
    : join(process.resourcesPath, 'server');
  const runtimePath = IS_DEV
    ? join(__dirname, '../../../packages/client-runtime/dist/desktop.js')
    : join(bundleDir, 'client-runtime/desktop.js');
  const loadRuntime = (): Promise<typeof DesktopAgentRuntime> =>
    import(pathToFileURL(runtimePath).href);
  const requireEncryption = (): void => {
    if (linuxCredentialProtection() !== null) {
      throw new Error(
        'Operating-system credential encryption is required to connect local Agents.',
      );
    }
  };
  const readDevice = async () => {
    const runtime = await loadRuntime();
    const artifacts = runtime.resolveRuntimeArtifacts({
      repoRoot: IS_DEV ? join(__dirname, '../../..') : undefined,
      bundleDir,
    });
    if (!artifacts.daemonEntry) {
      throw new Error(
        'The bundled Agent runtime is missing. Rebuild or reinstall Huabu.',
      );
    }
    return runtime.readDesktopDeviceInfo(artifacts.daemonEntry);
  };
  // The worker's key-bound enrollment record for this Server origin.
  const deviceSlot = `device:${key}`;
  // Who the current unredeemed first code was issued to (no secret).
  const issuerSlot = `device-issuer:${key}`;
  // Non-secret marker of a Disconnect that has not yet removed the record.
  const forgetMarker = `forget:${key}`;
  // Stops the current worker's access to that record.
  let retireDevicePort: (() => void) | null = null;
  const manager = new LocalAgentManager({
    forceTerminate: (child) => {
      const pid = child.pid;
      if (pid === undefined)
        throw new Error(
          'The local Agent worker PID is unavailable for forced termination.',
        );
      process.kill(pid, 'SIGKILL');
    },
    readDevice,
    readCredential: () => {
      if (getSecrets().hasMarker(forgetMarker)) return { kind: 'forget' };
      const stored = getSecrets().get(key);
      if (!stored) return null;
      const value: unknown = JSON.parse(stored);
      if (
        value &&
        typeof value === 'object' &&
        'kind' in value &&
        value.kind === 'device' &&
        'maxAgents' in value &&
        typeof value.maxAgents === 'number' &&
        Number.isSafeInteger(value.maxAgents) &&
        value.maxAgents >= 1
      ) {
        requireEncryption();
        return { kind: 'device', maxAgents: value.maxAgents };
      }
      if (
        !value ||
        typeof value !== 'object' ||
        !('token' in value) ||
        typeof value.token !== 'string' ||
        !value.token ||
        !('maxAgents' in value) ||
        typeof value.maxAgents !== 'number' ||
        !Number.isSafeInteger(value.maxAgents) ||
        value.maxAgents < 1
      ) {
        throw new Error(
          'The saved local Agent authorization is invalid. Reconnect to authorize again.',
        );
      }
      requireEncryption();
      return { token: value.token, maxAgents: value.maxAgents };
    },
    saveCredential: (credential) => {
      // Disconnect's intent needs no encryption: removing what restarts the
      // worker and setting the plaintext marker is one write that works
      // while operating-system encryption is unavailable.
      if (credential?.kind === 'forget') {
        getSecrets().update({ [key]: null }, { [forgetMarker]: true });
        return;
      }
      if (credential) requireEncryption();
      // Only what restarts the worker; the enrollment record is separate.
      getSecrets().set(key, credential ? JSON.stringify(credential) : null);
    },
    forgetDevice: () => {
      retireDevicePort?.();
      retireDevicePort = null;
      // The record, its issuer and the forget marker go in one atomic write.
      getSecrets().update(
        { [deviceSlot]: null, [issuerSlot]: null, [key]: null },
        { [forgetMarker]: false },
      );
    },
    requestCredential: async ({ reenroll }) => {
      requireEncryption();
      const runtime = await loadRuntime();
      const signedInFetch: typeof fetch = (input, init) =>
        session.defaultSession.fetch(
          input instanceof Request ? input.url : input.toString(),
          init,
        );
      // A surviving record (for example after an interrupted renewal or a
      // worker that stopped unexpectedly) resumes without a new code; the
      // worker recovers its saved operation itself.
      const saved = getSecrets().get(deviceSlot);
      if (!reenroll && saved) {
        // Consent is the signed-in member's: resume only their own record,
        // or an unfinished first code issued to them. A record of another
        // member, or one that cannot be checked, is kept untouched and
        // nothing starts.
        const decision = await runtime.desktopRecordDecision(
          origin,
          saved,
          getSecrets().get(issuerSlot),
          signedInFetch,
        );
        if (decision === 'resume')
          return {
            kind: 'device',
            maxAgents: await runtime.fetchDesktopAgentLimit(
              origin,
              signedInFetch,
            ),
          };
        if (decision === 'refuse')
          throw new Error(
            "This device's saved connection belongs to another account or could not be checked. Sign in with the account that connected this device, then connect again. Nothing was changed.",
          );
        if (decision === 'discard') {
          // An unfinished first code that no one can still use here: it is
          // removed only when the person confirms.
          const parent = mainWindow;
          if (!parent) throw new Error('The main window is unavailable.');
          const response = await dialog.showMessageBox(parent, {
            type: 'warning',
            title: 'Connect device',
            message: "Discard this device's unfinished connection?",
            detail:
              'It was started by an older Huabu version or its one-time code expired, so it cannot be finished from this account. Discarding it lets you connect this device again.',
            buttons: ['Cancel', 'Discard and connect'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          if (response.response !== 1)
            throw new Error(
              "This device's unfinished connection was kept. Nothing was changed.",
            );
          getSecrets().update({ [deviceSlot]: null, [issuerSlot]: null });
        }
      }
      // A Server that enrolls devices gets a key-bound credential for this
      // device's own ID; any other keeps the reusable credential.
      const enrollment = await runtime.fetchDesktopEnrollment(
        origin,
        (await readDevice()).agentletId,
        signedInFetch,
      );
      if (enrollment) {
        // Before the worker can save this code: who it was issued to, so an
        // interrupted first enrollment resumes only for them.
        getSecrets().set(issuerSlot, JSON.stringify(enrollment.issuer));
        return {
          kind: 'device',
          maxAgents: enrollment.maxAgents,
          enrollmentCode: enrollment.code,
        };
      }
      const [token, maxAgents] = await runtime.fetchDesktopAgentCredential(
        origin,
        signedInFetch,
      );
      return { token, maxAgents };
    },
    start: async (credential: LocalAgentCredential) => {
      await ensureShellPath();
      const runtime = await loadRuntime();
      const artifacts = runtime.resolveRuntimeArtifacts({
        repoRoot: IS_DEV ? join(__dirname, '../../..') : undefined,
        bundleDir,
      });
      if (
        !artifacts.daemonEntry ||
        !artifacts.serviceSdkEntry ||
        !artifacts.rfsEntry
      ) {
        throw new Error(
          'The bundled Agent runtime is missing. Rebuild or reinstall Huabu.',
        );
      }
      const url = new URL('/api/acp/agent', origin);
      const insecure = url.protocol === 'http:';
      url.protocol = insecure ? 'ws:' : 'wss:';
      const device = credential.kind === 'device';
      const child = utilityProcess.fork(
        artifacts.daemonEntry,
        [
          'daemon',
          '--server',
          url.href,
          '--max-agents',
          String(credential.maxAgents),
          ...(device
            ? [
                '--enrollment-url',
                new URL('/api/agentlet', origin).href,
                '--credential-store',
                'parent-process',
              ]
            : []),
          ...(insecure ? ['--allow-insecure'] : []),
          ...Object.entries(runtime.buildHuabuBootstrapEnv(artifacts)).flatMap(
            ([name, value]) => ['--env-inject', `${name}=${value}`],
          ),
        ],
        {
          env: device
            ? runtime.buildEnrolledDaemonChildEnv(
                process.env,
                credential.enrollmentCode,
              )
            : runtime.buildDaemonChildEnv(process.env, credential.token),
          stdio: 'pipe',
          serviceName: 'Huabu Local Agents',
        },
      );
      if (device) {
        const port = serveDeviceCredential(
          child,
          getSecrets,
          deviceSlot,
          requireEncryption,
        );
        retireDevicePort = port.retire;
        child.once('exit', () => port.retire());
      }
      child.stdout?.resume();
      child.stderr?.resume();
      return child;
    },
    onState: (state) => {
      if (state.error) console.error('[desktop] local Agent:', state.error);
      if (mainWindow && !mainWindow.isDestroyed()) {
        desktopTabs?.broadcast('local-agent:state', state);
      }
    },
  });
  localAgentManager = manager;
  const assertSender = (event: Electron.IpcMainInvokeEvent): void => {
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      !desktopTabs?.owns(event.sender) ||
      event.senderFrame !== event.sender.mainFrame ||
      !isSameOrigin(event.senderFrame.url, origin)
    )
      throw new Error(
        'Local Agent access requires the configured server main window.',
      );
  };
  ipcMain.handle('local-agent:get-state', (event) => {
    assertSender(event);
    return manager.getState();
  });
  let actionPending = false;
  ipcMain.handle('local-agent:set-enabled', async (event, enabled: unknown) => {
    assertSender(event);
    if (typeof enabled !== 'boolean')
      throw new Error('Invalid local Agent action.');
    if (actionPending)
      throw new Error('A local Agent authorization is already in progress.');
    actionPending = true;
    try {
      const current = manager.getState();
      if (enabled || current.enabled) {
        const parent = mainWindow;
        if (!parent) throw new Error('The main window is unavailable.');
        const response = await dialog.showMessageBox(parent, {
          type: 'warning',
          title: enabled ? 'Connect device' : 'Disconnect device',
          message: enabled
            ? `Allow ${origin} to run commands and access files on this device?`
            : 'Disconnect this device?',
          detail: enabled
            ? 'Uses your account permissions. Reconnects when Huabu starts; quitting stops local tasks.'
            : 'Stops running tasks and disables automatic reconnection.',
          buttons: ['Cancel', enabled ? 'Connect' : 'Disconnect'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (response.response !== 1) return manager.getState();
        assertSender(event);
      }
      return await manager.setEnabled(enabled);
    } finally {
      actionPending = false;
    }
  });
  void manager.restore();
}
let secureSecretStore: DesktopSecureSecretStore | null = null;
/**
 * Ring buffer of the server child's most recent stderr output. Reset on
 * each fork. Drained to a crash-dump file only when the child exits with
 * a non-zero code; otherwise it's discarded silently — successful runs
 * leave no extra files behind. The server's own pino logger (writing to
 * `<userData>/data/logs/server.log`) remains the canonical persistent log.
 */
let stderrRing: Buffer = Buffer.alloc(0);

/**
 * Number of times we'll re-fork the server on a fresh port after an
 * early bind failure (EADDRINUSE) or immediate exit. Three attempts
 * covers the realistic case where a stale Huabu / dev orchestrator is
 * holding the previous port and another local service grabs the next
 * one before we can bind. After that we surface the original error so
 * the user can investigate instead of spinning forever.
 */
const MAX_SERVER_START_ATTEMPTS = 3;

/**
 * Resolved when the forked server child exits. We track it on a module
 * scope so {@link waitForPort} can race against it: if the child dies
 * before its port becomes reachable we must abort the readiness wait
 * (otherwise a *foreign* process holding the same port — e.g. a leftover
 * dev server — would make the wait spuriously succeed and we'd load
 * a phantom backend into the BrowserWindow).
 */
let serverExitPromise: Promise<{
  code: number | null;
  signal: string | null;
}> | null = null;

/**
 * Append a chunk to the bounded {@link stderrRing} buffer, trimming the
 * oldest bytes once we exceed {@link STDERR_RING_BYTES}. Cheap enough to
 * run on every stderr chunk; never throws.
 */
function appendStderrRing(chunk: Buffer): void {
  stderrRing =
    stderrRing.length === 0
      ? Buffer.from(chunk)
      : Buffer.concat([stderrRing, chunk]);
  if (stderrRing.length > STDERR_RING_BYTES) {
    stderrRing = stderrRing.subarray(stderrRing.length - STDERR_RING_BYTES);
  }
}

/**
 * Drop the oldest `crash-*.log` files in `dir` once the count exceeds
 * {@link MAX_CRASH_FILES}. Best-effort — any FS error is swallowed so a
 * single broken file can't block subsequent crash captures.
 */
function pruneOldCrashFiles(dir: string): void {
  try {
    const existing = readdirSync(dir)
      .filter((f) => f.startsWith('crash-') && f.endsWith('.log'))
      .map((f) => ({ f, mtime: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime); // newest first
    for (const { f } of existing.slice(MAX_CRASH_FILES)) {
      try {
        unlinkSync(join(dir, f));
      } catch {
        /* best-effort prune */
      }
    }
  } catch {
    /* best-effort prune */
  }
}

/**
 * Write the captured stderr ring buffer to a crash-dump file under
 * `app.getPath('logs')/crashes/` and prune old entries. Called only on
 * non-zero server exit; no-ops if the ring is empty.
 *
 * Folder layout:
 *   macOS  → `~/Library/Logs/Huabu/crashes/crash-<ts>-exit<code>.log`
 *   Win    → `%APPDATA%\Huabu\logs\crashes\crash-<ts>-exit<code>.log`
 *   Linux  → `~/.config/Huabu/logs/crashes/crash-<ts>-exit<code>.log`
 *
 * Errors are swallowed: a missing crash dump is annoying but must never
 * block the rest of shutdown / restart logic.
 */
function dumpServerCrash(exitCode: number): void {
  if (stderrRing.length === 0) return;
  try {
    const crashDir = join(app.getPath('logs'), 'crashes');
    mkdirSync(crashDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(crashDir, `crash-${stamp}-exit${exitCode}.log`);
    writeFileSync(file, stderrRing);
    pruneOldCrashFiles(crashDir);
    console.error(`[desktop] server crash dump written → ${file}`);
  } catch (err) {
    console.error('[desktop] failed to write server crash dump:', err);
  }
}

/**
 * Dev escape hatch: when `EXTERNAL_SERVER_URL` is set we skip forking
 * our bundled server entirely and treat the URL as the canonical
 * backend. This is what `scripts/dev-desktop.mjs` uses to wire up a
 * separately-managed `tsx watch` server, which gives full HMR for
 * `apps/server/src/**` and `packages/shared/src/**` (the watcher
 * restarts the server on change, Electron stays up).
 *
 * Returns the parsed URL when valid, otherwise undefined (we fall back
 * to spawning our own server).
 */
function getExternalServerUrl(): URL | undefined {
  if (!IS_DEV) return undefined;
  const raw = process.env.EXTERNAL_SERVER_URL?.trim();
  if (!raw) return undefined;
  try {
    return new URL(raw);
  } catch {
    console.warn(
      `[desktop] EXTERNAL_SERVER_URL="${raw}" is not a valid URL; falling back to in-process server.`,
    );
    return undefined;
  }
}

/**
 * Resolve the path to the Fastify server entry point.
 * In dev: apps/server/dist-bundle/server.js (built with `pnpm --filter @huabu/server bundle`)
 * In prod: extracted to Resources/server/server.js by electron-builder
 */
function resolveServerEntry(): string {
  if (IS_DEV) {
    return join(__dirname, '../../server/dist-bundle/server.js');
  }
  return join(process.resourcesPath, 'server', 'server.js');
}

/**
 * Build the environment for the server child process.
 * All HUABU_* vars are injected here — the server code reads them
 * via process.env and has fallbacks for the standalone (non-Electron) case.
 */
/**
 * Admits this app's windows to the Server it starts, and nothing else on the
 * machine: loopback is reachable by every local program and every local user.
 * New on each launch and held in memory only. Absent when the Server is not
 * ours to configure (`--server`, or a development Server already running).
 */
let launchToken: string | null = null;

function buildServerEnv(port: number): NodeJS.ProcessEnv {
  const userData = app.getPath('userData');

  const dataDir = join(userData, 'data');
  // In production the SPA lives next to the server bundle in Resources/.
  // In dev, if the user opted into Vite HMR via WEB_DEV_SERVER_URL we
  // let Vite serve the SPA; otherwise fall back to serving the prebuilt
  // `apps/web/dist` from Fastify (run `pnpm --filter @huabu/web build`
  // once before `pnpm dev`).
  const webDistPath = IS_DEV
    ? process.env.WEB_DEV_SERVER_URL
      ? '' // Vite owns the SPA in this case
      : join(__dirname, '../../web/dist')
    : join(process.resourcesPath, 'web');

  // Ensure the data directory exists so the server doesn't have to
  // race-condition on first-use creation. The workspace directory is
  // intentionally NOT pre-created: in free mode the user picks it via
  // the in-app UI (folder picker / path input), and the Server records the
  // selection in its Workspace registry after successful activation.
  mkdirSync(dataDir, { recursive: true });

  if (IS_DEV && webDistPath && !existsSync(webDistPath)) {
    console.warn(
      `[desktop] WEB_DIST_PATH "${webDistPath}" does not exist. ` +
        `Run \`pnpm --filter @huabu/web build\` first, or set ` +
        `WEB_DEV_SERVER_URL=http://localhost:5173 and run \`pnpm dev:web\`.`,
    );
  }

  // Notably absent: HUABU_WORKSPACE. Omitting it puts the server in
  // free mode, so the web UI shows its workspace picker on first launch.
  //
  // External-agent (ACP) integration: the server embeds an `agentlet`
  // daemon supervisor (`DaemonSupervisor`) which fork()s the daemon
  // entry point itself. In packaged builds the entry resolves to
  // `<resources>/server/agentlet/index.js` (copied by tsup + bundled
  // by electron-builder, see ./electron-builder.yml extraResources);
  // in dev it falls back to `external/agentlet/packages/local/dist/index.js`.
  // No env var injection is needed here \u2014 the resolver in
  // `daemon-supervisor.ts` covers both layouts.
  return {
    ...process.env,
    SERVER_PORT: String(port),
    HUABU_BIND_HOST: '127.0.0.1',
    HUABU_DATA_DIR: dataDir,
    // Read-only upgrade source. The Server imports this deprecated file only
    // when its authoritative storage/disk/workspaces.json does not exist.
    HUABU_LEGACY_WORKSPACE_STORE: join(userData, 'workspace.json'),
    HUABU_SECRET_BRIDGE: '1',
    ...(launchToken ? { HUABU_DESKTOP_TOKEN: launchToken } : {}),
    // Content fetches (web pages, imported files, inlined images) stay off
    // this machine and its network. Model endpoints are not content fetches.
    HUABU_PUBLIC_NETWORK_ONLY: '1',
    ...(webDistPath ? { WEB_DIST_PATH: webDistPath } : {}),
    NODE_ENV: IS_DEV ? 'development' : 'production',
  };
}

async function startServer(port: number): Promise<void> {
  const serverEntry = resolveServerEntry();
  const secretSnapshot = secureSecretStore?.snapshot() ?? {};
  if (secureSecretStore?.hasEntries()) keychainUsedThisRun = true;

  if (!existsSync(serverEntry)) {
    await dialog.showErrorBox(
      'Huabu — Server not found',
      `Could not find the server bundle at:\n${serverEntry}\n\nPlease rebuild the project (pnpm --filter @huabu/server build).`,
    );
    app.quit();
    return;
  }

  serverProcess = utilityProcess.fork(serverEntry, [], {
    serviceName: 'huabu-server',
    env: buildServerEnv(port),
    // Pipe stdout/stderr so we can forward to a log file (prod) or to
    // the parent terminal (dev). Even with no consumer attached, Node
    // would otherwise let the pipe buffer fill and back-pressure the
    // server's writes — see the always-on no-op drain below.
    stdio: 'pipe',
  });
  const child = serverProcess;

  child.on('message', (message: unknown) => {
    if (!secureSecretStore || !message || typeof message !== 'object') return;
    const request = message as Record<string, unknown>;
    if (
      request.type !== 'secret:mutate' ||
      typeof request.requestId !== 'string'
    ) {
      return;
    }
    if (
      typeof request.key !== 'string' ||
      !isDesktopSecretId(request.key) ||
      (request.value !== null && typeof request.value !== 'string')
    ) {
      child.postMessage({
        type: 'secret:result',
        requestId: request.requestId,
        ok: false,
        error: 'Invalid secure credential mutation',
      });
      return;
    }
    const { key, requestId, value } = request;
    void (async () => {
      try {
        if (process.platform === 'darwin' && !keychainUsedThisRun) {
          // The first use this run can wait on the Keychain's password prompt,
          // with or without our explanation before it, and the Server gives a
          // write 10 seconds: tell it a person is answering.
          child.postMessage({ type: 'secret:pending', requestId });
          await showKeychainNotice();
        }
        secureSecretStore?.set(key, value as string | null);
        keychainUsedThisRun = true;
        child.postMessage({ type: 'secret:result', requestId, ok: true });
      } catch (err) {
        child.postMessage({
          type: 'secret:result',
          requestId,
          ok: false,
          error:
            err instanceof Error ? err.message : 'Secure secret write failed',
        });
      }
    })();
  });
  child.once('spawn', () => {
    child.postMessage({
      type: 'secret:init',
      secrets: secretSnapshot,
    });
  });

  // Always-on safety net: an `on('data')` listener (even empty) puts
  // the stream in flowing mode so the OS pipe buffer never fills up,
  // regardless of whether log forwarding / file-tee is attached or
  // detaches later due to I/O errors. Without this, a stalled consumer
  // would silently freeze every `console.log` / pino write on the
  // server side once ~16-64KB of unread output accumulates.
  serverProcess.stdout?.on('data', () => {});
  serverProcess.stderr?.on('data', () => {});
  serverProcess.stdout?.on('error', () => {});
  serverProcess.stderr?.on('error', () => {});

  // Reset the per-fork stderr ring so a previous successful run's tail
  // can't bleed into a new crash dump.
  stderrRing = Buffer.alloc(0);

  // Always capture stderr into the ring buffer in both dev and prod —
  // it's tiny and gives us identical crash-dump behaviour everywhere.
  serverProcess.stderr?.on('data', (chunk: Buffer) => appendStderrRing(chunk));

  if (IS_DEV) {
    // Forward server logs to our stdio. Wrap in try/catch + ignore EIO
    // because the parent process's stdout can be closed/unavailable (e.g.
    // when launched without a TTY or when the user closes the terminal),
    // and a raw write would crash the main process.
    const safeWrite = (
      stream: NodeJS.WriteStream,
      prefix: string,
      chunk: Buffer,
    ): void => {
      try {
        stream.write(`${prefix} ${chunk}`);
      } catch {
        // ignore broken pipe / EIO — server keeps running, we just stop logging.
      }
    };
    process.stdout.on('error', () => {});
    process.stderr.on('error', () => {});
    serverProcess.stdout?.on('data', (chunk: Buffer) =>
      safeWrite(process.stdout, '[server]', chunk),
    );
    serverProcess.stderr?.on('data', (chunk: Buffer) =>
      safeWrite(process.stderr, '[server]', chunk),
    );
  }
  // Prod: stdout is consumed by the always-on no-op drain installed
  // above; the server's own pino logger writes structured JSON to
  // `<HUABU_DATA_DIR>/logs/server.log` (see apps/server/src/utils/logger.ts),
  // so there's no need to also tee a duplicate copy to disk. On
  // non-zero exit we dump the captured stderr ring as a crash file.

  serverExitPromise = new Promise((resolve) => {
    serverProcess!.on('exit', (code) => {
      if (code !== 0) {
        console.error(`[desktop] server exited with code ${code}`);
        dumpServerCrash(code ?? -1);
      }
      serverProcess = null;
      // `utilityProcess.fork` only forwards an exit code, never a signal
      // — keep the shape symmetric with the POSIX-style tuple anyway
      // so future swaps to child_process don't require call-site edits.
      resolve({ code: code ?? null, signal: null });
    });
  });
}

// ── Port / readiness ─────────────────────────────────────────────────

/**
 * Poll until the server port accepts a TCP connection or we time out.
 * Uses raw TCP (not HTTP) so it works before Fastify has registered routes.
 *
 * When `exitSignal` is provided we race the poll against the child's
 * exit — if the server we just forked dies first, we reject with the
 * exit code instead of waiting out the full timeout (and instead of
 * accidentally "succeeding" because some OTHER process happens to own
 * the same loopback port).
 */
function waitForPort(
  port: number,
  timeoutMs = 20_000,
  exitSignal?: Promise<{ code: number | null; signal: string | null }>,
): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishOk = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    if (exitSignal) {
      void exitSignal.then(({ code, signal }) => {
        finishErr(
          new Error(
            `Server process exited before becoming ready (code=${
              code ?? 'null'
            }, signal=${signal ?? 'null'})`,
          ),
        );
      });
    }

    function attempt() {
      if (settled) return;
      const socket = nodeNet.connect(port, '127.0.0.1', () => {
        socket.destroy();
        finishOk();
      });
      socket.on('error', () => {
        socket.destroy();
        if (settled) return;
        if (Date.now() - start > timeoutMs) {
          finishErr(
            new Error(`Server did not start within ${timeoutMs / 1000}s`),
          );
          return;
        }
        setTimeout(attempt, 200);
      });
    }
    attempt();
  });
}

/**
 * Privileged channels answer only the application's own top-level pages.
 *
 * The preload bridge is injected into main frames alone and the navigation
 * guard keeps those on the application origin, so a framed web page has no
 * bridge to call. This is the check that still holds if either assumption
 * stops being true.
 */
function assertApplicationSender(
  event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
): void {
  const frame = event.senderFrame;
  if (
    !applicationUrl ||
    !desktopTabs?.owns(event.sender) ||
    !frame ||
    frame !== event.sender.mainFrame ||
    !isSameOrigin(frame.url, new URL(applicationUrl).origin)
  )
    throw new Error('This operation is available only to the Huabu window.');
}

function registerWindowIpc(): void {
  ipcMain.handle('window:is-fullscreen', (event) => {
    assertApplicationSender(event);
    return mainWindow ? mainWindow.isFullScreen() : false;
  });
}

/**
 * Desktop-only support actions exposed through the sandboxed preload bridge.
 * Paths stay in the main process: the renderer may ask Electron to reveal the
 * canonical server log, but never receives an arbitrary local filesystem path.
 */
function registerDiagnosticsIpc(): void {
  ipcMain.handle(
    'diagnostics:open-server-log',
    async (event): Promise<{ ok: true } | { ok: false; error: string }> => {
      assertApplicationSender(event);
      const configuredDataDir = process.env.HUABU_DATA_DIR?.trim();
      if (
        (getExternalServerUrl() || remoteServerOrigin) &&
        !configuredDataDir
      ) {
        return {
          ok: false,
          error:
            'The external Server did not provide its data directory. Set HUABU_DATA_DIR when launching the desktop app.',
        };
      }
      const dataDir = configuredDataDir
        ? configuredDataDir
        : join(app.getPath('userData'), 'data');
      const logsDir = join(dataDir, 'logs');
      const logFile = join(logsDir, 'server.log');
      mkdirSync(logsDir, { recursive: true });

      if (existsSync(logFile)) {
        shell.showItemInFolder(logFile);
        return { ok: true };
      }

      const error = await shell.openPath(logsDir);
      return error ? { ok: false, error } : { ok: true };
    },
  );

  ipcMain.handle(
    'diagnostics:open-developer-tools',
    (event): { ok: true } | { ok: false; error: string } => {
      assertApplicationSender(event);
      const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
      if (!win || win.webContents.isDestroyed()) {
        return { ok: false, error: 'No application window is available.' };
      }
      const target = desktopTabs?.owns(event.sender)
        ? (desktopTabs.activeContents ?? event.sender)
        : win.webContents;
      target.openDevTools({ mode: 'detach' });
      return { ok: true };
    },
  );

  ipcMain.handle('diagnostics:get-system-info', (event) => {
    assertApplicationSender(event);
    return {
      appVersion: app.getVersion(),
      platform: process.platform,
      osRelease: getOsRelease(),
      architecture: process.arch,
      electronVersion: process.versions.electron,
    };
  });
}

/**
 * Native folder-picker IPC.
 *
 * Routes the renderer's `pickFolder()` call to Electron's
 * `dialog.showOpenDialog` instead of having the Fastify server spawn
 * PowerShell + `System.Windows.Forms.FolderBrowserDialog`. Two wins:
 *
 *   - **Modern look on Windows**: Electron's openDirectory dialog is
 *     backed by the IFileOpenDialog COM API (Vista+), i.e. the same
 *     Explorer-style picker with a sidebar, breadcrumb path bar and
 *     "New folder" button that File → Open in any modern app shows.
 *     The PowerShell `FolderBrowserDialog` we used previously is the
 *     legacy SHBrowseForFolder tree control — visually XP-era.
 *   - **No PowerShell spawn per click**: faster, no shell flash, no
 *     stdout parsing.
 *
 * The result shape matches `PickFolderResult` from
 * `@huabu/shared` so the renderer can use the same branching
 * (`ok`, `reason: 'cancelled'`) it already had for the server route.
 * `'no-picker'` is impossible in Electron — we always have a GUI.
 *
 * Anchored to the focused BrowserWindow when one exists so the OS
 * draws it as a true modal child of Huabu rather than a free-floating
 * window the user can lose behind the app.
 */
function registerDialogIpc(): void {
  ipcMain.handle(
    'dialog:pick-folder',
    async (
      event,
      rawTitle: unknown,
    ): Promise<
      { ok: true; path: string } | { ok: false; reason: 'cancelled' }
    > => {
      assertApplicationSender(event);
      const title =
        typeof rawTitle === 'string' && rawTitle.length > 0
          ? rawTitle
          : undefined;
      const parent = BrowserWindow.getFocusedWindow() ?? mainWindow;
      const options: Electron.OpenDialogOptions = {
        properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
        ...(title ? { title } : {}),
      };
      const result = parent
        ? await dialog.showOpenDialog(parent, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || result.filePaths.length === 0) {
        return { ok: false, reason: 'cancelled' };
      }
      return { ok: true, path: result.filePaths[0] };
    },
  );
}

// ── BrowserWindow ────────────────────────────────────────────────────

let mainWindow: BrowserWindow | null = null;
let desktopTabs: DesktopTabs | null = null;
let splashWindow: BrowserWindow | null = null;

/**
 * Hard ceiling on how long the main window may stay hidden waiting for its
 * first paint. `ready-to-show` is the correct signal, but a renderer that
 * crashes or wedges before painting would otherwise leave the user with
 * nothing but a splash. Revealing an unpainted window is worse-looking and
 * strictly better than an app that never appears.
 */
const WINDOW_REVEAL_TIMEOUT_MS = 30_000;

/**
 * Show a small branded window immediately, before the server fork and long
 * before the renderer can paint.
 *
 * This has to be a *separate window*, not markup inside the app, because of
 * how the delay is shaped. Cold start is dominated by one long synchronous
 * task: evaluating the app's entry module graph. Chromium performs no
 * rendering between finishing HTML parse and running the deferred entry
 * script, so nothing served from `index.html` — a JS splash, a static HTML
 * skeleton, either one — reaches the screen before that task completes.
 * (Measured with a deliberately blocking entry: DOMContentLoaded at 3.02 s,
 * first paint at 3.84 s, for both approaches.) And even if a first frame
 * were forced out, the animation would freeze, because it is driven from the
 * same blocked main thread.
 *
 * A second BrowserWindow is its own renderer process, so its main thread is
 * free and the animation actually animates. It also covers the phase before
 * the main window exists at all: port allocation, the server fork, and the
 * readiness wait.
 */
function createSplashWindow(): void {
  const page = join(__dirname, 'splash.html');
  // Generated by `scripts/build-splash.mjs` during the desktop build. Missing
  // it costs the splash, not the app.
  if (!existsSync(page)) {
    console.warn(`[desktop] splash page not found at ${page}; skipping`);
    return;
  }
  splashWindow = new BrowserWindow({
    width: 220,
    height: 220,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    center: true,
    // Matches the page background so the window never flashes white.
    backgroundColor: '#f5f5f5',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
    },
  });
  splashWindow.on('closed', () => {
    splashWindow = null;
  });
  void splashWindow.loadFile(page);
}

function closeSplashWindow(): void {
  if (!splashWindow) return;
  const win = splashWindow;
  splashWindow = null;
  if (!win.isDestroyed()) win.close();
}

/** A shown notification is kept until it closes; Electron may collect it. */
const downloadNotices = new Set<Notification>();

/** Where a download shows the Save dialog, its progress and its end. */
const downloadHost: DownloadHost = {
  downloadsDir: () => app.getPath('downloads'),
  chooseDestination: async (defaultPath) => {
    // Linux asks before replacing a file only when told to.
    const options: SaveDialogOptions = {
      defaultPath,
      properties: ['showOverwriteConfirmation'],
    };
    const { canceled, filePath } = mainWindow
      ? await dialog.showSaveDialog(mainWindow, options)
      : await dialog.showSaveDialog(options);
    return canceled ? undefined : filePath;
  },
  setProgress: (progress) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (progress === null) mainWindow.setProgressBar(-1, { mode: 'none' });
    else if (progress === 'indeterminate')
      mainWindow.setProgressBar(2, { mode: 'indeterminate' });
    else mainWindow.setProgressBar(progress.fraction, { mode: 'normal' });
  },
  notify: ({ title, body, reveal }) => {
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title, body });
    const release = () => downloadNotices.delete(notification);
    downloadNotices.add(notification);
    notification.on('close', release);
    notification.on('failed', release);
    notification.on('click', () => {
      release();
      if (reveal) shell.showItemInFolder(reveal);
    });
    notification.show();
  },
  finished: (filePath) => app.dock?.downloadFinished(filePath),
};

/** Where consent stands; `accepted` on a source run, which has no gate. */
let eulaAcceptance: EulaAcceptance = 'accepted';
/** What startup holds back until the agreement is accepted; run once. */
let afterEulaAccepted: (() => void) | undefined;

function runAfterEulaAccepted(): void {
  const run = afterEulaAccepted;
  afterEulaAccepted = undefined;
  run?.();
}

/**
 * The app's interface language as the agreement dialog reads and changes it:
 * the same application preference Settings writes, so every open page
 * follows.
 */
const eulaLanguage = {
  get: (): string | null =>
    desktopTabs?.getPreference('huabu.language') ?? null,
  set: (language: string): void => {
    desktopTabs?.setApplicationPreference('huabu.language', language);
  },
};

/**
 * Ask for the agreement to be accepted, as a dialog over the main window.
 *
 * The app is already open underneath, and stays out of reach until there is
 * an answer: the dialog's view covers the whole window, and the menu bar,
 * which it cannot cover, is locked. Agreeing records it, and only then does
 * the dialog go and what startup held back run; a record that cannot be
 * written is said in the dialog. Declining quits, which stops the Server like
 * any quit, with the dialog still up. Closing the window answers nothing, so
 * the next window asks again.
 */
function requestEulaAcceptance(window: BrowserWindow): void {
  setMenuLocked(true);
  void showEula(
    window,
    eulaAcceptance === 'missing' ? 'accept' : 'updated',
    eulaLanguage,
    {
      // Everything acceptance sets off happens here, with the record: a
      // window closed while it is being written must not undo any of it.
      agree: async () => {
        await recordEulaAcceptance(app.getPath('userData'));
        eulaAcceptance = 'accepted';
        setMenuLocked(false);
        runAfterEulaAccepted();
      },
      // The dialog stays up while the app quits, so a quit that is cancelled
      // or fails leaves nothing within reach.
      decline: () => app.quit(),
    },
  )
    .then((outcome) => {
      // Keys went to the agreement while it was shown.
      if (outcome === 'agree') desktopTabs?.activeContents?.focus();
    })
    .catch((error: unknown) => {
      // The dialog could not be shown, or its page stopped: nothing else
      // guards the app, so the window goes at once and the app shuts down
      // the way a quit does, without the chance to cancel one.
      console.error('[desktop] EULA acceptance failed:', error);
      quitInFlight = true;
      quitPrepared = true;
      mainWindow?.destroy();
      dialog.showErrorBox(
        'Huabu could not verify license acceptance',
        error instanceof Error ? error.message : String(error),
      );
      shutdownServerAndExit(1);
    });
}

/**
 * What every session holding the application's own pages gets: the
 * permission and download policy, and the launch token on its requests.
 *
 * Response headers are left as the site sent them. A site that refuses to be
 * framed is not framed: the Preview panel shows it in a view of its own
 * (`page-previews.ts`).
 */
function configureWebSession(
  serverOrigin: string,
  webSession = session.defaultSession,
): void {
  // A remote Server's session is left as it was: this policy is part of
  // hardening the local one.
  if (!remoteServerOrigin) guardSession(webSession, serverOrigin);
  // Whichever Server it is, a file saved from it reports its progress.
  manageDownloads(webSession, downloadHost);
  if (launchToken)
    // With a development web server in front, the page reaches the Server
    // through that server's proxy as well as directly.
    sendLaunchToken(webSession, launchToken, [
      ...new Set([serverOrigin, `http://127.0.0.1:${serverPort}`]),
    ]);
}

function createWindow(url: string): void {
  // Per-platform title bar setup. The Huabu renderer always paints
  // its own 36px tall `WindowChrome` strip; what differs across OSes is
  // *who* draws the caption buttons (min/max/close):
  //   - Windows: `titleBarOverlay` keeps the native buttons in the
  //     top-right corner, just transparent over our HTML chrome. We
  //     leave one pixel below the native overlay for the Shell divider.
  //   - macOS: position the native buttons inside the HTML strip and
  //     reserve their left-side gutter in the Shell.
  //   - Linux: no overlay support yet, so we go fully frameless. v1
  //     ships without custom HTML buttons — users use the OS-level
  //     window manager shortcuts. We can wire IPC buttons later.
  const platformChrome:
    | { titleBarStyle: 'hidden'; titleBarOverlay: object }
    | {
        titleBarStyle: 'hidden';
        trafficLightPosition: { x: number; y: number };
      }
    | { frame: false } =
    process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: {
            ...WINDOWS_TITLE_BAR_OVERLAY,
            height: WINDOWS_TITLE_BAR_OVERLAY.height - 1,
          },
        }
      : process.platform === 'darwin'
        ? {
            titleBarStyle: 'hidden' as const,
            trafficLightPosition: { x: 12, y: 10 },
          }
        : { frame: false as const };

  // Prefer the .ico on Windows for crisp multi-resolution rendering in the
  // title-bar / taskbar; .png is fine everywhere else.
  const windowIcon = resolveIconPath(
    process.platform === 'win32' ? 'icon.ico' : 'icon.png',
  );

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    title: 'Huabu',
    backgroundColor: '#ffffff',
    // Stay hidden until the renderer has actually painted. Showing at
    // creation time is what made a cold start look broken: the window
    // appeared instantly and then sat on an empty page background for as
    // long as the entry bundle took to evaluate. The splash window covers
    // that gap instead.
    show: false,
    ...(windowIcon ? { icon: windowIcon } : {}),
    ...platformChrome,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      additionalArguments: [
        ...(remoteServerOrigin ? ['--huabu-remote-server'] : []),
        '--huabu-desktop-role=shell',
      ],
      contextIsolation: true,
      nodeIntegration: false,
      // The preload script only touches `contextBridge`, `process.versions`
      // and `process.platform` — all of which work in the sandbox. Keeping
      // sandbox ON gives us the OS-level renderer sandbox (seccomp / job
      // object / sandbox-init) on top of context isolation, which is the
      // recommended default for any window that loads remote-ish content
      // (even our own SPA over HTTP loopback).
      sandbox: true,
    },
  });

  // Hand the screen over from the splash exactly once, whichever trigger
  // gets there first.
  const win = mainWindow;
  let revealed = false;
  const revealTimer = setTimeout(() => reveal(), WINDOW_REVEAL_TIMEOUT_MS);
  function reveal(): void {
    if (revealed) return;
    revealed = true;
    clearTimeout(revealTimer);
    if (!win.isDestroyed()) {
      if (process.platform === 'darwin') win.setWindowButtonVisibility(true);
      win.show();
    }
    closeSplashWindow();
  }
  win.once('ready-to-show', reveal);
  // A failed load paints Chromium's own error page, which the user needs to
  // see; `ready-to-show` may not fire for it.
  win.webContents.on('did-fail-load', () => reveal());
  win.once('closed', () => clearTimeout(revealTimer));

  desktopTabs = new DesktopTabs(
    win,
    url,
    app.getPath('userData'),
    Boolean(remoteServerOrigin),
    (webSession) => configureWebSession(new URL(url).origin, webSession),
  );
  desktopTabs.guard(win.webContents);
  // Every main window opened before the agreement is accepted carries it,
  // including one reopened from the Dock after the first was closed.
  if (eulaAcceptance !== 'accepted') requestEulaAcceptance(win);
  void win.loadURL(new URL('/_desktop', url).href).catch((error: unknown) => {
    console.error('[desktop] Could not load Tab shell:', error);
    dialog.showErrorBox('Could not load Huabu', String(error));
  });

  // Keyboard shortcuts scoped to *this* window's webContents instead
  // of the previous `globalShortcut.register` approach. Global hotkeys
  // intercept the key everywhere on the OS — even while Huabu is in
  // the background — which is a UX regression (steals F12 / Ctrl+R
  // from any focused app) and a packaging hazard (Wayland refuses to
  // register global accelerators at all). `before-input-event` fires
  // only when our window already has keyboard focus, which is exactly
  // what we want for DevTools / reload accelerators.
  win.webContents.on('before-input-event', (event, input) => {
    desktopTabs?.handleInput(event, input);
  });

  // Auto-open DevTools only for real UI development (Vite HMR via
  // dev:desktop) or when explicitly requested with HUABU_DEVTOOLS=1.
  // Other unpacked runs (e.g. `start:desktop`, or an unpacked production
  // build run straight from source) behave like production. F12 /
  // Ctrl+Shift+I still toggle them at any time (see above).
  if (
    IS_DEV &&
    (process.env.WEB_DEV_SERVER_URL || process.env.HUABU_DEVTOOLS === '1')
  ) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  const sendFullScreen = (fullScreen: boolean): void => {
    desktopTabs?.broadcast('window:fullscreen', fullScreen);
    desktopTabs?.layout();
  };
  mainWindow.on('enter-full-screen', () => sendFullScreen(true));
  mainWindow.on('leave-full-screen', () => sendFullScreen(false));

  let closeApproved = false;
  let closePending = false;
  win.on('close', (event) => {
    if (closeApproved || quitPrepared) return;
    event.preventDefault();
    if (closePending || quitInFlight) return;
    closePending = true;
    void prepareDesktopQuit()
      .then(() => {
        closeApproved = true;
        desktopTabs?.dispose();
        win.close();
      })
      .catch((error: unknown) => {
        if (error instanceof DesktopCloseCancelledError) return;
        dialog.showErrorBox(
          'Could not save Spaces',
          error instanceof Error ? error.message : String(error),
        );
      })
      .finally(() => {
        closePending = false;
      });
  });
  mainWindow.on('closed', () => {
    desktopTabs?.dispose();
    desktopTabs = null;
    mainWindow = null;
    if (!quitInFlight) quitPrepared = false;
  });
}

// ── App lifecycle ────────────────────────────────────────────────────

app.whenReady().then(async () => {
  // A redundant instance (lost the single-instance lock above) is on its
  // way out via `app.quit()`; `whenReady` can still fire before that
  // settles. Bail before doing any startup work so we don't fork a
  // second server or touch the shared `<userData>/data` tree.
  if (!gotSingleInstanceLock) {
    return;
  }

  // Whether the agreement still has to be accepted is known before anything
  // starts; it is asked for once the main window exists, as a dialog over it
  // (see `requestEulaAcceptance`). An unreadable record stops startup.
  try {
    eulaAcceptance = await readEulaAcceptance({
      isPackaged: app.isPackaged,
      userData: app.getPath('userData'),
    });
    if (quitInFlight) {
      app.quit();
      return;
    }
  } catch (error) {
    console.error('[desktop] EULA acceptance failed:', error);
    dialog.showErrorBox(
      'Huabu could not verify license acceptance',
      error instanceof Error ? error.message : String(error),
    );
    app.quit();
    return;
  }

  let requestedRemoteOrigin: string | undefined;
  try {
    requestedRemoteOrigin = parseServerOption(process.argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    dialog.showErrorBox('Invalid Huabu Server address', message);
    app.quit();
    return;
  }

  // First thing on screen. Everything below — the shell-PATH probe, port
  // allocation, the server fork and its readiness wait — happens before a
  // window can even be created, and the renderer then needs to parse its
  // bundle before it can paint. Without this the user stares at nothing for
  // all of it.
  createSplashWindow();

  // Per-platform application menu. macOS gets a native menu bar (the
  // platform-conventional home for workspace-level actions); Windows /
  // Linux keep it cleared and rely on the custom title bar's `AppMenu`
  // dropdown instead. The menu is built with English fallback labels
  // here so the standard Edit / Window accelerators and ⌘, / ⌘N work
  // from the first frame; the renderer re-pushes localized labels via
  // `menu:configure` once i18n is ready. Chromium still wires up the
  // usual editing keyboard accelerators, and our DevTools / reload
  // accelerators are re-bound per window via `before-input-event`
  // inside `createWindow`.
  applyApplicationMenu(
    () => mainWindow,
    () => desktopTabs?.activeContents ?? mainWindow?.webContents ?? null,
    () => {
      const tabs = desktopTabs;
      if (!tabs) return;
      void tabs.close(tabs.snapshot.activeId).catch((error: unknown) => {
        dialog.showErrorBox('Could not close Tab', String(error));
      });
    },
  );

  // Register IPC handlers before any window is created so every preload
  // bridge is ready on the first render.
  registerWindowIpc();
  registerDiagnosticsIpc();
  ipcMain.handle('eula:open', (event) => {
    assertApplicationSender(event);
    const window = mainWindow;
    if (!window) return undefined;
    // Read, not answered, but it covers the app all the same: the menu acts
    // on nothing underneath, and Close closes the agreement.
    setMenuLocked(true, () => dismissEula(window));
    return showEula(window, 'view', eulaLanguage)
      .finally(() => {
        // Still locked if an agreement that has to be answered is up instead.
        if (eulaAcceptance === 'accepted') setMenuLocked(false);
        // Keys went to the agreement while it was shown.
        desktopTabs?.activeContents?.focus();
      })
      .then(() => undefined);
  });
  if (!requestedRemoteOrigin) {
    registerDialogIpc();
    ipcMain.handle('files:open', (event, url: unknown) => {
      assertApplicationSender(event);
      if (!applicationUrl) throw new Error('The application is not ready.');
      openServerFile(url, event.sender, new URL(applicationUrl).origin);
    });
  }
  registerMenuIpc(() => mainWindow, assertApplicationSender);
  registerDesktopTabsIpc(() => desktopTabs);
  registerPagePreviewIpc((event) => {
    assertApplicationSender(event);
    return desktopTabs?.isSpace(event.sender) ? desktopTabs.previews : null;
  });
  // Auto-update IPC must exist before the first render so the preload
  // bridge's `update:get-state` / `update:check` calls always resolve.
  // The actual GitHub-feed checks only run in a packaged app.
  registerUpdaterIpc(() => mainWindow, assertApplicationSender, {
    broadcast: (status) => desktopTabs?.broadcast('update:status', status),
    prepareInstall: prepareDesktopQuit,
    cancelInstall: cancelDesktopQuit,
  });

  // macOS Dock icon. A packaged .app gets it from the bundle's .icns; in dev
  // (`electron .`) the Dock would show the generic Electron logo unless we
  // override it explicitly.
  if (IS_DEV && process.platform === 'darwin' && app.dock) {
    const dockIcon = resolveIconPath('icon-mac.png');
    if (dockIcon) {
      app.dock.setIcon(dockIcon);
    }
  }

  try {
    const external = getExternalServerUrl();
    let remoteCredentials: BasicAuthCredentials | undefined;
    if (requestedRemoteOrigin && external) {
      throw new Error(
        'The --server option cannot be combined with the internal EXTERNAL_SERVER_URL development configuration.',
      );
    }
    if (!external && !requestedRemoteOrigin) {
      const unprotected = linuxCredentialProtection();
      if (unprotected === 'unavailable') {
        throw new Error(
          'Operating-system credential encryption is unavailable.',
        );
      }
      if (unprotected === 'basic_text') {
        throw new Error(
          'A Linux Secret Service or KWallet backend is required to protect credentials.',
        );
      }
      const dataDir = join(app.getPath('userData'), 'data');
      secureSecretStore = new DesktopSecureSecretStore(dataDir, safeStorage);
    }

    // The local Server's Agentlet must inherit the login-shell PATH.
    if (!requestedRemoteOrigin) {
      await ensureShellPath();
    }

    if (requestedRemoteOrigin) {
      remoteServerOrigin = requestedRemoteOrigin;
      console.log(
        `[desktop] Using remote server at ${requestedRemoteOrigin} (skipping in-process fork)`,
      );
      let probe = await probeRemoteServer(
        requestedRemoteOrigin,
        (input, init) => electronNet.fetch(input.toString(), init),
      );
      let isRetry = false;
      while (probe.authenticationRequired) {
        console.log(
          `[desktop] Remote server at ${requestedRemoteOrigin} requires Basic Auth`,
        );
        const credentials = await promptForRemoteBasicAuth(
          requestedRemoteOrigin,
          probe.realm ?? 'Huabu',
          null,
          isRetry,
        );
        if (!credentials) {
          throw new Error(
            `Authentication is required to connect to ${requestedRemoteOrigin}.`,
          );
        }
        remoteCredentials = credentials;
        probe = await probeRemoteServer(
          requestedRemoteOrigin,
          (input, init) => electronNet.fetch(input.toString(), init),
          10_000,
          credentials,
        );
        isRetry = true;
      }
    } else if (external) {
      // External dev server: don't fork our own, just point at the
      // already-running one. We still wait for the port so the window
      // doesn't load before the server can answer `/api/*`.
      serverPort = Number.parseInt(
        external.port || (external.protocol === 'https:' ? '443' : '80'),
        10,
      );
      console.log(
        `[desktop] Using external server at ${external.origin} (skipping in-process fork)`,
      );
      await waitForPort(serverPort);
    } else {
      // Race-resistant port allocation: `get-port` only tells us the
      // port was free *at the moment we asked*. Between then and the
      // server's `app.listen()` another process can grab it (a stale
      // Huabu install, a leftover dev orchestrator, an unrelated
      // service that just bound 3001). When that happens the child
      // crashes with EADDRINUSE — retry with a fresh port instead of
      // surfacing the error to the user.
      launchToken = randomBytes(32).toString('base64url');
      const tried = new Set<number>();
      let lastErr: Error | null = null;
      // `get-port` is an ESM-only package; load it via dynamic import so
      // this CommonJS Electron main bundle can consume it.
      const { default: getPort } = await import('get-port');
      for (let attempt = 1; attempt <= MAX_SERVER_START_ATTEMPTS; attempt++) {
        // Bias the first attempt toward 3001 for stable origins
        // (localStorage, OAuth callback URLs, etc.); subsequent
        // attempts ask for any free port and exclude what we already
        // tried so we never re-pick the loser.
        const candidate = await getPort({
          port: attempt === 1 ? PREFERRED_PORT : undefined,
          exclude: [...tried],
        });
        tried.add(candidate);
        try {
          await startServer(candidate);
          await waitForPort(candidate, 20_000, serverExitPromise ?? undefined);
          serverPort = candidate;
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error(String(err));
          console.warn(
            `[desktop] server start attempt ${attempt}/${MAX_SERVER_START_ATTEMPTS} on port ${candidate} failed: ${lastErr.message}`,
          );
          // Best-effort cleanup: if the child is somehow still alive
          // (waitForPort timeout rather than early exit), kill it so
          // the next attempt doesn't leak a zombie.
          if (serverProcess) {
            try {
              serverProcess.kill();
            } catch {
              /* already dead */
            }
            serverProcess = null;
          }
        }
      }
      if (lastErr) throw lastErr;
    }
    const devServerUrl = process.env.WEB_DEV_SERVER_URL;
    applicationUrl = requestedRemoteOrigin
      ? requestedRemoteOrigin
      : IS_DEV && devServerUrl
        ? devServerUrl
        : `http://127.0.0.1:${serverPort}`;
    const serverOrigin = new URL(applicationUrl).origin;
    configureWebSession(serverOrigin);
    if (requestedRemoteOrigin) {
      registerRemoteBasicAuth(
        requestedRemoteOrigin,
        () => mainWindow,
        () => {
          dialog.showErrorBox(
            'Remote Huabu Server authentication cancelled',
            `Authentication is required to connect to ${requestedRemoteOrigin}.`,
          );
          app.quit();
        },
        remoteCredentials,
      );
    }
    // What waits for the agreement: connecting this computer to someone
    // else's Server, and looking for updates. Neither is needed to show the
    // app, and both act for the person beyond showing it.
    afterEulaAccepted = () => {
      if (requestedRemoteOrigin) registerLocalAgent(requestedRemoteOrigin);
      // Begin background update checks now that a window exists to receive
      // status events. No-op unless the app is packaged.
      startAutoUpdateChecks();
    };
    createWindow(applicationUrl);
    startupPending = false;
    if (eulaAcceptance === 'accepted') runAfterEulaAccepted();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Take the splash down first: it is frameless and would otherwise sit
    // over the error dialog.
    closeSplashWindow();
    await dialog.showErrorBox('Huabu failed to start', message);
    app.quit();
  }
});

// macOS: re-create window when dock icon is clicked and no windows are open.
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && applicationUrl) {
    createWindow(applicationUrl);
  }
});

// A second launch in the same app-name scope hits this handler in the
// PRIMARY instance (the redundant one already quit after failing to get
// the lock). Restore + focus the existing window so the extra launch
// feels like "bring the running app forward" instead of silently doing
// nothing.
app.on('second-instance', () => {
  const win = mainWindow ?? BrowserWindow.getAllWindows()[0];
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  } else if (applicationUrl) {
    // Window was closed (Windows/Linux keep the app alive only while a
    // window exists, but a race is possible) — recreate it.
    createWindow(applicationUrl);
  }
});

// Quit when all windows are closed (except on macOS).
app.on('window-all-closed', () => {
  if (!startupPending && process.platform !== 'darwin') {
    app.quit();
  }
});

// Gracefully shut down the server before the process exits. We
// preventDefault and drive the quit ourselves so we can:
//   1. ask the server to shut down cooperatively so it runs Fastify's
//      `onClose` hooks (reap the agentlet daemon, release the active
//      external-note watch handles, flush logs). On Windows `serverProcess.kill()`
//      is a hard `TerminateProcess` that bypasses the server's signal
//      handlers, so a `system:shutdown` message over the utility parent
//      port is the ONLY way those hooks run before exit — otherwise the
//      Google Drive watch handle is force-abandoned and can stay wedged;
//   2. wait for the server to actually exit (its `'exit'` handler also
//      closes the rotating log stream — racing past it loses the last
//      few KB of buffered logs); and
//   3. enforce a hard cap so a hung server can never block quit. 3s is
//      generous: the cooperative path completes in well under a second on
//      a healthy machine, and a wedged filesystem still exits via the
//      hard `kill()` fallback below.
let quitInFlight = false;
let quitPrepared = false;
let quitPreparation: Promise<void> | null = null;

function prepareDesktopQuit(): Promise<void> {
  if (quitPrepared) return Promise.resolve();
  quitPreparation ??= (async () => {
    await desktopTabs?.prepareCloseAll(true);
    quitPrepared = true;
  })().finally(() => {
    quitPreparation = null;
  });
  return quitPreparation;
}

function cancelDesktopQuit(): void {
  if (!quitPrepared) return;
  quitPrepared = false;
  desktopTabs?.resume();
}

app.on('before-quit', (event) => {
  event.preventDefault();
  if (quitInFlight) return;
  quitInFlight = true;
  void prepareDesktopQuit()
    .then(() => {
      desktopTabs?.dispose();
      shutdownServerAndExit();
    })
    .catch((error: unknown) => {
      quitInFlight = false;
      cancelDesktopQuit();
      if (error instanceof DesktopCloseCancelledError) return;
      console.error('[desktop] Could not save before quitting:', error);
      dialog.showErrorBox(
        'Could not save Spaces',
        error instanceof Error ? error.message : String(error),
      );
    });
});

/**
 * Stop what the app started (the local Agent connection, the Server) the
 * cooperative way, then exit with `exitCode`: 0 for a quit, non-zero when
 * startup could not go on.
 */
function shutdownServerAndExit(exitCode = 0): void {
  if (localAgentManager) {
    const manager = localAgentManager;
    localAgentManager = null;
    void manager.shutdown().then(
      () => app.exit(exitCode),
      (error: unknown) => {
        console.error('[desktop] local Agent shutdown failed:', error);
        app.exit(1);
      },
    );
    return;
  }
  const proc = serverProcess;
  if (!proc) {
    app.exit(exitCode);
    return;
  }
  serverProcess = null;
  let exited = false;
  proc.once('exit', () => {
    exited = true;
    app.exit(exitCode);
  });
  // Prefer a cooperative shutdown so the server's `onClose` hooks run.
  try {
    proc.postMessage({ type: 'system:shutdown' });
  } catch {
    // No parent-port channel (shouldn't happen for a utilityProcess) —
    // fall straight through to the hard kill below.
  }
  // Fallback if the cooperative shutdown doesn't land in time (e.g. the
  // message handler never registered, or the event loop is wedged). On
  // Windows `proc.kill()` is a hard `TerminateProcess`; on POSIX it is a
  // SIGTERM, which the server handles as *another* graceful shutdown, so
  // the only truly forceful stop there is the `app.exit(0)` cap below.
  // 2.5s (under the 3s app.exit cap) gives `app.close()` — which releases
  // the watch handles this fix protects — headroom to finish
  // before Windows force-terminates it mid-cleanup.
  const hardKill = setTimeout(() => {
    if (!exited) {
      try {
        proc.kill();
      } catch {
        /* already dead */
      }
    }
  }, 2500);
  hardKill.unref?.();
  setTimeout(() => {
    if (!exited) {
      console.warn(
        '[desktop] server did not exit within 3s of shutdown request; forcing app.exit',
      );
      app.exit(exitCode);
    }
  }, 3000);
}

// Terminal-launched dev runs (`pnpm start:desktop`) deliver SIGINT on
// Ctrl+C / SIGTERM when the parent orchestrator tears down. Electron
// does not reliably translate these into the graceful quit lifecycle,
// so without an explicit bridge the main process can die abruptly —
// skipping `before-quit` and leaking the forked server (and the
// agentlet daemon it forks in turn). Routing both signals through
// `app.quit()` guarantees the `before-quit` handler above runs and
// reaps the server subtree. `once` so a second Ctrl+C (if the graceful
// path stalls) falls through to Node's default hard-terminate.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    console.log(`[desktop] received ${signal}; quitting`);
    app.quit();
  });
}
