// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { create } from 'zustand';

import { i18n } from '@/i18n';

import { savedBeforeLeaving } from '../../store/canvasStore';
import {
  hasDirtyDataPreviewSessions,
  isDataDraftResolutionHostMounted,
  requestDataDraftResolution,
} from '../../store/dataPreviewDraftStore';
import { useWorkspaceStore } from '../../store/workspaceStore';
import { setDesktopInputFrozen } from '../../utils/desktopInput';
import { isStudioPathname, parseSpaceRoute } from '../../utils/spaceRoute';
import { dismissToast, toast } from '../Common/Toast';
import { leaveSpace } from '../Space/spaceDeparture';

import type { NavigateFunction } from 'react-router-dom';

/**
 * A Workspace switch is in flight, from saving the open Space's edits until
 * the new Workspace is open or the switch fails. It is the one-at-a-time lock
 * for every switch; choosers disable themselves while it is set.
 */
const useSwitchLock = create<{ switching: boolean }>(() => ({
  switching: false,
}));

/** The toast that announced the last switch; a newer switch replaces it. */
let switchedToastId: string | null = null;
/**
 * The (persistent) toast saying the last switch failed. A newer failure
 * replaces it, and a switch that then succeeds, such as a retry from the kept
 * name, takes it down.
 */
let failedToastId: string | null = null;

/**
 * Say a switch failed, in place of any earlier failure still showing. For a
 * switch whose chooser is no longer on screen to say it.
 */
function toastFailure(message: string): void {
  if (failedToastId) dismissToast(failedToastId);
  failedToastId = toast(message, { tone: 'danger' });
}

/**
 * The router root's current route, kept by {@link useWorkspaceSwitchRoute}.
 * Every switch reads it when it starts, so one begun from a toast that
 * outlived its chooser still sees the Space the person has open now. `null`
 * until the router root mounts.
 */
let route: { pathname: string; navigate: NavigateFunction } | null = null;

/**
 * Keep the route every Workspace switch acts on current. Mount exactly once,
 * at the never-unmounting router root (`GlobalModals` does).
 */
export function useWorkspaceSwitchRoute(): void {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  useLayoutEffect(() => {
    route = { pathname, navigate };
  }, [pathname, navigate]);
}

/**
 * Change the signed-in person's current Workspace from inside the app, and
 * say so.
 *
 * - One switch at a time: the `switching` lock is taken before
 *   anything is awaited and held until the switch ends, so a second request
 *   made while a Space's edits are still saving is refused rather than racing
 *   the first. Choosers disable themselves while it is held.
 * - Everything the page still owes the old Workspace lands first, with input
 *   frozen as for sign-out: recordings are stopped and kept, imports and
 *   uploads finish, and every save queue drains ({@link savedBeforeLeaving}),
 *   whether or not a Space is open. If any of it fails, nothing changes.
 * - An open Space or Studio workbench belongs to the Workspace being left, so
 *   the view then leaves it for the Spaces page through the Space navigation
 *   guard, and the Workspace changes only once that view is off screen. If the
 *   guard keeps the person there (a late save failed and they chose to stay),
 *   nothing changes. Only after activation does the view go on to the new
 *   Workspace's home (`/`), so that landing resolves against the new
 *   Workspace rather than the old one.
 * - The header shows the new name as soon as the switch lands, and a toast
 *   names it with a button back to the previous Workspace, which is itself a
 *   switch like any other.
 * - Failures leave the person where they were. `reportFailure` says why: a
 *   chooser shows it beside its own controls, anything else as a toast.
 *
 * Returns whether the switch happened.
 */
