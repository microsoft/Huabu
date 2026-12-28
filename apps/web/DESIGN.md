# Huabu Web Design

## Overview

Huabu is an infinite-canvas workspace. Interaction feedback and workbench chrome should be clear and quiet without competing with authored content. This document governs layout hierarchy, spacing and sizing discipline, semantic color and gradient usage, interaction affordances, and rendered verification in `apps/web`.

[src/index.css](src/index.css) is the sole source of color values, theme overrides, and shared overlay recipes. This document defines how to use them, without duplicating their values. [Web architecture](../../docs/architecture/web-architecture.md#system-blue) documents implementation details and exceptions.

## Layout, Spacing, and Icons

- **Hierarchy without nested boxes**: Do not put bordered cards inside bordered cards or stack redundant dividers and disclosure guide rails (`border-t`, `border-l`) inside panels, modals, popovers, or collapsible message/plan disclosures. Group related items and nested steps with 4px-grid indentation, spacing, and foreground contrast (`fg-default` vs `fg-muted`) rather than extra lines or frames.
- **No filler explanatory copy**: Omit slogans, decorative subtitles, and secondary descriptions that merely restate a clear heading or control label. Keep workbench chrome concise so authored canvas content stays primary.
- **4px spacing and sizing grid**: Default component padding, margins, gaps, and control dimensions to whole multiples of `4px` (integer Tailwind spacing steps such as `4`, `8`, `12`, `16`, `20`, `24`, `28`, `32px`). Never invent arbitrary pixel values such as `w-[19px]`, `p-[13px]`, or `gap-[7px]`. Keep floating toolbars, menus, and sidebars compact rather than inflating chrome to landing-page proportions.
- **Confirm before introducing non-4px values**: Standard `1px` borders and dividers, `2px` focus rings, and established `Common` primitive contracts (such as `6px` `rounded-md` corners on `28px`–`32px` controls or `13px` compact menu copy) remain valid. Introducing any new non-`4px` spacing or size outside existing shared contracts requires explicit user confirmation before implementation.
- **Icons**: Use `lucide-react` with the shared `--icon-stroke-width: 2` token (`1.65px` is reserved for node and selection context toolbars in `NodeToolbar.css`). Render icons inside consistent square bounds per surface (`10px` in `10px` micro-chips and inline disclosure chevrons, `12px` in compact status/input indicators, `14px` in compact menus and Layer trees, and `16px` in headers and toolbars) instead of mixing ad hoc glyph sizes or icon libraries.

## Colors

Keep roughly 90% of workbench chrome in neutral theme tokens (`bg-default`, `bg-surface`, `bg-sidebar`, `fg-default`, `fg-muted`, `edge-default`), reserving semantic accent and status tokens for active states, primary actions, and status signals. Ordinary panels, cards, and popovers must not use gradients, saturated or neon fills, or complex multi-layer shadows; subtle dual-tone pastel gradients are reserved strictly for explicit AI / Agent entry-point affordances and must preserve readable foreground contrast across states and themes.

Use semantic tokens instead of literal colors, Tailwind palette colors, or component-local status mixtures. The four system-blue roles are:

| Token        | Use                                                                                                                      | Avoid                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `info`       | Bright graphical emphasis: selected toolbar icons, focus borders, selection outlines, guides, and active connection dots | Ordinary small text or solid backgrounds behind ordinary inverse text |
| `info-fg`    | Blue text and foreground icons; solid info buttons, Prompt badges, and numbered chips carrying `fg-inverse` text         | Replacing every graphical accent with this deeper shade               |
| `info-light` | Auxiliary emphasis: idle connection dots, panel resize feedback, and secondary dividers                                  | Using it as the sole necessary focus indicator                        |
| `info-bg`    | Opaque tinted surfaces: selected rows, active toolbar backgrounds, info badges, and the Chat focus outer ring            | Replacing a content-covering selection with an opaque wash            |

Role names describe usage, not a fixed lightness order across themes. `fg-inverse` is theme-aware: do not hardcode white text on a blue background. `info-bg-hover` reuses the neutral hover surface; it does not introduce another blue.

### Success, warning, and danger

Each status family follows the same four roles: the base token for graphical emphasis, `*-fg` for readable text and foreground icons or solid fills behind `fg-inverse`, `*-light` for auxiliary emphasis, and `*-bg` for opaque tinted surfaces. Calibrate same-role perceptual lightness against info separately in each theme, with hue-specific chroma adjustments rather than identical saturation or component-local mixing. Foregrounds are deeper than main colors in light mode and lighter in dark mode; backgrounds have comparable tint weight across all four families. Necessary warning icons and outline-button boundaries use `warning-fg`, not the main orange or pale `warning-light`.

Solid status buttons use `*-fg` with `fg-inverse`; hover adds the same inset inverse ring as info buttons, without fading the fill. Outline buttons use the foreground text over surface/tinted backgrounds. Ghost actions, Space activity badges, and error-message retry actions use neutral `bg-hover` on hover. There are no `success-bg-hover`, `warning-bg-hover`, or `danger-bg-hover` tokens.

Question and Space status labels use the same foreground roles without local 65% mixtures. Error details must not dilute foregrounds with alpha. Toasts keep status color on their icons while messages and actions stay neutral. Skill Frame badges and approval satellites use foreground fills with inverse content. Recording indicators keep danger graphical paint; the connected ACP dot uses auxiliary success-light. Auxiliary dots and pale decorative boundaries do not guarantee 3:1 contrast.

Content Accent colors and Agent brand artwork are separate systems. Diff added/removed backgrounds alias success-bg/danger-bg and their text aliases success-fg/danger-fg in both themes, including nested dark surfaces. Keep the Diff semantic names without maintaining an independent palette. Do not recolor authored content or brand assets as part of a status cleanup.

### Transparency

Ordinary UI surfaces use the fixed roles above. Do not introduce local alpha variants, `color-mix()` expressions, or an extra focus blue to approximate an older appearance. The side-panel resize handle is the one exception: it keeps its `info/30` hover and `info/50` drag tint, darkening on press, by the owner's choice.

Transparency is appropriate when the user must still see the document or drawing underneath. Reuse the existing tokens rather than writing percentages in consumers:

| Token                                                      | Scenario                                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `--canvas-overlay-subtle`                                  | Retained lasso region and Frame creation/fit previews                           |
| `--canvas-overlay-drop`                                    | Structured-frame new-track grid drop targets                                    |
| `--canvas-overlay-selection`                               | Live lasso fill                                                                 |
| `--pdf-selection-bg`                                       | PDF region selection                                                            |
| `--pdf-highlight-bg` / `--pdf-text-selection-bg`           | Search highlights / PDF text selection and search over rendered glyphs          |
| `--editor-selection-bg`                                    | Selection over existing inline text highlights                                  |
| `--sketch-reference-opacity` / `--sketch-selected-opacity` | Referenced / selected Ink stroke outlines                                       |
| `--ink-reference-bg` / `--ink-broken-reference-bg`         | Resolved / broken Ink reference highlights; preserve the underlying handwriting |

These are separate purposes, not interchangeable opacity presets. Apply transparency to the overlay paint, not the parent container or underlying content. Ink reference backgrounds reuse success-bg and warning-bg at 70% opacity, rebound in each theme; they do not introduce separate base colors or depend on status hover colors. PDF text selection uses 20.25% warning-light directly, preserving the previous two-stage dilution. Existing running and approval rings retain their component-owned effect recipes; they are not a precedent for new translucent UI surfaces. Historical playground effects are not production palette guidance.

## Components

Reuse [Common components](src/components/Common) and their current contracts. Use `Button` for buttons and `TextInput` for styled text-like controls.

| Surface                  | Color contract                                                                                                       |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Solid info button        | `info-fg` fill with `fg-inverse` text; hover adds an inset `fg-inverse` ring without changing the fill or dimensions |
| Chat composer focus      | `info` 1px border and opaque `info-bg` 2px outer ring                                                                |
| Markdown table header    | `fg-default` on the tinted Note's accent `bg`; otherwise use `bg-markdown-table-header`                              |
| Side-panel resize handle | translucent `info`, 30% on hover and 50% while dragging; neutral divider and transparent fill at rest                |
| Selected toolbar control | `info` icon, `info-fg` text/shortcut, and `info-bg` surface                                                          |
| Connection control       | Borderless `info-light` idle dot; larger `info` dot when targeted; preserve hit geometry                             |
| Resize grip              | Surface fill with the existing `info` inset outline; do not copy the connection dot treatment                        |

## Interaction and Menus

- **Show secondary controls by intent**: Hide secondary row, list, or node action buttons at rest and reveal them on hover, `focus-within`, selection, or active surface engagement. Mark portalled toolbars and anchored popovers with `FLOATING_CHROME_PROPS` so moving the pointer into floating chrome does not drop surface attention.
- **Steady cascading menus**: Any hover-triggered submenu or floating card must pair open/close delays with pointer safe-zone geometry (`safePolygon()` from `@floating-ui/react`) so diagonal pointer movement from a parent item toward an open submenu does not switch items prematurely. Hover-opened submenus must not steal keyboard focus.

## Do's and Don'ts

- Treat the real browser render — not computed CSS values in source code — as the acceptance standard. After writing UI code, inspect the live page in both light and dark themes to check edge alignment, CJK/English text wrapping and overflow, whitespace, and floating-layer overlap.
- Keep color changes separate from geometry and interaction changes. A request for a lighter color does not authorize removing a ring, changing border thickness, or replacing hover behavior.
- Reuse or adjust an existing role before proposing another color. Review all consumers of a shared token, not only the screenshot that prompted the change.
- Keep normal text contrast at least 4.5:1 and necessary graphical indicators at least 3:1 against their actual adjacent surfaces. Check both themes and default, hover, and selected states; white-background contrast alone is not enough.
- Preserve documented limitations honestly: idle light-blue connection dots do not guarantee 3:1 contrast, and authored content backgrounds can invalidate otherwise readable combinations. Do not claim universal accessibility from the palette alone.
- For a palette change, inspect rendered components and run the relevant [system-blue](e2e/system-blue.spec.ts) and [status-color](e2e/status-colors.spec.ts) browser coverage. Update this document when role assignments change and the architecture documentation when implementation contracts change.
- Do not restore scattered transparency recipes, add a local exception blue, or change other status/Accent palettes merely to make one component resemble its old appearance.
