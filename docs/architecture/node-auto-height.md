# Node Auto Height

> Authoritative model for who owns a node's height, how a content height is measured, and how a derived height reaches geometry.
> Last updated: 2026-09-20

## 1. Scope and the invariant

A node's layout height is what every geometry consumer reads: frame fitting, the grid solver, snapping, edge routing, selection bounds, and the headless engine. This document covers how a `note` obtains that number when its height is content-driven.

The governing rule is that **rendering never causes a geometry change**. Zoom, pan, level-of-detail transitions, and virtualization mount/unmount leave [`getNodeSize`](../../packages/shared/src/canvas-engine/utils/nodeSizes.ts) output untouched. The store holds the height and the DOM consumes it; a measurement is a _proposal_, never a size.

`style.height` is therefore always a number for a `note`, including before the node has ever rendered.

## 2. The three heights

| Concept              | Definition                                                                                                        | Where it lives                                             |
| -------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| **Intrinsic height** | Note content height at its actual inner width in canvas units, including host padding but excluding shell chrome. | `data.autoHeight.intrinsicHeight` — persisted measurement. |
| **Layout height**    | The number every geometry consumer uses.                                                                          | `style.height` — materialized from the intrinsic height.   |
| **Rendered height**  | The DOM's actual box.                                                                                             | `measured.height`, a mirror; and the source of a proposal. |

Intrinsic → layout is one pure function, [`intrinsicToLayoutHeight`](../../packages/shared/src/canvas-engine/height/compute.ts): clamp Note content to its 50px minimum, add the 2px shell chrome, and round upward to a 4px step. Note has no reference-width scale: fonts and all four 16px host insets stay fixed in canvas units when width changes. Canvas viewport zoom still scales the entire document naturally.

[`autoHeightContentWidth`](../../packages/shared/src/canvas-engine/height/compute.ts) resolves the measurement host width from finite authored `style.width`, then the measured-width fallback, then the type's creation default, subtracting the 2px shell inset and bounding the result to at least 1px. This width includes host padding. Authored width wins over a lagging DOM mirror. Resizing changes wrapping, not font size, so a measurement from another width is stale. PDF/Web overview spacing retains its independent 400px reference scale through `nodeCardContentScale`, but its typography is fixed in canvas units. Office uses an untransformed actual-size body with fixed typography as well. Those rendering policies do not determine Note geometry.

## 3. Ownership

`data.heightMode` records who owns `style.height`. It is authored state: toggling it is a user intent, it participates in the structure diff, and it is undoable.

[`getHeightPolicy`](../../packages/shared/src/canvas-engine/height/policy.ts) decides whether the field is even consulted:

| `kind`       | Types                              | Ownership                                                                                                                                                                                                     |
| ------------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `content`    | `text`, `question`, `spacePreview` | Always the renderer. Text/Question use [`useTextAutoSize`](../../apps/web/src/hooks/useTextAutoSize.ts); Space Shortcut uses intrinsic title and metadata layout. Not governed by the Note measurement model. |
| `toggleable` | `note`                             | `data.heightMode`; the only type whose owner changes at runtime.                                                                                                                                              |
| `manual`     | everything else                    | Always the user.                                                                                                                                                                                              |

A `manual` policy may also carry `fixedHeight`, for a type whose content is one fixed row (`audio`: 80). Such a node has the same numeric `style.height` as any manual node, but the number belongs to the type: `getNodeCreationStyle` and `SET_NODE_GEOMETRY` write it whatever height the caller passed, the resize handles (side edges and all four corners) only change width, and the size panel hides the height field. A node saved at another height before the type fixed it keeps that height, in storage and on screen, until its next geometry write; loading does not rewrite it, so the page, the server and agents always read the same box. `isWidthOnlyNodeType` answers "can only the width be authored" for both `content` and fixed-height types.

For renderer-owned Text and Question nodes, `useTextAutoSize` uses the authored width when React Flow has not supplied a positive finite measured width. Initial `NodeProps.width` can be zero, not just absent: treating zero as a usable width wraps text into a provisional tall column, then shrinks it after measurement, visibly shifting Grid row centering. The first render therefore uses the authored width rather than that zero or a provisional auto-width layout. When React Flow reports a changed child size, `onNodesChange` projects affected Frame geometry through `projectAffectedFrameGeometry` before publishing the nodes. Measurement and relayout therefore share one store update rather than exposing the measured card at stale positions for two animation frames. Repeated identical measurements do not request another relayout; active drag/resize gates and free/Manual Frame sizing remain unchanged. Explicit geometry changes that still need a future DOM measurement retain the deferred post-effect path. Browser regressions observe both visible DOM commits and animation frames, including unequal-height row peers, because animation-frame-only sampling can miss the initial centering jump.

