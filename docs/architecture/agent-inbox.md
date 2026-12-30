# Agent Inbox and Scheduled Messages

Space-owned Chat, RFS prompts, and Scheduled Messages share one server-owned Inbox per conversation. The browser only prepares inputs and projects waiting messages; it never consumes server-owned messages. Conversations without an owning Space retain the transient browser queue. Interactive View submissions retain their existing direct execution-service entry point and share its turn lease.

`AgentThreadService` is the unified Huabu conversation boundary and owns its injected Inbox capability. Inbox calls the existing native invocation path directly, never recursively submitting to its own queue. Inbox and Automation do not import a thread-service singleton, and neither changes Agenetes or driver state machines.

```text
Chat / RFS / Scheduled Message
             |
     AgentThreadService
             |
       internal Inbox
             |
      existing runtime
```

## Admission and consumption

Admission captures the complete ChatEnvelope, original Chat request when available, binding intent, working directory, preferences, model, thought level, and submitting principal. Attachments, selection context, quotes, invoked Skills, and Ink resources are not reduced to plain text. The envelope's neighbourhood and resolved context are captured at enqueue time; execution resolves current ownership and permissions again. No bearer token is stored.

Before persisting any input or resuming an Inbox, admission shares management's private external-Agent authorization: a realized conversation requires device ownership, and an unrealized external target requires a Profile visible to a restricted caller. Refused admission leaves the owner's FIFO and pause state unchanged. Local/machine callers retain their existing access; execution still rechecks authorization.

Management authorization runs after the application-wide `onRequest` rate limiter. Read, remove, and Automation management routes authorize in `preHandler`; Inbox pause/resume authorizes inside its handler after capturing a scoped pause-control ordering lease and before storage reads or writes. Steer authorizes inside its service operation after registering its scoped cancellation guard and before reading or claiming the waiting message. The same limiter covers read-only message queries, including Space-less lookup, before route-level authorization or History reads. An exhausted peer receives the canonical 429 response before target authorization, control registration, or Inbox/Automation storage reads; no separate bucket or exemption is introduced.

Ordinary consumption is FIFO, one message per turn, through the existing `AgentThreadService`. A per-conversation in-process guard prevents simultaneous consumers. Streaming observers and the submitting context are installed before a newly admitted row can be claimed. The existing native turn lease still owns execution and interoperates with other callers; the claim-to-invoke authorization interval registers an abortable preparation with native Stop until invocation takes over. Admission, Resume, removal and Steer completion wake the addressed consumer. Wakeups arriving while a consumer exits are coalesced rather than dropped. The Server does not poll for pending input or enumerate Workspace or Space catalogues. Browser snapshot polling is independent of delivery.

Failed consumer passes log the error and retry only the addressed queue with exponential backoff from one second to a 30-second cap. Retry retains its Workspace context, rechecks pause and native lease state, and stops on shutdown; a successful pass clears the backoff. Empty or paused queues retain no retry timer.

If another direct caller acquires the native turn lease after an Inbox claim, the busy refusal returns that message to pending without pausing or ending its waiting stream. A busy consumer subscribes once to the current lease's actual release, not a timeout or a projected turn-end event. If the lease already released, it checks the queue again immediately. Browser admission waits behind an earlier direct send's preparation and unresolved acceptance, but does not wait for an already accepted turn to finish.

Chat's existing `POST /api/agent` accepts `noWait: true` and returns HTTP 202 `{ threadId, messageId, requestId, received: true, status: "queued" }` after durable admission. `messageId` and the compatibility correlation alias `requestId` are equal. `received` is an immutable admission fact; `status` is a potentially stale admission snapshot, not an execution promise. Admission failures remain ordinary HTTP errors, never `{ received: false }`. A deliberate new Chat send resumes consumption unless `resumeInbox: false` is explicit, independently of response mode; retrying an existing identity does not resume a paused Inbox. The ordinary stream emits the same receipt as the host `received` event, independently of the canonical `accepted` turn-start event. Envelope/visual preparation can reject before enqueue; execution/model failures after admission are visible through the Inbox or stream rather than guaranteeing a synchronous HTTP rejection.

