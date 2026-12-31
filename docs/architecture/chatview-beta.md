# ChatView Beta

## Reading stability and question navigation

The regular Beta `ChatPanel` enables `readingLab` for its message list without a URL flag. Open the current question beside the scroll arrows to browse previously viewed questions. Selecting one saves a single return position; the return button restores it. The panel uses the existing `MessageList` scroll controller and history cache. Removing the prop at the panel boundary restores the previous behavior.

Only the synthetic history and activation fixtures require `reading=lab` to opt in, so their default routes remain available for baseline comparisons. Run from `apps/web` with Playwright Chromium installed; the fixture build replaces local `dist`, not a deployment. Do not serve that build as the normal app.

```sh
VITE_CHAT_PERFORMANCE_FIXTURE=true pnpm exec vite build
READING_BASELINE=1 pnpm exec playwright test --config e2e/chat-activation.config.ts -g 'reading line' --trace=off
READING_BASELINE=1 READING_FIXED_GAP=1 pnpm exec playwright test --config e2e/chat-activation.config.ts -g 'reading line prepend' --trace=off
pnpm exec playwright test --config e2e/chat-activation.config.ts -g 'reading (line|directory|seams|touch)' --trace=off
```

For a manual session with a graphical display run `READING_INTERACTIVE=1 pnpm exec playwright test --config e2e/chat-activation.config.ts -g 'reading directory restores' --headed --timeout=0`. The test pauses with synthetic identity and history routes in place; plain Vite preview alone does not supply them. Visit multiple questions, open the current question chip, choose another question, then return. The optional UI emits intents to `MessageList`; it does not own a scroll container. The visited excerpts and one return bookmark are local to the mounted list, survive retained Activity switches, and can be lost on cold eviction or identity replacement. The directory is not a global index. Random access requires versioned display-group metadata and a target window rather than decoding storage ordinals.

Each probe pairs the same 56 animation steps with and without the change at 390×768. Motion is 30 synthetic wheel notifications paired with explicit 2px upward steps, not hardware input. The prepend trial releases a held page while reading the original first question. The balance trial transfers 48px of padding from below to above the target in one fence without resizing the row. The test samples a fixed source character with a DOM Range, highlights that character without changing layout, and pairs Chromium PNG samples by an independent gutter clock. See the per-test `reading-line.json` under `test-results/chat-activation` before starting the next run. DOM peaks can occur before paint. Missing PNG steps are unknown, not evidence of stability; `hidden` counts absent markers separately. `gaps` counts rAF intervals above 25ms and `late` counts instrumented viewport writes after step 32, not hardware frame loss or a guarantee about all future callbacks.

The prototype reserves normal question spacing while earlier history exists. Virtuoso still owns the estimated prepend. The lab keeps seven extra rows below the viewport (three incoming question/answer pairs plus the old prompt), holds the old bookmark until the incoming head is measured and corrects only the residual. It uses the temporary list margin as Virtuoso's estimated scroll contribution, preserving other movement since capture. This depends on the current Virtuoso implementation. If the head does not mount within 250ms the lab abandons correction rather than applying a stale jump. The `seams` test checks settled character positions for 30 consecutive page boundaries with 15 explicit 2px steps each, not one continuous gesture or a per-frame guarantee. The `touch` test pairs Chromium touch drags that reverse direction before release, not device inertia.

At a 72px guide in the top intersecting block the lab uses `data-cv-line` for code and a paragraph ordinal plus UTF-16 offset for single-text-node paragraphs. It observes DOM mutations in code and border-box changes in mounted paragraphs. The prose probe transfers padding between paragraphs via CSS, keeping the message height constant. Paragraph ordinals assume unchanged content and order. Rich inline markup, huge single-text-node fences, wrapped code and native touch momentum require separate trials. The existing message/block bookmark is the fallback.

## Ordinary Huabu deployment

