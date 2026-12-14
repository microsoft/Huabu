// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { useOnboardingStore } from '../../store/onboardingStore';
import { useSettingsUiStore } from '../../store/settingsUiStore';

/**
 * Location state that asks for the first-run guide to be opened again. The
 * request always travels as a navigation to the Space list: leaving an open
 * Space that way saves it first, and in the desktop app it reaches the Home
 * view, which is the one that shows the guide.
 */
export const REOPEN_ONBOARDING = 'huabu.reopenOnboarding';

/** Open the first-run guide again, from Help. */
export function useReopenOnboarding(): () => void {
  const navigate = useNavigate();
  return useCallback(() => {
    useSettingsUiStore.getState().close();
    navigate('/spaces', { state: { [REOPEN_ONBOARDING]: true } });
  }, [navigate]);
}

/**
 * Act on a request made with {@link REOPEN_ONBOARDING}. Mount exactly once,
 * at the never-unmounting router root.
 */
export function useReopenedOnboarding(): void {
  const location = useLocation();
  const navigate = useNavigate();
  const requested =
    (location.state as Record<string, unknown> | null)?.[REOPEN_ONBOARDING] ===
    true;
  useEffect(() => {
    if (!requested) return;
    useOnboardingStore.getState().reopen();
    navigate(`${location.pathname}${location.search}${location.hash}`, {
      replace: true,
      state: null,
    });
  }, [requested, navigate, location]);
}
