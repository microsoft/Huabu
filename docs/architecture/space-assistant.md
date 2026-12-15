# Space Assistant

The Space Assistant takes one message a person sends to a whole Space, decides which Agent should handle it, and carries that decision out **on the Server**: it creates an Agent Node and starts its conversation, or hands the message to an existing Agent Node. The page only shows progress, so a dispatch finishes even when the page closes right after sending.

The feature is off until a person turns it on (Settings → Agent behavior → Space Assistant). With it off, no route accepts a dispatch, the destination menus show no entry, and everything behaves as before.

## Flow

```text
page            POST /dispatches ──> dispatch store (durable, keyed by requestId)
  │  card shows                          │
  │                                      ▼
  │                          dispatch service ── router pool ──> router (one per Space, Claude ACP)
  │                                      │   decision recorded: new_worker | to_worker
  │  SSE view events                     ▼
  └────────────<─────────────── delivery: create node + connect + start turn
                                          or steer / queue / start turn on a worker
```

1. The page shows a placeholder card at once and posts the message (`turn` is what it would have sent as `POST /api/agent`, minus the conversation) with a `requestId`, the placement the card took, the nodes the message is about, and the Agent a new worker should use.
2. The Server stores the dispatch (`queued`) and answers `202`. Posting the same `requestId` again returns the stored dispatch and starts nothing; the page keeps one id per submission, so a lost answer and a second click are one dispatch.
3. The service builds the Space's worker table from the Space itself (Agent Nodes, their titles and statuses; never cached) and asks the Space's router. The words it decides on are what the person typed, else the text of the notes they selected (a selected note that says "add a column to the chart" is the request), else a statement that the message has no words (a drawn request). The router answers `new_worker` or `to_worker` (`routerDecisionSchema`); it never answers the message itself.
4. The decision is recorded (`decided`) together with the ids a new worker will have. Only then is it delivered. A delivery that fails or is cut off by a restart runs again and finds what already happened.
5. The dispatch settles `done` (with the outcome) or `failed`. `GET /dispatches/:requestId/events` streams each view change (`queued → starting | compacting → thinking → delivering | waiting → done`; `waiting` is a decided message queued behind a running step) and ends when the dispatch settles; `GET /dispatches/:requestId` gives the current view.

A router that cannot answer never blocks the message. A queued dispatch re-checks that its sender can still write to the Space before the router is asked and before each delivery, and does nothing for them if not; it holds its Workspace still (an operation lease) only in the steps that read or write it (reading the worker table, recording the decision, delivering), not while the router thinks, so a Workspace switch is refused for the length of a step and not of a router start or compaction; a decision whose Workspace was switched away meanwhile is dropped and made again when it returns. When the router is not configured, is unavailable, fails, answers invalidly, uses a tool, or a turn takes longer than 15 s, the dispatch is decided as "a new worker on the Agent the person selected" and its view says why (`degraded`). A `to_worker` decision naming a thread that is not an Agent Node of this Space is treated the same way. Time spent waiting for a router to start or to finish compacting is not a slow turn: a message waits for it, up to 120 s, and the page shows `starting` or `compacting` meanwhile. Decisions of one Space are made one at a time, in the order sent, and a worker an earlier message just decided to create is already in the worker table the next one sees.

## Delivery

Delivery lives in [dispatch-delivery.ts](../../apps/server/src/modules/agent/space-assistant/dispatch-delivery.ts). It reuses the Server's existing paths: `agentNodeService.create` (the Task run launcher's way of making a node), `agentThreadService.invoke` (the `/api/agent` turn pipeline) and `steerThread` (shared with `POST /api/acp/threads/:threadId/steer`).