Build `beta/chatview` with `pnpm build:web` from the repository root. Deploy the ordinary Huabu web assets (`apps/web/dist`) with the usual Huabu server and a configured agent. Do not use the standalone lab builds below. Alpha and Beta are separate deployments; there is no runtime switch or new server contract.

For a standalone launch after building, run `WEB_DIST_PATH=apps/web/dist node scripts/start-web.mjs` from the Beta checkout with its own deployment settings. An inherited `WEB_DIST_PATH` can otherwise serve another checkout's frontend even when the server bundle is current.

`AIMessage` mounts `ChatViewText` for live and historical text. It projects the host segment into source blocks, renders ordinary fences through ChatView and retains Milkdown for adjacent prose and Mermaid. The host owns message virtualization, paging, tab lifecycle, actions, tools, permissions and the existing agent stream. Only mounted rows keep projection state. When the segment index and text are unchanged, `ChatViewText` reuses its projection so tool progress alone does not re-render the text. Ordinary fences use plain code and copy rather than Milkdown highlighting, comments or canvas drag. Above 32 Ki characters a fence uses one text node instead of one span per line. Markdown spanning a fence can lose context between prose runs. This is a basic chat integration, not a claim of full renderer parity or a resolution of #705.

In Chat, standalone ChatView fences and Milkdown fences nested in prose (for example, block quotes) preserve alignment when unlabelled or labelled `text`, `txt`, `plaintext` or `ascii`. Fences opened directly after a bullet or numbered list marker stay in Milkdown with their indented closing delimiter. Wide diagrams scroll horizontally inside the fence, not the conversation. Other code wraps to the available width, including long unbroken tokens, without changing copied text. Notes retain soft wrapping.

The isolated frontend labs below were developed from `742bdf890cabcd353888cf34069237b81dbf1268`. To reproduce the historical M2 comparison with the original `MessageList` renderer use revision `782216426`; the reference entry on later revisions follows the application renderer.

Within a tall message the viewport bookmarks the ChatView block intersecting its top edge by segment index and source offset, falling back to the message offset when unavailable. Passive row resizes reconcile immediately rather than scheduling a later scroll write against a stale bookmark. The paged viewport remains the only scroll writer; the standalone lab controller is not mounted alongside it.

Whitespace-only gaps between code fences do not mount a Milkdown card. Nonblank prose retains its original whitespace and source offsets. A nonempty conversation reserves 2.5rem at the end of the scrollable content for the floating navigation controls, independent of their visibility, so the final line remains readable at maximum scroll. While following streaming output, the previous-question button tracks the top visible message on scroll without waiting for placement to settle or overwriting the reading bookmark.

For segments split around ordinary code fences, Canvas search checks the complete segment's source hash, then maps the matched slice through Milkdown's model or the code body independently. A rendered Mermaid diagram need not expose its source for adjacent matches. Preview Find excludes code toolbar labels and preserves line breaks. Backtick fence info strings cannot contain backticks; inline spans stay in Markdown. Only the first info token selects the language. Display and copy remove up to the opening fence's indentation from each line without changing raw source offsets. Copy becomes available when the fence closes or generation ends, including interruptions.

Each draggable chat prose run owns a Milkdown block handle. In mouse mode the grip hides and stops accepting pointer events when the pointer leaves both the preview and its grip, even if Crepe finishes positioning it later. A pressed grip stays active so a fast drag can leave the preview. Touch and pen modes use their separate persistent grips.

## Turn completion probe

With the same fixture build and config as below, run `-g 'completion probe' --repeat-each=2`. The history fixture drives the chat store and `useChatHistory` against intercepted history responses. A wheel gesture leaves the tail before more output arrives. The cases stop without refreshing, refresh with stable IDs, replace IDs, replace IDs with additional trailing text, or compare stable and replaced IDs in an answer containing a tool and multiple code fences. A separate case prepends an older page.

