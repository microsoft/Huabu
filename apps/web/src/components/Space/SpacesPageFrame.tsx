// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useTranslation } from 'react-i18next';

import { APP_NAME } from '../../config/app';
import { getElectronBridge, isElectron } from '../../hooks/useElectron';
import { AppMenu } from '../Panels/Header/AppMenu';
import { Header } from '../Panels/Header/Header';

import type { ReactNode } from 'react';

interface SpacesPageFrameProps {
  /** Beside the application's name in the browser header. */
  headerExtra?: ReactNode;
  /** The heading row's controls: search, import, create. */
  actions?: ReactNode;
  /** Popovers and dialogs the page owns, kept out of its scrolling content. */
  overlays?: ReactNode;
  /** Whatever follows the heading row. */
  children?: ReactNode;
  /**
   * Shown only as what lies behind a dialog: nothing in it can be reached.
   */
  inert?: boolean;
}

/**
 * The Spaces page without its Spaces: the browser's application header and
 * the "Spaces" heading row, which also holds the application menu on the
 * desktop's Home where there is no menu bar. The page fills it in; the first-run guide shows
 * it empty behind its dialog while there is no Workspace to list from, so
 * nothing in it asks the Server for anything.
 */
export function SpacesPageFrame({
  headerExtra,
  actions,
  overlays,
  children,
  inert = false,
}: SpacesPageFrameProps) {
  const { t } = useTranslation();
  const isElectronApp = isElectron() && !getElectronBridge()?.tabs;
  const isDesktopHome = getElectronBridge()?.tabs?.context.role === 'home';
  const showsAppMenu =
    isDesktopHome && getElectronBridge()?.platform !== 'darwin';
  // The browser header already holds the page's first heading.
  const Heading = isDesktopHome ? 'h1' : 'h2';

  return (
    <div className="bg-bg-default flex h-full flex-col" inert={inert}>
      {overlays}

      {!isElectronApp && !isDesktopHome && (
        <Header>
          <h1 className="text-fg-default -ml-1 text-lg font-semibold">
            {APP_NAME}
          </h1>
          {headerExtra}
        </Header>
      )}

      <div className="flex-1 overflow-y-auto">
        <main className="mx-auto w-full max-w-7xl px-6 py-8 sm:px-8">
          <div className="mb-8 flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex items-center gap-2">
              {/* Off macOS the desktop has no menu bar, and Home has no
                  other header to hold the application menu. New Space and
                  Import Space are already buttons in this row. */}
              {showsAppMenu && <AppMenu spaceActions={false} />}
              <Heading className="text-fg-default text-3xl font-semibold tracking-tight">
                {t('canvasList.title')}
              </Heading>
            </div>
            {actions && (
              <div className="flex flex-wrap items-center gap-3">{actions}</div>
            )}
          </div>
          {children}
        </main>
      </div>
    </div>
  );
}
