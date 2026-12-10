// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Global Cmd+F / Ctrl+F dispatcher for Canvas and Preview search.
 *
 * Routes Find to the surface the user is actively inspecting:
 *
 *   - Focus inside the Canvas search input or result list, or when the most
 *     recently interacted surface is Canvas / Left sidebar (`preferredSurface === 'canvas'`,
 *     including non-focusable Canvas clicks that leave focus on `<body>` or
 *     touch/pen Canvas gestures whose `preventDefault()` leaves DOM focus inside
 *     a preview)
 *     → focus the Canvas-wide search input in the left panel.
 *   - Focus inside an active preview (`[data-search-scope="node"]`) or inside
 *     the Preview Workspace panel (`[data-canvas-panel="right"]`), or right
 *     after opening/activating a preview tab while focus remained on the
 *     triggering Canvas / Layer / Files control (`preferredSurface === 'preview'`)
 *     → open preview-local find for the focused group's active searchable tab
 *       (or let native browser PDF find run in `data-pdf-viewer-mode="browser"`),
 *       falling back to Canvas search when the active preview tab has no
 *       in-preview search (e.g. non-text media, failed binary file, or
 *       conversation tabs).
 */

import { useEffect } from 'react';

import { ensureCanvasSearchScope } from '../components/Panels/CanvasLayerPanel/CanvasSearchInput';
import { matchesShortcut } from '../config/shortcuts';
import useCanvasStore from '../store/canvasStore';
import { usePanelStore } from '../store/panelStore';
import { usePreviewSearchStore } from '../store/previewSearchStore';
import { usePreviewWorkspaceStore } from '../store/previewWorkspace/store';

type ResolvedNodeScope = {
  scope: 'node';
  nodeId: string | null;
  scopeEl: Element;
};

function isHiddenOrCollapsedPreview(el: Element): boolean {
  return Boolean(
    el.closest('[data-preview-active="false"]') ||
    el.closest('[inert]') ||
    el.closest('[data-collapsed="true"]'),
  );
}

function isActiveRightPanel(el: Element): boolean {
  const rightPanel = el.closest(
    '[data-canvas-panel="right"]:not([data-collapsed="true"])',
  );
  return Boolean(rightPanel && !rightPanel.closest('[inert]'));
}

function isActiveLeftPanel(el: Element): boolean {
  const leftPanel = el.closest(
    '[data-canvas-panel="left"]:not([data-collapsed="true"])',
  );
  return Boolean(leftPanel && !leftPanel.closest('[inert]'));
}

function resolveNodeScopeFromElement(
  matched: Element | null,
): ResolvedNodeScope | null {
  if (!matched || isHiddenOrCollapsedPreview(matched)) return null;
  return {
    scope: 'node',
    nodeId: matched.getAttribute('data-search-node-id'),
    scopeEl: matched,
  };
}

/**
 * Resolves the active preview scope strictly within the focused preview group
 * (`workspace.activeGroupId`) when `PreviewGroup` containers are mounted,
 * never crossing into hidden `<Activity>` tabs or an unfocused split group.
 */
function findActivePreviewNodeScope(
  explicitGroupEl?: Element | null,
): ResolvedNodeScope | null {
  if (explicitGroupEl) {
    if (isHiddenOrCollapsedPreview(explicitGroupEl)) return null;
    const scopeEl =
      explicitGroupEl.querySelector(
        '[data-preview-active="true"] [data-search-scope="node"]',
      ) ??
      explicitGroupEl.querySelector(
        '[data-search-scope="node"]:not([data-preview-active="false"] *)',
      );
    return resolveNodeScopeFromElement(scopeEl);
  }

  const groupEls = document.querySelectorAll('[data-preview-group-id]');
  if (groupEls.length > 0) {
    const { activeGroupId } = usePreviewWorkspaceStore.getState().workspace;
    const activeGroupEl = Array.from(groupEls).find(
      (el) =>
        el.getAttribute('data-preview-group-id') === activeGroupId &&
        !isHiddenOrCollapsedPreview(el),
    );
    if (!activeGroupEl) return null;
    const scopeEl = activeGroupEl.querySelector(
      '[data-preview-active="true"] [data-search-scope="node"]',
    );
    return resolveNodeScopeFromElement(scopeEl);
  }

  // Standalone ExpandedNodePanel or isolated test harness without PreviewGroup.
  const candidates = document.querySelectorAll('[data-search-scope="node"]');
  for (const el of candidates) {
    const resolved = resolveNodeScopeFromElement(el);
    if (resolved) return resolved;
  }
  return null;
}

