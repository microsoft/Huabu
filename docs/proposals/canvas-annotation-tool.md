# Canvas Annotation Tool

> Status: **In-Progress** — the first version is implemented and pending review. Its behaviour is documented in [Canvas Input Interactions §5.2](../architecture/canvas-input-interactions.md#52-annotate) and its wire contract in [API Design](../architecture/api-design.md#quoted-comment-source-evidence). §9 lists where the build differs from this design and what remains.

## 1. Summary

A fourth canvas tool, **Annotate**, lets a person point at part of a finished piece without opening it: drag a rectangle on an Image node, or drag a rectangle / click a paragraph on a Note card, type one sentence, and repeat. Each annotation is staged as a quoted comment in the destination conversation's composer; ordinary Send delivers all of them in one turn.

The tool points. It never moves a node and adds no scrolling rule; the only selection it makes is of a Note the person clicks, so that Note can be scrolled.

## 2. Goals

- Review an Agent's image or Note on the canvas and say which part is wrong, in one gesture plus one sentence.
- Accumulate several annotations, across several nodes, and send them together.
- Reuse the quoted-comment form, destination picker, composer cards and request field instead of adding a parallel path.
- Leave every existing interaction unchanged for people who never pick the tool.

## 3. Non-goals for the first version

- Annotations that stay on the piece after sending, and a resolved state. These need a rule for how a revised piece relates to the one it replaces, and are designed together with that.
- Free-form (lasso-shaped) regions.
- Touch and pen input. Handwriting plus Lasso send remains the pen path.
- Video, PDF and Web nodes.

## 4. Interaction contract

| Press lands on                                | Gesture          | Annotation refers to                       |
| --------------------------------------------- | ---------------- | ------------------------------------------ |
| Image node                                    | Drag a rectangle | That region of the image                   |
| Image node                                    | Click            | The whole image                            |
| Note card showing its document                | Drag a rectangle | Every block the rectangle touches          |
| Note card showing its document                | Click            | Nothing; the Note becomes the selection    |
| Note card at a zoom that shows only its title | Any              | Nothing; a hint asks the person to zoom in |
| Any other node, or empty canvas               | Any              | Nothing                                    |

- **One annotation, one node.** The node under the press point owns the gesture. A rectangle that leaves that node is clipped to it; a neighbouring node it happens to cover is not included.
- **The form opens on release.** It is the shared quotation/comment form with its destination picker. Confirming a non-whitespace comment stages the annotation; Escape or an outside press leaves nothing behind.
- **The tool stays active.** After confirming, the person can annotate the next place. Escape with no form open, or choosing another tool, leaves the tool.
- **Selection changes only by clicking a Note.** A click on a Note selects it, as under Select. Rectangles, clicks on an Image and presses on empty canvas neither select nor deselect anything.
- **Scrolling is unchanged.** A Note scrolls under the existing rule (sole-selected, fixed height, overflowing). To annotate below the fold: click the Note, scroll, then drag over the passage.
- **Mouse and trackpad only.**

## 5. Draft markers

While an annotation is staged in a composer draft, the piece shows where it points:

- **Image:** the rectangle with a numbered badge. A whole-image annotation shows only the badge at the node's corner.
- **Note:** the referenced blocks are tinted and the first carries the numbered badge. The marker belongs to the block, so it scrolls with the document. A count badge at the card's corner stays visible regardless of scroll position or selection; activating it scrolls to the next annotated block.

Numbers match the order of the cards in the destination composer. Removing a card removes its marker. When the draft is sent or discarded, its markers disappear.

## 6. What the Agent receives

| Annotation                | Delivered                                                                                                                                                                               |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Image region              | The full image with every region of this turn drawn and numbered; a crop of the region at source resolution; node identity, the region in normalized image coordinates, and the comment |
| Whole image               | The image; node identity and the comment                                                                                                                                                |
| Note blocks               | The blocks' Markdown; bounded neighbouring context; Note identity and the excerpt-time revision; the comment                                                                            |
| A separate toolbar button | A fourth entry, `C`, in the Select / Pan / Lasso menu, and an icon button at the end of a selected Image's or Note's floating toolbar                                                   | The menu keeps the mode with the other mouse tools; the floating toolbar puts it where a new person is already looking at the piece. |

Annotations are ordinary text-turn quoted comments. A follow-up question can be answered in the conversation; the turn does not carry the Ink requirement of a visible Canvas reply. An image annotation needs a destination that accepts image input; otherwise the form explains why it cannot be staged there.

## 7. Destination

The form defaults to the conversation that produced the node when that provenance is recorded, and otherwise to the shared recent-conversation default used by the other comment entry points. The person can change it in the form. An annotation is queued in the composer of the conversation it was staged into.

## 8. After sending

Markers disappear with the draft. The sent message keeps its quoted-comment cards; activating a card's source locates the node and briefly highlights the referenced region or blocks when they can still be found, and otherwise reports that the source has changed.

## 9. First build: differences and remaining work

| Design                                                                             | First build                                                                    | Reason                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One image per annotated node with every region of the turn numbered (§6)           | Each region comment carries its own outlined image and its own crop            | The outline is drawn by the browser when a comment is confirmed, before later regions exist. The server's rasterizer decodes only PNG, JPEG and GIF and has no crop or overlay primitive. |
| The blocks' Markdown (§6)                                                          | The blocks' rendered plain text; a table row keeps its cells tab-separated     | The card's read-only renderer does not expose a serializer, and existing Note comments also quote plain text.                                                                             |
| A click on a Note quotes the block under the pointer (first draft of §4)           | A click on a Note selects it; only a rectangle quotes                          | Clicking a paragraph was not wanted, and a tool that never selected left an unselected Note impossible to scroll without switching tools.                                                 |
| A source name on every comment card                                                | No source name; the selected content opens the source and its tooltip names it | The name and the quotation read as one muted line, and the card showed three kinds of text where two are enough.                                                                          |
| Numbered badges on marks, matching numbers on composer cards (§5)                  | No numbers; pointing at a composer card strengthens its mark                   | Numbers appeared in two places, restarted per conversation, and read as noise.                                                                                                            |
| A count badge at the Note's corner, which scrolls to the next annotated block (§5) | No count badge                                                                 | It repeated what the numbered marks and the composer cards already show.                                                                                                                  |
| Default destination is the conversation that produced the node (§7)                | The shared recent-conversation default                                         | Node provenance is not recorded on this branch yet.                                                                                                                                       |
| A sent card highlights the referenced region or blocks (§8)                        | A sent card opens the node's preview, as for other document sources            | Not built yet.                                                                                                                                                                            |
| The form explains when a destination cannot take images (§6)                       | The existing send-time capability error applies                                | Not built yet.                                                                                                                                                                            |

The mark drawn on a Note is found by matching the quotation against the rendered blocks, so comments staged from the expanded Note also show a mark on the card.