Affected Frame projection completes each Frame deepest-first, interleaving structured relayout and free/Hug fitting rather than running two global passes. Every ancestor therefore consumes its descendants' final footprints, including a Grid inside a free Frame and alternating layout modes. Manual ancestors keep their authored bounds. This ordering is shared by measured-size publication and drag geometry projection and follows the executor's inside-out layout order.

[`resolveHeightMode`](../../packages/shared/src/canvas-engine/height/policy.ts) is the single judgement; no consumer re-derives it. Nodes predating the field fall back to the legacy encoding — "auto is the absence of a height" — which is consulted once and then written out explicitly by creation or load normalization. The fallback deliberately does **not** read the measurement hint: a pinned note can carry one too.

Cross-Space moves and clipboard paste resolve each source Note's height owner before recreating it in the destination, including legacy Notes without `heightMode`. Both preserve stored dimensions and measurement hints; they do not apply the fixed-height default for newly authored Notes. Legacy auto Notes without numeric geometry use the same auto-height materialization as loading, rather than becoming fixed at 300.

A resize gesture on an auto note pins it to `fixed`. That flip is implicit, so the toolbar's auto indicator reflects it at gesture end.

The `fixed → auto` flip is reachable **only** from the node toolbar (and the multi-select toolbar). A sole-selected, full-LOD fixed Note permits native vertical wheel/trackpad scrolling without changing height mode or node geometry. Other Notes leave wheel input canvas-owned. There is no truncation footer or `Show more` button; the existing toolbar opens the expanded preview. A noninteractive bottom fade indicates content remaining below the viewport. The natural padded measurement host sits inside a separate fixed-capacity scroll viewport, both in actual-width canvas coordinates. Truncation and the auto-height invariant compare intrinsic content against that viewport, never against the growing document host, and scroll offsets do not affect intrinsic measurements.

## 4. Freshness

A stored height is meaningless without proof of what it measured. `data.autoHeight.measuredFor` carries an [`AutoHeightKey`](../../packages/shared/src/canvas-engine/height/freshness.ts): `` `${HEIGHT_LAYOUT_VERSION}:${nodeRevisionOf({ content, src })}:${autoHeightContentWidth(node)}` ``. The key remains one opaque string; no wire-schema migration is required.

- **Content revision** proves the height still describes the node's content. Without it, a note rewritten by an agent while offscreen would keep a silently wrong height.
- **`HEIGHT_LAYOUT_VERSION`** is bumped whenever a change alters the rendered height of unchanged content — typography, note padding, the measurement rule itself. Hints live in user workspaces and cannot be cleared retroactively; one integer buys global invalidation.

The actual inner width is part of the key because it determines wrapping. Width changes invalidate current hints and in-flight proposals even when Markdown is unchanged; height, position, selection, and viewport zoom do not. Version 11 invalidates the former reference-scaled measurements. Version 12 also invalidates persisted offscreen measurements made without the shared typography custom properties: those incorrect heights could otherwise remain current under version 11. Type conversion still drops the hint outright.

[`readAutoHeightHint`](../../packages/shared/src/canvas-engine/height/freshness.ts) returns `current | stale | missing`. Current hints materialize normally. Stale or missing hints preserve an existing positive finite `style.height` as a temporary footprint without claiming freshness; if no numeric seed exists, materialization uses a stored intrinsic value or the policy minimum. Width-only auto geometry edits preserve that seed until a new measurement commits, rather than scaling the old height or collapsing the Note.

**Freshness is never fabricated.** A hint may only claim a key that a measurement produced it under. No path synthesizes one — which is why the legacy `data.measuredHeight` was retired rather than carried forward.

## 5. Two commands, split by authorship

| Change                        | Frequency | Authored | Undoable | Command                      |
| ----------------------------- | --------- | -------- | -------- | ---------------------------- |
| User drags a note to a height | low       | yes      | yes      | `SET_NODE_GEOMETRY` number   |
| User switches a note to auto  | low       | yes      | yes      | `SET_NODE_GEOMETRY` `'auto'` |
| Content changed, re-measured  | high      | no       | no       | `APPLY_MEASURED_HEIGHT`      |

