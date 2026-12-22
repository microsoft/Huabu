// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { FloatingDelayGroup } from '@floating-ui/react';
import {
  createContext,
  lazy,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  createBrowserRouter,
  Navigate,
  Outlet,
  RouterProvider,
} from 'react-router-dom';

import { RATE_LIMITED_EVENT, type RateLimitedEventDetail } from './api/_client';
import { dismissToast, toast, ToastContainer } from './components/Common/Toast';
import { Onboarding } from './components/Onboarding/Onboarding';
import { DesktopCloseOverlay } from './components/Shell/DesktopCloseOverlay';
import { GlobalModals } from './components/Shell/GlobalModals';
import { NativeMenuBridge } from './components/Shell/NativeMenuBridge';
import { WindowChrome } from './components/Shell/WindowChrome';
import { SpaceNavigationGuard } from './components/Space/SpaceNavigationGuard';
import { SpacesPageFrame } from './components/Space/SpacesPageFrame';
import { WorkspaceLanding } from './components/Workspace/WorkspaceLanding';
import { useDesktopContent } from './hooks/useDesktopContent';
import { useDisableBrowserZoom } from './hooks/useDisableBrowserZoom';
import { useInputModeListener } from './hooks/useInputMode';
import CanvasListPage from './pages/CanvasListPage';
import { WorkspaceLoadingScreen } from './pages/WorkspaceLoadingScreen';
import { useOnboardingStore } from './store/onboardingStore';
import { useWorkspaceStore } from './store/workspaceStore';
import { registerAppNavigate } from './utils/appNavigation';

/**
 * Loaded on demand so the editor, PDF and KaTeX vendor chunks — roughly 3 MB
 * of JavaScript that only the canvas needs — stay out of the entry graph.
 * Everything Vite reaches statically from `main.tsx` ends up as a
 * `modulepreload` in `index.html` and must be parsed before the first React
 * paint, which is the single largest contributor to desktop cold-start time.
 */
const CanvasPage = lazy(() => import('./pages/CanvasPage/CanvasPage.tsx'));

const playgroundRoutes = import.meta.env.DEV
  ? [
      {
        path: '/playground/settings-components',
        lazy: async () => ({
          Component: (
            await import('./pages/playground/SettingsComponentsPlaygroundPage')
          ).default,
        }),
      },
      {
        path: '/playground/space-previews',
        lazy: async () => ({
          Component: (
            await import('./pages/playground/SpacePreviewDesignPlaygroundPage')
          ).default,
        }),
      },
      {
        path: '/playground/node-toolbars',
        lazy: async () => ({
          Component: (
            await import('./pages/playground/NodeToolbarPlaygroundPage')
          ).default,
        }),
      },
      {
        path: '/playground/components',
        lazy: async () => ({
          Component: (await import('./pages/playground/ComponentShowcasePage'))
            .default,
        }),
      },
      {
        path: '/playground/tool-calls',
        lazy: async () => ({
          Component: (await import('./pages/playground/ToolCallPlaygroundPage'))
            .default,
        }),
      },
      {
        path: '/playground/question-nodes',
        lazy: async () => ({
          Component: (
            await import('./pages/playground/QuestionDesignPlaygroundPage')
          ).default,
        }),
      },
      {
        path: '/playground/agent-nodes',
        lazy: async () => ({
          Component: (
            await import('./pages/playground/AgentNodePlaygroundPage')
          ).default,
        }),
      },
      {
        path: '/playground/sign-in',
        lazy: async () => ({
          Component: (await import('./pages/playground/SignInPlaygroundPage'))
            .default,
        }),
      },
      {
        path: '/playground/frame-zoom',
        lazy: async () => ({
          Component: (
            await import('./pages/playground/FrameZoomPlaygroundPage')
          ).default,
        }),
      },
      {
        path: '/playground/design',
        lazy: async () => ({
          Component: (
            await import('./pages/playground/FrameDesignPlaygroundPage')
          ).default,
        }),
      },
    ]
  : [];

