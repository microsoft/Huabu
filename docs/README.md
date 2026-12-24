# Huabu / Huabu — Docs

Authoritative design notes and proposals for the Huabu / Huabu codebase.
For what the product is and how to run it, see the [root README](../README.md).
For agent and contributor rules, see
[`.github/copilot-instructions.md`](../.github/copilot-instructions.md).

The desktop security-review attachment is [desktop-threat-model-attachment.md](./desktop-threat-model-attachment.md).

For **diagnosing slow or misbehaving agents** (built-in Huabu agents or external
ACP agents), see [agent-diagnosis-guide.md](./agent-diagnosis-guide.md).

For **running a Linux server**, see [server-deployment.md](./server-deployment.md): systemd user services, optional Caddy HTTPS, updates, and migration from deprecated tmux management.

---

## How this folder is organized

```
docs/
  architecture/   ← Long-lived "what exists today". The system reference.
  proposals/      ← Formally reviewed design records, active or shipped.
  backlog/        ← Uncommitted ideas that are not implementation instructions.
  archive/        ← Abandoned or superseded designs kept for history.
```

**Rules**

0. Three principles: docs **describe the current system**, are **updated in the same change as the code**, and are **written for agents to read** (concise, greppable, with clickable links).
1. `architecture/*.md` describes the **current** system. No "we plan to" prose. When a proposal ships, fold the implemented behavior into the matching architecture document.
2. Every `proposals/*.md` **must** carry a lifecycle `Status:` line near the top plus a `Last updated:` date. Shipped proposals remain at their stable paths with `Status: Shipped`; they preserve design history but do not override architecture.
3. `backlog/*.md` is non-authoritative and must carry `Status: Backlog` plus a `Last reviewed:` date. Promote a backlog idea into `proposals/` before implementation.
4. `archive/*.md` is only for abandoned or superseded designs. Link prominently to the replacement when one exists.
5. Always use `git mv` when moving or renaming files already tracked by Git.
6. Cross-link between docs with relative paths. Code references use
   `../../<path>` (because docs live two levels deep now).
7. **Consistent layout formats**: directory / disk layouts use a fenced code
   block tree with inline comments; module & code-entry lists use a markdown
   table (`| File/dir | Responsibility |`) with clickable relative links; data
   flows use a small ASCII diagram (≤10 lines). Don't mix trees and tables for
   the same purpose. Every node/architecture doc ends with a "Code entry points"
   table.

---

## Architecture — current system reference

Connected-device browsing and the bundled ACP proxy are documented in [device-files.md](./architecture/device-files.md).