[`SET_NODE_GEOMETRY`](../../packages/shared/src/canvas-engine/commands/setNodeGeometry.ts) accepts `height: 'auto'`, the explicit spelling of renderer ownership. It records `heightMode` and materializes a concrete number immediately, so the node never passes through an undefined height. `'auto'` is the only height intent an agent can express; the zod schema in [`space-operations.ts`](../../packages/shared/src/types/api/space-operations.ts) widens with it.

[`APPLY_MEASURED_HEIGHT`](../../packages/shared/src/canvas-engine/commands/applyMeasuredHeight.ts) carries the derived correction. It is `snapshot: 'no'`, so a measurement never creates an undo entry; it writes the hint and the geometry together so provenance and geometry cannot disagree; it ignores nodes the user has since pinned; and it declares `affectedFrameIds` rather than fitting frames itself, so a bulk commit produces one refit. It is excluded from the agent schema — only a renderer can produce its input — and it reuses node references for unchanged items, because it runs far more often than any authored command.

## 6. Measurement

Two paths produce an intrinsic height, and both go through the same box and the same reader ([`noteContentHost.ts`](../../apps/web/src/components/Nodes/note/noteContentHost.ts)) so they cannot silently disagree.

**In place** — a mounted Note observes its natural content host, editor subtree, and separate viewport. Its effect captures the current content-and-width key, ignores callbacks when the live key has changed, and waits until the host's unscaled `clientWidth` matches the expected inner width within half a pixel (integer DOM rounding). It never measures a placeholder without `.ProseMirror`. Measurement requires mounting and hydration, which [`onlyRenderVisibleElements`](../../apps/web/src/components/Panels/Canvas/Canvas.tsx) and the minimal-LOD hydration gate both deny.

Fixed-height Notes skip the mounted measurement-key calculation and detach measurement observers while their document is hidden by minimal LOD, including when an already-hydrated editor remains mounted. Returning to overview or reading, or switching to auto height, restores the normal key calculation and measurement effect. Overview and reading still measure fixed Notes for truncation; auto Notes retain their existing measurement policy. This gate does not change stored geometry, persist a hint, or introduce a loading cache.

**Offscreen** — one hidden Milkdown instance reused as a measuring tape ([`offscreenMeasurer.ts`](../../apps/web/src/components/Nodes/shared/height/measure/offscreenMeasurer.ts)). Requests capture Markdown, inner width, and canvas ID; the serialized measurer clears the previous document before updating image context, then sets each request's host width before replacing Markdown and sampling height. Clearing recreates NodeViews so a previous Note's Mermaid source/error state cannot leak into the next measurement, including identical documents in the same Space; interactive editors retain their source-mode state during edits. Host construction applies `NOTE_CONTENT_HOST_STYLE` once, using `style.setProperty` with string values for every `--` custom property because JavaScript property assignment does not register CSS variables. One editor build amortized across queued Notes keeps measurement affordable and guarantees a single CSS context. The host is positioned off-screen with `visibility: hidden` — `display: none` would measure zero.

Both resolve under a bounded protocol ([`stability.ts`](../../apps/web/src/components/Nodes/shared/height/measure/stability.ts)): wait for fonts, accept a value only once two consecutive samples agree, resolve _provisionally_ rather than waiting on an undecoded image, and always meet a deadline. A queue that cannot drain is worse than a wrong number. A provisional hint reads as `stale` on the next load, so it is never trusted indefinitely.

Mermaid NodeViews mark asynchronous work with `data-mermaid-pending` before loading the engine or creating an image. Offscreen readiness includes this marker, so stable source-code height cannot masquerade as settled diagram height; the existing deadline still returns a provisional result when necessary. Mounted Notes skip pending diagrams and observe marker changes to measure after success or source fallback. Successful diagrams reserve their image dimensions before assigning `src`. Rendering never writes geometry: proposals still use the existing freshness, interaction gates, and `APPLY_MEASURED_HEIGHT` path. Height layout version 20 invalidates pre-Mermaid hints.

Height layout version 21 invalidates offscreen hints that could have inherited another Note's Mermaid source/error state before document isolation.

Render-only mounted cards reset Mermaid fallback presentation when saved source changes, allowing corrected diagrams to render without a toolbar or remount. Interactive readers and editors retain their explicit source mode until toggled back. Height layout version 22 invalidates mounted hints that could have settled on source height after such a correction.

