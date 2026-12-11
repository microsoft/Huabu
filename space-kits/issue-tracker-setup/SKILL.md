---
name: issue-tracker-setup
description: 'Install an Issue Tracker with an interactive HTML setup form and JSON Data Node into a blank Huabu Space from this cloned Kit, or validate configuration and create the Coordinator. Use when asked to initialize or finish configuring an Issue Tracker Space. Do not use to investigate or fix repository issues, run the installed Coordinator, or overwrite a non-empty Space.'
---

# Set Up Issue Tracker

This Kit initializes **one existing Space**, not a Workspace or a repository. The user supplies the GitHub repository and Kit path; clone the requested revision into an unused directory, record its commit, and locate this file. No built-in discovery, package service, desktop integration, canvas ledger Note, or Huabu source-checkout working directory is required. All paths below are relative to this file.

## Prepare

Load the **authenticated** Huabu root guide, including live Skills, using `node "$HUABU_RFS_ENTRY" get-skill` (or native HTTP if `HUABU_RFS_ENTRY` is absent). Load the live `agents` and `pages` guides and capability details for the operations this installer uses: `INSPECT_NODES`, `INSPECT_EDGES`, `CREATE_NODES`, `MERGE_NODE_DATA`, `SET_FRAME_LAYOUT`, `CONNECT_NODES`, and RFS `upload`. Follow current guidance; a rejected operation is not permission to guess a replacement.

Read [the installer](./scripts/install.mjs) before executing it. It is a dependency-free Node script, not a document to paste into a Prompt. Use an existing Node 24.16+ runtime; never install a runtime merely for Huabu access. If that runtime is unavailable, stop and explain the requirement. The script resolves its assets relative to itself, independently of cwd, and uses `HUABU_RFS_ENTRY` when present (falling back to native HTTP via `HUABU_RFS_URL`). Both use the conversation's `HUABU_RFS_TOKEN`, or the legacy `AGENTLET_TOKEN` where an older agent environment provides only that.

Confirm installation authorization and the destination Space. The installer automatically resolves the current installer Agent's Node ID from `HUABU_THREAD_ID` when present; pass `--installer-node NODE_ID` only if `HUABU_THREAD_ID` is absent. You do **not** need a Profile ID or repository paths before laying out the Space.

## Step 1. Lay out Space content and Setup Form

Run a read-only preview first without `--apply`:

```bash
node ./scripts/install.mjs
```

The script reads complete bounded inventory, lists selectable external Agent Profiles, and prints an installation plan without writes. On initial layout, blank means only this identified installer Agent and no edges; unrelated content or truncated inventory blocks overlay installation.

After confirming the preview, execute with `--apply` to lay out the Space content:

```bash
node ./scripts/install.mjs --apply
```

This creates native instruction Frames/Notes, the structured **Issue Tracker Configuration** JSON `data` node (using the [JSON template](./assets/configuration.json) and [configuration schema](./assets/configuration-schema.json)), the empty `Issues` area, and the root-level **Issue Tracker Setup** interactive HTML `web` node (uploaded from [setup-form.html](./assets/setup-form.html)) without leaving any machine-state ledger Note on the canvas. Instruction Frames have their final recognized titles from creation: `prompt: issue tracking common`, `prompt: issue tracking coordinator`, `skill: issue fixing`, and `prompt: issue tracking configuration`. Do not rename them during onboarding. Retain the returned `nodes` map in your conversation context; if resumed without `--nodes`, the script resolves the unique canonical Frames on the Space. It copies installed Markdown and JSON bytes verbatim from [assets](./assets/coordinator-prompt.md); do not regenerate or summarize them.

Install the current single-Agent-node layout, naming, and asynchronous-dispatch contracts unchanged: each issue is represented by a single Fixing Agent node inside the `Issues` Frame (no per-issue Frame and no Execution Note node), and **Issue Frame Layout** owns its compact `<status emoji> <issue identity> · <stable issue title>` label. The installed Coordinator passes execution identities in the initial prompt and returns after prompt acceptance/Thread confirmation rather than waiting for a Fixing Agent's final answer; the Fixing Agent reports findings/plans directly in chat and updates its own Agent node label. These rules apply to future issue units, not the setup Coordinator's issue-free label. Do not copy older `Fixing Agent`/`Issue Frame` label suffixes, Execution Note contracts, or synchronous waiting instructions from a previous installation.

When run before configuration is filled in, Step 1 stops cleanly in `state: "needs_configuration"` with `coordinator: null`. The recognized instruction titles, bound Data Node, and interactive HTML Setup Form are already in place; invite the user to complete configuration right inside the **Issue Tracker Setup** card on the Space.

## Step 2. Configure and generate Coordinator in the Setup Form

The `prompt: issue tracking configuration` Frame contains only the structured **Issue Tracker Configuration** `data` node, constrained by `DataNodeSchemaV1`. As a direct Data Node child of a Prompt Frame, its JSON value is included in `<space_prompt>` automatically. Outside every Prompt/Skill Frame sits the **Issue Tracker Setup** interactive `web` node, bound live to that Data Node (`data.replace` / `data.refresh`) and granted `agent.list-profiles`, `space.inspect-nodes`, `agent.create` (pre-wired to connect `prompt: issue tracking coordinator`), and `navigation.open-thread`.

In the **Issue Tracker Setup** form on the Space, the user fills in the configuration and clicks **配置完成** (`Complete Setup`):