async function switchWorkspace(
  change: () => Promise<void>,
  reportFailure: (message: string) => void = toastFailure,
): Promise<boolean> {
  const t = i18n.t.bind(i18n);
  const before = useWorkspaceStore.getState();
  if (before.isSyncing || useSwitchLock.getState().switching) return false;
  useSwitchLock.setState({ switching: true });
  try {
    const previous = before.workspaceId
      ? {
          workspaceId: before.workspaceId,
          name:
            before.workspaceName ??
            before.recentWorkspaces.find(
              (workspace) => workspace.workspaceId === before.workspaceId,
            )?.name ??
            null,
        }
      : null;
    if (hasDirtyDataPreviewSessions() && isDataDraftResolutionHostMounted()) {
      const outcome = await requestDataDraftResolution({ reason: 'close' });
      if (outcome === 'cancelled') return false;
    }
    setDesktopInputFrozen(true);
    if (document.activeElement instanceof HTMLElement)
      document.activeElement.blur();
    let saved: boolean;
    try {
      saved = await savedBeforeLeaving();
    } finally {
      // Thawed before leaving, so the guard's Stay / Discard choice stays
      // usable if a late save fails.
      setDesktopInputFrozen(false);
    }
    if (!saved) {
      reportFailure(t('workspace.unsavedBeforeSwitch'));
      return false;
    }
    // Leave the old Workspace's Space or Studio workbench before it stops
    // being reachable, for a route that does not depend on which Workspace is
    // current.
    const leaving =
      parseSpaceRoute(route?.pathname) || isStudioPathname(route?.pathname)
        ? route
        : null;
    if (leaving && !(await leaveSpace(leaving.navigate, '/spaces')))
      return false;
    try {
      await change();
    } catch (error) {
      console.error('[workspace-switch] Could not open Workspace:', error);
      reportFailure(
        useWorkspaceStore.getState().error ?? t('workspace.switchFailed'),
      );
      return false;
    }
    // Now open the new Workspace's home, unless the person has moved on.
    if (leaving && route?.pathname === '/spaces')
      void route.navigate('/', { replace: true });

    const after = useWorkspaceStore.getState();
    const current = after.recentWorkspaces.find(
      (workspace) => workspace.workspaceId === after.workspaceId,
    );
    const name = after.workspaceName ?? current?.name ?? '';
    if (failedToastId) dismissToast(failedToastId);
    failedToastId = null;
    if (switchedToastId) dismissToast(switchedToastId);
    switchedToastId = toast(
      current?.spaceCount === undefined
        ? t('workspace.switched', { workspace: name })
        : t('workspace.switchedCount', {
            workspace: name,
            count: current.spaceCount,
          }),
      {
        tone: 'success',
        duration: 6_000,
        action:
          previous && previous.workspaceId !== after.workspaceId
            ? {
                label: previous.name
                  ? t('workspace.backTo', { workspace: previous.name })
                  : t('workspace.back'),
                onClick: () =>
                  void switchWorkspace(() =>
                    useWorkspaceStore
                      .getState()
                      .activateRecentWorkspace(previous.workspaceId),
                  ),
              }
            : undefined,
      },
    );
    return true;
  } finally {
    useSwitchLock.setState({ switching: false });
  }
}

/**
 * The Workspace switch actions for a chooser, and whether a switch is in
 * flight (`busy`). See {@link switchWorkspace} for what a switch does.
 * `onFailure` receives why a switch did not happen, for the chooser to show
 * beside its controls. A chooser that is gone by then (Settings was closed
 * while its switch was still running) cannot show it, so it is a toast.
 */
export function useWorkspaceSwitch(showFailure: (message: string) => void) {
  const busy = useSwitchLock((s) => s.switching);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const actions = useMemo(() => {
    const store = () => useWorkspaceStore.getState();
    const onFailure = (message: string) =>
      mounted.current ? showFailure(message) : toastFailure(message);
    return {
      /** Switch to a Workspace the person already has. */
      switchTo: (workspaceId: string) =>
        switchWorkspace(
          () => store().activateRecentWorkspace(workspaceId),
          onFailure,
        ),
      /** Create a named Workspace and switch to it. */
      create: (name: string) =>
        switchWorkspace(() => store().createWorkspace(name), onFailure),
      /** Open a folder as the Home folder, where a Workspace is a folder. */
      openPath: (path: string) =>
        switchWorkspace(() => store().selectWorkspace(path), onFailure),
      /** With named Workspaces: open a Server folder as one's own. */
      openFolder: (path: string) =>
        switchWorkspace(() => store().openFolderWorkspace(path), onFailure),
    };
  }, [showFailure]);
  return { busy, ...actions };
}