An offscreen editor build or measurement failure emits a `[height] offscreen note measurement failed; retrying` console warning with the node id, measurement key, attempt number, retry delay, and original error, then retries with capped exponential backoff. The singleton host clears a rejected build promise before the retry, so one transient chunk-load or Milkdown mount failure cannot strand every later agent-created note at the policy minimum for the rest of the app session. A successful measurement is not considered complete until the live node carries its current hint; if a proposal is silently dropped before that write, prewarming uses the same backoff path instead of suppressing that node for the rest of the session. The confirmation window starts only after interaction suspension settles, so a legitimately held proposal is never reported or re-measured as a failure.

Measurement reads `.ProseMirror` rather than the host, whose `scrollHeight` Crepe's absolutely positioned block handle inflates. `.ProseMirror` is `display: flow-root` so a leading child's margin cannot collapse out of the box being measured.

## 7. Commit gating

Proposals go to a singleton queue ([`commitQueue.ts`](../../apps/web/src/components/Nodes/shared/height/commitQueue.ts)). It rejects missing nodes, fixed ownership, and content/width-stale keys **at flush time against the live store**, before these two gates. The shared executor repeats the freshness check, so load warmup and direct batched commands receive the same protection.

1. **No-op suppression.** Discard when the proposal resolves to the height the node already has _and_ the stored hint already carries the proposal's key. The comparison is exact, because quantization has already collapsed anything smaller than one step. The provenance half is not optional: content that changes without changing its height would otherwise leave the hint pointing at old content and be re-measured on every load forever.
2. **Interaction suspension.** Pan, zoom, node drag, and resize hold commits until they settle. Real interactions use named, idempotent holds, so duplicate start notifications cannot leak a counter. The normal end event releases its hold; `pointercancel`, window blur, document hiding, and Canvas unmount explicitly cancel named holds when React Flow cannot deliver an end event. No elapsed-time heuristic releases an active gesture, so a user may pause while holding the pointer without geometry changing underneath it. The hold state lives in its own dependency-free module ([`commitSuspension.ts`](../../apps/web/src/components/Nodes/shared/height/commitSuspension.ts)) because the gesture handlers live in `canvasStore` and the queue reads `canvasStore`.

Proposals are keyed by node, so a burst collapses to one command and therefore one end-of-batch frame refit.

## 8. Lifecycle

```text
create ─────────▶ fixed 400 × 300, or explicit auto   (CREATE_NODES)
load ───────────▶ normalize → warm unmeasured → materialize
measure ────────▶ propose → gate → APPLY_MEASURED_HEIGHT → style.height
                                        │
                                   affectedFrameIds → one fitFrames pass
```

**Creation** defaults new Notes to `heightMode: 'fixed'` and 400 by 300 canvas units. Width-only creation retains the requested width with height 300. Explicit numeric heights remain fixed unless the caller preserves `data.heightMode: 'auto'`, as clipboard and cross-Space moves do for existing auto Notes. Explicit auto creation materializes immediately from a measurement hint, an explicitly supplied numeric seed, or the policy minimum, so the same batch's `fitFrames` and grid solver see a real footprint rather than zero. Load normalization and legacy ownership inference are unchanged; the default does not migrate existing Notes.

The shared `CREATE_NODES` command converts `size.height: "auto"` to explicit Note auto ownership and an omitted numeric seed before building geometry. All callers, including the direct Canvas `/execute` endpoint, built-in tools, and Space operations, use this policy; the stored geometry stays numeric and subsequent renderer measurements remain authoritative.

**Load** runs [`normalizeNodeHeights`](../../apps/web/src/store/canvasStore/load/normalizeNodeHeights.ts) — write the inferred owner explicitly, then materialize — and then [`warmupNodeHeights`](../../apps/web/src/store/canvasStore/load/warmupNodeHeights.ts), which measures never-measured notes _before_ the canvas is shown, nearest to the restored viewport first, under a wall-clock budget. Warmup applies the completed measurements to the fetched snapshot through the pure canvas executor, so `APPLY_MEASURED_HEIGHT` performs the same freshness checks and parent Frame relayout as an interactive measurement without dispatching through the web store or creating load-time history. Normalization never writes a hint; a canvas saved before this model existed would otherwise paint a wall of collapsed cards and expand them one by one.

