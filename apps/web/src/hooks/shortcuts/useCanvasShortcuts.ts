// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';

import {
  OPEN_SPACE_SHORTCUT_EVENT,
  RENAME_SPACE_SHORTCUT_EVENT,
  type OpenSpaceShortcutDetail,
} from '@/components/Nodes/spacePreview/spaceShortcutEvents';
import { isVideoControlTarget } from '@/components/Nodes/video/videoInteraction';
import {
  resolveCanvasToolShortcut,
  resolveEffectiveCanvasTool,
} from '@/components/Panels/Canvas/canvasInputPolicy';
import { EDIT_EDGE_LABEL_EVENT } from '@/components/Panels/Canvas/edges/LabelledEdge';
import { requestCreateChildSpace } from '@/components/Space/createChildSpaceAction';
import { matchesShortcut } from '@/config/shortcuts';
import { readIsNotMouse, useIsNotMouse } from '@/hooks/useInputMode';
import { useToolStore, type CanvasTool } from '@/store/toolStore';
import { fitCanvasContent } from '@/utils/canvasViewport';
import { pageLifecycle } from '@/utils/pageLifecycle';

import {
  isEditableTarget,
  isOutsideCanvasInteraction,
} from './isEditableTarget';
import { isKeyboardInteractiveTarget } from './isKeyboardInteractiveTarget';
import {
  importFilesAsNodes,
  urlToNodeInput,
  textToNoteNodeInput,
  textToTextNodeInput,
} from '../../handler/canvasCommand/nodeInputBuilders';
import { isSnapSessionActive } from '../../handler/snap/snapSession';
import useCanvasStore from '../../store/canvasStore';
import { useGesturePreviewStore } from '../../store/gesturePreviewStore';
import { useImportPlaceholderStore } from '../../store/importPlaceholderStore';
import {
  parseHuabuClipboard,
  readHuabuClipboardPayload,
  readHuabuClipboardPayloadAsync,
} from '../../utils/io/clipboard';
import { looksLikeUrl } from '../../utils/io/media';

import type { EditEdgeLabelDetail } from '@/components/Panels/Canvas/edges/LabelledEdge';
import type { Edge, Node, ReactFlowInstance } from '@xyflow/react';

/**
 * Refs shared between Canvas rendering and this shortcut hook.
 */
export interface CanvasShortcutRefs {
  rfInstanceRef: MutableRefObject<ReactFlowInstance | null>;
  mousePositionRef: MutableRefObject<{ x: number; y: number }>;
}

export interface UseCanvasShortcutsOptions {
  disabled?: boolean;
  getSuppressedNodes?: () => ReadonlySet<string>;
}

export type { CanvasTool } from '@/store/toolStore';

function hasNativeCopySelection(target: EventTarget | null): boolean {
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  ) {
    return (
      target.selectionStart !== null &&
      target.selectionEnd !== null &&
      target.selectionStart !== target.selectionEnd
    );
  }

  const selection = window.getSelection();
  return !!selection && !selection.isCollapsed;
}

/**
 * All keyboard / paste handling for the canvas, extracted from Canvas.tsx.
 *
 * Registers:
 *  - global mousemove tracker (for paste-at-cursor)
 *  - keydown listener (z-order, delete, undo, redo, frame, select all,
 *    copy, cut, intent)
 *  - paste listener (internal clipboard → files → images → URLs → text)
 *  - Space key: temporarily switch to pan mode while held
 *
 * Returns `{ tool, setTool }` so Canvas can pass it to the toolbar.
 */
