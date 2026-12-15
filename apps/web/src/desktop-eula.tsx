// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createRoot } from 'react-dom/client';

import { EulaDialog } from './desktop-eula/EulaDialog';
import { i18n } from './i18n';
import './index.css';

import type { DesktopEulaApi } from '@huabu/shared/desktop-eula';

declare global {
  interface Window {
    huabuEula?: DesktopEulaApi;
  }
}

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('The EULA page is missing its root element.');
const root = createRoot(rootElement);
const api = window.huabuEula;
/** Said before the agreement, and the language it would be said in, loads. */
const failure = (message: string) => (
  <p role="alert" className="bg-surface text-danger-fg p-6 text-sm">
    {message}
  </p>
);
if (!api) {
  root.render(
    failure(
      'The desktop license bridge is unavailable. Close Huabu and try again.',
    ),
  );
} else {
  void api
    .read()
    .then(async (agreement) => {
      // The dialog stays below the window's title strip, as the app's do.
      document.documentElement.style.setProperty(
        '--window-chrome-height',
        `${agreement.topInset}px`,
      );
      // The app's own choice wins over what this page detects by itself.
      if (agreement.language) await i18n.changeLanguage(agreement.language);
      root.render(
        <>
          {/* The page covers the title strip too; the window still drags by it. */}
          <div
            aria-hidden
            className="fixed inset-x-0 top-0 [-webkit-app-region:drag]"
            style={{ height: agreement.topInset }}
          />
          <EulaDialog document={agreement} api={api} />
        </>,
      );
    })
    .catch((error: unknown) => {
      console.error('[eula] Could not load the agreement:', error);
      root.render(
        failure(
          'Could not load the license agreement. Close Huabu and try again.',
        ),
      );
    });
}