**Prewarming** ([`prewarmQueue.ts`](../../apps/web/src/components/Nodes/shared/height/measure/prewarmQueue.ts)) then measures the rest on idle, ordered by distance from the viewport with never-measured notes ahead of stale ones. Each candidate captures the actual inner width and content-and-width key before async work starts. A width-stale result is dropped and the new key is eligible for another attempt; the attempt cache cannot suppress remeasurement after resizing.

**Toggling to auto** measures offscreen first when no current hint exists, and lands the measurement and the geometry change in one executor batch. The on-demand path rejects results after content, width, canvas, or node identity availability changes. The store also abandons a pending toggle for a resized node, rather than replaying its captured old width; navigation cancels the pending batch. If measurement fails, the prior numeric height remains a stale seed. Fixed Notes do not submit mounted auto-height proposals.

## 9. Persistence

The hint and materialized height are reported to the server as an `APPLY_MEASURED_HEIGHT` command through the browser's send queue: a page reports a current measurement once the node's content save has landed, and not when a measurement under the same key is already on the server, so two pages do not keep rewriting each other's size (see [browser structure edits](./canvas-realtime-sync.md#browser-structure-edits)). The server applies it only when the key matches its own copy of the body; otherwise the page keeps showing its measurement and the stored hint catches up on a later load. Load recomputes geometry from current hints; stale hints retain the persisted numeric footprint only as a seed until measurement corrects it. No path rewrites an old key to make a seed appear fresh.

Renderer-owned types (`text`, `question`, `spacePreview`) have no authored height and no intrinsic-height hint. The box their renderer measured is reported the same way with `APPLY_MEASURED_SIZE` and stored as `data.measuredSize { width, height, measuredFor }`, mirrored to `measured`, so the headless engine lays Frames out around their real footprint. `measuredFor` is a `MeasuredSizeKey` — layout version, content revision and authored width (`'auto'` when none), plus the label for a `question`, which shows its label rather than its content — and a report whose key no longer matches the node is ignored. The reporting rules that keep two pages from rewriting each other's box are in [browser structure edits](./canvas-realtime-sync.md#browser-structure-edits). `data.measuredSize` is the persisted truth and `measured` is derived from it by one function, `measuredBoxFromHint`, wherever a node arrives without a live box: `CREATE_NODES` (so a node moved to another Space, pasted or duplicated keeps its footprint), `RESTORE_NODES`, and the server's `hydrateCanvasNodes` for a node stored without one (a Space written before this held). The box is used only when its key still matches; otherwise the node is unmeasured and its page reports.

### Headless estimates

No page may be open when an agent writes, and then a Text or Question has no box at all. After an agent's write, the server gives such a node an estimated one ([`estimateNodeTextBox`](../../packages/shared/src/canvas-engine/height/textEstimate.ts)): the renderer's box formulas and greedy line filling over the same break opportunities, with advance widths measured from the default font instead of a live canvas. It is written with `APPLY_MEASURED_SIZE { estimated: true }` and stored under `estimate:<MeasuredSizeKey>`, a key no measurement has. Every freshness check therefore still reads the node as unmeasured, and an estimate is never applied over a measurement of the same content. A page reports a box when rendering the node changes its size, so a page whose rendering differs from the estimate replaces it, and one whose rendering matches leaves it standing under its estimate key. For that reason an agent's write does not wait for a page to measure a node that already holds an estimate of what it shows. The estimate exists so that geometry reasoning about the node — the overlap report of [agent reachback](./agent-reachback.md#placement-report), Frame fitting — is not off by the whole height of the text.

The estimate is fitted to heights the desktop app rendered on macOS; a sample is the fixture beside its tests, which pin the fit (at the default 24px, at least 95% exact line counts and none short). CJK advances are a full em at every size and Latin advances vary with size unevenly; both were measured in the app, not derived. Other operating systems render with other fonts, so the estimate is rougher there. Its box constants repeat `nodeFontConfig`; [`nodeFontConfig.estimate.test.ts`](../../apps/web/src/utils/node/__tests__/nodeFontConfig.estimate.test.ts) fails when the two drift.

The key names neither the font nor a Question's label, so the stored estimate is compared with a fresh one and rewritten when they differ. A box a page measured is not: when an agent changes the font of such a node, or a Question's label, with no page open, the old box reads as current until a page renders the node again.

A Note cannot be estimated: only a browser lays a document out. A Note an agent creates with an automatic height that no page measures is given the default fixed height instead, and an existing one is left as it is.

