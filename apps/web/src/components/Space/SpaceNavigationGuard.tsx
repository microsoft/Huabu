// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker, useLocation } from 'react-router-dom';

import { Button } from '@/components/Common/Button';
import { Loading } from '@/components/Common/Loading';
import { Modal } from '@/components/Common/Modal';
import { toast } from '@/components/Common/Toast';
import {
  getElectronBridge,
  requireDesktopTabSuccess,
} from '@/hooks/useElectron';
import useCanvasStore, {
  discardPendingSaves,
  drainPendingSaves,
} from '@/store/canvasStore';
import {
  hasDirtyDataPreviewSessions,
  isDataDraftResolutionHostMounted,
  requestDataDraftResolution,
  UnsavedDataDraftError,
} from '@/store/dataPreviewDraftStore';
import {
  discardPooledSpaceSaves,
  drainPooledSpaceSaves,
  hasUnsavedPooledSpaceEdits,
} from '@/store/pooledSpaceSaveBridge';
import { desktopNavigation } from '@/utils/desktopNavigation';
import { isStudioPathname, parseSpaceRoute } from '@/utils/spaceRoute';

import { settleDepartures } from './spaceDeparture';

interface FailedDepartureTarget {
  primaryCanvasId: string | null;
  includePooled: boolean;
}

