---
name: release
description: Use ONLY when the user explicitly asks to cut a Huabu desktop release, ship a build, or tag a version (including 发包, 发版, 打包发布). The only release path - bumps, commits, tags and pushes the desktop version, then Azure Pipelines builds, signs, notarizes and uploads to a draft GitHub Release. There is no GitHub Actions release workflow. Does not publish the draft.
---

# Release

Huabu ships exactly one artifact: the Huabu desktop (Electron) app. So there is one version per release, held in **`apps/desktop/package.json`**. A release bumps that version, makes one `Release vX.Y.Z` commit + annotated tag, and pushes the branch + tag.

Pushing a `vX.Y.Z` tag triggers **`azure-pipelines.yml`** in Azure DevOps (Huabu pipeline definition `5568`), which builds and ESRP-signs the Windows/macOS artifacts and uploads them to a **draft** GitHub Release. The tag commit must belong to `main`, `release`, or `release/*`; feature-only tags fail before signing. See [the release architecture](../../../docs/architecture/desktop-auto-update.md#azure-pipelines-packaging) for pipeline configuration. This skill does **not** publish the draft; tracking the build is covered in [After the tag is pushed](#after-the-tag-is-pushed).

**This is the only release path.** There is no GitHub Actions release workflow (`gh workflow run` and the Actions tab cannot release), and no local signing or upload. Never build installers by hand or upload release assets with `gh release upload`.

The build handoff is **`run` = `bump` → `tag-push`**; public publication remains separate.

```bash
.agents/skills/release/scripts/release.sh <command> [options]
```

## Agent policy — read first

This skill pushes a tag that starts signing and creates a draft GitHub Release. **Do not run `tag-push` or `run` unless the user has explicitly asked to cut/tag a release in this turn.** When unsure, print the command and let the user run it. Publishing the completed draft is a separate outward action requiring an explicit request.

- Read-only / safe anytime: `status`, and any subcommand with `--dry-run`.
- `tag-push` and `run` refuse to act without `--yes` (there is no interactive prompt — be explicit).

## Commands

| Command                    | What it does                                                               |
| -------------------------- | -------------------------------------------------------------------------- |
| `status`                   | Current version, latest tag, branch, tree state. Read-only.                |
| `bump <version>`           | Write `<version>` into `apps/desktop/package.json`. Local only, no commit. |
| `tag-push <version> --yes` | Commit `Release vX.Y.Z`, annotated tag `vX.Y.Z`, push branch + tag.        |
| `run <version> --yes`      | The one release command: `bump` → `tag-push`.                              |

Options: `--dry-run` (print without running), `--yes` (confirm the push), `-m/--message <text>` (annotated-tag message; default `Release vX.Y.Z`).

## Typical flow

```bash
# 1. See where things stand.
.agents/skills/release/scripts/release.sh status

# 2. Preview the whole release without touching anything.
.agents/skills/release/scripts/release.sh run 0.3.0 --yes --dry-run

# 3. Cut it.
.agents/skills/release/scripts/release.sh run 0.3.0 --yes
```

## After the tag is pushed

Azure Pipelines writes a GitHub commit status with context `release` on the tagged commit: `pending` (queued, then in progress), then `success`, `failure` or `error`. The description carries the Azure DevOps run number. Read the newest one (the API lists newest first):

```bash
SHA=$(git rev-parse vX.Y.Z^{commit})
gh api "repos/microsoft/Huabu/commits/$SHA/statuses" \
  --jq '[.[] | select(.context == "release")][0] | "\(.state) \(.created_at) \(.description)"'
```

Statuses belong to the commit, not to one run, so an older or overlapping run on the same commit (a nightly or manual build) can also write `release`. Ignore any status created before your tag push, and when several runs appear, follow the run number in the description that started after the push; if you cannot tell which run is the tag build, report that instead of guessing.

Poll every 2-3 minutes (run it as a background wait, not a foreground sleep) until the state is no longer `pending`. Allow at most 2 hours; no status within about 10 minutes of the push, or still `pending` at the limit, is reported to the user instead of waited on forever. If nothing ever appears, check that the tag commit belongs to `main`, `release`, or `release/*`.

On `success`, confirm the draft is complete:

```bash
gh release view vX.Y.Z --json isDraft,assets --jq '{isDraft, assets: [.assets[].name]}'
```

It must still be a draft and carry the full set from [Release artifacts electron-updater requires](../../../docs/architecture/desktop-auto-update.md#release-artifacts-electron-updater-requires): `*.zip`, `*.zip.blockmap` and `latest-mac.yml` for macOS (`*.dmg` is optional), and `*.exe`, `*.exe.blockmap` and `latest.yml` for Windows. Report any missing file. The public update feed does not see the draft until someone publishes it; publishing is a separate manual decision — do not do it unless asked.

On `failure` or `error`, report the status description (it has the run number) to the user and let them read the failing stage in Azure DevOps; do not guess the cause. Fix forward: after the cause is fixed, cut a **new** version — tags are immutable and are never moved or deleted. Never fall back to building, signing or uploading anywhere else.

## Guardrails (built into the script)

- Version must be valid semver (`0.3.0`, `0.3.0-rc.1`).
- `tag-push` refuses if `apps/desktop/package.json` isn't already at the target version — run `bump` first (or use `run`, which does both).
- It **never moves an existing tag** — releases are immutable; pick a new version. It warns if the version doesn't advance past the latest tag.
- The release commit is scoped to `apps/desktop/package.json` only, so unrelated working-tree changes are never swept into it.
- Refuses on detached HEAD.

## Pre-release (draft) builds

For a build without a version commit/tag push, manually run ADO pipeline **5568** from `main`, `release`, or `release/*` with `releaseTag` such as `v0.3.0-rc.1`. It temporarily derives the app version from that parameter and uploads a draft.

## Notes

- The version lives **only** in `apps/desktop/package.json` — the root and other workspace packages are `private` with no meaningful version. If a future release needs to version another package, extend `VERSION_FILE` in `scripts/release.sh`.
- Skills in this repo live under `.agents/skills/` (there is no `.claude/skills` symlink), so always invoke the script by its `.agents/skills/...` path.
