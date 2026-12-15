---
name: release
description: Use ONLY when the user explicitly asks to cut a Huabu desktop release, ship a build, or tag a version (including 发包, 发版, 打包发布). The only release path - bumps, commits, tags and pushes the desktop version, then Azure Pipelines builds, signs, notarizes and uploads to a draft GitHub Release. There is no GitHub Actions release workflow. Does not publish the draft.
---

# Release

Huabu ships exactly one artifact: the Huabu desktop (Electron) app. So there is one version per release, held in **`apps/desktop/package.json`**. A release bumps that version, makes one `Release vX.Y.Z` commit + annotated tag, and pushes the branch + tag.

Pushing a `vX.Y.Z` tag triggers **`azure-pipelines.yml`** in Azure DevOps (Huabu pipeline definition `5568`), which builds and ESRP-signs the Windows/macOS artifacts and uploads them to a **draft** GitHub Release. The tag commit must belong to `main`, `release`, or `release/*`; feature-only tags fail before signing. See [the release architecture](../../../docs/architecture/desktop-auto-update.md#azure-pipelines-packaging) for pipeline configuration. This skill does **not** publish the draft; confirming the build is covered in [After the tag is pushed](#after-the-tag-is-pushed).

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

No CLI available to agents reads the pipeline, so confirm in the browser. The repository does not record the Azure DevOps organization/project URL, so ask the user for the pipeline page link for Huabu definition **5568** (do not guess one) and find the run for `vX.Y.Z` there (it starts within a minute or two of the push). If you cannot open it or are not signed in, have the user tell you whether the run started and when it finishes; never infer the status. When it is green, the `vX.Y.Z` GitHub Release holds the verified assets as a **draft**; the public update feed does not see it until someone publishes it. Publishing is a separate manual decision — do not do it unless asked.

If the run never starts, check that the tag commit belongs to `main`, `release`, or `release/*`. If it fails (signing, notarization, verification, upload), read the failing stage in the Azure DevOps run and report it to the user. Fix forward: change the cause, then cut a **new** version — tags are immutable and are never moved or deleted. Never fall back to building, signing or uploading anywhere else.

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