| Decision             | What is done                                                                                                                                                                                               |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new_worker`         | Create the node under the reserved ids (a node that already exists is left alone), connect the source nodes that exist and are not yet connected, start a turn unless one already carries the `requestId`. |
| `to_worker`, idle    | Start a turn on the thread (`new_turn`); a reclaimed external worker is woken by that turn (`woken`).                                                                                                      |
| `to_worker`, running | A text-only message is steered into the turn (`steered`). A message with ink or a selection, or an agent that cannot take input mid-turn, waits for the turn to end and starts the next one (`next_turn`). |
| the worker has left  | The dispatch starts a new worker instead and says `worker_unavailable`.                                                                                                                                    |

A message that waits is not a failure: the dispatch is looked at again after 2 s, then after longer and longer gaps up to 30 s; after 15 minutes a new worker is started for it instead, and the view says why (`worker_busy`). Messages for one worker are delivered in the order they were sent. Other failures retry with a growing delay and the dispatch fails after 5 attempts; the worker a message was sent to being gone, or unable to take it, is not a failure but a new worker.

Idempotency per step: ids are reserved when the decision is recorded; node creation checks the id; edges are looked up before they are added; a turn is started only when `hasAcceptedRequest(threadId, requestId)` is false (the `requestId` travels in the turn's envelope). A steered message cannot be looked up afterwards (dsh does, by the id it gives the message; here that needs a field in the agenetes `user_steer` event and its fold into history, a protocol change left for later). So the intent to steer is recorded first, and a dispatch found with that intent after a stop is not sent again: at-most-once for a steer in that moment, exactly-once for turns. The message may then be lost, and the page says so (`outcome.unconfirmed`: "may not have reached X"). Any other error after the intent was recorded (the control call, or clearing a refused steer's note) fails the dispatch in the open instead of being retried into a silent "delivered". The window is therefore a stop or crash between the note and the agent's confirmation, and an error there; it is not limited to a stop.

## Durable queue

[dispatch-store.ts](../../apps/server/src/modules/agent/space-assistant/dispatch-store.ts) keeps each dispatch on its own, in the Space it was sent in, on the Space extension substrate (`SpaceHandle.extension('huabu.spacedispatch')`, [dispatch-ledger.ts](../../apps/server/src/modules/agent/space-assistant/dispatch-ledger.ts)): one JSON file per dispatch on Disk, one row per dispatch in a table that cascades with the Space on SQLite and PostgreSQL, indexed by `(workspace_id, is_open, created_at)`. A change reads and rewrites that dispatch alone, atomically (a keyed mutex and an atomic file write on Disk, a single synchronous statement pair on SQLite, `SELECT … FOR UPDATE` on PostgreSQL). The request id is the page's choice within its Space, so one id in two Spaces is two dispatches. The screenshot of what the person was looking at, the one large field, is a blob in the Space's `uploads` area (`dispatch-<digest>.png`); the record names it. A delivered dispatch drops the blob and everything but its words; one that failed keeps all of it, as the only copy of a message already sent. Each Space forgets its settled dispatches beyond the twenty newest or older than a day, with their blobs, and a deleted Space takes its dispatches and blobs with it. A record that no longer fits its schema is dropped from reads, not the queue, but is still shown to the artifact sweep. Neither the queue nor its blobs travel with a Space export.

Each dispatch records its Workspace and its sender and runs inside that Workspace's scope, as that sender only (a steer into a thread checks that the sender owns the device it runs on, as the steer route does); an id used for another Space, Workspace or person is refused (`409 dispatch_conflict`) and never answered. In local mode the process-active Workspace is used when the work runs, so switching Workspaces while a dispatch is retrying is not guarded. What still owes work is read for the open Workspace: one indexed query on SQLite and PostgreSQL; on Disk the first read looks in every Space's extension directory (an existence check each) and later reads only in the Spaces found to hold dispatches. A dispatch a restart left open is resumed at startup in local mode, only when the feature is on (nothing is looked for otherwise), and in a multi-user deployment when its Workspace next calls the Space Assistant routes (the settings read a page makes on load is enough). A Workspace that is switched away from is looked at now and then until it is the open one again.

## Routers

One router per Space ([router-session.ts](../../apps/server/src/modules/agent/space-assistant/router-session.ts)): an external-agent conversation in the Space's own ACP namespace, started as a reserved, idle-exempt agentlet session so it takes no `maxAgents` capacity (`launchPolicy.reserved`, `idleTimeoutSecs: 0`) and with the harness's own session options set through `sessionNewMeta`: only `Read`, `Grep` and `Glob`, no user or project settings, no prompt suggestions, and the router's system prompt ([router-prompt.ts](../../apps/server/src/modules/agent/space-assistant/router-prompt.ts)) in place of the harness's. This keeps a request's context near 4k tokens.

- Every request carries everything the router needs; its history is never relied on.
- Requests run one at a time. A tool call that is not a read, or a permission request, aborts the turn and makes the router unhealthy; so does an error, or a cancelled turn that does not end within 3 s. A turn cut off because the caller stopped waiting, or because it was slow, is cancelled and the session is kept: it is as good as before, since every request carries all it needs. A router that failed to start is not tried again for 30 s, so an offline device does not make every message wait. A router that is starting or deciding is not closed for another person's Profile: it finishes first, and is replaced when idle.
- Once the conversation holds 30k tokens (`session_usage_update`), `/compact` runs between requests, also at once for a session that started out large; a request that arrives meanwhile waits for it (up to its own 90 s limit) and reports `compacting`.
- A Space's router uses a thread id derived from its Profile (id, device and execution revision), prompt and session options (a stored thread restores the workload it was made with, so a changed setup must not land on it) and is closed through `agenetes.close`, so a Space has one router record in its `.history` per setup however often the router is replaced; it travels with the Space as its conversations do. Its requests and answers stay in that history for good, so they move and export with the Space: each holds the note text and comment quotations (at most 1,500 characters each) and the router's answer. They are not trimmed (a trimmed session would be a different one), which is a retention and privacy cost of keeping the session across restarts. A router that is replaced is closed before the new one starts, as both use the one thread.
- [router-pool.ts](../../apps/server/src/modules/agent/space-assistant/router-pool.ts) keeps at most 3 routers (starting ones included, kept per Workspace and Space), reclaims the least recently used idle one for a new Space, reclaims one idle for 10 minutes, and answers `pool_full` when all are busy. `POST /preheat` starts a Space's router ahead of its first message; the page calls it when a Space is opened or switched to, while the feature is on.
- The routers run on the person's chosen Profile, else the first connected Claude Profile.

### Artifact sweep

The artifact sweep ([canvas-storage.md §3.4](./canvas-storage.md#34-artifact-sweep)) knows two things about the assistant. It reads the dispatch queue (`dispatch-mentions.ts`) on every read and again before it removes anything, so a file a waiting message names (selection image, ink, chosen context) is not set aside before a conversation has the message; delivered dispatches are read too and keep nothing (their stored body is cut down to its words), while a failed one keeps its message, and its files, until the queue prunes it. And it leaves a router's conversation alone (`router-thread-id.ts`): the pool decides when that session exists, so the sweep neither removes it as a conversation no node owns nor counts what it names.

## Settings and wire contracts

`GET/PUT /api/space-assistant/settings` (`{ enabled, routerProfileId? }`, personal record `space-assistant`, default off). All wire schemas are in [space-assistant.ts](../../packages/shared/src/types/api/space-assistant.ts). Authorization is the ordinary Space guard on `canvasId`; a dispatch is read only through the Space it belongs to.

## Page

Two entries offer a **Space Assistant** destination, in the existing destination menus, when the feature is on. It is a row like the others at the top of the menu, with the assistant's icon and a short grey hint ("Auto-assign") while it is not chosen, the fill and check of a chosen row when it is, and one rule under it before the conversations (the other groups are set apart by space and their own headings; only one row is ever checked, whatever destination was last used); both menus share one component (`SpaceAssistantMenuItem`), and a chosen assistant shows the same icon on the menu's button. The "Other Spaces" row of the pickers is called "Conversations in other Spaces", so it is not read as the Spaces other than the assistant's:

| Entry                                       | How it is chosen                                                                                              |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Lasso / ink send menu                       | First item; selected by default (the Agent a new worker uses stays the person's own default Agent).           |
| Comment form (message and preview passages) | First item of the destination menu; the comment goes with its passage. Needs a Space the person can write to. |

The new conversation panel is not an entry: its selector chooses whom to talk to in the panel, and the assistant does not answer there, so a sent draft would leave an empty one with no sign of where it went.

Sending shows a card (the upload placeholder, reused) where the node will appear: below the selection or the passage's node, else at the nearest free place to the centre of the view. [spaceAssistantDispatch.ts](../../apps/web/src/components/Panels/Canvas/spaceAssistantDispatch.ts) follows the dispatch: the card says what is happening (starting, tidying up, taking a while), is replaced by the node in the step the node arrives, a message queued behind a running step lets the card go with one toast, and a hand-over or a fallback is told in one toast. The card lives only in the tab; closing the page loses it, not the dispatch. The words the router decides on are the typed text, else the comments written on passages, else the selected notes' text (the page adds it as `selectionText`, because the selection context does not carry a Note's words). A selection of more than 50 nodes is sent whole, and the new node is connected to the first 50.

## Differences from the dsh prototype this follows

| dsh                                                  | Here                                                                                                         | Why                                                                                                                                                                               |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SQLite `effect` table, one row per kind/key          | One row or file per dispatch in its Space's extension store, changed by atomic read-modify-write of that one | Storage here has three structured backends and a Space as the unit of ownership; the extension substrate gives each its own place, with the Space's lifecycle, without a new port |
| Engine is the only writer, adapters act after commit | Service records the decision, delivery runs after it and is repeatable                                       | Same shape; the Space is the aggregate so delivery re-reads it instead of trusting the record                                                                                     |
| Deduplicate by scanning the agent's history          | `hasAcceptedRequest` on the thread's turn history                                                            | The thread already stores the request id in each turn                                                                                                                             |
| Backoff and `Later`                                  | `DeliveryLater` (not counted) and counted failures with backoff                                              | Same                                                                                                                                                                              |
| Messages delivered into an inbox                     | Steer when the agent takes it, else wait for the turn to end                                                 | Huabu agents do not all take input mid-turn                                                                                                                                       |

## Not included

The gate modes, worker hand-back, agent cursors and any proactive behaviour are not part of this design. Page-side "hand it to my Agent now" and re-routing a mistaken decision are not offered; the Server's limits are the only fallback.

## Code entry points

| File                                                                                                     | Responsibility                                                     |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [space-assistant.ts](../../packages/shared/src/types/api/space-assistant.ts)                             | Wire schemas and types                                             |
| [space-assistant.route.ts](../../apps/server/src/modules/agent/space-assistant/space-assistant.route.ts) | Settings, dispatch, events, preheat routes                         |
| [dispatch-service.ts](../../apps/server/src/modules/agent/space-assistant/dispatch-service.ts)           | State machine, fallback, retry, recovery                           |
| [dispatch-store.ts](../../apps/server/src/modules/agent/space-assistant/dispatch-store.ts)               | Durable queue: record shape, screenshots in blobs, retention       |
| [dispatch-ledger.ts](../../apps/server/src/modules/agent/space-assistant/dispatch-ledger.ts)             | One row or file per dispatch on Disk, SQLite and PostgreSQL        |
| [dispatch-delivery.ts](../../apps/server/src/modules/agent/space-assistant/dispatch-delivery.ts)         | Repeatable delivery to a new or existing worker                    |
| [worker-table.ts](../../apps/server/src/modules/agent/space-assistant/worker-table.ts)                   | The Space's Agent Nodes as the router sees them                    |
| [router-session.ts](../../apps/server/src/modules/agent/space-assistant/router-session.ts)               | One router: session, turns, compaction, health                     |
| [router-pool.ts](../../apps/server/src/modules/agent/space-assistant/router-pool.ts)                     | Bounded pool, reclaiming, preheat                                  |
| [router-prompt.ts](../../apps/server/src/modules/agent/space-assistant/router-prompt.ts)                 | System prompt, request rendering                                   |
| [steer.ts](../../apps/server/src/modules/agent/acp/steer.ts)                                             | Steer a message into a running turn (also used by the steer route) |
| [spaceAssistantDispatch.ts](../../apps/web/src/components/Panels/Canvas/spaceAssistantDispatch.ts)       | Card, progress, hand-off to the node                               |