RFS retains `POST /agent` creation and `POST /agent/:threadId/prompt` continuation. Continuations optionally send `X-Huabu-No-Wait: true` for the same HTTP 202 Inbox receipt (`agent prompt --no-wait`). Otherwise they stream through eventual turn execution, including when admitted while busy. `--until-accepted` still waits for an actual turn-start receipt, not just enqueue, and can time out while a queued message remains durable; never blindly resend an unconfirmed submission.

The CLI defaults to waiting for the answer stream to finish. `--no-wait` waits only for durable receipt; retained `--until-accepted` waits for native turn start and returns its real `turnStartSeq`. These flags are mutually exclusive and only change observation duration, not whether or how the server executes. The retired `--enqueue` flag is rejected, not a compatibility alias. No-wait neither waits for turn creation nor fabricates `turnStartSeq`.

## Chat queue presentation

Chat shows one collapsible queue before change review and the main composer. A single header keeps status on the left and the applicable action on the right. Per-message states identify the row by its visible number, except that a failed head omits the number. When paused, the header preserves the pause label alongside the failure. Manual and automatic checks for the same ambiguous Steer share an in-flight refresh; a manual check shows progress in the same header and never resends the message. Only a rejected, retryable submission offers Retry. Queue rows keep their single-line preview width while controls appear; a comment-only request uses its first comment as the preview.

The Inbox header follows the actual FIFO head even if History already displays that message. A paused queue with a runnable head offers Resume before actions for later failed or uncertain messages.

Pending text Chat rows edit in place, independently of the main draft. Valid changes update the local attempt or serialize against the last acknowledged Inbox edit; Escape and blur close the editor without submitting a turn. A closed row cannot reopen for editing until its outstanding writes settle. Empty or invalid edits leave the last valid version queued. Space-less text turns require text or a comment even when retaining attachments or Skills. Editing does not pause the consumer: if a claim wins, the edit is rejected rather than replacing or resending the claimed message. Non-Chat rows, canvas intents, in-flight submissions and uncertain deliveries are read-only.

## Stop, pause, removal, and Steer

Explicit Stop pauses the Inbox and stops the active turn; later messages remain stored. A request-scoped Stop that confirms no acceptance also cancels that Inbox message durably, so restarting cannot resurrect it. Local Stop calls without `canvasId` resolve waiting Inbox work together with live/preparing turns in the current Workspace, including the unnamed Space-less scope; multiple scopes are refused as ambiguous before any queue is changed. A unique Space-less scope can still be stopped without pausing a Space Inbox, and Space-card discovery continues to exclude unnamed turns. Restricted HTTP callers still must supply their query Space. Pause alone does not interrupt execution. Resume permits ordinary consumption again. A new deliberate Chat send can resume the queue; RFS and Automation admission do not silently unpause it.

Draining a natively aborted turn does not pause the Inbox again: a later explicit Resume or deliberate Chat send wins. An aborted invocation that never accepted its input returns that message to pending even when it ends with an empty event stream rather than throwing, so Resume can retry it; a request-scoped Stop's durable cancellation is never overwritten. A steer whose browser preflight or admission fails returns to a removable pending row with a visible error, without automatic resubmission. When a server-owned Steer attempt settles, the browser clears its local Steer-in-progress flag independently of polling revisions; a rejected control cannot leave a waiting row permanently showing Sending with Remove hidden. Transport errors remain visible through the existing notification and never trigger automatic resend.