function isBrowserPdfScope(scopeEl: Element): boolean {
  return Boolean(
    scopeEl.matches('[data-pdf-viewer-mode="browser"]') ||
    scopeEl.querySelector('[data-pdf-viewer-mode="browser"]'),
  );
}

function isUnavailableScope(scopeEl: Element): boolean {
  return Boolean(
    scopeEl.matches('[data-search-unavailable]') ||
    scopeEl.querySelector('[data-search-unavailable]'),
  );
}

function canRouteToNodeScope(resolved: ResolvedNodeScope | null): boolean {
  if (!resolved) return false;
  if (isBrowserPdfScope(resolved.scopeEl)) {
    return true;
  }
  return Boolean(resolved.nodeId && !isUnavailableScope(resolved.scopeEl));
}

function focusCanvasSearchInput(canvasId: string): void {
  if (canvasId && !usePanelStore.getState().isStudio) {
    ensureCanvasSearchScope(canvasId);
  }
  usePanelStore.getState().requestFocusCanvasSearch();
}

export function useGlobalSearchHotkey(): void {
  useEffect(() => {
    const initialActive = document.activeElement;
    if (
      initialActive &&
      (isActiveRightPanel(initialActive) ||
        Boolean(
          resolveNodeScopeFromElement(
            initialActive.closest('[data-search-scope="node"]'),
          ),
        ))
    ) {
      usePreviewSearchStore.getState().setPreferredSurface('preview');
    }

    const updatePreferredSurface = (e: Event) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (
        isActiveRightPanel(target) ||
        resolveNodeScopeFromElement(
          target.closest('[data-search-scope="node"]'),
        )
      ) {
        usePreviewSearchStore.getState().setPreferredSurface('preview');
        return;
      }
      if (
        target.closest('[data-search-scope="canvas"]') ||
        isActiveLeftPanel(target)
      ) {
        usePreviewSearchStore.getState().setPreferredSurface('canvas');
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      // Cmd/Ctrl+F only — sourced from the shared shortcut catalog.
      // `matches` also rejects the extra Alt/Shift combos other tools use.
      if (!matchesShortcut(e, 'search.open')) return;

      const canvasId = useCanvasStore.getState().canvasId;
      const isStudio = usePanelStore.getState().isStudio;
      if (!canvasId && !isStudio) return;

      const active = document.activeElement;
      if (
        active?.closest(
          '[data-canvas-search-input], [data-search-row-index]',
        ) ||
        usePreviewSearchStore.getState().preferredSurface === 'canvas'
      ) {
        e.preventDefault();
        focusCanvasSearchInput(canvasId);
        return;
      }

      const directNode = resolveNodeScopeFromElement(
        active?.closest('[data-search-scope="node"]') ?? null,
      );

      let candidateNode: ResolvedNodeScope | null = null;
      if (directNode) {
        candidateNode = directNode;
      } else if (active && isActiveRightPanel(active)) {
        candidateNode = findActivePreviewNodeScope(
          active.closest('[data-preview-group-id]'),
        );
      } else {
        candidateNode = findActivePreviewNodeScope();
      }

      if (candidateNode && canRouteToNodeScope(candidateNode)) {
        if (isBrowserPdfScope(candidateNode.scopeEl)) {
          return;
        }
        if (candidateNode.nodeId) {
          e.preventDefault();
          usePreviewSearchStore.getState().open(candidateNode.nodeId);
          return;
        }
      }

      e.preventDefault();
      focusCanvasSearchInput(canvasId);
    };

    // Capture phase so we win against textarea / contenteditable
    // handlers that might consume Cmd+F for their own purposes.
    window.addEventListener('pointerdown', updatePreferredSurface, true);
    window.addEventListener('focusin', updatePreferredSurface, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', updatePreferredSurface, true);
      window.removeEventListener('focusin', updatePreferredSurface, true);
      window.removeEventListener('keydown', onKeyDown, true);
      usePreviewSearchStore.getState().setPreferredSurface('canvas');
    };
  }, []);
}