The completion cases check the same paragraph's viewport position within 1 CSS pixel and its distance from the latest end. The `frames` attachment samples DOM geometry, row identity, loading and up-arrow presence on animation frames, not compositor output. Outside loading, the arrow must remain available without a recovery scroll. Successive clicks must align the offscreen current question and then reach the previous question. This does not emulate macOS trackpad inertia or an agent transport.

## Cached turn boundary probe

From `apps/web`, run `VITE_CHAT_PERFORMANCE_FIXTURE=true pnpm exec vite build` followed by `pnpm exec playwright test --config e2e/chat-activation.config.ts -g 'ChatView turn boundary' --repeat-each=2`. This fixture build replaces the local `dist`; rebuild normally before deployment.

The probe uses three in-memory turns and no history requests. It compares the ordinary virtual list with the existing local Find path that mounts all nine messages. Four downward finger drags at either six or eighteen steps start inside a tall answer and reveal the preceding turn. The `boundary-samples` attachment records visible row identities, positions, seek skeletons and the full loading overlay per animation frame. Reverse displacement compares only the same DOM node in adjacent samples. An initial eight-run Chromium comparison saw no sampled reversals, visible skeletons or overlays in either mode. This does not exclude a flash inside a row, dropped frames, compositor-only changes or Android-specific behavior. The control is not a proposed unbounded production renderer.

The virtual viewport adds three rows on either side of its 400px buffers using Virtuoso's `minOverscanItemCount`. A single tall reply can otherwise occupy the entire buffer and defer mounting the previous reply until a gesture crosses the prompt. The probe waits for the positioning overlay to clear, then checks that the previous reply's original heading stays connected throughout both gesture speeds, with no full overlay or seek skeletons. This bounds the extra row count, not the cost of an individual large message. It does not establish that late mounting is the only cause of a visible flash.

## Single-engine Beta panel (M1)

```bash
pnpm --filter @huabu/web exec vite build --config vite.chatview.config.ts --mode panel
pnpm --filter @huabu/web exec vite preview --config vite.chatview.config.ts --mode panel
```

Open `http://127.0.0.1:5397/` or serve only `apps/web/dist/chatview-panel/` at a separate origin root. This static build mounts the same `ChatPanelView` presentation used by the application, with a memory-only session and ChatView as its only transcript. It does not mount the production ChatPanel container, composer or history hooks. Connections are disabled by CSP.

The fixture starts following a new synthetic turn. Scroll up to take control, prepend earlier history, expand checks, copy closed code blocks, leave and return to the tab, or explicitly follow latest. At tick 180 the simulator pauses until the user dismisses a simulated request. Dismissal never calls a service. The panel uses CodeMirror's existing Markdown parser for headings, emphasis and inline code, with other syntax preserved as text. The whole Milkdown card depends on canvas state and host actions, so this isolated build does not mount it or claim renderer parity. `getSnapshotBeforeUpdate` captures a source element before React mutates layout; the shared reading controller reconciles the residual before paint. Restoration is by block or code line, not an exact character within wrapped prose.

## Concurrent reading and paired measurement (M2)

Select **Pressure** to increase replay speed from 10 to 25 updates per second, load a delayed inline chart and alternate the preview above the live answer every 24 updates. Scroll up while the answer grows. **Reader** shows compact progress; switch to **Developer** for commands, statuses, source IDs and revisions. Explicit tool disclosure choices override profile defaults. Neither profile replays the data or reissues a request. **Inspect** shows the source anchor, mode, mounted block count, recent size and scroll changes and time from replay start to layout effect (not paint).

Build the panel as above and the separate reference as below, then run `pnpm --filter @huabu/web exec playwright test --config playwright.chatview-panel.config.ts`. The runner starts both static previews on loopback, ports 5397 and 5398, in fresh browser contexts. Do not deploy the reference. Its legacy localization module may initialize a language preference in that disposable context. The synthetic panel uses no persistent session storage. Only `?manual` exposes the panel's step driver.