Legacy clients can still request automatic acceptance confirmation through request-scoped Stop with `reason: "reconcile"` and a required `requestId`, not explicit user-Stop intent. An already accepted request leaves the Inbox's current pause state unchanged, allowing later queued inputs to drain after a successful turn. A request confirmed unaccepted is cancelled and retains failure-pausing behavior; that pause uses an ordering lease captured before reconciliation so it cannot overwrite a later Resume or deliberate send. The current browser instead uses the read-only message query described below, without cancelling uncertain input. Ordinary explicit Stop still pauses before stopping, regardless of acceptance.

Admission captures an in-process pause-control order before asynchronous envelope preparation, authorization, or enqueue. Its resume and cancellation-cleanup pause writes reuse that order; ordinary controls obtain a new one. HTTP pause/resume captures the same lease before target authorization, so an older Resume delayed there cannot override a later Stop, including a redundant Stop on an already paused Inbox. The existing serialized store write ignores an older order after a newer control or admitted deliberate Chat send, even when that newer control did not change the stored pause flag. A later Stop therefore leaves unrelated in-flight admissions pending without unpausing, and a stopped admission remains cancelled without re-pausing a later Resume or send. These workspace/Space/conversation-scoped ordering leases exist only while operations overlap and are released when admission/control settles, including authorization refusal; the durable pause state and wire contracts are unchanged.

Steer names a waiting Inbox message and claims it before ordinary consumption can take it. Plain-text external messages reuse the existing Agenetes steering control and host-event lease; successful injection records `user_steer` in the active turn and consumes the waiting message without a new turn-start receipt. Its original waiting stream closes. Agent-sender/reply metadata, attachments, quotes, invoked Skills, selected nodes/resources, or unavailable steering use the existing `stopAndWait(..., "steer")` path and promote the complete message for the next turn. `steered` termination does not count as a failed turn.

For an interrupting Steer, Chat keeps the same record visible and read-only after Inbox departure until acceptance or history identifies the matching Space, thread and request. Its preview expands to show the full message, quoted comments and attachments without offering edit, send or removal actions. It is no longer a FIFO member and cannot cause another submission. A history read already in progress at departure may predate the new turn, so Chat restarts it. A paused snapshot alone cannot end an outstanding Steer attempt. After a queued reply or explicit cancellation, a paused waiting row retains its ordinary controls. Receipt checks share a refresh until all checks settle, even when one fails early.

For injection, the scoped HTTP result settles the named operation; the active stream or history supplies the transcript entry. Neither `user_steer` nor its historical counterpart identifies the injected request. Chat never pairs anonymous events to requests by text, arrival order or row position. Reconnect replaces the active replay range, retaining repeated identical events.

A definitive 4xx Steer rejection restores controls on the waiting message. If the Steer reply is lost before or after FIFO departure, Chat retains the original request ID. While the server is deciding that message's Steer, including authorization before claim, message status carries `steerPending: true` on queued or dispatching results. A queued result restores controls only after that flag clears. Automatic and manual checks share the session refresh even when the first ambiguous row settles before the others. After departure, Inbox refresh checks the scoped message-status endpoint even when the revision is unchanged. A retained acceptance (including an injected message's parent acceptance), canonical turn acceptance, accepted/completed delivery or confirmed cancellation removes only the matching placeholder, without synthesizing a transcript entry. An unknown result leaves it read-only until a later check or matching History entry resolves it. Recovery never replays the request.

Explicit Stop invalidates an in-flight Steer before persisting its pause, including an HTTP Steer still awaiting target authorization. The existing scoped cancellation guard is registered before that authorization and released on refusal as well as completion. Steer rechecks cancellation before reading or claiming the message, after asynchronous target/control work, and inside serialized pause writes, so a late fallback cannot resume the Inbox or launch a turn after Stop. An already confirmed injection remains consumed; an unconfirmed injection remains uncertain. Cancellation cleanup also preserves any later deliberate Resume.

The browser also invalidates pending Steer attempts synchronously on explicit Stop, including attempts still saving Space state or awaiting durable admission. Admission for a Steer does not resume consumption, and the browser rechecks its attempt after admission before posting the Steer operation. A cancelled attempt leaves the complete captured message waiting without a late Steer, does not re-pause a later deliberate Resume, and permits a later deliberate Steer.