Derived geometry is **not yet isolated from the sync path** — see §11.

## 10. The invariant, and how it is checked

An auto note that does not fit its content is a defect report, not a cosmetic complaint: the box was derived from the measurement, so content that overflows means the two disagree. Truncation on a _pinned_ note is normal — the user chose a smaller box.

Two layers assert it. [`useAutoHeightInvariant`](../../apps/web/src/components/Nodes/note/useAutoHeightInvariant.ts) warns in dev only for a current measured hint when interaction commits are not suspended, re-reading the DOM after a delay rather than treating a stale seed awaiting correction as a defect. [`note-auto-height.spec.ts`](../../apps/web/e2e/note-auto-height.spec.ts) drives a real browser with fixtures chosen for the shapes that have broken it — a leading heading whose margin can escape the measured box, a heading mid-document whose margin cannot, wrapping prose, a list — and asserts both the geometry and that the dev hook stayed silent.

Unit tests cannot cover this class: the failures live in CSS layout, and happy-dom computes none.

## 11. Known limits

Text nodes default to 24px through `TEXT_NODE_DEFAULT_FONT_SIZE`, with 12px horizontal and 4.5px vertical padding per side. Insets retain the existing 8px/3px reference at 16px, so authored font sizes keep their spacing. Rendering and measurement share `nodeFontConfig`; Note and Question spacing are independent. Existing Text nodes without an explicit font size also use the 24px default; no stored font values are rewritten.