- `codebasePath` (**required**): absolute path to the local Git repository on the intended execution device.
- `fixingProfileId` (**required**): selected from the live external Profile dropdown (never `huabu` or an inferred alias). Also used for the Coordinator unless `coordinatorProfileId` is set.
- `coordinatorProfileId` (_optional_): defaults to `fixingProfileId` when empty (`""`).
- `fixingModel` / `fixingThoughtLevel` and `coordinatorModel` / `coordinatorThoughtLevel` (_optional_): independent per-role launch preferences. Empty or omitted values inherit that role's effective Profile defaults, not the other role's choices. The form uses advertised model/thought-level dropdowns; **Load model options** explicitly requests `agent.list-profiles` with `{ discover: true }`, which may launch temporary capability probes. Switching Profiles clears the affected role's choices (including Coordinator choices when it inherits the changed Fixing Profile). A saved preference absent from a nonempty catalogue must be corrected before confirmation.
- `repository` (_optional_): `owner/repo` override; when empty (`""`), the Coordinator derives it from `codebasePath` Git remotes (and asks for confirmation if remotes such as fork `origin` vs `upstream` are ambiguous).
- `worktreeRoot` (_optional_): absolute parent directory for issue worktrees; when empty (`""`), defaults to `<codebasePath>-worktrees`.
- `developmentBaseRef` and `pullRequestBase` (_optional_): default to `"origin/main"` and `"main"`. Override them when the project uses a custom branch workflow (such as `origin/alpha` + `alpha` or `origin/develop` + `develop`); once configured, the Coordinator enforces those exact refs and fails closed rather than silently falling back.
- `confirmedByUser`: automatically set to `true` when clicking **配置完成** (or saved as `false` draft via **仅保存配置** when required fields are still incomplete).

Clicking **配置完成** writes the validated JSON to the **Issue Tracker Configuration** Data Node (with CAS revision protection) and creates a new idle `Issue Tracker Coordinator` (`start: false`, `workingDirPath: codebasePath`, nonempty Coordinator preferences mapped to `model` / `thoughtLevel`, connected directly from `prompt: issue tracking coordinator` and placed below its Prompt Frame without overlap), exposing an **打开对话** button to open the Coordinator thread immediately. Configuration changes affect new Agents only; **仅保存配置** never switches existing conversations. Use **配置完成 · 生成新 Coordinator** to spawn a fresh Coordinator with updated launch overrides.

Do not copy the Kit repository's settings, guess a default branch, insert host paths, or treat a Server-local check as evidence about another machine. Read the target repository's own instructions; do not impose Huabu's architecture directories, package manager, checks, or Canary policy. Validation checks shape, selected Profiles, and confirmation; the Coordinator must still verify Git/path/device facts on the intended device before creating an execution environment.

## Step 3. Optional CLI validation / headless finalization

In normal interactive usage, Step 2's **配置完成** button already creates and wires the Coordinator—no second Agent run is needed. When verifying setup status or finalizing in a headless/CLI-only flow after editing the Data Node directly, preview validation without `--apply` (passing `--nodes "$NODES_JSON"` from Step 1's output when available):

```bash
node ./scripts/install.mjs --nodes "$NODES_JSON"
```

When `configurationState` is `valid` and no Coordinator exists yet, run with `--apply` to create and wire the idle Coordinator via RFS:

```bash
node ./scripts/install.mjs --nodes "$NODES_JSON" --apply
```

Using the validated `coordinatorProfileId` (or `fixingProfileId` when the override is empty, or `--profile PROFILE_ID`), the script creates the fresh idle Coordinator with `noStart` (`X-Huabu-Agent-Start: false`), no prompt, no parent lineage, and no host-thread correlation; labels it `Issue Tracker Coordinator`; connects its specific Prompt Frame; and returns `state: "ready"` with the created Coordinator identity. Frame titles never change. Common and configuration instructions are global, and the fixing contract is a lazy Skill Note. No prompt, warm-up, mode/model/config control, or implementation authorization is sent.

Creation sets `workingDirPath` to the confirmed `codebasePath` and maps nonempty `coordinatorModel` / `coordinatorThoughtLevel` to per-node `model` / `thoughtLevel` launch overrides, without changing the Profile or harness defaults. This does not create an issue worktree or authorize repository changes. Rerunning setup reuses an existing Coordinator without changing its launch overrides; if an older Coordinator needs different preferences or working directory, generate a replacement Coordinator from the Setup Form (or agree on a replacement with the user) rather than silently mutating an active thread.

Space Prompt is captured at first realization, including external mode/model/config controls, not node creation. Do not use the already-realized installer as Coordinator. The Coordinator must download and verify the current **Issue Tracker Configuration** Data Node before new work, not rely on its initial Prompt snapshot. If the user already interacted with a Coordinator before configuration/topology completion, stop: editing the Space does not replace its frozen Prompt; generate a new Coordinator rather than silently continuing.

## Failure and rerun boundaries

Setup state stays in this setup Agent's conversation context and the Space's own instruction Frames—no ledger Note is written to the Space, and user notes or edits after Step 1 do not block reruns. Rerunning after completion reuses the existing Coordinator and performs no writes when unchanged.

RFS is not transactional. Accepted commands and Coordinator creation are separate durable boundaries. If a command fails or a response drops, **never blindly retry**: re-query actual Space state (`INSPECT_NODES`), reconcile against the node IDs in your conversation context, explain what already exists, and obtain an explicit recovery decision before creating or deleting nodes.

Installing this Kit is not approval to fix an issue. The installed Coordinator owns runtime coordination; the [safety contract](./assets/fixing-agent-preamble.md) owns Fixing Agent authorization. For requests such as "fix issue 12" or "approve that implementation", use the existing execution conversation, not this installation Skill.