| Doc                                                                             | What it covers                                                                                           |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --- | ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [agent-architecture.md](./architecture/agent-architecture.md)                   | Server-side agent runtime, tools, skills, SSE protocol.                                                  |
| [agent-inbox.md](./architecture/agent-inbox.md)                                 | Persistent server Inbox, Stop/Steer, and Scheduled Message Automation.                                   |
| [agent-context.md](./architecture/agent-context.md)                             | How canvas state gets shaped into `AgentChatContext` and reaches the model.                              |
| [agent-reachback.md](./architecture/agent-reachback.md)                         | Huabu Reachback Tool (HRT) — how external agents read/write the Space out-of-band.                       |
| [agent-profiles.md](./architecture/agent-profiles.md)                           | Generic persisted Profiles, agentlet-local harness discovery, Settings and retired Team data.            |
| [space-kits.md](./architecture/space-kits.md)                                   | Source-distributed installation Skills, portable assets and existing-RFS Space initialization.           |
| [api-design.md](./architecture/api-design.md)                                   | **Authoritative** rules for every HTTP / SSE endpoint, zod-first wire contracts.                         |
| [canvas-command-architecture.md](./architecture/canvas-command-architecture.md) | `CanvasUiIntent` / `CanvasCommand` / `CanvasExecution` three-layer model.                                |
| [canvas-input-interactions.md](./architecture/canvas-input-interactions.md)     | Mouse, touch, and pen preference resolution, gesture ownership, and multi-touch arbitration.             |
| [canvas-zoom-rendering.md](./architecture/canvas-zoom-rendering.md)             | Node LOD, Frame/edge label readability, and interaction chrome across canvas zoom.                       |
| [canvas-storage.md](./architecture/canvas-storage.md)                           | Disk layout plus Blob/structured ports, catalogue, compatibility, and `.memory/`.                        |
| [service-packages.md](./architecture/service-packages.md)                       | Manifest-driven third-party Services, storage bindings, Agent declarations, RFS leases, and SDK.         |
| [canary-deployment.md](./architecture/canary-deployment.md)                     | Personal Alpha Canary status, owner-triggered redeployment, and explicit reliability limits.             |
| [canvas-action-log.md](./architecture/canvas-action-log.md)                     | Persistent `events.jsonl` user-action trail; consumed by the memory curator.                             |
| [canvas-realtime-sync.md](./architecture/canvas-realtime-sync.md)               | Real-time sync: SSE broadcast, structure edits, node content between pages, presence, edit lock.         |
| [credential-storage.md](./architecture/credential-storage.md)                   | Electron OS-protected credentials, utility-process bridge, migration, and standalone fallback.           |
| [desktop-auto-update.md](./architecture/desktop-auto-update.md)                 | Desktop auto-update: electron-updater lifecycle, env-driven update feed, required release artifacts.     |
| [desktop-startup.md](./architecture/desktop-startup.md)                         | Cold start: splash window, main-window reveal, and the first-screen bundle boundary.                     |
| [desktop-tabs.md](./architecture/desktop-tabs.md)                               | Desktop Space Tabs: independent content views, navigation, saving, background status and recovery.       |
| [deployment-security.md](./architecture/deployment-security.md)                 | Bind policy, single-owner authentication, readiness, and transport boundary.                             |
| [agent-memory.md](./architecture/agent-memory.md)                               | Three-layer memory (workspace / canvas / skill); **Shipped**.                                            |
| [question-node.md](./architecture/question-node.md)                             | Question node: a content node that anchors a chat thread, runs the agent with its spatial neighbourhood. |
| [node-preprocessing.md](./architecture/node-preprocessing.md)                   | Unified 6-stage preprocessing pipeline; per-node profiles decide extract / enrich / persist.             |     | [node-auto-height.md](./architecture/node-auto-height.md) | Who owns a node's height, how content height is measured, and how a derived height reaches geometry. |     | [sketch-node.md](./architecture/sketch-node.md) | Sketch nodes: data model, lifecycle, stroke-level editing, and how AI reads them as content. |
| [note-node.md](./architecture/note-node.md)                                     | Note node: Markdown data model, save path, and in-document input (Tab indentation, link activation).     |
| [data-node.md](./architecture/data-node.md)                                     | Data node: canonical JSON body, optional `dataSchema`, protected preview, and HTML form bindings.        |
| [preview-workspace.md](./architecture/preview-workspace.md)                     | Right-side node and Chat tabs, groups, session isolation, focus requests, persistence, and validation.   |
| [space-preview.md](./architecture/space-preview.md)                             | Space Shortcuts, Space ownership hierarchy, shared metadata summaries, and retained scene projection.    |
| [web-architecture.md](./architecture/web-architecture.md)                       | Frontend (`apps/web/src/`) layout, dependency rules, and conventions.                                    |
| [chatview-beta.md](./architecture/chatview-beta.md)                             | Isolated Beta Phase 1–2 ChatView Playground, scroll/layout/streaming experiments and explicit non-adoption boundary. |

---

## Proposals — reviewed design records

> Each file's own `Status` / `Last updated` header is the source of truth.
> The column below summarises it at the time this index was written.

### Active