An unconfirmed injection becomes `uncertain` and is never automatically resent. An interrupting Stop failure leaves the message pending and pauses consumption. Removing a pending, uncertain, or failed message affects only the Inbox, not the active turn.

Chat retains the server sequence and status on each projected attempt. `chatDelivery` derives FIFO blocking independently of the pause flag, optional error text and local Steer ordering. A `failed` or `uncertain` head takes precedence over the pending or paused heading and prevents Resume until the blocking item is resolved. A later failed item does not block an earlier pending item. Neither failed nor uncertain items can be steered. Resume only lifts a pause; it does not confirm dispatch or acceptance.

Chat applies the complete DELETE snapshot under the same scope, control, acceptance and revision guards as polling. A failed Inbox head remains removable after history hydration, including RFS and scheduled messages; only failed Chat requests with a replacement payload support Inbox Retry. While Stop awaits confirmation, Chat disables server-backed removal in both the queue and failed messages. Local removal stays available. Stop success or failure restores the ordinary removal rules.

## Editing pending Chat messages

`PATCH /messages/:messageId` accepts `{ content, comments: [{ index, comment }], expectedContent, expectedComments }` relative to the Inbox. The submitting principal needs write access to the same Space and authorization for the target conversation. Only pending Chat rows with a captured request can be edited. The expected fields are the original body and ordered comment strings, not the Inbox revision. A stale edit or a message already claimed, removed, or otherwise ineligible returns 409.

Each retained comment names its zero-based original index in strictly increasing order; omitting an index removes the comment. The server supplies the original quote, context and source. Removing the last comment covering a selected bitmap restores its original selection attachment from the captured request without rereading the Space. Ink and selection intents are not editable. As for Chat admission, a blank text body requires a nonblank comment, an attachment or an invoked Skill.

One conditional write updates the body, captured request and execution envelope without replacing the row, attachments, request identity, sequence, or pause state. The persisted invocation and snapshot message carry `edited: true` only after an edit, so Chat can prefer the edited input over its captured draft. The Inbox revision advances and the endpoint returns the complete snapshot. Both FIFO dispatch and Steer use the payload returned by the claim, so an edit that wins the race reaches execution.

## Automation

Automation is a separate producer, not an Inbox state or workflow engine. The versioned tagged union has shared `schemaVersion`, `name`, `type`, and `enabled` fields; stored resources add `id` and delivery metadata. The first type is:

```json
{
  "schemaVersion": 1,
  "name": "Check the PR",
  "type": "scheduled-message",
  "enabled": true,
  "config": {
    "targetThreadId": "thread-example",
    "message": "Check the PR and report any blocker.",
    "schedule": {
      "kind": "interval",
      "startsAt": "2027-01-01T12:00:00Z",
      "everySeconds": 300
    }
  }
}
```

`schedule` is either `{ kind: "once", at: <UTC ISO datetime> }` or `{ kind: "interval", startsAt: <UTC ISO datetime>, everySeconds }`. Each due occurrence enqueues independently of Agent activity or completion. An overdue one-shot delivers once. An overdue interval compensates only its latest anchored occurrence and keeps the original cadence, rather than replaying every missed tick. Occurrence identity is stable (`automation ID + occurrence timestamp`), so retrying the same retained occurrence does not create another message.

Pause or cancellation stops future production only: it neither deletes already queued messages nor interrupts a turn. A completed one-shot needs a new scheduled time before it can be enabled again. Delivery errors disable the Automation with a visible `lastError`. Configuration saves and delivery progress serialize in the same store. Completing a delivery advances its occurrence watermark across message/name edits without overwriting edited configuration or re-enabling a paused Automation; a replaced schedule keeps its own next run. Stale failures do not disable edited configuration, and deleted Automations are never recreated by delivery completion. A delivery already in progress when paused/cancelled may still enqueue.

