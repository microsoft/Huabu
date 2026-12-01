# HTML Pages

Load this guide before creating a `web` node from an HTML file you write: a board, dashboard, comparison, or report.

## Write the page

Use scripts wherever the page needs them: interaction, computation, animation. Only know that the Space also shows the page as a still image, in which no script runs and nothing is fetched, so whatever a script builds or the network supplies is missing from that image. To keep the image faithful:

- Put the content that matters in the markup, and let a script add to it rather than produce it.
- Where CSS or SVG does the job as well, prefer it: `:checked` or `<details>` for tabs and toggles, inline SVG for charts. When the page must keep state, read live Space data, or act through an Agent, build an Interactive View (`GET skill/interactive-views`).
- Inline the CSS, images, and fonts the page needs rather than linking them.
- Lay the page out for one fixed width, and set a background on `body`, which fills the node.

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