The paired probe fixes the reading area at 720×540 in a 1000×800 browser, opens the reference activity group, aligns on the same tool and then the same source paragraph, and drives eight upward 24px wheel inputs with tool, preview, page and tail updates. It compares captured text-strip displacement and separately records the DOM position of Trace 17. Tool time is a single replay-dispatch to first captured crop matching the settled Build label, not a percentile or physical display latency. Missing matches are inconclusive. Reversed captures must reveal motion in the wrong direction. Pre-update frames must not qualify as updated. The live pressure test exercises delayed image loading separately.

One local Chromium run on 2026-12-24 observed 192px of painted travel, 0px reverse motion across nine matched moving/steady pairs, no unmatched pairs and 0px idle source drift for the panel. The reference showed up to 79px reverse displacement among 20 matched pairs, with six unmatched pairs. Source geometry moved outside the viewport in the reference, so its DOM displacement is not a measure of visible travel. Tool capture intervals were 28.2ms (panel) and 78.8ms (reference). Different renderers, detail levels, layout and sampling prevent attribution to the scroll controller or a general speedup claim. Results and compressed captured frames are written under `apps/web/test-results/panel/`. Scale qualification, full Markdown, real session integration and production adoption remain open.

## Run and inspect the original lab

From the Beta worktree root, with the repository's locked dependencies installed:

```bash
pnpm --filter @huabu/web exec vite --config vite.chatview.config.ts
```

Open `http://127.0.0.1:5397/chatview.html`. The separate Vite entry binds only to loopback and fails rather than reusing or silently changing an occupied port. It does not initialize Huabu, load a real conversation or require a backend. Do not expose this synthetic lab as an authenticated product surface.

Streaming starts at 25 updates/second. Pause or complete the reply, load a completed single-response or multi-message fixture, prepend older synthetic content, switch rendering strategy, grow a synthetic resource above the transcript, toggle wrapping, change font size or explicitly follow the latest output. Manual wheel, pointer and scroll-key input cancels following. The section-count field accepts 1–2,000 sections; fixture reloads reset live content and layout overrides.

The Inspector polls every 300ms and shows mounted block/line counts, visible block identities and predicted/actual dimensions, source-update cost, render-to-layout-effect totals, commit durations, size-change records and requested/effective scroll compensation. Layout records and scroll writes retain the latest 120 entries; commit durations retain 240. Render-to-layout-effect totals overlap across components and are not exclusive CPU time. Inspector sampling and measurement instrumentation add overhead.

## Panel replay (M0)

Build the test-only reference with `pnpm --filter @huabu/web exec vite build --config vite.chatview.config.ts --mode reference`. Its separate `dist/chatview-reference/chatview-reference.html` runs the original `MessageList` on the Beta creation baseline in a fresh browser context. No production startup or runtime engine switch is involved. The page disallows connections and receives deterministic cumulative snapshots via `renderReplay(tick, page, expanded)`.

The in-memory fixture uses the existing `ChatMessage`/`AssistantPart` types, history ordering, send reconciliation, task-result projection and pending-request lookup. It models overlapping pages, a provisional send, two concurrent checks, a simulated permission barrier and a growing answer. It does not exercise transport, real authorization or server pagination.

## Document and rendering boundary

```text
Synthetic AssistantPart projection + stable host envelope
  -> ChatDocument: ordered parts, per-part subscriptions, block identity/source
  -> memoized source/tint/contained blocks
  -> normal document flow + ReadingController
  -> Inspector and ordered browser labs
```

The only input is the existing shared `AssistantPart` union wrapped in a host-owned ID, message ID, monotonically increasing per-part sequence and completion flag. The Core consumes cumulative projected parts, not raw events or append deltas. A newer sequence replaces that projected part; old/replayed sequences are ignored. Duplicate identities in a batch, invalid sequences and moving an existing identity between messages throw before publication. Adding/prepending parts changes the order snapshot; an existing part update only notifies that part's subscribers.