const chatPerformanceRoutes =
  import.meta.env.DEV ||
  import.meta.env.VITE_CHAT_PERFORMANCE_FIXTURE === 'true'
    ? [
        {
          path: '/playground/chat-performance',
          lazy: async () => ({
            Component: (
              await import('./pages/playground/ChatPerformancePlaygroundPage')
            ).default,
          }),
        },
      ]
    : [];

/**
 * Carries the "still bootstrapping the workspace store" flag from the
 * `App` root down into route elements without forcing the router to
 * rebuild on state change. The router config is built once and frozen
 * (so URL/history aren't lost on every re-render); the components it
 * renders pull this value via context instead of via element props.
 */
const InitialisingContext = createContext(true);

/**
 * Top-level shell rendered as the data router's root layout. Provides
 * the Electron-only custom title bar and the flex container that
 * sizes the page area below it. All child routes render through the
 * `<Outlet />` here.
 *
 * This is also where the canvas-page navigation blocker lives. It
 * MUST be on a never-unmounting component: React.StrictMode double-
 * invokes effects, and react-router's `useBlocker` leaks a stale
 * entry in its internal `blockerFunctions` map on every remount.
 * Putting the blocker on a component that does unmount (e.g. the
 * route-scoped `CanvasPage`) leaves that stale entry pointing at a
 * dead drain handler, which then freezes the *next* navigation. The
 * router-root layout mounts exactly once for the app's lifetime, so
 * the StrictMode-double-mount artifact at startup is harmless — no
 * future unmount means no leak window.
 */
function RootLayout() {
  const { saving: desktopSaving, preparingClose } = useDesktopContent();
  return (
    // `h-full` (not `h-screen`/`100vh`) so the app tracks the *visible*
    // viewport. On mobile Safari `100vh` resolves to the large viewport,
    // overflowing the `overflow: hidden` `#root` (which is `100%` of the
    // visible viewport) and clipping the bottom toolbar. Desktop is
    // unaffected since both values match there.
    <div className="flex h-full flex-col">
      <div inert={preparingClose} className="flex min-h-0 flex-1 flex-col">
        <WindowChrome />
        {/* Bridges the native macOS menu bar to the in-app action
          handlers. Renders nothing off macOS. */}
        <NativeMenuBridge />
        <div className="relative min-h-0 flex-1">
          <Outlet />
        </div>
        {/* App-wide singleton modals (Settings + Keyboard Shortcuts) and
          the global `?` hotkey. Mounted here on the never-unmounting
          router root so every trigger (title-bar gear, floating canvas
          gear, AppMenu, canvas menu) drives one shared instance. */}
        <GlobalModals />
        <SpaceNavigationGuard />
      </div>
      {desktopSaving && <DesktopCloseOverlay />}
    </div>
  );
}

/**
 * Layout-route guard: renders the first-run guide, a dialog, while the guide
 * is running or no Workspace is open. Behind it is the matched child route
 * when a Workspace is open, and the empty frame of the Spaces page when none
 * is; without the guide it is the route via `<Outlet/>` alone. Initialisation
 * is driven by the top-level `App` effect, which also decides whether the
 * guide starts (`onboardingStore`).
 *
 * Without a Workspace, the guide's first step stays mounted from the moment
 * it is needed until one is open, including while the folder it was given is
 * being opened: a failure then lands on the same step, with what was typed
 * still there. A switch begun from inside the app never starts it; that
 * waits on the loading screen.
 */
function WorkspaceGuardLayout() {
  const initialising = useContext(InitialisingContext);
  const isReady = useWorkspaceStore((s) => s.isReady);
  const isSyncing = useWorkspaceStore((s) => s.isSyncing);
  const guide = useOnboardingStore((s) => s.phase);
  const [choosing, setChoosing] = useState(false);
  const needsWorkspace = !initialising && !isReady;
  if (choosing !== needsWorkspace && (needsWorkspace ? !isSyncing : true))
    setChoosing(needsWorkspace);

  if (initialising || guide === 'pending') return <WorkspaceLoadingScreen />;
  const withoutWorkspace = choosing || (needsWorkspace && !isSyncing);
  if (guide === 'guide' || withoutWorkspace)
    // The dialog keeps its place in the tree whatever lies behind it, so a
    // step keeps what was typed while a folder is opened. With no Workspace
    // there is nothing to list, and nothing behind it asks the Server for
    // anything.
    return (
      <>
        {isReady ? <Outlet /> : <SpacesPageFrame inert />}
        <Onboarding />
      </>
    );
  if (!isReady) return <WorkspaceLoadingScreen />;
  return <Outlet />;
}