| Doc                                                                                                                  | Status                                          | Summary                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [active-space-external-note-watcher.md](./proposals/active-space-external-note-watcher.md)                           | Proposed                                        | Scope external-note watchers to Spaces with active SSE subscribers.                                                                                                                      |
| [agent-node-freshness-cas-plan.md](./proposals/agent-node-freshness-cas-plan.md)                                     | In-Progress                                     | Read/write revision freshness across agent and web paths.                                                                                                                                |
| [agent-node-fsm.md](./proposals/agent-node-fsm.md)                                                                   | Implemented (pending merge)                     | #163 server-owned Agent Node FSM, execution binding, and prompt lifecycle.                                                                                                               |
| [agent-space-change-auto-accept.md](./proposals/agent-space-change-auto-accept.md)                                   | Proposed                                        | Global General setting to suppress routine Agent Space Change Review records.                                                                                                            |
| [agent-turn-realtime-sync.md](./proposals/agent-turn-realtime-sync.md)                                               | Proposed                                        | Live attachment and durable event replay for UI, RFS, and Headless turns.                                                                                                                |
| [canvas-checkpoint-plan.md](./proposals/canvas-checkpoint-plan.md)                                                   | Proposed                                        | Canvas checkpoint and restoration design.                                                                                                                                                |
| [canvas-realtime-sync-plan.md](./proposals/canvas-realtime-sync-plan.md)                                             | Proposed; server part superseded                | Structural collaboration write inventory and browser-side requirements; its operation protocol was superseded by reliable save in the executor (see its status note).                    |
| [content-before-ai-design.md](./proposals/content-before-ai-design.md)                                               | Needs review                                    | Block-level and inline authorship provenance.                                                                                                                                            |
| [credential-storage-hardening-followups.md](./proposals/credential-storage-hardening-followups.md)                   | Draft                                           | Follow-up credential storage hardening.                                                                                                                                                  |
| [service-packages.md](./proposals/service-packages.md)                                                               | Accepted                                        | #110 portable Service Packages and zero-migration configuration bindings.                                                                                                                |
| [server-records.md](./proposals/server-records.md)                                                                   | Implemented (pending review)                    | Server-level credentials, settings, Profiles, and device state in the structured backend, so a PostgreSQL deployment needs no persistent local storage.                                  |
| [canvas-annotation-tool.md](./proposals/canvas-annotation-tool.md)                                                   | Shipped                                         | Annotate tool: point at an image region or Note blocks on the Canvas and stage quoted comments. First version merged in #552; §9 lists what remains.                                     |
| [direct-space-operations.md](./proposals/direct-space-operations.md)                                                 | In-Progress                                     | #348 deterministic RFS query and mutation operations for external agents.                                                                                                                |
| [external-agent-capability-cache-and-realization.md](./proposals/external-agent-capability-cache-and-realization.md) | Accepted                                        | #160/#162 GET-only capability discovery and canonical first-interaction realization.                                                                                                     |
| [headless-executor-plan.md](./proposals/headless-executor-plan.md)                                                   | Partly shipped                                  | Server-side headless canvas executor and structure/content sync.                                                                                                                         |
| [ink-lasso-question-flow.md](./proposals/ink-lasso-question-flow.md)                                                 | Partly shipped; §21 implemented, pending review | Ink submission and destination flow; `#` references with compact nonempty resource categories and handwritten labels. Real-device acceptance is pending; Frame and `//` remain deferred. |
| [interactive-agent-views.md](./proposals/interactive-agent-views.md)                                                 | In-Progress                                     | Capability-bound HTML views for persistent external-Agent interaction.                                                                                                                   |
| [long-horizon-tasks.md](./proposals/long-horizon-tasks.md)                                                           | Partly shipped                                  | Canvas-scoped recursive Agent creation, invocation, and handoff pipeline.                                                                                                                |
| [milkdown-custom-toolbar-plan.md](./proposals/milkdown-custom-toolbar-plan.md)                                       | In-Progress                                     | Huabu-owned Milkdown toolbar and semantic editor commands.                                                                                                                               |
| [model-role-routing.md](./proposals/model-role-routing.md)                                                           | Proposed                                        | Model selection by runtime role.                                                                                                                                                         |
| [move-selected-nodes-between-spaces.md](./proposals/move-selected-nodes-between-spaces.md)                           | Proposed                                        | #142 selected-node and Frame-subtree moves between Spaces with bounded compensation.                                                                                                     |
| [multi-backend-storage.md](./proposals/multi-backend-storage.md)                                                     | Partly shipped                                  | Phases 1–6: Blob and structured ports, SQLite, Postgres, Azure, async agents.                                                                                                            |
| [multi-user-service.md](./proposals/multi-user-service.md)                                                           | Implemented                                     | #228 follow-up: request-scoped Workspaces (PR A), then member agents, per-person credentials, grant admin and session renewal (PR B).                                                    |
| [note-auto-height-stable-geometry.md](./proposals/note-auto-height-stable-geometry.md)                               | Proposed                                        | Revision-aware offscreen Note measurement and stable auto-height geometry.                                                                                                               |
| [space-prompt-topology-scoping.md](./proposals/space-prompt-topology-scoping.md)                                     | Shipped                                         | Topology-derived global/direct-Agent targeting for Prompt Frames.                                                                                                                        |

### Shipped