The optional server-owned `lastRunAt` resource field persists the latest delivered occurrence timestamp across schedule replacements and restarts. A replacement schedule starts strictly after that watermark, on its own anchored clock, so changing an interval or message does not replay a delivered occurrence or inflate `deliveries`. Legacy resources derive their initial watermark from their delivered count, old schedule, and next-run deadline. A successful in-flight delivery also advances the watermark and count when configuration was replaced while it waited, without overwriting the new configuration or pause state.

One Server timer tracks the earliest enabled `nextRunAt` via an index. Startup and timer expiry select only due candidates; creation, edits, controls, cancellation and delivery recalculate the deadline. No eligible deadline means no timer. Long waits are capped at Node's maximum timer delay and the deadline checked again before delivery. Each candidate gets a fresh read of its configuration and author before delivery, so changes during an earlier delivery are honored. Once its own delivery has started, the existing in-progress rule still applies.

Transient scheduler-pass and deadline-read failures are logged and rearm that timer with exponential backoff from one second to a 30-second cap, rather than immediately retrying an overdue row or stranding future deliveries. A successful deadline read resets the backoff; shutdown invalidates pending reads and cancels retries. This recovery does not change the visible disable-on-delivery-error policy for an individual Automation.

Only creation can insert a missing Automation. Update and pause/resume operations require its row to remain present inside the serialized write, returning 404 if cancellation won after the route's initial lookup rather than recreating the schedule.

Pause/resume reads the current Automation inside that same serialized write and changes only its enabled state and clears the reported error, without replacing configuration or delivery progress from an earlier route snapshot. Concurrent name, message, schedule, and delivery updates survive the control operation. Resume checks the current next-run value there, so a completed one-shot is refused with 409 unless a new scheduled time has already been saved. Controls retain the existing target session-control lease and caller attribution.

The target must match the conversation in the management URL. These endpoints do not expand conversation-scoped RFS credentials to other conversations. Recovered delivery restores the stored principal and checks current Space access; private external-Agent ownership is still checked by the existing execution path.

## Management API and CLI

Chat's base is `/api/agent/inbox/:threadId?canvasId=:canvasId`. RFS uses `/api/rfs/:canvasId/agent/:threadId/inbox`, including the existing Workspace-qualified form.

| Relative path                | Method             | Contract                                                                                       |
| ---------------------------- | ------------------ | ---------------------------------------------------------------------------------------------- |
| base                         | GET                | `{ paused, revision, messages }`; optional `revision` query returns JSON `null` when unchanged |
| base                         | POST               | `{ operation: "pause" \| "resume" }`                                                           |
| `/messages/:messageId`       | DELETE             | Remove a waiting message                                                                       |
| `/messages/:messageId`       | PATCH              | Edit pending Chat text and quoted comments; return the updated Inbox snapshot                  |
| `/messages/:messageId`       | GET                | Read delivery plus canonical execution status without changing the queue                       |
| `/messages/:messageId/steer` | POST               | `{ outcome: "injected" \| "queued" \| "uncertain" }`                                           |
| `/automations`               | GET / POST         | List / create this conversation's Automations                                                  |
| `/automations/:automationId` | GET / PUT / DELETE | Read / replace configuration / cancel                                                          |
| `/automations/:automationId` | POST               | `{ operation: "pause" \| "resume" }`                                                           |

`agent inbox [threadId]` reads a snapshot and offers mutually exclusive `--pause`, `--resume`, `--remove <messageId>`, and `--steer <messageId>`. `agent automation <list|create|get|update|pause|resume|cancel> [automationId]` defaults to the current thread or accepts `--thread`. Create/update use existing JSON input options; the CLI defaults an omitted `config.targetThreadId` to that target. See the live `agents` guide for examples.

