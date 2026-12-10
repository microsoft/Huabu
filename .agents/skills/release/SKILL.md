---
name: release
description: Use ONLY when the user explicitly asks to cut a Huabu desktop release or tag a version. Bumps, commits, tags, and pushes the desktop version, triggering an Azure DevOps build and draft GitHub Release. Does not publish the draft.
---

# Release

Huabu ships exactly one artifact: the Huabu desktop (Electron) app. So there is one version per release, held in **`apps/desktop/package.json`**. A release bumps that version, makes one `Release vX.Y.Z` commit + annotated tag, and pushes the branch + tag.

Pushing a `vX.Y.Z` tag triggers **`azure-pipelines.yml`** in Azure DevOps (Huabu pipeline definition `5568`), which builds and ESRP-signs the Windows/macOS artifacts and uploads them to a **draft** GitHub Release. The tag commit must belong to `main`, `release`, or `release/*`; feature-only tags fail before signing. See [the release architecture](../../../docs/architecture/desktop-auto-update.md#azure-pipelines-packaging) for pipeline configuration. This skill does **not** await the build or publish the draft.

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

Then watch Azure DevOps → Huabu pipeline **5568** for the `v0.3.0` build; when it finishes, inspect the verified artifacts in the `v0.3.0` draft GitHub Release. The public update feed does not see the draft until it is published.

## Guardrails (built into the script)

- Version must be valid semver (`0.3.0`, `0.3.0-rc.1`).
- `tag-push` refuses if `apps/desktop/package.json` isn't already at the target version — run `bump` first (or use `run`, which does both).
- It **never moves an existing tag** — releases are immutable; pick a new version. It warns if the version doesn't advance past the latest tag.
- The release commit is scoped to `apps/desktop/package.json` only, so unrelated working-tree changes are never swept into it.
- Refuses on detached HEAD.

## Pre-release (draft) builds

For a build without a version commit/tag push, manually run ADO pipeline **5568** from `main`, `release`, or `release/*` with `releaseTag` such as `v0.3.0-rc.1`. It temporarily derives the app version from that parameter and uploads a draft. The manual GitHub Actions **"Release"** workflow remains a certificate-based fallback, not the ESRP path; do not run both publishers for the same tag concurrently.

## Notes

- The version lives **only** in `apps/desktop/package.json` — the root and other workspace packages are `private` with no meaningful version. If a future release needs to version another package, extend `VERSION_FILE` in `scripts/release.sh`.
- Skills in this repo live under `.agents/skills/` (there is no `.claude/skills` symlink), so always invoke the script by its `.agents/skills/...` path.
