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

A router that cannot answer never blocks the message. When the router is not configured, is unavailable, fails, answers invalidly, uses a tool, or takes longer than 12 s, the dispatch is decided as "a new worker on the Agent the person selected" and its view says why (`degraded`). A `to_worker` decision naming a thread that is not an Agent Node of this Space is treated the same way.

## Delivery

Delivery lives in [dispatch-delivery.ts](../../apps/server/src/modules/agent/space-assistant/dispatch-delivery.ts). It reuses the Server's existing paths: `agentNodeService.create` (the Task run launcher's way of making a node), `agentThreadService.invoke` (the `/api/agent` turn pipeline) and `steerThread` (shared with `POST /api/acp/threads/:threadId/steer`).

| Decision             | What is done                                                                                                                                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `new_worker`         | Create the node under the reserved ids (a node that already exists is left alone), connect the source nodes that exist and are not yet connected, start a turn unless one already carries the `requestId`.            |
| `to_worker`, idle    | Start a turn on the thread (`new_turn`); a reclaimed external worker is woken by that turn (`woken`).                                                                                                                 |
| `to_worker`, running | A text-only message is steered into the turn (`steered`). A message with ink, selection or attachments, or an agent that cannot take input mid-turn, waits for the turn to end and starts the next one (`next_turn`). |
| the worker has left  | The dispatch starts a new worker instead and says `invalid_decision`.                                                                                                                                                 |

A message that waits is not a failure: the dispatch is retried every 2 s for up to 15 minutes. Other failures retry with a growing delay and the dispatch fails after 5 attempts.