Inbox revisions change on admission, claim, pause/resume, promotion, status/error changes, removal, and recovery. Browser polls send their last projected revision, avoiding retransmission of unchanged captured attachment and grounding payloads; a separate history-observed revision preserves deferred history invalidation while a live stream is active. Reads without a revision retain the complete snapshot contract.

Web reconnect uses `GET /api/agent/messages/:threadId/:messageId?canvasId=:canvasId`, with the same shared message-status contract as the Inbox-relative GET. Local Space-less conversations may omit `canvasId` and query canonical History only; restricted callers still name their owning Space. Known delivery returns `received: true`, with execution status projected from History and a real acceptance identity when retained. `turnAccepted: true` is positive canonical History evidence that this message started its own turn, not an inference from an Inbox delivery state; injected Steer may instead correlate to its parent turn. Missing records return `received: null, status: "unknown"`: absence or expired metadata never proves non-receipt. Passive reconnection never calls Stop, resumes consumption, cancels messages, or automatically resends uncertain input.

Browser projections reject older snapshot revisions within the same Space/conversation scope, and conditional unchanged responses acknowledge only the revision they requested. Switching the owning Space resets the revision baseline and invalidates responses from the previous scope. Local pause/resume intent, including redundant controls, invalidates pending refreshes; polling is withheld while Stop awaits confirmation. A late Resume acknowledgement cannot override a newer local control. These guards keep stale projections from restoring removed messages or changing a later queued admission's `resumeInbox` decision after Stop.

Retry of a failed Chat Inbox row removes it before submitting one replacement. History and queue actions share a browser-local reservation keyed by Space, thread and original request ID before any refresh or removal. Failure releases it for manual retry; on success it spans direct dispatch or the installation of the queue replacement handoff. While that replacement is preparing, the queue display and its admission ignore the inherited pause through the removal revision. A later local Stop invalidates the retry intent even at the same revision, and newer Inbox revisions remain authoritative. Retry does not issue a separate Resume request.

Durable admission receipts force a full Inbox snapshot without clearing the current revision baseline. If polling observed acceptance or completion before the receipt arrived, this reconciles the newly server-owned local row even when the server revision is unchanged; older concurrent responses remain rejected.

If another request starts or a local control such as Stop changes while DELETE is in flight, a successful receipt still retires the named queue row or its unconfirmed transcript projection within the same Space and thread. Its revision fences older polls without applying the stale queue or pause state or marking the snapshot as loaded. Stop blocks new removals until it settles. Failed DELETE requests do not retire records.

Chat shows a direct submission immediately. At 300 ms from the start of send preparation, “Waiting for AI…” appears in the response row only if neither acceptance nor reply content has arrived. Agent acceptance replaces it with Thinking in the same row until the reply starts; receipt alone does not start Thinking. On reconnect, the stream replays the active invocation's recorded `accepted` event with request ID before the Agenetes tail. Only matching Space, thread and request identity clear a retained wait; neither generic metadata nor Inbox absence proves acceptance.

The browser excludes the active request's pending or dispatching echo by Space, thread and request ID, and discards polls spanning an acceptance. History user items carry the envelope's optional `requestId` so identical prompts are distinct during reconnect and queue handoff. Follow-ups stay Queued through admission until the Agent takes them; Steer retains its own delivery feedback. A definitive rejection keeps the captured input on its original bubble or queue row for explicit retry, without repopulating the composer. Transport uncertainty is not a rejection and never triggers an automatic resend.

If the direct stream disconnects after receipt but before acceptance, Chat retains the read-only bubble and requests a full scoped Inbox snapshot even at the same revision. A pending or actionable Inbox row takes over atomically. A dispatching row stays hidden behind the bubble, and absence alone does not prove acceptance: history replaces the bubble by request ID. Recovery neither resubmits the message nor starts Thinking.

When Stop explicitly confirms cancellation of the named unaccepted direct send, Chat removes its pending bubble even if the received stream closed before the Stop response. This does not discard queued work or turn an uncertain Stop into a delivery failure.

