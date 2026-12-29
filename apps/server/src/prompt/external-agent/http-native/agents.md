# Creating and Prompting Agents

Load this guide when work should be handled by a visible Agent conversation instead of direct Space operations. An Agent may use Huabu's default Profile or another available Profile.

## 1. Discover available Profiles

```bash
curl -fsS -H "$AUTH" -H "X-Huabu-Host-Thread-Id: $HUABU_THREAD_ID" \
  "$HUABU_RFS_URL/agent/profiles"
```

The entry marked `default: true` is the first selectable external Profile used when Agent creation omits `profileId`. If no entry is marked, explicitly choose an available Profile; do not assume Built-In Pi is an implicit fallback.

Entries also report `self: true` (the Profile you run as, so "one like you" means this entry), `device`, `workingDirPath`, and the owner's `description`. When cached or discovered, entries also include `models` (`[{ id, label, description? }]`), `defaultModel`, `thoughtLevels` (`[{ id, label, description? }]`), and `defaultThoughtLevel`; pass `?discover=true` when you need to probe uncached external Profiles for model or thought-level choices. Choose by these, not by `alias`; when several fit or none does, ask the user.

The `huabu` Profile uses Huabu's configured model provider. Other Profiles use their own configured runtimes and do not depend on that provider.

## 2. Create and start an Agent

To use the configured default Profile, send the first prompt directly. This creates a visible Agent Node and immediately starts its first turn. An unconfigured or deleted default produces an explicit error rather than selecting another Agent.

```bash
curl -N -H "$AUTH" -H "Content-Type: text/plain" \
  --data-binary @./prompt.txt "$HUABU_RFS_URL/agent"
```

The response is SSE. Its `created` event contains the new `nodeId`, `threadId`, effective `profileId`, optional `model` / `thoughtLevel` overrides, and parent-connection result. Save the `threadId`.

Use JSON to choose a Profile, position, working directory, model or thought-level override, stable initial instructions, or optional parent conversation:

```bash
curl -N -H "$AUTH" -H "Content-Type: application/json" \
  -H "X-Huabu-Host-Thread-Id: $HUABU_THREAD_ID" \
  --data-binary '{
    "profileId": "profile-id",
    "prompt": "Complete this bounded piece of work.",
    "position": { "x": 1200, "y": 480 },
    "workingDirPath": "/optional/absolute/path",
    "model": "optional-model-id",
    "thoughtLevel": "optional-thought-level",
    "additionalInitialPreamble": "Optional stable role instructions."
  }' "$HUABU_RFS_URL/agent"
```

The conversation in `X-Huabu-Host-Thread-Id` is linked as the parent; set `parentThreadId` only to name another. The parent thread is only a best-effort lineage hint. Missing parents or rejected edges produce a warning in the successful creation response; they never prevent Agent Node creation.

## 3. Create without starting

Use JSON without `prompt` and set `X-Huabu-Agent-Start: false`:

```bash
curl -fsS -H "$AUTH" -H "Content-Type: application/json" \
  -H "X-Huabu-Agent-Start: false" \
  --data-binary '{
    "profileId": "profile-id",
    "position": { "x": 1200, "y": 480 }
  }' "$HUABU_RFS_URL/agent"
```

The JSON response contains the same creation metadata. The Agent remains idle until prompted.

## 4. Continue an Agent conversation

A mentioned (`@`) or selected Agent Node is the Agent the user means: continue it instead of creating another.

If you know the Agent Node but did not retain its creation response, resolve its existing thread association through `INSPECT_NODES`:

```bash
THREAD_ID="$(curl -fsS -H "$AUTH" -H "Content-Type: application/json" \
  --data-binary '{"type":"INSPECT_NODES","ids":["node-123"]}' \
  "$HUABU_RFS_URL/query" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).result.nodes[0]?.threadId ?? ""))')"

curl -N -H "$AUTH" -H "Content-Type: text/plain" \
  -H "X-Huabu-Host-Thread-Id: $HUABU_THREAD_ID" \
  --data-binary @./follow-up.txt \
  "$HUABU_RFS_URL/agent/$THREAD_ID/prompt"
```

Only Question Nodes with a non-empty existing association include `threadId`; non-Question Nodes and unbound Questions omit it. Inspection is read-only and never creates or realizes Agent state. The prompt endpoint never creates another Agent or changes its Profile. The response is SSE, and closing the connection stops delivery without aborting the durable turn.

For asynchronous handoff, submit once with `X-Huabu-Event-Mode: all` (or JSON `eventMode: "all"`). Consume the SSE stream incrementally until `event: accepted`, whose JSON data is `{ "threadId": "...", "turnStartSeq": 1 }` with an optional `requestId`. Validate the target Thread and positive integer sequence, then close only the response stream. This receipt comes from the existing durable turn-start boundary, before the final answer; it is not task completion or implementation authorization. HTTP success, heartbeat comments, `created`, `meta`, or a Thread announcement are not acceptance. Do not buffer the whole stream or poll for completion. Use a bounded submission deadline; errors, missing/mismatched receipts, timeouts, and dropped connections leave acceptance unconfirmed and must not trigger a blind retry or replacement Agent. Older servers without this event cannot confirm an acceptance-only handoff. Default `final` mode remains unchanged.

## 5. Get a result back

