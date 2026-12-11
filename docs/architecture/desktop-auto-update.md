# Desktop Auto-Update Architecture

How the packaged Huabu desktop app detects, downloads, and installs new releases via [`electron-updater`](https://www.electron.build/auto-update).

## Policy

- **Notify, don't ambush.** The app checks for updates in the background but never downloads or forces a restart on its own. The user explicitly starts the download; once it finishes, they can restart immediately to install, or continue working and let the update install during their next normal app exit. The next launch then runs the new version.
- **Three check triggers:** on startup (delayed ~8s), on a 6-hour timer, and on explicit request from Settings or the application menu. On macOS this is the native system application menu; Windows and Linux use the in-app `AppMenu` dropdown.
- **Immediate manual feedback.** A user-triggered check shows a persistent “Checking…” toast, then replaces it with the up-to-date version, available version, or failure result. Startup and periodic background checks do not show these toasts.
- **Desktop only.** Everything no-ops in the browser SPA and in unpackaged `electron .` dev runs (no `app-update.yml` to resolve).

## Data flow

```
electron-updater (main)          preload bridge            renderer
  checkForUpdates() ─┐
   ├ checking ────────┼─ webContents.send ─→ update:status ─→ useAppUpdate()
   ├ update-available ┤                                          │
   ├ download-progress┤            update:check   ←── check()  ──┤
   ├ update-downloaded┤            update:download ←── download()┤ UpdateButton
   └ error ───────────┘            update:install  ←── install() ┘
                          update:get-state → last snapshot (sync on mount)
```

The explicit `update:install` action lets the user restart and install immediately. After a user-initiated download completes, `autoInstallOnAppQuit` also allows electron-updater to install during the next normal app exit; it never interrupts active work by forcing the app to quit.

The main process owns a single `UpdateStatus` snapshot, pushes every transition over the `update:status` channel, and answers `update:get-state` so a freshly-mounted renderer syncs immediately. The renderer never talks to `electron-updater` directly — only through the sandboxed `electronBridge.updater` surface.

In the tabbed desktop window, status is broadcast to the Shell and all loaded content views. The Shell reuses `UpdateButton` with inline feedback rather than an offscreen content-overlapping tooltip or toast. Explicit restart installation first awaits the same all-page save barrier as application quit; a rejected save prevents installation and resumes input. An installation error cancels a prepared quit. See [Desktop Space Tabs](./desktop-tabs.md).

**The persistent "Update failed" badge means a _download_ failed, not a _check_.** Failing to reach the release feed is not the same as an update failing, so the two are surfaced differently:

- **Download / install failure** (an explicit `update:download` or `update:install` the user started) → snapshot transitions to `error`, and the header shows the persistent red "Update failed" badge (click to retry).
- **Version-check failure** — whether a silent startup / periodic poll or a manual "check for updates" — installs nothing, so it never raises that badge. Background polls are logged to the console and clear their transient `checking` state back to `idle`. A manual check additionally returns the reason to the renderer, which shows a one-off toast ("Unable to check for updates: …") — no persistent badge.

electron-updater raises a single shared `error` event for checks, downloads, and installs alike, so [updater.ts](../../apps/desktop/src/updater.ts) attributes each error to its operation **by Error identity**, never by a blanket "an install is in flight" flag (which would wrongly swallow every coincident check error as an install failure). A check (`checkForUpdates()`) and a download (`downloadUpdate()`) each reject their own promise with the _same_ `Error` instance the shared event carries, so the handler awaiting that promise records the instance in an `operationErrors` `WeakSet` — claiming it. An install (`quitAndInstall()`) exposes no promise, so its failure is the one error that reaches the shared event **unclaimed**.

The shared `error` listener therefore defers one macrotask (so the operation's promise `catch` — a microtask — runs first and claims the error), then:

- **claimed** → the originating check/download already handled it; do nothing.
- **unclaimed, an install committed** (`installOpActive`) → the installer itself failed; raise the persistent "Update failed" badge, even when the error arrives asynchronously and even when a background check failed first (that check error was claimed, so it never reaches here).
- **unclaimed, no install committed** → a stray error that installs nothing; log only, never a badge.

`installOpActive` latches on the first install request and gates only that middle case; it is never cleared by a coincident check/download error, because attribution — not the flag — is what keeps those from being mistaken for the install's own (possibly late) failure.

## The update feed

electron-updater reads the GitHub owner/repo from `app-update.yml`, which electron-builder bakes into the app at build time from the `publish` block in [electron-builder.yml](../../apps/desktop/electron-builder.yml). Builds and releases both live in this repository, so that block names it directly and no build-time configuration is involved.

## Release artifacts electron-updater requires

The `dist:*` scripts pass `--publish never`: electron-builder generates the update metadata but never publishes; `gh release upload` in the workflow does. For auto-update to work, the **release the app polls must carry the full set** (missing `latest*.yml` or the mac `.zip` silently breaks updates):

| Platform | Required release assets                                       |
| -------- | ------------------------------------------------------------- |
| macOS    | `*.zip`, `*.zip.blockmap`, `latest-mac.yml`; optional `*.dmg` |
| Windows  | `*.exe`, `*.exe.blockmap`, `latest.yml`                       |

The `.exe` and optional `.dmg` are human-facing first installs; macOS users can also extract the `.zip` and move `Huabu.app` to Applications. The `.zip` (Squirrel.Mac) and `latest*.yml` feeds are what the running app consumes. When a build is relocated from the build-source repo to the public distribution repo, these metadata files must move with it.

## Distributed application license

The root MIT `LICENSE` is unchanged and continues to govern repository source code. [`apps/desktop/packaging/EULA.txt`](../../apps/desktop/packaging/EULA.txt) is the canonical UTF-8 agreement body, without DOCX review comments. Desktop builds derive `packaging/EULA.rtf` for the NSIS agreement page and `build-resources/license_en.txt` for electron-builder's optional DMG license from that text. The application build includes the standalone EULA renderer before packaging.

Every packaged application contains `EULA.txt` in its resources directory (`Huabu.app/Contents/Resources` on macOS); Windows additionally includes it at the installation root. The `afterPack` hook verifies the text before any signing, and the final updater ZIP inherits it from the signed app. Never insert or edit license files after signing or notarization. ADO remains ZIP-only on macOS; local/manual fallback DMGs include the generated English license. Both release publishers attach a standalone `EULA.txt` and link to it from release notes, with one publication owner to avoid parallel upload races.

The packaged-only, versioned in-app acceptance gate described in [Desktop Cold Start](./desktop-startup.md#packaged-application-license) also covers direct ZIP installs and auto-updates. Installer acceptance does not bypass the application gate. When changing the agreement, update the canonical text, regenerate the RTF and bump `EULA_VERSION` as appropriate.

## TypeScript build toolchain

All workspaces that declare TypeScript, including the Agentlet and Agenetes subtrees and the documentation site, use the same `^6.0.3` dependency range and resolve to TypeScript `6.0.3` through the root `pnpm-lock.yaml`. Release builds use the workspace compiler selected by pnpm; no global compiler override is required.

The Agenetes instance, Agent Profile registry, and documentation site's mixed browser/SSR project explicitly load Node.js types with `types: ["node"]`, because TypeScript 6 no longer automatically includes visible `@types` packages. The documentation site resolves its `@/*` alias through `./src/*` without the deprecated `baseUrl` option.

## macOS signing dependency

Desktop packaging pins `electron-builder` to `26.16.1` in `apps/desktop/package.json` and resolves it through the shared `pnpm-lock.yaml`. This is the first stable v26 release containing the upstream [keychain password fix](https://github.com/electron-userland/electron-builder/pull/10172): `security import -P` needs the certificate password, but `security set-key-partition-list -k` needs the temporary keychain's own unlock password. Version `26.15.3` incorrectly reused the certificate password for the latter command, causing `SecKeychainUnlock` failures before signing or notarization.

Local builds, GitHub Actions, and Azure Pipelines use the same packaging dependency and CI installs with `--frozen-lockfile`. Local/GitHub packaging retains electron-builder certificate signing and notarization. ADO instead builds ad-hoc signed app directories with explicit hardened-runtime entitlements, submits archives to ESRP on Windows, then staples and verifies on macOS; it does not import an Apple certificate or use Apple account credentials on the build agent.

The workspace overrides the `node-gyp > undici` packaging dependency to the published `6.29.0` release, within node-gyp's declared `^6.25.0` range. The previous `6.29.1` lockfile resolution is unavailable from the configured package feed and prevents a frozen dependency restore. This scoped override does not change the application's runtime Undici dependency.

## Azure Pipelines packaging

The root [azure-pipelines.yml](../../azure-pipelines.yml) defines four stages for the Huabu Azure DevOps pipeline (definition `5568`). ADO owns automatic `v*.*.*` tag builds and creates or updates a **draft** GitHub Release with verified Windows and macOS assets. [GitHub Actions Release](../../.github/workflows/release.yml) remains a manually triggered fallback only, avoiding two automatic publishers racing to overwrite assets or update metadata. Drafts do not appear in the application's public update feed; a release owner must inspect and publish the draft.

All stages are gated to `main`, `release`, `release/*`, or tag runs; branch pushes and pull requests do not trigger the pipeline. Before any ESRP access, [esrp-release-source.mjs](../../apps/desktop/scripts/esrp-release-source.mjs) validates the release tag/version and, for tag runs, fetches the remote main/release refs and requires the tagged commit to be an ancestor of at least one allowed branch. A tag on a feature-only commit fails before signing. Restrict permission to change trusted branch YAML, queue builds, and authorize signing connections in ADO; a YAML condition is not a substitute for protected branches or service-connection approvals.

For a manual run, select an allowed branch and supply `releaseTag` (for example, `v0.1.0-rc.1`); a `refs/tags/` source takes precedence over that parameter. The preparation script temporarily rewrites `apps/desktop/package.json` without committing. Build jobs read `.nvmrc`, enable the integrity-pinned Corepack package manager, restore frozen dependencies, and reuse the existing desktop build commands. `buildMacOS` defaults to `true`; setting it to `false` skips both Mac build/sign/finalize and Mac downloads in Release while retaining the Windows signature gate and draft release upload.

| Stage         | Jobs and artifact contract                                                                                                                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BuildMac`    | Independent `Windows` and `BuildMac` jobs. Windows preserves its installer signing/SBOM flow and publishes `huabu-windows`. macOS builds arm64/x64 app directories and publishes `huabu-mac-unsigned` with `Huabu-arm64.zip` and `Huabu-x64.zip`. |
| `SignMac`     | Uses the same `windows-latest` pool as Windows, downloads `huabu-mac-unsigned`, runs two `EsrpCodeSigning@6` tasks in place, and publishes `huabu-mac-notarized` only on success.                                                                 |
| `FinalizeMac` | Downloads notarized ZIPs on `macos-latest`, staples and validates both apps, repacks final ZIPs, generates update metadata/blockmaps, and publishes `huabu-macos`.                                                                                |
| `Release`     | Requires the build and enabled Mac finalization stages to succeed, downloads verified assets, and uses `GitHubRelease@1` to create/edit a draft with replacement of same-named assets.                                                            |

The ADO macOS build invokes `pnpm run build:desktop:mac --dir --arm64 --x64 -c.mac.identity=- -c.mac.notarize=false`, with identity auto-discovery disabled. This intentionally uses **ad-hoc signing**, not unsigned packaging, to embed `com.apple.security.cs.allow-jit` before submission to ESRP. Main-app and inherited helper entitlements share an explicit plist configured in [electron-builder.yml](../../apps/desktop/electron-builder.yml), retaining electron-builder's default `allow-jit`, `allow-unsigned-executable-memory`, and `disable-library-validation` entitlements. The last is also required for hardened-runtime ad-hoc signing without an Apple Team ID. `hardenedRuntime: true` remains enabled. Every transport/release ZIP uses `ditto -c -k --keepParent`, preserving symlinks and keeping `Huabu.app` at the archive root. ADO does not generate a DMG; a future signed/notarized DMG would require its own zipped ESRP round trip.

After Windows release asset validation and before publication, `ManifestGeneratorTask@0` generates the SBOM with `BuildDropPath` set to the same `$(Build.SourcesDirectory)/../huabu-electron-out` directory used by `PublishPipelineArtifact@1`. The generated `_manifest/spdx_2.2` output is therefore included alongside the release files in `huabu-windows`. The product team must inspect the generated SBOM for correctness in the pipeline artifact; local tests verify task ordering and matching directories, not the generated SBOM content.

Windows uses the standard `EsrpCodeSigning@6` task with WIF/MSI authentication. Configure `CodeSignAuthSignCertificateName` (request-signing certificate), `CodeSignAppRegistrationTenantId` (the task's application registration tenant ID), `CodeSignAppRegistrationClientId` (the task's application registration client ID), `CodeSignEsrpClientId` (ESRP-registered application client ID), `CodeSignConnectedServiceName` (onboarded service connection), and `CodeSignKeyVaultName` in Azure DevOps. No values for those settings are stored in the repository. The task handles service-connection authentication and client execution; there is no custom WIF/token handling, task-cache discovery, CLI adapter, or extra user-configured signing variable. Authorize the service connection for this pipeline and ensure the ESRP application can use `CP-230012` for `SigntoolSign` and `SigntoolVerify`. Do not grant signing access to untrusted refs.

Both Mac tasks copy every Windows task input except `FolderPath`, `Pattern`, `inlineOperation`, and the notarization session timeout; no authentication values are duplicated or replaced in YAML. The first submits `CP-401337-Apple` / `MacAppDeveloperSign` with `Hardening: --options=runtime`; the second submits `CP-401337-Apple` / `MacAppNotarize` with `BundleId: com.huabu.app`, matching the checked `CFBundleIdentifier`. Developer ID signing retains the 20-minute session and 25-minute task limits. Notarization allows a 120-minute ESRP session within a 130-minute task; the SignMac job allows 180 minutes so its sequential tasks and artifact transfers can finish. These are maximum waits, not expected processing times; a session that remains in progress at the limit fails and requires ESRP/Apple investigation, not an authentication change. ESRP output replaces each ZIP in the signing folder. `system.debug: true` enables complete task diagnostics with normal secret masking; no ESRP task has continue-on-error or automatic retry. **If ESRP reports “unauthorized to access key code”, stop and report the failed task, key code, operation, and run logs to the ESRP owner; do not modify the working authentication configuration.**

Finalization requires the correct app version, bundle identifier, and executable architecture, `xcrun stapler staple`, `codesign -dv --verbose=4` with `Authority=Developer ID Application: Microsoft Corporation (...)` and the runtime flag, `codesign --verify --deep --strict -vvv`, `spctl -a -vvv -t exec`, and `xcrun stapler validate`. Archive architecture `x64` maps to the Mach-O architecture name `x86_64` reported by `lipo`; `arm64` is unchanged. It also requires the JIT entitlement on the main app and Electron helpers after ESRP re-signing. Every command or assertion is fatal, with an error trap reporting the archive architecture, failing command, line, and exit status. Only then does it regenerate `Huabu-<version>-arm64-mac.zip` and `Huabu-<version>-x64-mac.zip`; [esrp-release.mjs](../../apps/desktop/scripts/esrp-release.mjs) reuses electron-builder's external blockmap generator to produce matching `.zip.blockmap` files and `latest-mac.yml`, with both architecture URLs and SHA-512/size derived from the final stapled archives.

Configure `GitHubReleaseServiceConnection` as an ADO pipeline variable naming an authorized GitHub OAuth/PAT service connection with release write access to `microsoft/Huabu`. It is not an ESRP connection and no token is written into YAML. Release validates required files, then uploads only the Windows EXE/blockmap/feed and finalized Mac ZIPs/blockmaps/feed, not unpacked apps or transport archives. `assetUploadMode: replace` preserves unrelated existing assets. All releases remain drafts, including tags; this change does not publish a release or tag by itself.

The Windows job runs the existing `pnpm run build:desktop:win` command unchanged, then signs only `Huabu-Setup-<version>.exe`. `FolderPath` is `$(Build.SourcesDirectory)/../huabu-electron-out`; `Pattern` is the exact installer basename derived from the validated release version, with minimatch enabled. It is not a recursive EXE/DLL wildcard. The task uses `CP-230012`, SHA-256, an RFC 3161 timestamp, and a verification operation. A subsequent PowerShell step requires a valid timestamped Authenticode signature and changed installer bytes before preparing the release assets. There are no electron-builder signing hooks, background workers, receipts, or file handshakes.

This is intentionally an **installer-only signing milestone**, not full application signing. The embedded application, NSIS elevation helper, generated uninstaller, and third-party binaries are not submitted to ESRP. Their existing electron-builder behavior and any upstream signatures are unchanged; signing the outer installer does not sign its embedded executables. The installed app does check who signed an update: `publish.publisherName` in [electron-builder.yml](../../apps/desktop/electron-builder.yml) is written into `app-update.yml`, and electron-updater refuses an installer whose Authenticode signer is not `Microsoft Corporation`. The name is stated in configuration because the installer is still unsigned when electron-builder writes that file. [esrp-release.mjs](../../apps/desktop/scripts/esrp-release.mjs) fails the release unless the ESRP signer is a publisher the packaged app accepts, since such a release would install and then refuse every later update. Completing application/uninstaller signing is separate work.

Post-build signing changes the installer after electron-builder has generated its update hashes and blockmap. [esrp-release.mjs](../../apps/desktop/scripts/esrp-release.mjs) therefore regenerates the external `.exe.blockmap` using the installed electron-builder implementation and updates the SHA-512 and size in `latest.yml`, preserving release notes, date, and other existing fields. It rejects unexpected versions, filenames, or multi-file layouts instead of modifying unrelated assets. It does not sign files or handle credentials. Only after signature verification and metadata refresh succeed does the pipeline publish the complete output directory.

The Windows pipeline runs `node --test apps/desktop/scripts/esrp-release.test.mjs` after dependency installation. Only the version preparation CLI emits ADO `task.setvariable` commands; the imported preparation function returns release metadata without emitting those commands, so test fixtures cannot overwrite the running job's version or installer name. Tests cover that isolation and CLI output, metadata regeneration after simulated signing/stapling, both Mac architectures, preservation of Windows release fields, rejected assets and untrusted sources, the publisher check against matching and mismatching signers, copied task authentication, stage ordering, and signature-gate failure cases. Local tests do not establish ESRP authorization or execute Apple's tools: an authenticated ADO run is still required to confirm WIF/key-code access, entitlement retention, accepted notarization, stapling, and Gatekeeper acceptance. Never publish finalized ZIPs or installers with pre-sign hashes. Local and manual GitHub builds retain their existing certificate-based signing/notarization and installer targets.

## Code entry points

| File/dir                                                                                                                             | Responsibility                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| [apps/desktop/src/updater.ts](../../apps/desktop/src/updater.ts)                                                                     | Main-process lifecycle, IPC handlers, status broadcast, periodic checks.                                                      |
| [apps/desktop/src/main.ts](../../apps/desktop/src/main.ts)                                                                           | Registers updater IPC before first render; starts checks after window.                                                        |
| [apps/desktop/src/preload.ts](../../apps/desktop/src/preload.ts)                                                                     | `electronBridge.updater` sandboxed bridge.                                                                                    |
| [apps/desktop/electron-builder.yml](../../apps/desktop/electron-builder.yml)                                                         | `publish` feed (env-driven) + mac `zip` target for Squirrel.Mac.                                                              |
| [apps/web/src/hooks/useElectron.ts](../../apps/web/src/hooks/useElectron.ts)                                                         | `UpdateStatus` type + `ElectronUpdaterApi` bridge types.                                                                      |
| [apps/web/src/hooks/useAppUpdate.ts](../../apps/web/src/hooks/useAppUpdate.ts)                                                       | Renderer hook: subscribe to status, expose check/download/install.                                                            |
| [apps/web/src/components/Shell/UpdateButton.tsx](../../apps/web/src/components/Shell/UpdateButton.tsx)                               | Header affordance rendering the update lifecycle.                                                                             |
| [apps/web/src/components/Shell/WindowChrome.tsx](../../apps/web/src/components/Shell/WindowChrome.tsx)                               | Mounts `UpdateButton` next to Handbook / Settings.                                                                            |
| [apps/web/src/components/Panels/Header/AppMenu.tsx](../../apps/web/src/components/Panels/Header/AppMenu.tsx)                         | Windows/Linux in-app “Check for Updates” command.                                                                             |
| [apps/web/src/components/Settings/sections/GeneralSettings.tsx](../../apps/web/src/components/Settings/sections/GeneralSettings.tsx) | Settings check command and current-version status.                                                                            |
| [apps/web/src/components/Shell/NativeMenuBridge.tsx](../../apps/web/src/components/Shell/NativeMenuBridge.tsx)                       | Maps the macOS native check command to `useAppUpdate`.                                                                        |
| [apps/desktop/src/mac-menu.ts](../../apps/desktop/src/mac-menu.ts)                                                                   | Builds the macOS native application-menu command.                                                                             |
| [.github/workflows/release.yml](../../.github/workflows/release.yml)                                                                 | Manual certificate-based release fallback; does not respond to tag pushes.                                                    |
| [azure-pipelines.yml](../../azure-pipelines.yml)                                                                                     | Four-stage ESRP Windows/macOS packaging, finalization and draft GitHub Release upload.                                        |
| [apps/desktop/scripts/esrp-release.mjs](../../apps/desktop/scripts/esrp-release.mjs)                                                 | Refreshes Windows signed installer metadata and generates finalized Mac ZIP hashes/blockmaps/feed.                            |
| [apps/desktop/scripts/esrp-release-source.mjs](../../apps/desktop/scripts/esrp-release-source.mjs)                                   | Gates trusted branches/tag ancestry and sets the validated release version.                                                   |
| [apps/desktop/build-resources/entitlements.mac.plist](../../apps/desktop/build-resources/entitlements.mac.plist)                     | Shared main-app/helper hardened-runtime entitlements matching electron-builder defaults.                                      |
| [.github/workflows/nightly.yml](../../.github/workflows/nightly.yml)                                                                 | Builds nightly mac + win assets with the same feed and completeness contract.                                                 |
| [scripts/build-version.mjs](../../scripts/build-version.mjs)                                                                         | Nightly version shared with the daily image, and the build version Settings shows ([format](web-container.md#build-version)). |