During preparation, history refreshes retain the optimistic bubble until a persisted request with the same identity replaces it. If a `not_started` history item also has a failed Chat Inbox record, the single history bubble owns Retry and Remove regardless of which response arrived first. Retry waits for a scoped Inbox snapshot before treating a history failure as absent from the queue; a failed lookup never authorizes a replacement. A transport that streams without an acceptance event clears the waiting indicator when output starts without fabricating a durable acknowledgement.

If Remove succeeds but its follow-up refresh fails, the next manual Retry checks the refreshed history row rather than the ownership marker captured at click time. Only a scoped snapshot confirming absence and a matching undelivered row without Inbox ownership allow that retry.

After a successful failed-item deletion for Retry, the same user record tracks the replacement request and its retired request IDs through save, queue admission and history hydration. An old failure cannot expose another Retry or start a second replacement. A failed replacement has its own Retry. Retired IDs are browser-local and last only as long as the record.

For a legacy failure without a request ID, explicit Retry reuses the original history row ID. While that record holds the replacement request, hydration skips the requestless failure at that exact ID. The replacement's persisted request takes precedence over its local copy even before the overlapping history window. Message text never determines identity.

### Browser delivery projection

`chatStore.patchThread` routes user updates through `chatRecords.reconcileRecords`. The thread's `records` map owns user messages by stable UI ID, not by delivery request. `messages` references those same objects among assistant and status rows. `queueIds` orders the FIFO, `queuedTurns` is its read-only projection of attempt references, and `queuePaused` and the control token belong to the queue. A prepared attempt retains the exact captured transport inputs that history cannot reconstruct. Ordinary direct sends do not enter the FIFO.

`agentTurnRegistry.applyTurnAcceptance` settles the matching record for both the live sink and reconnect. Only the live sink can supply a legacy event's missing request ID. The Inbox adapter checks owner, revision, acceptance sequence and control token before applying a snapshot. History pages use the same request index as the reducer; a request-less legacy row cannot absorb a named request. Departure without evidence removes execution eligibility, not the message. `store/chatDelivery` reads the resulting placement, response indicators and available actions; the consumer never drains the visible subset.

`agentTurnQueue.retryAgentTurn` reserves the original identity before routing queue, history and direct retries. It rechecks current ownership and eligibility rather than trusting a rendered button. This local exclusion is distinct from combining in-flight submissions of the same replacement and from server deduplication by retained request identity. It cannot serialize independent replacements created in different browser windows.

## Persistence and reliability

The Server owns `server_agent_inboxes`, `server_agent_inbox_messages`, and `server_agent_automations`. The scope key encodes `[workspaceId, canvasId]`; a thread identifies its queue within that scope. SQLite and PostgreSQL reuse the shared connection or pool. Disk uses `<dataDir>/storage/disk/agent-execution.sqlite`. History remains Space-owned. The old `huabu.agentexecution` extension is neither read nor migrated: existing queues and schedules do not carry over. Execution state does not travel in Space bundles.

**Upgrade cutover:** before upgrading from the extension-backed implementation, record any waiting inputs and enabled schedules that must be retained. After upgrading, inspect conversation History before deliberately resubmitting unaccepted work, and recreate required schedules through the current Automation API or CLI. Old extension files are not imported automatically; do not assume an old queue or schedule is still active.

Startup recovers interrupted dispatches once and wakes only unpaused queues with a pending head. Workspace unregistration and Space deletion do not cascade into the Server database. An unavailable delivery target fails the message or disables the schedule with an error, without periodic retries. The Inbox forwards the captured envelope, not a copy of every referenced resource. The execution renderer reports unreadable file and image references to the Agent; existing artifact retention is independent of delivery.

