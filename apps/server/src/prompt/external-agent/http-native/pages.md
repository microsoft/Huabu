# HTML Pages

Load this guide before creating a `web` node from an HTML file you write: a static board, dashboard, comparison, or report, or an interactive HTML form / control panel backed by Huabu capabilities.

## Write the page

Use scripts wherever the page needs them: interaction, computation, animation. Only know that the Space also shows the page as a still image, in which no script runs and nothing is fetched, so whatever a script builds or the network supplies is missing from that image. To keep the image faithful:

- Put the content that matters in the markup, and let a script add to it rather than produce it.
- Where CSS or SVG does the job as well, prefer it: `:checked` or `<details>` for tabs and toggles, inline SVG for charts.
- Inline the CSS and small assets (icons, a few KB each) rather than linking them, but keep the page small: at most 8 MiB in all and 512 KiB of inline `data:` content (images, fonts) in total; a larger page is refused and nothing changes. In a static page, upload each larger image as its own file and reference it by that file name, e.g. `<img src="artifact-8f2a.png" loading="lazy">`; the still image of the page may then lack it, so keep what must be seen in the still image small. An Interactive View can show only inline `data:` images, so resize or drop images there to fit the budget.
- Do not paste the whole Space, large datasets, or base64 pictures into the HTML. Show the part the page is about, load the rest on demand (a view or tab opened by the reader, `loading="lazy"` images), and keep shared data in a Data Node that the page reads through an Interactive View binding.
- Lay the page out for one fixed width, and set a background on `body`, which fills the node.
- Never embed `HUABU_RFS_TOKEN`, `HUABU_RFS_URL`, API routes, filesystem credentials, or secrets in HTML, Data Nodes, or View state, and never call Huabu APIs directly from the iframe.

## Create the node

Create the node at the width the page was designed for, with a height that fits its content:

```bash
curl -fsS -H "$AUTH" -H "Content-Type: text/html" \
  --data-binary @./board.html "$HUABU_RFS_URL/upload/board.html"
curl -fsS -H "$AUTH" -H "Content-Type: application/json" \
  -H "X-Huabu-Host-Thread-Id: $HUABU_THREAD_ID" \
  -d '{"commands":[{"type":"CREATE_NODES","nodes":[{"nodeType":"web","data":{"label":"Launch metrics","src":"artifact-8f2a.html"},"position":{"x":1200,"y":480},"size":{"width":960,"height":560}}]}]}' \
  "$HUABU_RFS_URL/execute"
```

## Interactive capabilities

When an HTML page needs live Data Node bindings, Space inspection, navigation, View-local state, or Agent communication, attach `data.interactiveView` (and an optional `data.viewKey`) directly on the `web` node in `CREATE_NODES` or `MERGE_NODE_DATA` (pass `interactiveView: null` in `MERGE_NODE_DATA` to revert to a static page). Store shared structured configuration in standalone Data Nodes (`nodeType: "data"`, optional `dataSchema`, no secret keys) so Prompt/Skill Frames, Agents, and HTML forms share one canonical JSON source of truth:

```bash
curl -fsS -H "$AUTH" -H "Content-Type: application/json" \
  -H "X-Huabu-Host-Thread-Id: $HUABU_THREAD_ID" \
  --data-binary '{
    "commands": [{
      "type": "CREATE_NODES",
      "nodes": [{
        "nodeType": "data",
        "data": {
          "label": "Repository Configuration",
          "dataSchema": {
            "type": "object",
            "properties": {
              "codebasePath": { "type": "string", "maxLength": 4096 },
              "confirmedByUser": { "type": "boolean" }
            },
            "required": ["codebasePath", "confirmedByUser"],
            "additionalProperties": false
          },
          "content": "{\"codebasePath\":\"\",\"confirmedByUser\":false}"
        },
        "position": { "x": 400, "y": 200 },
        "size": { "width": 400, "height": 300 }
      }]
    }]
  }' \
  "$HUABU_RFS_URL/execute"

curl -fsS -H "$AUTH" -H "Content-Type: application/json" \
  -H "X-Huabu-Host-Thread-Id: $HUABU_THREAD_ID" \
  --data-binary '{
    "commands": [{
      "type": "CREATE_NODES",
      "nodes": [{
        "nodeType": "web",
        "data": {
          "label": "Repository Configuration Form",
          "src": "artifact-8f2a.html",
          "viewKey": "repo-config-form",
          "interactiveView": {
            "bindings": [
              {
                "bindingId": "config",
                "source": { "kind": "data-node", "nodeId": "node-data-123" },
                "refresh": { "onMount": true, "onFocus": true }
              }
            ],
            "actions": [
              { "actionId": "save-config", "kind": "data.replace", "params": { "bindingId": "config" } },
              { "actionId": "reload-config", "kind": "data.refresh", "params": { "bindingId": "config" } },
              { "actionId": "list-agents", "kind": "space.inspect-nodes", "params": { "byType": ["question"] } },
              { "actionId": "open-thread", "kind": "navigation.open-thread" }
            ]
          }
        },
        "position": { "x": 860, "y": 200 },
        "size": { "width": 520, "height": 440 }
      }]
    }]
  }' \
  "$HUABU_RFS_URL/execute"
```