export default function App() {
  const { t } = useTranslation();
  useInputModeListener();
  useDisableBrowserZoom();

  const init = useWorkspaceStore((s) => s.init);
  const [initialising, setInitialising] = useState(true);
  const rateLimitToastIdRef = useRef<string | null>(null);
  const lastRateLimitToastAtRef = useRef(0);

  useEffect(() => {
    void init().then(
      (ready) => {
        // Whether this is a first launch is known only now.
        useOnboardingStore.getState().begin(ready);
        setInitialising(false);
      },
      () => {
        useOnboardingStore.getState().begin(false);
        setInitialising(false);
      },
    );
  }, [init]);

  useEffect(() => {
    const handleRateLimited = (event: Event) => {
      const now = Date.now();
      if (now - lastRateLimitToastAtRef.current < 5_000) return;
      lastRateLimitToastAtRef.current = now;

      const { retryAfterSeconds } = (
        event as CustomEvent<RateLimitedEventDetail>
      ).detail;
      if (rateLimitToastIdRef.current) {
        dismissToast(rateLimitToastIdRef.current);
      }
      rateLimitToastIdRef.current = toast(
        t('errors.rateLimited', {
          seconds: Math.max(1, Math.ceil(retryAfterSeconds)),
        }),
        {
          tone: 'warning',
          duration: 6_000,
          dismissible: true,
        },
      );
    };
    window.addEventListener(RATE_LIMITED_EVENT, handleRateLimited);
    return () => {
      window.removeEventListener(RATE_LIMITED_EVENT, handleRateLimited);
    };
  }, [t]);

  // Build the data router exactly once for the lifetime of the app.
  // We need a data router (not the legacy `<BrowserRouter>`) so that
  // `useBlocker` inside `CanvasPage` can hold navigation while pending
  // saves drain. Rebuilding the router on every render would remount
  // `RouterProvider` and lose history/URL state, which is why
  // `initialising` is plumbed via `InitialisingContext` above rather
  // than baked into the route elements as props.
  const router = useMemo(
    () =>
      createBrowserRouter([
        {
          element: <RootLayout />,
          children: [
            ...playgroundRoutes,
            ...chatPerformanceRoutes,
            {
              element: <WorkspaceGuardLayout />,
              children: [
                { path: '/', element: <WorkspaceLanding /> },
                { path: '/spaces', element: <CanvasListPage /> },
                {
                  // Shared layout route so switching `/canvas/:canvasId` ⇄
                  // `/studio/:canvasId` keeps the same `CanvasPage` mounted
                  // without re-fetching Space state or dropping active sessions.
                  element: (
                    <Suspense fallback={<WorkspaceLoadingScreen />}>
                      <CanvasPage />
                    </Suspense>
                  ),
                  children: [
                    { path: '/canvas/:canvasId', element: null },
                    { path: '/studio', element: null },
                    { path: '/studio/:canvasId', element: null },
                  ],
                },
                { path: '*', element: <Navigate to="/" replace /> },
              ],
            },
          ],
        },
      ]),
    [],
  );

  useEffect(() => {
    registerAppNavigate((to, options) => void router.navigate(to, options));
    return () => registerAppNavigate(null);
  }, [router]);

  return (
    <InitialisingContext.Provider value={initialising}>
      {/* All <Tooltip> instances opt into this group via `useDelayGroup`,
          which gives them singleton-ish behaviour: opening a new tooltip
          instantly hides any visible peer, and the close delay is shared
          so quick traversals between buttons feel snappy without flicker. */}
      <FloatingDelayGroup delay={{ open: 150, close: 0 }}>
        <RouterProvider router={router} />
        <ToastContainer />
      </FloatingDelayGroup>
    </InitialisingContext.Provider>
  );
}