Inbox owns delivery through `accepted`, not execution completion. Native execution keeps its turn lease until actual settlement and History owns the execution outcome, including errors and cancellation. Legacy `completed` Inbox rows migrate to `accepted`: they mean delivered/do not replay, never successful execution. Steer injection also ends delivery at accepted and records the existing turn's acceptance when available.

Pending, dispatching, uncertain, and failed inputs and still-deliverable Automation messages are artifact-sweep reference roots in both the initial scan and the synchronized second look. After native acceptance, the complete canonical submission is durable in Tier 1; the existing conversation scanner reads uncovered `turn_start` records as well as folded History, so Inbox no longer retains a second input root. Accepted identities retain only their target conversation for the one-day delivery-identity retention window, not indefinitely when no later enqueue prunes the row. The existing native turn lease independently excludes active conversations from stale discovery and removal. Paused Automations retain references until cancelled or completed. Inbox admission and Automation saves take the existing Canvas write mutex, so a new reference cannot appear between that second look and removal. Cancelled retry identities do not retain artifacts.

These inputs and retained accepted identities also retain their target conversations, including History and pending review changes when no Agent node owns the Chat. Stale discovery excludes those targets; removal rechecks current references under a turn lease that also excludes the session-control leases held by Inbox admission and Automation saves. Cancelled messages and completed Automations do not retain a conversation.

Cross-Space Move refuses Agents with undelivered Inbox messages or any saved Automation, including paused or completed schedules, in either conversation scope. Accepted delivery metadata does not block Move after execution settles; the native turn lease still excludes Move while execution is active. Remove waiting messages and cancel saved schedules before moving; executable state is not silently left behind or copied. Inbox and Automation admission share the existing session-control leases that Move excludes, closing the admission-versus-move race.

This is single-Server Best Effort delivery, not a distributed queue or exactly-once protocol. Pending messages survive restart. Messages interrupted while dispatching become visibly `uncertain` and block ordinary FIFO progress until the user checks history and removes/resubmits as appropriate. Known accepted messages are not replayed. A genuine turn error or cancellation pauses the queue. There is no distributed lock, lease expiry, historical reconciliation engine, batching, latest-only policy, connector runner, cron, or generic workflow graph.

Limits are 100 waiting/in-doubt/failed messages per conversation, 8 MiB per complete stored message, 100 Automations per Space, and interval cadence from 60 seconds to one year. The Automation limit is checked inside the serialized store write, allowing existing resources to be updated at capacity. Accepted/cancelled admission identities are retained for at least one day after their delivery-terminal transition and pruned on subsequent enqueue, independently of their original creation time. Existing terminal rows without that timestamp retain a day from migration/recovery. This bounds retry deduplication rather than promising indefinite idempotency.

## Code entry points

| File                                                                                   | Responsibility                                                                  |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [agent-inbox.ts](../../packages/shared/src/types/api/agent-inbox.ts)                   | Shared Zod contracts                                                            |
| [agent-thread.service.ts](../../apps/server/src/modules/agent/agent-thread.service.ts) | Unified submission, explicit Stop, read-only status, and owned Inbox capability |
| [inbox-store.ts](../../apps/server/src/modules/agent/inbox-store.ts)                   | Feature SQL tables, FIFO claims, recovery, conditional Automation updates       |
| [inbox.service.ts](../../apps/server/src/modules/agent/inbox.service.ts)               | Admission, consumption, Steer, identity restoration, scheduler                  |
| [automation.service.ts](../../apps/server/src/modules/agent/automation.service.ts)     | Independent Scheduled Message producer and configuration lifecycle              |
| [inbox.route.ts](../../apps/server/src/modules/agent/inbox.route.ts)                   | Chat/RFS management endpoints                                                   |
| [serverInbox.ts](../../apps/web/src/hooks/serverInbox.ts)                              | Browser queue projection and history invalidation                               |
| [rfs-cli.ts](../../packages/client-runtime/src/rfs-cli.ts)                             | CLI command declarations                                                        |