/** Keep mounted in the router root so the blocker survives route changes. */
export function SpaceNavigationGuard() {
  const { t } = useTranslation();
  const tabs = getElectronBridge()?.tabs;
  const { pathname } = useLocation();
  const stayRef = useRef<HTMLButtonElement>(null);
  const savingDialog = useRef<HTMLDialogElement>(null);
  const discarding = useRef(false);
  const [isDraining, setIsDraining] = useState(false);
  const [isDiscarding, setIsDiscarding] = useState(false);
  const [failedDeparture, setFailedDeparture] =
    useState<FailedDepartureTarget | null>(null);
  const [discardError, setDiscardError] = useState(false);
  useLayoutEffect(() => {
    if (!isDraining) return;
    const dialog = savingDialog.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, [isDraining]);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (desktopNavigation(tabs?.context, nextLocation) !== null) return true;
    const currentSpace = parseSpaceRoute(currentLocation.pathname);
    const currentIsStudio = isStudioPathname(currentLocation.pathname);
    if (!currentSpace && !currentIsStudio) return false;
    if (currentLocation.pathname === nextLocation.pathname) return false;
    const nextSpace = parseSpaceRoute(nextLocation.pathname);
    const nextIsStudio = isStudioPathname(nextLocation.pathname);
    // Switching `/canvas/:id` ⇄ `/studio/:id` stays on the same loaded Space.
    if (
      currentSpace &&
      nextSpace &&
      currentSpace.canvasId === nextSpace.canvasId
    ) {
      return false;
    }
    // Navigating between `/studio` and `/studio/:id` keeps Studio mounted; only
    // block if replacing a loaded primary Space or leaving Studio altogether.
    if (!currentSpace && currentIsStudio) {
      const loadedCanvasId = useCanvasStore.getState().canvasId;
      if (nextIsStudio) {
        return Boolean(
          loadedCanvasId && nextSpace && nextSpace.canvasId !== loadedCanvasId,
        );
      }
      return (
        Boolean(loadedCanvasId) ||
        hasUnsavedPooledSpaceEdits() ||
        hasDirtyDataPreviewSessions()
      );
    }
    return true;
  });
  // Off a Space: whoever asked to leave it may go on.
  useEffect(() => {
    if (!parseSpaceRoute(pathname) && !isStudioPathname(pathname)) {
      settleDepartures(true);
    }
  }, [pathname]);
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    const target = desktopNavigation(tabs?.context, blocker.location);
    if (tabs && target) {
      void tabs
        .open(target)
        .then(requireDesktopTabSuccess)
        .catch((error: unknown) => {
          console.error('[desktop-tabs] Could not open Space:', error);
          toast(error instanceof Error ? error.message : String(error), {
            tone: 'danger',
          });
        })
        .finally(() => {
          // The Space stays here; another tab opens the target.
          blocker.reset?.();
          settleDepartures(false);
        });
      return;
    }
    let cancelled = false;
    const abortController = new AbortController();
    const canvasId = useCanvasStore.getState().canvasId;
    const leavingStudio = !isStudioPathname(blocker.location.pathname);
    const hasDepartingDirtyDrafts = () =>
      leavingStudio
        ? hasDirtyDataPreviewSessions()
        : Boolean(canvasId) && hasDirtyDataPreviewSessions(canvasId);
    setIsDraining(false);
    setFailedDeparture(null);
    setDiscardError(false);
    let timer: number | undefined;
    void (async () => {
      if (hasDepartingDirtyDrafts() && isDataDraftResolutionHostMounted()) {
        const outcome = await requestDataDraftResolution({
          reason: 'close',
          ...(leavingStudio ? {} : { canvasId }),
          signal: abortController.signal,
        });
        if (cancelled) return;
        if (outcome === 'cancelled') {
          blocker.reset?.();
          settleDepartures(false);
          return;
        }
      }
      timer = window.setTimeout(() => {
        if (!cancelled) setIsDraining(true);
      }, 150);
      let saved = false;
      try {
        if (hasDepartingDirtyDrafts()) {
          throw new UnsavedDataDraftError();
        }
        if (canvasId) {
          await drainPendingSaves(canvasId);
        }
        await drainPooledSpaceSaves();
        saved = true;
      } catch (error) {
        console.error('Space navigation blocked by unsaved changes:', error);
        if (!cancelled) {
          setFailedDeparture({
            primaryCanvasId: canvasId || null,
            includePooled: leavingStudio,
          });
        }
      } finally {
        window.clearTimeout(timer);
        if (!cancelled) setIsDraining(false);
      }
      if (saved && !cancelled) blocker.proceed();
    })();
    return () => {
      cancelled = true;
      abortController.abort();
      window.clearTimeout(timer);
    };
  }, [blocker, tabs]);

  const stay = () => {
    if (discarding.current) return;
    setFailedDeparture(null);
    if (blocker.state === 'blocked') blocker.reset();
    settleDepartures(false);
  };
  const discard = async () => {
    if (
      discarding.current ||
      failedDeparture === null ||
      blocker.state !== 'blocked'
    )
      return;
    discarding.current = true;
    setIsDiscarding(true);
    setDiscardError(false);
    try {
      if (failedDeparture.primaryCanvasId) {
        await discardPendingSaves(failedDeparture.primaryCanvasId);
      }
      if (failedDeparture.includePooled) {
        await discardPooledSpaceSaves();
      }
      setFailedDeparture(null);
      blocker.proceed();
    } catch (error) {
      console.error('Failed to discard Space changes:', error);
      setDiscardError(true);
    } finally {
      discarding.current = false;
      setIsDiscarding(false);
    }
  };

  return (
    <>
      {isDraining && (
        // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-redundant-roles -- Capture-phase shortcut guards require an explicit dialog role; bubbling is also isolated.
        <dialog
          ref={savingDialog}
          role="dialog"
          aria-label={t('app.savingCanvas')}
          className="bg-surface fixed inset-0 m-0 h-full max-h-none w-full max-w-none border-0 p-0"
          onCancel={(event) => event.preventDefault()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <Loading
            variant="brand"
            layout="overlay"
            size="md"
            message={t('app.savingCanvas')}
          />
        </dialog>
      )}
      <Modal
        isOpen={failedDeparture !== null && blocker.state === 'blocked'}
        title={t('app.unsavedChangesTitle')}
        description={t('app.unsavedChangesDescription')}
        initialFocusRef={stayRef}
        onClose={stay}
        closeOnEscape={!isDiscarding}
        closeOnBackdropClick={!isDiscarding}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              ref={stayRef}
              variant="outline"
              disabled={isDiscarding}
              onClick={stay}
            >
              {t('app.stayInSpace')}
            </Button>
            <Button
              tone="danger"
              disabled={isDiscarding}
              onClick={() => void discard()}
            >
              {isDiscarding && <Loading layout="inline" size="sm" />}
              {t('app.discardAndLeave')}
            </Button>
          </div>
        }
      >
        {discardError && (
          <p role="alert" className="text-danger-fg mt-3 text-sm">
            {t('app.discardFailed')}
          </p>
        )}
      </Modal>
    </>
  );
}