- **`text` / `question` are not on this model.** They size themselves synchronously through [`useTextAutoSize`](../../apps/web/src/hooks/useTextAutoSize.ts) and never write `style.height`, so `getNodeSize` returns `0` for one that has not rendered and that no agent write has estimated (see [headless estimates](#headless-estimates)).
  Both opt into `fontSizing: 'proportional'`: a finite positive `data.style.fontSize` supplies the font, otherwise Text defaults to `TEXT_NODE_DEFAULT_FONT_SIZE` (24px) and Question to `NODE_TYPOGRAPHY.cardTitle.size` (currently 24px). Measurement and rendering use the same effective padding: base padding multiplied by `fontSize / baseFontSize`, so the text width is `width - 2 × effectivePaddingX`. The shell border is absorbed by [`resolveTextBodyBox`](../../apps/web/src/components/Nodes/shared/TextNodeBody.tsx), so it never narrows measured text. Question's title, avatar, status, gaps, and card padding share this scale. Width-only side gestures preserve the captured font and reflow height; aspect-locked corner gestures use `scale` mode, multiplying the starting font by the new/start outer-width ratio without best-fit measurement or rounding. Hug Frame child scaling and multi-selection scaling use that same proportional rule for both types, including descendants in a selected Frame. Height remains content-driven in every mode. Existing Question font values are respected; neither type's proportional policy performs an automatic persisted-data migration or derives a font from legacy height. See [canvas-input-interactions.md](./canvas-input-interactions.md#3-direct-manipulation) for resize ownership. Guarded by [`TextNodeBody.test.tsx`](../../apps/web/src/components/Nodes/shared/TextNodeBody.test.tsx), [`fontFit.test.ts`](../../apps/web/src/utils/node/__tests__/fontFit.test.ts), and [`useTextAutoSize.test.tsx`](../../apps/web/src/hooks/useTextAutoSize.test.tsx).
- **Mixed selections are not strict whole-scene scaling.** Text/Question or media force uniform group geometry, but Note typography and padding stay fixed in canvas units. A resized Note container reflows or scrolls its document under its existing height policy; it does not scale the document font with the group. Direct Manual Frame resize still changes only the Frame box, not its children.
- **No sync isolation.** A derived height currently bumps `canvas.version` and broadcasts like any other structural write. [`node-height-ownership-model.md`](../proposals/node-height-ownership-model.md) §D9 specifies the value-aware structure diff, the per-batch derived marker, and the dedicated write channel that close this; they are a prerequisite for multi-user co-editing on canvases containing auto notes.
- **Late-decoding media.** A note whose image has not decoded cannot reach its final height; it commits provisionally and re-measures on the next load.
- **Hug frame geometry** is stored as authored geometry but is in practice derived from its children. See [derived-frame-geometry.md](../backlog/derived-frame-geometry.md).

## Frame Measurement Notifications

Frame dimensions remain engine-owned: idle React Flow measurements normalize to numeric authored `style.width` and `style.height`, including fractional values. When both measured dimensions already equal those authored values, `onNodesChange` discards the idle Frame notification before allocating or broadcasting a new nodes array. Browser integer rounding and intermediate CSS-transition measurements therefore cannot repeatedly invalidate the canvas and Layers tree during viewport navigation. Explicit resize-state notifications, active snap sessions, initial measurements, and non-Frame measurements retain their existing processing.

## Code entry points

| File                                                                                                                          | Responsibility                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [`height/policy.ts`](../../packages/shared/src/canvas-engine/height/policy.ts)                                                | Per-type policy, node shell inset, `resolveHeightMode` — the only ownership judgement.                   |
| [`height/compute.ts`](../../packages/shared/src/canvas-engine/height/compute.ts)                                              | `autoHeightContentWidth`, manual content scaling, intrinsic-to-layout conversion, quantization.          |
| [`height/freshness.ts`](../../packages/shared/src/canvas-engine/height/freshness.ts)                                          | `AutoHeightKey`, `HEIGHT_LAYOUT_VERSION`, `readAutoHeightHint`.                                          |
| [`height/materialize.ts`](../../packages/shared/src/canvas-engine/height/materialize.ts)                                      | Hint → `style.height`; shared by web load and headless hydration.                                        |
| [`height/textEstimate.ts`](../../packages/shared/src/canvas-engine/height/textEstimate.ts)                                    | Renderer-free box of a Text or Question; `questionDisplayText`.                                          |
| [`commands/applyMeasuredSize.ts`](../../packages/shared/src/canvas-engine/commands/applyMeasuredSize.ts)                      | Renderer-reported box, and an estimate stored so it never passes for one.                                |
| [`commands/setNodeGeometry.ts`](../../packages/shared/src/canvas-engine/commands/setNodeGeometry.ts)                          | Authored geometry; the `'auto'` branch.                                                                  |
| [`commands/applyMeasuredHeight.ts`](../../packages/shared/src/canvas-engine/commands/applyMeasuredHeight.ts)                  | Derived correction; non-undoable; collects frame ancestors.                                              |
| [`commands/changeNodeType.ts`](../../packages/shared/src/canvas-engine/commands/changeNodeType.ts)                            | Drops the hint on conversion and records the target type's ownership.                                    |
| [`note/noteContentHost.ts`](../../apps/web/src/components/Nodes/note/noteContentHost.ts)                                      | The box and the reader shared by the mounted note and the offscreen measurer.                            |
| [`note/NoteNode.tsx`](../../apps/web/src/components/Nodes/note/NoteNode.tsx)                                                  | Renders from `style.height`; reports an intrinsic height; never sizes itself.                            |
| [`note/heightMemory.ts`](../../apps/web/src/components/Nodes/note/heightMemory.ts)                                            | Session-scoped remembered pinned height; gated on ownership, not on numericness.                         |
| [`shared/height/commitQueue.ts`](../../apps/web/src/components/Nodes/shared/height/commitQueue.ts)                            | No-op suppression, coalescing, flush-time validation.                                                    |
| [`shared/height/commitSuspension.ts`](../../apps/web/src/components/Nodes/shared/height/commitSuspension.ts)                  | Named interaction holds with explicit cancellation; kept dependency-free to stay acyclic with the store. |
| [`shared/height/measure/`](../../apps/web/src/components/Nodes/shared/height/measure/offscreenMeasurer.ts)                    | Offscreen singleton measurer, stability protocol, viewport-priority prewarm queue.                       |
| [`canvasStore/load/normalizeNodeHeights.ts`](../../apps/web/src/store/canvasStore/load/normalizeNodeHeights.ts)               | Load-time ownership normalization and materialization.                                                   |
| [`canvasStore/load/warmupNodeHeights.ts`](../../apps/web/src/store/canvasStore/load/warmupNodeHeights.ts)                     | Bounded pre-paint measurement of never-measured notes.                                                   |
| [`canvasStore/height/measureMissingAutoHeights.ts`](../../apps/web/src/store/canvasStore/height/measureMissingAutoHeights.ts) | On-demand measurement behind a fixed → auto toggle.                                                      |
| [`hooks/useNodeScale.ts`](../../apps/web/src/hooks/useNodeScale.ts)                                                           | Content scale; delegates to `contentScaleFor` so one formula exists.                                     |
