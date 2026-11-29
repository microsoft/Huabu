// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Global Cmd+F / Ctrl+F dispatcher for canvas search.
 *
 * Dispatches based on **focus location** rather than expanded-panel
 * state so the gesture matches user intuition:
 *
 *   - Focus inside an open preview (`data-search-scope="node"`)
 *     → open preview-local find without changing canvas search.
 *   - Focus inside the canvas (`data-search-scope="canvas"`) or
 *     anywhere else → make sure the canvas-wide search input in
 *     the left layer panel is focused, the panel is expanded, and
 *     the search store has a `{kind:'canvas', canvasId}` scope so
 *     typing immediately fires a query.
 *
 * Editable targets still route through this dispatcher; native browser
 * find cannot search PDF bodies or collapsed Canvas content.
 */

import { useEffect } from 'react';

import { ensureCanvasSearchScope } from '../components/Panels/CanvasLayerPanel/CanvasSearchInput';
import { matchesShortcut } from '../config/shortcuts';
import useCanvasStore from '../store/canvasStore';
import { usePanelStore } from '../store/panelStore';
import { usePreviewSearchStore } from '../store/previewSearchStore';

type SearchScopeAttr = 'canvas' | 'node';

function resolveScopeFromFocus(active: Element | null): SearchScopeAttr | null {
  if (!active) return null;
  // `closest` walks up through ancestors *and* includes `active` itself.
  const matched = active.closest('[data-search-scope]');
  if (!matched) return null;
  const value = matched.getAttribute('data-search-scope');
  if (value === 'canvas' || value === 'node') return value;
  return null;
}

function resolveNodeScopeFromFocus(active: Element | null): {
  scope: 'node';
  nodeId: string | null;
  scopeEl: Element;
} | null {
  if (!active) return null;
  const matched = active.closest('[data-search-scope="node"]');
  if (!matched) return null;
  return {
    scope: 'node',
    nodeId: matched.getAttribute('data-search-node-id'),
    scopeEl: matched,
  };
}

/**
 * When no node-scope ancestor is found from focus (e.g. focus is on
 * `<body>` because the PDF / react-pdf viewer hasn't taken focus),
 * fall back to any currently-mounted expanded-preview panel. Only one
 * active `data-search-scope="node"` is visible in a group, so prefer
 * non-hidden panels first.
 */
function findMountedNodeScope(): {
  scope: 'node';
  nodeId: string | null;
  scopeEl: Element;
} | null {
  const el =
    document.querySelector(
      '[data-search-scope="node"]:not([data-preview-active="false"] *)',
    ) ?? document.querySelector('[data-search-scope="node"]');
  if (!el) return null;
  return {
    scope: 'node',
    nodeId: el.getAttribute('data-search-node-id'),
    scopeEl: el,
  };
}

function focusCanvasSearchInput(canvasId: string): void {
  ensureCanvasSearchScope(canvasId);
  usePanelStore.getState().requestFocusCanvasSearch();
}

export function useGlobalSearchHotkey(): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      // Cmd/Ctrl+F only — sourced from the shared shortcut catalog.
      // `matches` also rejects the extra Alt/Shift combos other tools use.
      if (!matchesShortcut(e, 'search.open')) return;

      const active = document.activeElement;
      const focusScope = resolveScopeFromFocus(active);
      const canvasId = useCanvasStore.getState().canvasId;
      if (!canvasId) return;

      // Prefer focus scope when it resolves. Otherwise, if an expanded
      // preview panel is mounted (e.g. PDF view where focus stays on
      // `<body>` because the embedded viewer doesn't accept keyboard
      // focus), route Cmd+F to that panel rather than defaulting to
      // canvas — the user almost certainly meant to search inside what
      // they're looking at.
      const resolved = focusScope
        ? focusScope === 'node'
          ? (resolveNodeScopeFromFocus(active) ?? { scope: 'canvas' as const })
          : { scope: 'canvas' as const }
        : (findMountedNodeScope() ?? { scope: 'canvas' as const });

      if (resolved.scope === 'node' && resolved.nodeId) {
        if (
          resolved.scopeEl.querySelector('[data-pdf-viewer-mode="browser"]')
        ) {
          return;
        }
        e.preventDefault();
        usePreviewSearchStore.getState().open(resolved.nodeId);
        return;
      }

      e.preventDefault();
      focusCanvasSearchInput(canvasId);
    };

    // Capture phase so we win against textarea / contenteditable
    // handlers that might consume Cmd+F for their own purposes.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);
}