| Doc                                                                                                  | Summary                                                                                                |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [agent-reachback-rfs.md](./proposals/agent-reachback-rfs.md)                                         | Canvas-scoped RFS file plane, ask-agent control plane, and skill bootstrap.                            |
| [agenetes-agentlet-gateway-consolidation.md](./proposals/agenetes-agentlet-gateway-consolidation.md) | Agenetes-owned stateless Agentlet Gateway and ACP placement.                                           |
| [agenetes-thread-rehydration-and-forking.md](./proposals/agenetes-thread-rehydration-and-forking.md) | Durable-thread recovery and driver-owned rehydration.                                                  |
| [agent-request-render-resolution.md](./proposals/agent-request-render-resolution.md)                 | Generic agent submission and input boundary.                                                           |
| [canvas-pointer-router.md](./proposals/canvas-pointer-router.md)                                     | Unified pointer routing and recognizer takeover priority.                                              |
| [layered-architecture.md](./proposals/layered-architecture.md)                                       | Interaction-, protocol-, and task-driven architecture layers.                                          |
| [node-write-unification-plan.md](./proposals/node-write-unification-plan.md)                         | Unified authored-content persistence and revision handling.                                            |
| [space-preview-and-world-redesign.md](./proposals/space-preview-and-world-redesign.md)               | View-only Space previews and preview-based World; World later retired (#536), Space Shortcuts remain.  |
| [pi-harness-driver-refactor-plan.md](./proposals/pi-harness-driver-refactor-plan.md)                 | Agenetes harness driver boundary.                                                                      |
| [question-node-zoom-lod-avatar.md](./proposals/question-node-zoom-lod-avatar.md)                     | Continuous zoom takeover: question node's agent mark stands in at deep zoom.                           |
| [unified-external-agent-settings.md](./proposals/unified-external-agent-settings.md)                 | Unified command-backed and manifest-backed Agent Profiles.                                             |
| [unified-node-order.md](./proposals/unified-node-order.md)                                           | Implemented, not merged: paint order, Column/Row reading order and Grid cells as each node's own keys. |
| [unified-preview-workspace.md](./proposals/unified-preview-workspace.md)                             | Default tabbed and split workspace for node previews and unbound chats.                                |

### Retired records retained at stable paths

| Doc                                                          | Status               | Replacement                                                                                                                             |
| ------------------------------------------------------------ | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| [world-canvas.md](./proposals/world-canvas.md)               | Retired / Superseded | [Space Shortcuts and Hierarchy](./architecture/space-preview.md); World Canvas, Portal/Pin, and source-conversation design are retired. |
| [managed-acp-harness.md](./proposals/managed-acp-harness.md) | Superseded           | [Generic Agent Profiles](./architecture/agent-profiles.md); no Team setup dependency.                                                   |
| [managed-agent-teams.md](./proposals/managed-agent-teams.md) | Superseded           | [Generic Agent Profiles](./architecture/agent-profiles.md); manifests retained as data.                                                 |

When a proposal ships, set `Status: Shipped`, record the merge PR or commit, update the corresponding architecture document, and retain the proposal's stable path.

---

## Backlog

Backlog documents are preserved discussion material, not approved implementation guidance.

| Doc                                                  | Summary                                                             |
| ---------------------------------------------------- | ------------------------------------------------------------------- |
| [huabu-cli-design.md](./backlog/huabu-cli-design.md) | Early CLI/MCP exploration whose CLI-first assumptions predate #348. |

---

## Archive

Archive contains only abandoned or superseded designs.

| Doc                                                                                          | Status     | Summary                                                                                             |
| -------------------------------------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------- |
| [acp-eventstore-refactor-plan.md](./archive/acp-eventstore-refactor-plan.md)                 | Superseded | Earlier EventStore adaptation replaced by Gateway-owned live buffering and Agenetes durability.     |
| [agent-reachback.md](./archive/agent-reachback.md)                                           | Superseded | Removed HRT `.mjs` node-CRUD reachback design.                                                      |
| [agentlet-upgrade-plan.md](./archive/agentlet-upgrade-plan.md)                               | Superseded | Earlier split-hello migration absorbed by the Gateway consolidation.                                |
| [agent-teams-as-extensions.md](./archive/agent-teams-as-extensions.md)                       | Superseded | Agent Team runtime retired in favor of [generic Profiles](./architecture/agent-profiles.md).        |
| [canvas-realtime-sync-roadmap-2026-07.md](./archive/canvas-realtime-sync-roadmap-2026-07.md) | Superseded | Historical PUT-broadcast and multi-user roadmap, replaced by the structural collaboration contract. |

---

## Reading order for new contributors / agents

1. [root README](../README.md) — what Huabu is.
2. [`.github/copilot-instructions.md`](../.github/copilot-instructions.md) — non-negotiable rules (API design, button/color tokens, subtree commits).
3. [architecture/agent-architecture.md](./architecture/agent-architecture.md) — how the agent loop, tools, and skills fit together.
4. [architecture/canvas-storage.md](./architecture/canvas-storage.md) + [architecture/canvas-command-architecture.md](./architecture/canvas-command-architecture.md) — the canvas data model.
5. [architecture/api-design.md](./architecture/api-design.md) — every HTTP / SSE boundary follows this.
6. Specific docs in `architecture/` as you touch the relevant area.

For external-agent work also read [Agent Profiles](./architecture/agent-profiles.md),
[`external/agentlet/spec/`](../external/agentlet/spec) and
[`space-kits/README.md`](../space-kits/README.md) and [Service Packages](./architecture/service-packages.md).