### Declare bindings and actions

Available binding sources (`interactiveView.bindings[].source`):

- `data-node`: `{ "kind": "data-node", "nodeId": "<dataNodeId>" }` — delivers `{ status: "ready", nodeId, label, value, schema }` (or `status: "missing"` / `"invalid"`) with `revision` equal to the Data Node's `rev`, and pushes live `huabu.view.data` updates whenever the Data Node changes.
- `canvas.task-store`: `{ "kind": "canvas.task-store", "recentRunLimit": 50 }` — delivers `{ tasks, runs }`.
- `canvas.nodes`: `{ "kind": "canvas.nodes", "nodeIds": ["..."] }` — delivers summary metadata for the listed `nodeIds`.

Available action kinds (`interactiveView.actions[]`):

- `data.replace`: CAS-replaces a bound Data Node (`{ revision, value }`, plus `bindingId` via `params` or `bindingId`); returns `409 data_node_conflict` with `{ currentRevision, currentValue }` in `outcome.details` when stale.
- `data.refresh`: refreshes one binding (`bindingId`) or all bindings.
- `state.replace`: CAS-replaces optional View-local `state` (`{ revision, value }`).
- `space.inspect-nodes`: runs `INSPECT_NODES` on this Space (`byType`, `byParent`, `labelPattern`, `ids`, `limit`, …) and returns `{ basis, count, truncated, nodes }`.
- `space.read-node`: reads one Node in this Space (`{ nodeId, includeHistory?, historyLimit? }`), returning Data JSON, Note/Text Markdown, media `src`, or Question/Agent `threadId` + conversation `history`.
- `agent.list-profiles`: lists selectable Agent Profiles (`{ discover? }` -> `{ profiles }`, including cached or discovered `models`, `defaultModel`, `thoughtLevels`, and `defaultThoughtLevel`).
- `agent.prompt`: sends a prompt to an Agent in this Space (`{ prompt, threadId?, nodeId? }`; durable acceptance). Backward-compatible `agent.submit` delivers a structured `huabu.interactive-view` event to `ownerThreadId` (or `params.threadId`).
- `agent.create`: creates a new Agent Node in this Space (`{ profileId, prompt?, label?, position?, parentId?, connectFromNodeIds?, workingDirPath?, model?, thoughtLevel?, start? }`).
- `navigation.open-node` / `navigation.open-thread`: selects/reveals a Node (`{ nodeId }`) or opens an Agent conversation (`{ threadId }` or `{ nodeId }`) in this Space.

Every action grant accepts an optional `params` object (`{ "actionId": "...", "kind": "...", "params": { ... } }`). At execution time, scope-narrowing grant keys (`additionalInitialPreamble`, `allowedProfileIds`, `nodeTypes`) are stripped from untrusted HTML input and `grant.params` is overlaid on top (`{ ...sanitizedHtmlInput, ...grant.params }`), letting you preset or lock any parameter (such as `bindingId`, `threadId`, `connectFromNodeIds`, `workingDirPath`, `byType`, or `allowedProfileIds`) without case-by-case wiring.

### Connect to the Host bridge

Huabu sends one `huabu.view.connect` message with a transferred `MessagePort`. Accept only that message from `window.parent` and send `huabu.view.intent` messages with unique `requestId` values:

```html
<script>
  let hostPort;
  let view;
  let seq = 0;

  window.addEventListener('message', (event) => {
    if (
      event.source !== window.parent ||
      event.data?.type !== 'huabu.view.connect' ||
      event.data?.protocolVersion !== 1 ||
      event.ports.length !== 1 ||
      hostPort
    )
      return;
    hostPort = event.ports[0];
    hostPort.onmessage = ({ data }) => {
      if (data.type === 'huabu.view.bootstrap') {
        view = data;
        render();
      } else if (data.type === 'huabu.view.data') {
        view.data = { ...view.data, ...data.data };
        render();
      } else if (data.type === 'huabu.view.outcome') {
        handleOutcome(data);
      }
    };
    hostPort.start();
  });

  function invoke(actionId, input) {
    if (!hostPort || !view) return;
    hostPort.postMessage({
      type: 'huabu.view.intent',
      protocolVersion: 1,
      nodeId: view.nodeId,
      requestId: `req-${Date.now()}-${seq++}`,
      actionId,
      ...(input === undefined ? {} : { input }),
    });
  }
</script>
```

Agents read and update bound Data Nodes with ordinary Space operations (`GET /download/<dataNodeId>` and `POST /execute` `MERGE_NODE_DATA` with `expectRev`), and can inspect Interactive Views via `GET /interactive-views?viewKey=<key>` or `GET /interactive-views/<nodeId>`.