export function useCanvasShortcuts(
  refs: CanvasShortcutRefs,
  options: UseCanvasShortcutsOptions = {},
): {
  tool: CanvasTool;
  setTool: (tool: CanvasTool) => void;
  nativePanHeld: boolean;
  readTool: () => CanvasTool;
} {
  const { rfInstanceRef, mousePositionRef } = refs;
  const { disabled = false, getSuppressedNodes } = options;

  const frameSelectedNodes = useCanvasStore((s) => s.frameSelectedNodes);
  const copySelectedNodes = useCanvasStore((s) => s.copySelectedNodes);
  const pasteNodes = useCanvasStore((s) => s.pasteNodes);
  const sendSelectedToOrder = useCanvasStore((s) => s.sendSelectedToOrder);
  const undo = useCanvasStore((s) => s.undo);
  const redo = useCanvasStore((s) => s.redo);
  const deleteNodes = useCanvasStore((s) => s.deleteNodes);
  const disconnectEdges = useCanvasStore((s) => s.disconnectEdges);
  const addNodes = useCanvasStore((s) => s.addNodes);
  const addNode = useCanvasStore((s) => s.addNode);
  const canvasId = useCanvasStore((s) => s.canvasId);

  // --- Tool state (select / lasso / pan) ---
  const pendingNodeType = useToolStore((state) => state.pendingNodeType);
  const mouseToolPreference = useToolStore(
    (state) => state.mouseToolPreference,
  );
  const explicitLassoActive = useToolStore(
    (state) => state.explicitLassoActive,
  );
  const toolIntent = useToolStore((state) => state.toolIntent);
  const isNotMouse = useIsNotMouse();
  const [temporaryPanIntent, setTemporaryPanIntent] = useState<number | null>(
    null,
  );
  const [nativePanHeld, setNativePanHeld] = useState(false);
  const nativePanHeldRef = useRef(false);
  const temporaryPanRef = useRef(false);
  const temporaryPanPointerRef = useRef<number | null>(null);
  const temporaryPanMouseUpPendingRef = useRef(false);
  const spacePressedRef = useRef(false);

  const temporaryPanIntentRef = useRef<number | null>(null);
  const tool = resolveEffectiveCanvasTool(
    { pendingNodeType, mouseToolPreference, explicitLassoActive },
    isNotMouse,
    temporaryPanIntent === toolIntent || nativePanHeld,
  );
  const readTool = useCallback(() => {
    const state = useToolStore.getState();
    return resolveEffectiveCanvasTool(
      state,
      readIsNotMouse(),
      nativePanHeldRef.current ||
        (temporaryPanRef.current &&
          temporaryPanIntentRef.current === state.toolIntent),
    );
  }, []);
  const setTool = useCallback((next: CanvasTool) => {
    const isNotMouse = readIsNotMouse();
    useToolStore
      .getState()
      .chooseCanvasTool(
        resolveCanvasToolShortcut(next, isNotMouse),
        isNotMouse,
      );
  }, []);

  // Space key: temporarily switch to pan mode while held
  useEffect(() => {
    if (disabled) return;

    const restoreTemporaryPan = () => {
      temporaryPanRef.current = false;
      temporaryPanPointerRef.current = null;
      temporaryPanMouseUpPendingRef.current = false;
      spacePressedRef.current = false;
      temporaryPanIntentRef.current = null;
      setTemporaryPanIntent(null);
      nativePanHeldRef.current = false;
      setNativePanHeld(false);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== ' ' || e.repeat || e.defaultPrevented) return;
      if (isOutsideCanvasInteraction(e.target)) return;
      if (e.target instanceof Element && isVideoControlTarget(e.target)) return;
      if (isKeyboardInteractiveTarget(e.target)) return;
      // While a node drag is in flight, Space is reinterpreted as
      // "opt out of auto-reparent" by the snap session (it owns the
      // keydown listener for the duration of the drag). Skip the
      // pan-tool switch so the two interpretations don't fight.
      if (isSnapSessionActive()) return;
      if (readIsNotMouse()) return;
      spacePressedRef.current = true;
      if (resolveEffectiveCanvasTool(useToolStore.getState(), false) === 'pan')
        return;
      e.preventDefault();
      temporaryPanRef.current = true;
      temporaryPanIntentRef.current = useToolStore.getState().toolIntent;
      setTemporaryPanIntent(temporaryPanIntentRef.current);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== ' ') return;
      spacePressedRef.current = false;
      if (
        temporaryPanPointerRef.current === null &&
        !temporaryPanMouseUpPendingRef.current
      ) {
        restoreTemporaryPan();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (isOutsideCanvasInteraction(e.target)) return;
      if (e.button !== 0 || !e.isPrimary || readTool() !== 'pan') return;
      temporaryPanPointerRef.current = e.pointerId;
      if (e.pointerType === 'mouse') {
        nativePanHeldRef.current = true;
        setNativePanHeld(true);
      }
    };
    const onPointerUp = (e: PointerEvent) => {
      if (temporaryPanPointerRef.current !== e.pointerId) return;
      temporaryPanPointerRef.current = null;
      if (e.pointerType !== 'mouse') {
        if (!spacePressedRef.current) restoreTemporaryPan();
        return;
      }
      temporaryPanMouseUpPendingRef.current = true;
    };
    const onMouseUp = (e: MouseEvent) => {
      const recoversHeldNativePan = e.button === 0 && nativePanHeldRef.current;
      if (!temporaryPanMouseUpPendingRef.current && !recoversHeldNativePan)
        return;
      temporaryPanPointerRef.current = null;
      temporaryPanMouseUpPendingRef.current = false;
      nativePanHeldRef.current = false;
      setNativePanHeld(false);
      if (
        !spacePressedRef.current ||
        temporaryPanIntentRef.current !== useToolStore.getState().toolIntent
      )
        restoreTemporaryPan();
    };
    const onPointerCancel = (e: PointerEvent) => {
      if (temporaryPanPointerRef.current !== e.pointerId) return;
      restoreTemporaryPan();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') restoreTemporaryPan();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerCancel, true);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('blur', restoreTemporaryPan);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('blur', restoreTemporaryPan);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      restoreTemporaryPan();
    };
  }, [disabled, readTool]);

  // Prevents double-paste between native paste event and async Clipboard API.
  const pasteHandledRef = useRef(false);

  // --- Shared paste helpers ---
  const getFlowPos = useCallback(() => {
    const instance = rfInstanceRef.current;
    if (!instance) return { x: 0, y: 0 };
    return instance.screenToFlowPosition({
      x: mousePositionRef.current.x,
      y: mousePositionRef.current.y,
    });
  }, [rfInstanceRef, mousePositionRef]);

  /** Upload files and create nodes at the given position. */
  const pasteFiles = useCallback(
    async (files: File[], basePos: { x: number; y: number }) => {
      if (!canvasId) return;
      await importFilesAsNodes(
        files,
        basePos,
        { type: 'user-pasted' },
        canvasId,
        addNodes,
      );
    },
    [addNodes, canvasId],
  );

  /** Paste text content — auto-detect URLs vs plain text. */
  const pasteText = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;

      const lines = trimmed.split('\n').filter((l) => l.trim());
      const allUrls = lines.length > 0 && lines.every((l) => looksLikeUrl(l));

      if (allUrls) {
        const basePos = getFlowPos();
        addNodes(
          lines.map((line, index) => {
            const offset = index * 30;
            return urlToNodeInput(
              line.trim(),
              { x: basePos.x + offset, y: basePos.y + offset },
              { type: 'user-pasted' },
            );
          }),
        );
        return;
      }

      // Plain text → text node for short single-line snippets, otherwise
      // note node. Threshold: trim, no embedded newlines, length < 30.
      // Users can flip the type with one click via the node toolbar.
      const SHORT_TEXT_MAX_LENGTH = 30;
      const isShortSingleLine =
        !trimmed.includes('\n') && trimmed.length < SHORT_TEXT_MAX_LENGTH;
      const builder = isShortSingleLine
        ? textToTextNodeInput
        : textToNoteNodeInput;
      addNode(builder(trimmed, getFlowPos(), { type: 'user-pasted' }));
    },
    [addNode, addNodes, getFlowPos],
  );

  // --- Track mouse position globally so paste can use it ---
  useEffect(() => {
    if (disabled) return;

    const onMouseMove = (e: MouseEvent) => {
      mousePositionRef.current = { x: e.clientX, y: e.clientY };
    };
    window.addEventListener('mousemove', onMouseMove);
    return () => window.removeEventListener('mousemove', onMouseMove);
  }, [disabled, mousePositionRef]);

  // --- Keyboard shortcuts (keydown) ---
  useEffect(() => {
    if (disabled) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const layerHistoryShortcut =
        !e.isComposing &&
        !isEditableTarget(e.target) &&
        e.target instanceof Element &&
        !!e.target.closest('[data-canvas-panel="left"] [role="tree"]') &&
        !e.target.closest('[role="dialog"], [role="menu"], [role="listbox"]') &&
        (matchesShortcut(e, 'edit.undo') || matchesShortcut(e, 'edit.redo'));
      if (isOutsideCanvasInteraction(e.target) && !layerHistoryShortcut) return;
      const key = e.key;
      if (e.target instanceof Element && isVideoControlTarget(e.target)) return;
      const mod = e.metaKey || e.ctrlKey;
      const editable = isEditableTarget(e.target);
      if (
        !editable &&
        !e.isComposing &&
        matchesShortcut(e, 'layer.collectSpace')
      ) {
        e.preventDefault();
        if (!e.repeat) requestCreateChildSpace();
        return;
      }

      if (!editable && !e.isComposing && rfInstanceRef.current) {
        if (matchesShortcut(e, 'view.resetZoom')) {
          e.preventDefault();
          void rfInstanceRef.current.zoomTo(1);
          return;
        }
        const fitAll = matchesShortcut(e, 'view.fitAll');
        if (fitAll || matchesShortcut(e, 'view.fitSelection')) {
          e.preventDefault();
          void fitCanvasContent(
            rfInstanceRef.current,
            fitAll ? 'all' : 'selection',
          );
          return;
        }
      }

      // [ and ] for z-order — no modifier required
      if ((key === '[' || key === '【') && !editable) {
        e.preventDefault();
        sendSelectedToOrder('bottom');
        return;
      }
      if ((key === ']' || key === '】') && !editable) {
        e.preventDefault();
        sendSelectedToOrder('top');
        return;
      }

      // Delete / Backspace — delete selected nodes and edges
      if ((key === 'Delete' || key === 'Backspace') && !editable) {
        e.preventDefault();
        if (hasNativeCopySelection(e.target)) return;
        const {
          nodes: cur,
          edges: curEdges,
          canvasId: currentCanvasId,
        } = useCanvasStore.getState();
        // A selected upload card is removed with the selection: its file is
        // not imported. It is no stored node, so nothing is deleted for it.
        useImportPlaceholderStore.getState().removeSelected(currentCanvasId);
        // When a stroke-level sketch selection is active, StrokeSelectionToolbar
        // owns node + stroke deletion and folds both into one undo entry;
        // skip node deletion here so the same keypress doesn't push a second
        // snapshot. Edges (never part of a stroke lasso) are still handled.
        const hasStrokeSelection =
          Object.keys(useGesturePreviewStore.getState().sketchStrokeSelection)
            .length > 0;
        const selectedNodeIds = hasStrokeSelection
          ? []
          : cur.filter((n) => n.selected).map((n) => n.id);
        const selectedEdgeIds = curEdges
          .filter((edge) => edge.selected)
          .map((edge) => edge.id);
        if (selectedNodeIds.length > 0) {
          deleteNodes(selectedNodeIds, selectedEdgeIds);
        } else if (selectedEdgeIds.length > 0) {
          disconnectEdges(selectedEdgeIds);
        }
        return;
      }

      if (!editable && !e.isComposing && matchesShortcut(e, 'space.rename')) {
        const { nodes, edges } = useCanvasStore.getState();
        const selected = nodes.filter((node) => node.selected);
        if (
          selected.length === 1 &&
          selected[0].type === 'spacePreview' &&
          !edges.some((edge) => edge.selected)
        ) {
          e.preventDefault();
          window.dispatchEvent(
            new CustomEvent(RENAME_SPACE_SHORTCUT_EVENT, {
              detail: { nodeId: selected[0].id },
            }),
          );
        }
        return;
      }

      // Enter — open a selected shortcut or edit the selected edge's label. Canvas elements stay out of
      // the DOM tab order, so selection acts as the keyboard's focus and
      // Enter is the way to descend into it (same pattern as tldraw/FigJam).
      // Requires exactly one edge and no nodes selected, so the target is
      // unambiguous.
      if (
        key === 'Enter' &&
        !mod &&
        !e.altKey &&
        !e.shiftKey &&
        !e.isComposing &&
        !isKeyboardInteractiveTarget(e.target)
      ) {
        const { nodes: cur, edges: curEdges } = useCanvasStore.getState();
        const selectedNodes = cur.filter((node) => node.selected);
        if (
          selectedNodes.length === 1 &&
          selectedNodes[0].type === 'spacePreview' &&
          !curEdges.some((edge) => edge.selected)
        ) {
          e.preventDefault();
          const detail: OpenSpaceShortcutDetail = {
            nodeId: selectedNodes[0].id,
          };
          window.dispatchEvent(
            new CustomEvent(OPEN_SPACE_SHORTCUT_EVENT, { detail }),
          );
          return;
        }
        if (cur.some((n) => n.selected)) return;
        const selectedEdges = curEdges.filter((edge) => edge.selected);
        if (selectedEdges.length !== 1) return;
        e.preventDefault();
        const detail: EditEdgeLabelDetail = { edgeId: selectedEdges[0].id };
        window.dispatchEvent(
          new CustomEvent<EditEdgeLabelDetail>(EDIT_EDGE_LABEL_EVENT, {
            detail,
          }),
        );
        return;
      }

      if (!mod || e.altKey) return;

      const lowerKey = key.toLowerCase();

      // Cmd/Ctrl+Shift+Z → redo (must come before the shift guard)
      if (lowerKey === 'z' && e.shiftKey) {
        if (editable) return;
        e.preventDefault();
        redo();
        return;
      }

      // Cmd/Ctrl + '=' / '+' → zoom in (Shift+= produces '+' on US layouts).
      // Cmd/Ctrl + '-' / '_' → zoom out. Accept both forms so users don't
      // have to think about whether Shift is involved. preventDefault stops
      // the browser from zooming the whole page instead of the canvas.
      if (key === '=' || key === '+') {
        if (editable) return;
        e.preventDefault();
        rfInstanceRef.current?.zoomIn({ duration: 200 });
        return;
      }
      if (key === '-' || key === '_') {
        if (editable) return;
        e.preventDefault();
        rfInstanceRef.current?.zoomOut({ duration: 200 });
        return;
      }

      // Remaining shortcuts require Cmd/Ctrl without Shift
      if (e.shiftKey) return;

      if (lowerKey === 'z') {
        if (editable) return;
        e.preventDefault();
        undo();
      } else if (lowerKey === 'g') {
        if (editable) return;
        e.preventDefault();
        frameSelectedNodes();
      } else if (lowerKey === 'c') {
        // Editors can retain focus after their node is selected. Preserve
        // native copy only when the user has an actual text selection;
        // otherwise copy the selected Canvas nodes.
        if (hasNativeCopySelection(e.target)) return;
        e.preventDefault();
        void copySelectedNodes();
      } else if (lowerKey === 'a') {
        // Typing surfaces keep native "select all text".
        if (editable) return;
        e.preventDefault();
        // Whole nodes replace a stroke-level selection, which would
        // otherwise keep owning Delete and block cut.
        useGesturePreviewStore.getState().clearSketchStrokeSelection();
        const {
          nodes: cur,
          selectNodes,
          canvasId: currentCanvasId,
        } = useCanvasStore.getState();
        const suppressed = getSuppressedNodes?.();
        selectNodes(
          cur
            .filter(
              (n) =>
                !n.hidden && n.selectable !== false && !suppressed?.has(n.id),
            )
            .map((n) => n.id),
          false,
        );
        useImportPlaceholderStore
          .getState()
          .setAllSelected(currentCanvasId, true);
      } else if (lowerKey === 'x') {
        // Cut is destructive, so unlike copy it never reaches through a
        // focused editor or a live text selection: those keep native cut.
        // What may be cut is the store's decision.
        if (editable || hasNativeCopySelection(e.target)) return;
        e.preventDefault();
        void useCanvasStore.getState().cutSelectedNodes();
      } else if (lowerKey === 'v') {
        if (editable) return;

        // Don't preventDefault — let the browser fire the native 'paste'
        // event so we can access clipboardData (files, images, etc.).
        // The native paste handler does all the work.
        // A setTimeout fallback covers the case where no native paste fires.
        pasteHandledRef.current = false;

        void pageLifecycle.run('importing', async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 150));
          if (pasteHandledRef.current) return;

          // Native paste didn't fire — use Clipboard API as fallback
          try {
            const sysPayload = await readHuabuClipboardPayloadAsync();

            // Check for serialized canvas nodes
            const parsed = parseHuabuClipboard(sysPayload);
            if (parsed) {
              pasteNodes(
                getFlowPos(),
                parsed.nodes as Node[],
                parsed.edges as Edge[],
                parsed.srcCanvasId,
              );
              return;
            }

            // Try images via clipboard.read()
            try {
              const items = await navigator.clipboard.read();
              for (const item of items) {
                const imgType = item.types.find((t) => t.startsWith('image/'));
                if (imgType) {
                  const blob = await item.getType(imgType);
                  const file = new File([blob], 'pasted-image', {
                    type: imgType,
                  });
                  await pasteFiles([file], getFlowPos());
                  return;
                }
              }
            } catch {
              // clipboard.read() not available
            }

            // Plain text / URLs
            const trimmed = sysPayload?.trim();
            if (trimmed) {
              pasteText(trimmed);
            }
          } catch {
            // Clipboard API denied
          }
        });
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    disabled,
    getSuppressedNodes,
    frameSelectedNodes,
    copySelectedNodes,
    pasteNodes,
    sendSelectedToOrder,
    undo,
    redo,
    deleteNodes,
    disconnectEdges,
    mousePositionRef,
    getFlowPos,
    pasteFiles,
    pasteText,
    rfInstanceRef,
  ]);

  // --- Native paste event listener ---
  // Handles paste when the browser fires a native paste event, which gives
  // access to clipboardData (files, images, etc.).
  useEffect(() => {
    if (disabled) return;

    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || isOutsideCanvasInteraction(e.target)) return;
      if (isEditableTarget(e.target)) return;

      const dt = e.clipboardData;
      if (!dt) return;

      // Signal that native paste is handling it (prevents async fallback)
      pasteHandledRef.current = true;

      const text = dt.getData('text/plain');

      // Check for serialized canvas nodes. Single-image copies carry the
      // payload in `text/html` and keep `text/plain` human-readable, so the
      // payload has to be read through the helper rather than from `text`.
      const parsed = parseHuabuClipboard(readHuabuClipboardPayload(dt));
      if (parsed) {
        e.preventDefault();
        pasteNodes(
          getFlowPos(),
          parsed.nodes as Node[],
          parsed.edges as Edge[],
          parsed.srcCanvasId,
        );
        return;
      }

      // Files (e.g. dragged from Finder)
      const files = Array.from(dt.files);
      if (files.length > 0) {
        e.preventDefault();
        void pasteFiles(files, getFlowPos());
        return;
      }

      // Image item
      const imageItem = Array.from(dt.items).find((item) =>
        item.type.startsWith('image/'),
      );
      if (imageItem) {
        const blob = imageItem.getAsFile();
        if (blob) {
          e.preventDefault();
          const file = new File([blob], 'pasted-image', {
            type: imageItem.type,
          });
          void pasteFiles([file], getFlowPos());
          return;
        }
      }

      // Text (URLs or plain text)
      const trimmed = text?.trim();
      if (!trimmed) return;
      e.preventDefault();
      pasteText(trimmed);
    };

    window.addEventListener('paste', onPaste, true);
    return () => window.removeEventListener('paste', onPaste, true);
  }, [disabled, getFlowPos, pasteFiles, pasteText, pasteNodes]);

  return { tool, setTool, nativePanHeld, readTool };
}
