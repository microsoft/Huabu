// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useCallback, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { getElectronBridge } from '../../hooks/useElectron';
import { useSettingsUiStore } from '../../store/settingsUiStore';

/**
 * Location state that asks the Home view to open Settings on the Home folder
 * page. A desktop Space tab cannot change Workspace itself (Home does it,
 * closing every Space tab), so it forwards the request to Home with this
 * state.
 */
export const OPEN_HOME_FOLDER_SETTINGS = 'huabu.openHomeFolderSettings';

/**
 * Open Settings on the Home folder page, where the Workspace is changed. In a
 * desktop Space tab the request goes to the Home view instead.
 */
export function useOpenHomeFolderSettings(): () => void {
  const navigate = useNavigate();
  return useCallback(() => {
    const settings = useSettingsUiStore.getState();
    if (getElectronBridge()?.tabs?.context.role === 'space') {
      settings.close();
      navigate('/spaces', { state: { [OPEN_HOME_FOLDER_SETTINGS]: true } });
      return;
    }
    settings.open('workspace');
  }, [navigate]);
}

/**
 * Act on a request forwarded with {@link OPEN_HOME_FOLDER_SETTINGS}. Mount
 * exactly once, at the never-unmounting router root.
 */
export function useForwardedHomeFolderSettings(): void {
  const location = useLocation();
  const navigate = useNavigate();
  const requested =
    (location.state as Record<string, unknown> | null)?.[
      OPEN_HOME_FOLDER_SETTINGS
    ] === true;
  useEffect(() => {
    if (!requested) return;
    useSettingsUiStore.getState().open('workspace');
    navigate(`${location.pathname}${location.search}${location.hash}`, {
      replace: true,
      state: null,
    });
  }, [requested, navigate, location]);
}