Huabu tells every Agent you prompt that the request came from you and where to reply, provided the request carries `X-Huabu-Host-Thread-Id: $HUABU_THREAD_ID`. So ask in plain words ("tell me when it is done") and only when your own work depends on the result. The reply reaches you after your turn ends: hand over without waiting (create with `X-Huabu-Agent-Start: false`, submit the prompt with `X-Huabu-Event-Mode: all` and `X-Huabu-Awaits-Answer: false`, close after `accepted`) and finish your turn. If you wait on its stream instead, you already get its answer; do not ask for a reply as well.

A request another Agent sent you carries `<from_agent>` naming its thread. Reply only when the request asks, once, after your products are on the Space, with `X-Huabu-No-Wait: true` and `X-Huabu-Awaits-Answer: false`. HTTP 202 `{ threadId, messageId, requestId, received: true, status: "queued" }` confirms durable Inbox admission, even while the recipient is busy; it is not turn start or completion. Existing credential scope still applies. On an unconfirmed outcome, inspect the Inbox/history rather than blindly resending.

An Agent can repeat the same create-and-prompt workflow to delegate recursively. Prefer direct work when another Agent adds no useful specialization, isolation, or parallelism.

## 6. Read or update your own conversation title

An Agent running inside a Huabu conversation (`HUABU_THREAD_ID` is set) can inspect or update its own conversation title (and bound Question Node label) without calling `UPDATE_NODE`:

```bash
curl -fsS -H "$AUTH" \
  -H "X-Huabu-Host-Thread-Id: $HUABU_THREAD_ID" \
  "$HUABU_RFS_URL/agent/$HUABU_THREAD_ID/title"

curl -fsS -X PUT -H "$AUTH" \
  -H "Content-Type: application/json" \
  -H "X-Huabu-Host-Thread-Id: $HUABU_THREAD_ID" \
  --data-binary '{"title":"Concise topic title"}' \
  "$HUABU_RFS_URL/agent/$HUABU_THREAD_ID/title"
```

`GET` returns `{ "title": string | null }`. `PUT` requires `X-Huabu-Host-Thread-Id` matching the `:threadId` path segment (`403 forbidden_thread` otherwise) and returns `{ "title": string | null, "updated": boolean, "reason"?: "user_title_protected" | "unchanged" }`. Update only when `<conversation_title>` is present and the current title is an untitled/generic/truncated placeholder or a genuine multi-turn topic shift has occurred; never override user-set titles (`reason: "user_title_protected"`) or structured status labels prescribed by `<space_prompt>`. If HTTP `409` (`label_conflict`) is returned because another node in the Space uses a colliding safe filename, retry at most once with a more specific title.

## 7. Inbox and Scheduled Messages

Use `/agent/:threadId/inbox` for durable waiting messages, and its `/automations` resources for one future message or a fixed cadence requested by the user. This is not a connector, cron, or generic workflow engine. Substitute an authorized conversation ID; these endpoints do not expand conversation-scoped credentials.

```bash
curl -fsS -H "$AUTH" "$HUABU_RFS_URL/agent/$HUABU_THREAD_ID/inbox"
curl -fsS -H "$AUTH" -H "Content-Type: application/json" \
  --data-binary '{"operation":"pause"}' \
  "$HUABU_RFS_URL/agent/$HUABU_THREAD_ID/inbox"
curl -fsS -H "$AUTH" -H "Content-Type: application/json" \
  --data-binary "{
    \"schemaVersion\":1,\"name\":\"Check the PR\",
    \"type\":\"scheduled-message\",\"enabled\":true,
    \"config\":{\"targetThreadId\":\"$HUABU_THREAD_ID\",
      \"message\":\"Check the PR and report any blocker.\",
      \"schedule\":{\"kind\":\"once\",\"at\":\"2027-01-01T12:00:00Z\"}}
  }" "$HUABU_RFS_URL/agent/$HUABU_THREAD_ID/inbox/automations"
```

Replace example dates with the requested UTC time. An interval uses `{ "kind": "interval", "startsAt": "<UTC ISO datetime>", "everySeconds": 300 }`, with a minimum cadence of 60 seconds. GET `/automations` lists resources with `id`, `nextRunAt`, `deliveries`, and `lastError`. GET/PUT/DELETE `/automations/:id` reads/replaces/cancels one; PUT takes complete configuration without resource-only fields. POST the same resource with `{ "operation": "pause" }` or `{ "operation": "resume" }` controls future production. Targets must match the conversation in the URL.

Inbox GET returns `{ paused, revision, messages }`; POST `{ "operation": "pause" | "resume" }` controls consumption without stopping the current turn. DELETE `/messages/:messageId` removes a waiting message. POST `/messages/:messageId/steer` delivers it now by injection or interruption, returning `{ outcome: "injected" | "queued" | "uncertain" }`; never automatically resend uncertain delivery. To enqueue an ordinary prompt without waiting for turn start, POST `/agent/:threadId/prompt` with `X-Huabu-No-Wait: true` and `X-Huabu-Awaits-Answer: false`, and require HTTP 202 `{ threadId, messageId, requestId, received: true, status: "queued" }`. Pausing/cancelling Automation leaves already queued messages and the active turn alone. An overdue interval delivers only its latest missed occurrence, then keeps its original cadence. A completed one-shot needs a new scheduled time before resuming.