The Core checks the previous source prefix before reusing settled blocks. Appends reparse the last prose block or resume an open fence at its last unfinished line. If a later backtick invalidates a tentative opening line, the splitter reparses it with the preceding prose so block boundaries match a single pass. Replacements rebuild the addressed part. `parsedCharacters` measures splitter input, not prefix checks, block array copies or rendering. Block IDs combine part identity and source start. This is a fence/paragraph splitter, not a CommonMark parser. The lab keeps tools and permissions inert.

The three strategies are `source` (accessible DOM source text), `tint` (the same DOM line geometry with synthetic keyword/string coloring), and `contained` (tint plus browser `content-visibility: auto`). Tint is not CodeMirror or a complete syntax highlighter. No Milkdown, assistant-ui, event normalizer or configuration framework was introduced. The existing Common `Button` and `TextInput`, shared `AssistantPart`, semantic design tokens, React, Vite, Vitest and Playwright are reused. The minimal Core/controller are new because the experiment must not inherit the product list's virtualizer/scroll compensation or production state.

## Verified layout and scroll ownership

For an unwrapped block with fixed 22px line height and 12px vertical padding, the predicted border-box height is `max(1, lines) * 22 + 24`. The browser `contain-intrinsic-size` fallback uses the corresponding **content-box** height, excluding padding. Both values are checked against real browser geometry. Color-only enhancement does not change font family, line height or padding. The unwrapped prediction is invalid when soft wrapping changes line count; the Inspector deliberately exposes that error rather than relabeling it as a valid estimate.

`ReadingController` is the only programmatic viewport writer. Browser anchoring is disabled, and no virtualizer or renderer writes outer scroll position. Reading, explicit following and one-shot navigation are distinct states. A synchronous document/layout transaction captures a visible source-line element, commits, then corrects only the remaining layout displacement after subtracting actual viewport travel. A `ResizeObserver` handles asynchronous height changes above the anchor block by height deltas, not by restoring an old scroll position. Mutation records restrict routine observer/cache updates to changed/inserted/removed blocks; width/font/strategy reflows explicitly remeasure.

This is not a full source-position restoration engine: arbitrary replacement/collapse, changes within a wrapped source line, hidden-tab restoration, focus/selection residency, native touch momentum, giant-code line windowing, deferred rich resources and product navigation are not qualified. The synthetic resource has an independently observed block above history; this does not prove arbitrary late-image behavior inside the currently anchored block.

## Ordered validation

```bash
pnpm --filter @huabu/web exec vitest run src/components/ChatView/core.test.ts src/pages/playground/chatview/replay.test.ts
pnpm --filter @huabu/web typecheck
pnpm --filter @huabu/web exec vite build --config vite.chatview.config.ts
pnpm --filter @huabu/web exec playwright test --config playwright.chatview.config.ts
```

The browser suite uses the isolated production build and a new loopback-only preview server, without reusing a product server. It runs **Scroll Lab, Layout Lab, then Streaming Lab**. Its JSON report is written under `apps/web/test-results/` and attached to the Playwright result, including failures. Each scroll case also retains the complete received PNG screencast frames in `paint-N.json.gz`; the reverse-control pair and million-character screenshot are saved as PNG files.

Scroll Lab compares matched-height completed plain/code histories, a single 30-fence answer, color enhancement, containment and concurrent synthetic streaming. Each normal trial sends 40 trusted upward wheel events of 48px from an unclamped midpoint. PNG screencast frames are decoded in a separate page; unique 12px painted text strips are matched across adjacent captured frames, requiring at least three anchors and 80% displacement agreement. Upward scrolling should move those painted anchors down. Unmatched pairs are inconclusive, never evidence of stability. Compensated `scrollTop` travel and painted travel are both retained; a frozen-scroll control must fail, and an injected 120px reverse-scroll control must be detected. Follow interruption is checked separately.

