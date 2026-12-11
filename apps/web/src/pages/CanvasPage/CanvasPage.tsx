// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ArrowLeft } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams, useNavigate, useLocation, Link } from 'react-router-dom';

import { dismissMoveSuccessToasts } from '@/components/Space/moveNodesToSpace';
import { SpaceActions } from '@/components/Space/SpaceActions';
import { CenterArea } from '@/pages/CanvasPage/CenterArea.tsx';
import { MainLayout } from '@/pages/CanvasPage/MainLayout.tsx';
import { usePanelStore } from '@/store/panelStore';
import { resolveWorkspaceScopedCanvasId } from '@/store/previewWorkspace/model';
import {
  selectActiveTab,
  usePreviewWorkspaceStore,
} from '@/store/previewWorkspace/store';
import { ensureSpaceLoaded } from '@/store/spaceDocumentStore';
import {
  activateNodeTarget,
  isLocateOnlyNavigation,
  openNodePreview,
  shouldDeferNodeDeepLinkActivation,
} from '@/utils/activateNodeTarget';
import { fitNodesOnCanvas } from '@/utils/canvasViewport';
import { readNodeDeepLinkIntent } from '@/utils/nodeDeepLink';
import {
  buildSpacePath,
  isMobileViewport,
  isStudioPathname,
  type SpaceView,
} from '@/utils/spaceRoute';

import { Loading } from '../../components/Common/Loading';
import { toast } from '../../components/Common/Toast';
import { MoveSelectionPopover } from '../../components/Panels/Canvas/MoveSelectionPopover';
import { CanvasSidebar } from '../../components/Panels/CanvasSidebar';
import { CanvasHeader } from '../../components/Panels/Header/CanvasHeader.tsx';
import { PreviewWorkspacePanel } from '../../components/Panels/PreviewWorkspace/PreviewWorkspacePanel';
import { useGlobalSearchHotkey } from '../../hooks/useGlobalSearchHotkey';
import { useTurnNotices } from '../../hooks/useTurnNotices';
import { useTrackCanvasAttention } from '../../store/canvasAttentionStore';
import useStore from '../../store/canvasStore';
import { useCanvasSyncStore } from '../../store/canvasSyncStore';
import { useChatStore } from '../../store/chatStore';
import { useGesturePreviewStore } from '../../store/gesturePreviewStore';
import { openPreviewNode } from '../../store/previewWorkspace/actions';
import { useShortcutsUiStore } from '../../store/shortcutsUiStore';
import { useToolStore } from '../../store/toolStore';
import { useWorkspaceStore } from '../../store/workspaceStore';

type NewCanvasPlacementIntent = {
  canvasId: string;
  nodeType: 'note' | 'sketch';
};

function readPreviewNodeIntent(
  state: unknown,
  routeCanvasId: string | undefined,
): string | null {
  if (!routeCanvasId || typeof state !== 'object' || state === null)
    return null;
  const intent = (state as Record<string, unknown>)['previewNode'];
  if (typeof intent !== 'object' || intent === null) return null;
  const candidate = intent as Record<string, unknown>;
  return candidate['canvasId'] === routeCanvasId &&
    typeof candidate['nodeId'] === 'string'
    ? candidate['nodeId']
    : null;
}

function readNewCanvasPlacementIntent(
  state: unknown,
  routeCanvasId: string | undefined,
): NewCanvasPlacementIntent | null {
  if (!routeCanvasId || typeof state !== 'object' || state === null) {
    return null;
  }

  const placement = (state as Record<string, unknown>)['newCanvasPlacement'];
  if (typeof placement !== 'object' || placement === null) return null;

  const candidate = placement as Record<string, unknown>;
  const nodeType = candidate['nodeType'];
  if (
    candidate['canvasId'] !== routeCanvasId ||
    (nodeType !== 'note' && nodeType !== 'sketch')
  ) {
    return null;
  }

  return { canvasId: routeCanvasId, nodeType };
}

/**
 * Page component for a single canvas.
 * Reads the `canvasId` from the URL and loads / switches the canvas accordingly.
 */