Idempotency per step: ids are reserved when the decision is recorded; node creation checks the id; edges are looked up before they are added; a turn is started only when `hasAcceptedRequest(threadId, requestId)` is false (the `requestId` travels in the turn's envelope). A steered message cannot be looked up afterwards, so a crash between the steer and the settle can deliver it twice (at-least-once for steers, exactly-once for turns).

## Durable queue

[dispatch-store.ts](../../apps/server/src/modules/agent/space-assistant/dispatch-store.ts) keeps every unsettled dispatch and the recent settled ones (200, 24 hours) in one server record, `space-dispatches`, changed only by atomic read-modify-write. A record that no longer fits its schema is dropped, not the queue. A settled dispatch drops its screenshots and files and keeps its words.

Each dispatch records its Workspace and its sender and runs inside that Workspace's scope, as that sender only (a steer into a thread checks that the sender owns the device it runs on, as the steer route does); an id used for another Space, Workspace or person is refused (`409 dispatch_conflict`) and never answered. In local mode the process-active Workspace is used when the work runs, so switching Workspaces while a dispatch is retrying is not guarded. A dispatch a restart left open is resumed at startup in local mode, and in a multi-user deployment when its Workspace next calls the Space Assistant routes (the settings read a page makes on load is enough).

## Routers

One router per Space ([router-session.ts](../../apps/server/src/modules/agent/space-assistant/router-session.ts)): an external-agent conversation in the Space's own ACP namespace, started as a reserved, idle-exempt agentlet session so it takes no `maxAgents` capacity (`launchPolicy.reserved`, `idleTimeoutSecs: 0`) and with the harness's own session options set through `sessionNewMeta`: only `Read`, `Grep` and `Glob`, no user or project settings, no prompt suggestions, and the router's system prompt ([router-prompt.ts](../../apps/server/src/modules/agent/space-assistant/router-prompt.ts)) in place of the harness's. This keeps a request's context near 4k tokens.

- Every request carries everything the router needs; its history is never relied on.
- Requests run one at a time. Any tool call that is not a read, any permission request, a timeout or a cancelled turn aborts the turn and makes the router unhealthy; the pool replaces it.
- Once the conversation holds 30k tokens (`session_usage_update`), `/compact` runs between requests; a request that arrives meanwhile waits and reports `compacting`.
- [router-pool.ts](../../apps/server/src/modules/agent/space-assistant/router-pool.ts) keeps at most 3 routers (starting ones included), reclaims the least recently used idle one for a new Space, reclaims one idle for 10 minutes, and answers `pool_full` when all are busy. `POST /preheat` starts a Space's router ahead of its first message.
- The routers run on the person's chosen Profile, else the first connected Claude Profile.

## Settings and wire contracts

`GET/PUT /api/space-assistant/settings` (`{ enabled, routerProfileId? }`, personal record `space-assistant`, default off). All wire schemas are in [space-assistant.ts](../../packages/shared/src/types/api/space-assistant.ts). Authorization is the ordinary Space guard on `canvasId`; a dispatch is read only through the Space it belongs to.

## Page

The lasso / ink "send" menu gets a **Space Assistant** destination when the feature is on, selected by default (the Agent a new worker uses stays the person's own default Agent). Sending shows a card (the upload placeholder, reused) where the node will appear, and [spaceAssistantDispatch.ts](../../apps/web/src/components/Panels/Canvas/spaceAssistantDispatch.ts) follows the dispatch: the card says what is happening (starting, tidying up, taking a while), is replaced by the node in the step the node arrives, and a hand-over or a fallback is told in one toast. The card lives only in the tab; closing the page loses it, not the dispatch.

## Differences from the dsh prototype this follows

| dsh                                                  | Here                                                                   | Why                                                                                                                      |
| ---------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| SQLite `effect` table, one row per kind/key          | One server record holding all dispatches, changed by read-modify-write | Storage here is behind ports with several backends; a server record needs no new table in each. Volume is a few messages |
| Engine is the only writer, adapters act after commit | Service records the decision, delivery runs after it and is repeatable | Same shape; the Space is the aggregate so delivery re-reads it instead of trusting the record                            |
| Deduplicate by scanning the agent's history          | `hasAcceptedRequest` on the thread's turn history                      | The thread already stores the request id in each turn                                                                    |
| Backoff and `Later`                                  | `DeliveryLater` (not counted) and counted failures with backoff        | Same                                                                                                                     |
| Messages delivered into an inbox                     | Steer when the agent takes it, else wait for the turn to end           | Huabu agents do not all take input mid-turn                                                                              |

## Not included

The gate modes, worker hand-back, agent cursors and any proactive behaviour are not part of this design. The ✨ chat panel and the comment form do not offer the Space Assistant yet. Page-side "hand it to my Agent now" and re-routing a mistaken decision are not offered; the Server's 12 s limit is the only fallback.

## Code entry points

| File                                                                                                     | Responsibility                                                     |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [space-assistant.ts](../../packages/shared/src/types/api/space-assistant.ts)                             | Wire schemas and types                                             |
| [space-assistant.route.ts](../../apps/server/src/modules/agent/space-assistant/space-assistant.route.ts) | Settings, dispatch, events, preheat routes                         |
| [dispatch-service.ts](../../apps/server/src/modules/agent/space-assistant/dispatch-service.ts)           | State machine, fallback, retry, recovery                           |
| [dispatch-store.ts](../../apps/server/src/modules/agent/space-assistant/dispatch-store.ts)               | Durable queue                                                      |
| [dispatch-delivery.ts](../../apps/server/src/modules/agent/space-assistant/dispatch-delivery.ts)         | Repeatable delivery to a new or existing worker                    |
| [worker-table.ts](../../apps/server/src/modules/agent/space-assistant/worker-table.ts)                   | The Space's Agent Nodes as the router sees them                    |
| [router-session.ts](../../apps/server/src/modules/agent/space-assistant/router-session.ts)               | One router: session, turns, compaction, health                     |
| [router-pool.ts](../../apps/server/src/modules/agent/space-assistant/router-pool.ts)                     | Bounded pool, reclaiming, preheat                                  |
| [router-prompt.ts](../../apps/server/src/modules/agent/space-assistant/router-prompt.ts)                 | System prompt, request rendering                                   |
| [steer.ts](../../apps/server/src/modules/agent/acp/steer.ts)                                             | Steer a message into a running turn (also used by the steer route) |
| [spaceAssistantDispatch.ts](../../apps/web/src/components/Panels/Canvas/spaceAssistantDispatch.ts)       | Card, progress, hand-off to the node                               |
| [apps/server/scripts/space-assistant-bench.mjs](../../apps/server/scripts/space-assistant-bench.mjs)     | Router latency benchmark                                           |