The reported interval runs from a browser wheel-event timestamp to the first **captured** compositor frame with matched displacement, on the same epoch. It is not a measurement of the first actual displayed response: missing one response frame adds approximately 16.7ms at the observed cadence, enough to cross the two-cycle threshold. Coalesced frames can also make input attribution non-unique. The original JSON field names `latencyP95Ms` and `inputWithinTwoFrames` describe this capture-based metric, not qualified screen latency. Driver-dispatch latency is reported separately; physical input hardware is outside this setup. Individual samples can remain unresolved when multiple wheel updates share a captured frame; matching cumulative travel does not resolve them. The suite also records page long tasks, rAF cadence and inferred missed frames, but rAF is not used as evidence of painted reversal. The 0px result applies only to matched captured frame pairs, not uncaptured frames or the whole physical viewing experience.

Layout Lab compares the Core's prediction, an offscreen same-width clone and final geometry before/after tint, at different font sizes, with wrapping and at a narrower viewport. It also checks history-prepend anchor preservation. Resource-height arrival during input is covered earlier in Scroll Lab.

Streaming Lab increases history from 30 to 300 to 1,000 sections while adding the same 60 chunks after eight warmups. It records Core notification/update time separately from end-to-end synchronous commit cost, settled-block commits, mounted DOM and source character counts. First-readable screenshots provide a conservative confirmation-time upper bound, not an exact first-contentful-paint timestamp. Fragmented/replayed/interrupted source is compared with a whole projected snapshot; source reconstruction is checked, not OS clipboard integration.

## Interpretation and limits

The historical #705 artifact was captured at `4e347d26f0263112eab348a21ce1ddce8c09a96a`, not this Beta base. Its multi-message code/plain painted reversals and inconclusive single-message code geometry are historical evidence only. This experiment neither reruns the current product baseline nor proves a product regression is fixed.

Million-character first readability under 300ms, 1,000-block scrolling near 60 FPS, no reverse motion above 1px and sub-50ms streaming response are challenge values, not achieved guarantees or authorization for later phases. In particular, `content-visibility` is not DOM virtualization: all history DOM and original source remain mounted/stored. Stable React subtrees alone do not establish history-independent browser layout cost. The reports preserve misses rather than treating test-runner success as satisfaction of every challenge.

The ordinary Beta integration follows the Phase 1–2 labs and synthetic panel milestones. Preserve completed milestones on the dedicated remote `beta/chatview` branch. Alpha and Beta are separate deployment targets. Full declarative profiles, rich-renderer parity, new dependencies, PRs and mainline delivery remain excluded.

## Observed local run: 2026-12-24

These measurements were taken before committing the Beta worktree sources, not on the recorded base commit. The canonical run started at `2026-12-24T10:30:13.818Z` using build assets `chatview-CeboI58H.js` and `chatview-BthZBQGb.css`. The isolated production build ran on headless Chromium `149.0.7827.55`, Linux, an AMD EPYC host exposing two logical CPUs, a `1000x800` viewport and DPR 1. This is a shared environment, not a controlled physical-device benchmark. Measured headless rAF cadence was approximately 16.7ms.

| Experiment                                       | Observation                                                                                                                                    | Boundary                                                                                                                                                                                 |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Eight normal scroll trials                       | 0px reverse movement in 380 matched captured frame pairs; each trial moved 1,920px for 1,920px requested; no unmatched pairs                   | Sampled painted text, not every physical display frame                                                                                                                                   |
| Frozen-scroll control                            | 0px movement and 40 missing motion inputs; correctly rejected                                                                                  | Zero reversal alone cannot pass                                                                                                                                                          |
| Reverse-scroll control                           | Injected 120px reverse motion detected in painted frames; correctly rejected                                                                   | Demonstrates the paint matcher can detect failure                                                                                                                                        |
| Wheel-to-first-captured-matching-motion interval | Resolved normal-trial p95 approximately 41.0–45.6ms; 0–3 unresolved samples per 40 inputs; no page long tasks; zero inferred missed rAF frames | The capture-based two-cadence target of about 33.4ms was **not met**, including the static plain-text control; actual screen-response latency and renderer causality are not established |
| Unwrapped code geometry                          | All 30 blocks: predicted 464px, offscreen 464px, final 464px; tint preserved size                                                              | Fixed 22px line height, 20 lines, no wrapping                                                                                                                                            |
| Narrow wrapped geometry                          | 470px-wide blocks measured 904px                                                                                                               | The unwrapped 464px prediction is invalid here, an error of 440px                                                                                                                        |
| History prepend                                  | Source-line DOM geometry drift 0px                                                                                                             | This separate check is geometry evidence, not a second painted-frame proof                                                                                                               |
| Fragment/replay/resume                           | 1/2/7/31-character fragments and a checkpoint restored into a fresh Core converged to the whole snapshot                                       | Source/block equality and reconstruction, not complete Markdown or clipboard parity                                                                                                      |