export default function CanvasPage() {
  const { t } = useTranslation();
  const { canvasId } = useParams<{ canvasId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  useTurnNotices(canvasId);
  const switchCanvas = useStore((s) => s.switchCanvas);
  const loadCanvas = useStore((s) => s.loadCanvas);
  const isLoading = useStore((s) => s.isLoading);
  const canvasNotFound = useStore((s) => s.canvasNotFound);
  const refreshSpaceTitles = useWorkspaceStore((s) => s.refreshSpaceTitles);
  const workspaceId = useWorkspaceStore((s) => s.workspaceId);
  const spaceTitlesReadyKey = useWorkspaceStore(
    (s) => `${s.isReady}:${s.isSyncing}:${s.spaceTitlesStatus}`,
  );
  useLayoutEffect(() => dismissMoveSuccessToasts, [canvasId, workspaceId]);
  const nodeCount = useStore((s) => s.nodes.length);
  const isStudioRoute = isStudioPathname(location.pathname);
  const previousStudioRouteRef = useRef<boolean | null>(null);

  useLayoutEffect(() => {
    const previous = previousStudioRouteRef.current;
    const panel = usePanelStore.getState();
    if (isStudioRoute) {
      if (previous !== true || !panel.isStudio) {
        panel.enterStudio({ openSidebar: !isMobileViewport() });
      }
      usePreviewWorkspaceStore
        .getState()
        .loadForStudio(workspaceId ?? '', canvasId ?? '');
      for (const tab of Object.values(
        usePreviewWorkspaceStore.getState().workspace.tabs,
      )) {
        if (tab.target.kind === 'node' && tab.target.canvasId) {
          void ensureSpaceLoaded(tab.target.canvasId);
        }
      }
    } else if (previous === true || panel.isStudio) {
      panel.exitStudio({ collapseRightIfEmpty: false });
      if (canvasId) {
        const chatThreadId = useChatStore.getState().threadMap[canvasId];
        usePreviewWorkspaceStore
          .getState()
          .loadForCanvas(canvasId, { chatThreadId });
      }
    }
    previousStudioRouteRef.current = isStudioRoute;
  }, [canvasId, isStudioRoute, workspaceId]);

  useEffect(
    () => () => {
      usePreviewWorkspaceStore.getState().flush();
      if (usePanelStore.getState().isStudio) {
        usePanelStore.getState().exitStudio();
      }
    },
    [],
  );

  const handleSwitchSpaceView = useCallback(
    (targetView: SpaceView) => {
      if (targetView === 'studio') {
        navigate(canvasId ? buildSpacePath(canvasId, 'studio') : '/studio');
        return;
      }
      const activeTargetCanvasId = selectActiveTab(
        usePreviewWorkspaceStore.getState(),
      )?.target.canvasId;
      const targetCanvasId =
        activeTargetCanvasId ||
        canvasId ||
        resolveWorkspaceScopedCanvasId(useStore.getState(), workspaceId);
      if (targetCanvasId) {
        navigate(buildSpacePath(targetCanvasId, 'canvas'));
      } else {
        navigate('/spaces');
      }
    },
    [canvasId, navigate, workspaceId],
  );
  // Subscribed so the very first render can detect a mismatch between the
  // URL canvas and whatever (stale or empty) canvas is currently in the
  // store — without this we'd flash the previous canvas's `MainLayout`
  // for one synchronous frame before the mount effect below kicks
  // `loadCanvas` and flips `isLoading` on.
  const storeCanvasId = useStore((s) => s.canvasId);
  const storeCanvasWorkspaceId = useStore((s) => s.canvasWorkspaceId ?? null);
  useLayoutEffect(() => {
    if (!isStudioRoute || isLoading || storeCanvasId !== canvasId) return;
    const canvas = useStore.getState();
    const hasSelectedNodes = canvas.nodes.some((node) => node.selected);
    const hasSelectedEdges = canvas.edges.some((edge) => edge.selected);
    if (hasSelectedNodes || hasSelectedEdges) {
      canvas._setStateRaw({
        ...(hasSelectedNodes
          ? {
              nodes: canvas.nodes.map((node) =>
                node.selected ? { ...node, selected: false } : node,
              ),
            }
          : {}),
        ...(hasSelectedEdges
          ? {
              edges: canvas.edges.map((edge) =>
                edge.selected ? { ...edge, selected: false } : edge,
              ),
            }
          : {}),
      });
    }
    const strokeSelection =
      useGesturePreviewStore.getState().sketchStrokeSelection;
    if (Object.keys(strokeSelection).length > 0) {
      useGesturePreviewStore.getState().clearSketchStrokeSelection();
    }
  }, [canvasId, isLoading, isStudioRoute, storeCanvasId]);
  const rfInstance = useStore((s) => s.rfInstance);
  const previewCanvasId = usePreviewWorkspaceStore((s) => s.canvasId);
  const isPreviewFullscreen = usePanelStore((s) => s.isPreviewFullscreen);
  const initialised = useRef(false);
  const newCanvasPlacementRef = useRef<NewCanvasPlacementIntent | null>(null);
  const previewNodeIntentRef = useRef<string | null>(null);
  const consumedDeepLinkActivationRef = useRef<string | null>(null);
  const setPendingNodeType = useToolStore((s) => s.setPendingNodeType);
  const isShortcutsOpen = useShortcutsUiStore((s) => s.isOpen);
  // Cmd+F / Ctrl+F → focus the canvas-wide search input in the
  // left layer panel (or, when focus is inside the expanded
  // preview, the in-preview find bar).
  useGlobalSearchHotkey();

  // Canvas floating chrome steps aside while the user works in the chat
  // panel, an expanded node, or the layer panel. Tracked here rather than
  // inside `Canvas` because the surfaces being arbitrated between are
  // siblings of the canvas, not children of it.
  useTrackCanvasAttention();

  // Real-time sync: subscribe to server-pushed canvas mutations (e.g. an
  // ACP agent writing via the reachback `/execute` route) for the loaded
  // canvas so the frontend auto-refreshes. Keyed on the store's canvasId
  // so we (re)connect once a canvas is actually loaded / switched.
  const syncCanvasId = canvasId
    ? storeCanvasId
    : resolveWorkspaceScopedCanvasId(
        { canvasId: storeCanvasId, canvasWorkspaceId: storeCanvasWorkspaceId },
        workspaceId,
      );
  const connectSync = useCanvasSyncStore((s) => s.connect);
  const disconnectSync = useCanvasSyncStore((s) => s.disconnect);
  useEffect(() => {
    if (!syncCanvasId) return;
    connectSync(syncCanvasId);
    return () => disconnectSync();
  }, [syncCanvasId, connectSync, disconnectSync]);

  // A create action carries a one-shot placement intent through router state.
  // Capture it before loading, then immediately remove it from browser history
  // so refresh/back navigation cannot arm Note placement again.
  useEffect(() => {
    const placement = readNewCanvasPlacementIntent(location.state, canvasId);
    const previewNodeId = readPreviewNodeIntent(location.state, canvasId);
    if (!placement && !previewNodeId) {
      if (newCanvasPlacementRef.current?.canvasId !== canvasId) {
        newCanvasPlacementRef.current = null;
      }
      return;
    }

    if (placement) newCanvasPlacementRef.current = placement;
    if (previewNodeId) previewNodeIntentRef.current = previewNodeId;
    const remainingState = { ...location.state };
    delete remainingState.newCanvasPlacement;
    delete remainingState.previewNode;
    navigate(`${location.pathname}${location.search}${location.hash}`, {
      replace: true,
      state: Object.keys(remainingState).length ? remainingState : null,
    });
  }, [canvasId, location, navigate]);

  useEffect(() => {
    const state: unknown = location.state;
    if (!state || typeof state !== 'object' || !('focusNodeIds' in state))
      return;
    const ids = state.focusNodeIds;
    if (
      !Array.isArray(ids) ||
      !ids.every((id): id is string => typeof id === 'string') ||
      !('workspaceId' in state) ||
      state.workspaceId !== workspaceId ||
      storeCanvasId !== canvasId ||
      isLoading
    )
      return;
    const consumeIntent = () => {
      const remainingState = { ...state };
      delete remainingState.focusNodeIds;
      navigate(`${location.pathname}${location.search}${location.hash}`, {
        replace: true,
        state: remainingState,
      });
    };
    if (isStudioRoute) {
      const canvas = useStore.getState();
      if (canvas.canvasId !== canvasId) return;
      const nodesById = new Map(canvas.nodes.map((node) => [node.id, node]));
      const targets = ids.filter((id) => nodesById.has(id));
      if (
        targets.some((targetId) =>
          shouldDeferNodeDeepLinkActivation(targetId, { openPreview: true }),
        )
      ) {
        return;
      }
      if (targets.length > 0) {
        useStore.setState({ pendingRevealNodeIds: targets });
        let anyPreviewOpened = false;
        for (const targetId of targets) {
          const targetNode = nodesById.get(targetId);
          if (
            targetNode &&
            openNodePreview(targetNode, { markReadIntent: false })
          ) {
            anyPreviewOpened = true;
          }
        }
        usePanelStore
          .getState()
          .requestLayerLocate(targets[0], { open: !anyPreviewOpened });
      } else {
        toast(t('canvasPage.nodeTargetUnavailable'), { tone: 'warning' });
      }
      consumeIntent();
      return;
    }
    if (isPreviewFullscreen) {
      consumeIntent();
      return;
    }
    if (!rfInstance) return;
    const frame = requestAnimationFrame(() => {
      const canvas = useStore.getState();
      if (canvas.canvasId !== canvasId) return;
      const available = new Set(canvas.nodes.map((node) => node.id));
      const targets = ids.filter((id) => available.has(id));
      if (targets.length > 0) {
        canvas.selectNodes(targets, false);
        canvas.canvasWrapper?.focus({ preventScroll: true });
        void fitNodesOnCanvas(rfInstance, targets, 0.15, 1);
      } else {
        toast(t('canvasPage.nodeTargetUnavailable'), { tone: 'warning' });
      }
      consumeIntent();
    });
    return () => cancelAnimationFrame(frame);
  }, [
    canvasId,
    isLoading,
    isPreviewFullscreen,
    isStudioRoute,
    location,
    navigate,
    previewCanvasId,
    rfInstance,
    spaceTitlesReadyKey,
    storeCanvasId,
    t,
    workspaceId,
  ]);

  useEffect(() => {
    const nodeId = previewNodeIntentRef.current;
    if (!nodeId || storeCanvasId !== canvasId || isLoading) return;
    previewNodeIntentRef.current = null;
    if (useStore.getState().nodes.some((node) => node.id === nodeId)) {
      openPreviewNode(nodeId);
    }
  }, [canvasId, isLoading, storeCanvasId]);

  useEffect(() => {
    const intent = readNodeDeepLinkIntent(location.search);
    if (intent.kind === 'none') {
      consumedDeepLinkActivationRef.current = null;
      return;
    }

    if (
      !canvasId ||
      storeCanvasId !== canvasId ||
      (!isStudioRoute && previewCanvasId !== canvasId) ||
      isLoading
    ) {
      return;
    }

    const activation = `${location.key}\0${canvasId}\0${location.search}`;
    if (consumedDeepLinkActivationRef.current === activation) return;

    if (intent.kind === 'invalid') {
      consumedDeepLinkActivationRef.current = activation;
      toast(t('canvasPage.nodeTargetUnavailable'), { tone: 'warning' });
      return;
    }

    // A document link that crossed Spaces only locates, and must not pull the
    // user out of fullscreen; URL entry on `/canvas/:id` leaves transient
    // fullscreen and opens a preview, while `/studio/:id` stays in Studio.
    const locateOnly = isLocateOnlyNavigation(location.state);
    if (isPreviewFullscreen && !locateOnly && !isStudioRoute) {
      usePanelStore.getState().setPreviewFullscreen(false);
      return;
    }
    if (!rfInstance && !isPreviewFullscreen && !isStudioRoute) return;
    if (
      shouldDeferNodeDeepLinkActivation(intent.nodeId, {
        openPreview: !locateOnly,
      })
    ) {
      return;
    }

    consumedDeepLinkActivationRef.current = activation;
    activateNodeTarget(intent.nodeId, { openPreview: !locateOnly });
  }, [
    canvasId,
    isLoading,
    isPreviewFullscreen,
    isStudioRoute,
    location.key,
    location.search,
    location.state,
    previewCanvasId,
    rfInstance,
    spaceTitlesReadyKey,
    storeCanvasId,
    t,
  ]);

  useEffect(() => {
    if (!canvasId) {
      if (!isStudioRoute) {
        navigate('/', { replace: true });
      }
      return;
    }

    // On first mount, use loadCanvas; on subsequent canvas ID changes
    // use switchCanvas (which flushes the previous canvas's autosave).
    // We compare against the store's `canvasId` (already subscribed
    // above) instead of carrying a separate ref — the subscription
    // makes any local mirror redundant.
    if (!initialised.current) {
      initialised.current = true;
      void loadCanvas(canvasId);
    } else if (canvasId !== storeCanvasId) {
      void switchCanvas(canvasId);
    }
  }, [
    canvasId,
    isStudioRoute,
    storeCanvasId,
    loadCanvas,
    switchCanvas,
    navigate,
  ]);

  useEffect(() => {
    if (!canvasId && !isStudioRoute) return;
    const refresh = () => void refreshSpaceTitles();
    refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener('workspace-changed', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      window.removeEventListener('workspace-changed', refresh);
    };
  }, [canvasId, isStudioRoute, refreshSpaceTitles]);

  // Only a newly created canvas may opt into its input-appropriate creation
  // tool (Note for mouse, Sketch for pen/finger).
  // Waiting for the matching canvas to finish loading avoids treating the
  // store's transient empty array as real content, while consuming the ref
  // prevents deletion-to-empty or later rerenders from re-arming the tool.
  useEffect(() => {
    const placement = newCanvasPlacementRef.current;
    if (
      !placement ||
      placement.canvasId !== canvasId ||
      storeCanvasId !== canvasId ||
      isLoading
    ) {
      return;
    }

    // Consume on the first completed matching load even if the server ever
    // starts seeding new canvases. Otherwise deleting seeded content later
    // could incorrectly re-arm this one-shot default.
    newCanvasPlacementRef.current = null;
    if (canvasNotFound || nodeCount !== 0) return;
    setPendingNodeType(placement.nodeType);
  }, [
    canvasId,
    storeCanvasId,
    isLoading,
    canvasNotFound,
    nodeCount,
    setPendingNodeType,
  ]);

  // Pending save drains when leaving the canvas page are handled by the
  // navigation blocker in `RootLayout` (which lives in the data router and
  // never unmounts), not here — putting the blocker on this component would
  // leak stale entries under React.StrictMode and freeze later navigations.

  // Treat any mismatch between the URL canvas and the store canvas as a
  // loading state — covers the gap between this page mounting and the
  // effect above calling `loadCanvas`/`switchCanvas` (which is what
  // actually sets `isLoading: true`). Showing the loading surface immediately
  // also avoids a half-rendered `MainLayout` of the previous canvas
  // flashing on click-through from the canvas list.
  if (canvasId && (isLoading || storeCanvasId !== canvasId)) {
    return (
      <Loading
        defer
        variant="brand"
        layout="block"
        size="md"
        message={t('status.loadingProgress')}
      />
    );
  }

  if (canvasId && canvasNotFound) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4">
        <div className="text-center">
          <h2 className="text-fg-default text-lg font-semibold">
            {t('canvasPage.notFoundTitle')}
          </h2>
          <p className="text-fg-subtle mt-1 text-sm">
            {t('canvasPage.notFoundDescription')}
          </p>
        </div>
        <Link
          to="/spaces"
          className="bg-inverse text-fg-inverse hover:bg-inverse/90 inline-flex items-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium transition-colors"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('canvasPage.backToList')}
        </Link>
      </div>
    );
  }

  return (
    <>
      <SpaceActions />
      <MoveSelectionPopover />
      <MainLayout
        header={<CanvasHeader />}
        leftPanel={<CanvasSidebar />}
        rightPanel={<PreviewWorkspacePanel />}
        isStudio={isStudioRoute}
        spaceView={isStudioRoute ? 'studio' : 'canvas'}
        onSwitchSpaceView={handleSwitchSpaceView}
      >
        <CenterArea canvasShortcutsDisabled={isShortcutsOpen} />
      </MainLayout>
    </>
  );
}