| History sections | Source characters | Synchronous update p95 | Mean Core update | Settled block commits | First-readable screenshot confirmation |
| ---------------- | ----------------- | ---------------------- | ---------------- | --------------------- | -------------------------------------- |
| 30               | 32,200            | 0.3ms                  | 0.0100ms         | 0                     | 109ms upper bound                      |
| 300              | 327,152           | 1.2ms                  | 0.0083ms         | 0                     | 601ms upper bound                      |
| 1,000            | 1,104,152         | 5.6ms                  | 0.0167ms         | 0                     | 1,409ms upper bound                    |

At 1,000 sections the synchronous hydration/commit alone took approximately 355ms and the subsequent measured document retained 1,002 blocks including the synthetic resource/live tail and 20,068 DOM lines. The million-character sub-300ms challenge is not established by this prototype, and bounded mounted rendering is not implemented. Constant-ish Core work and zero settled React commits did **not** make end-to-end update cost independent of history. These results justify retaining the experiment, not adopting a renderer or promising Phase 3–4.

### Capture-interpretation clarification

A read-only review of the saved JSON on 2026-12-24 found 8–38 matched intervals above 33.4ms in each normal trial's 40 inputs. Even assigning every unresolved sample 0ms, the nearest-rank p95 (the 38th of 40 ordered values) remains above 33.4ms in all eight trials, ranging from approximately 38.1ms to 45.5ms. Missing samples can change the percentile value but cannot reverse that **capture-metric** verdict. Missing the actual first response frame can change the interpretation of real screen responsiveness, however, so neither the interval nor the 0px result should be generalized beyond the captured evidence or attributed to a renderer. This clarification required no experiment rerun and does not change the original measurement JSON or frame archive.

## Code entry points

| File                                                                            | Responsibility                                                                        |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [`apps/web/chatview.html`](../../apps/web/chatview.html)                        | Independent entry, without application startup or product routing                     |
| [`vite.chatview.config.ts`](../../apps/web/vite.chatview.config.ts)             | Loopback-only isolated dev/build/preview                                              |
| [`core.ts`](../../apps/web/src/components/ChatView/core.ts)                     | Projected document, block/source identity, synthetic fixtures and layout prediction   |
| [`scroll.ts`](../../apps/web/src/components/ChatView/scroll.ts)                 | Single scroll authority, source-line residuals and observed layout deltas             |
| [`main.tsx`](../../apps/web/src/pages/playground/chatview/main.tsx)             | Streaming Playground, memoized strategies, Inspector and lab controls                 |
| [`core.test.ts`](../../apps/web/src/components/ChatView/core.test.ts)           | Fragment/replay convergence, stable subscriptions, inert content and input validation |
| [`chatview.lab.ts`](../../apps/web/e2e/chatview.lab.ts)                         | Ordered browser experiments, controls, measurements and JSON report                   |
| [`chatview-paint.ts`](../../apps/web/e2e/chatview-paint.ts)                     | Composited PNG text-strip matching                                                    |
| [`playwright.chatview.config.ts`](../../apps/web/playwright.chatview.config.ts) | Production preview without backend or real conversation access                        |
