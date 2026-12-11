// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import React, { lazy, Suspense } from 'react';
import ReactDOM from 'react-dom/client';

import './index.css';
import './i18n';

import { SignInGate } from './components/Shell/SignInGate';
import { APP_NAME } from './config/app';
import { getElectronBridge } from './hooks/useElectron';
import { installDesktopInputGuard } from './utils/desktopInput';

const DesktopTabShell = lazy(
  () => import('./components/Shell/DesktopTabShell'),
);
const App = lazy(() => import('./App'));

document.title = APP_NAME;

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Failed to find the root element');
}

// `html`/`body`/`#root` are `overflow: hidden`, which stops the user from
// scrolling but not the browser: a `scrollIntoView` or a focus deep in the
// tree still scrolls these ancestors, and without a scrollbar the shifted
// UI can never be scrolled back. Pin them.
for (const el of [document.documentElement, document.body, rootElement]) {
  el.addEventListener(
    'scroll',
    () => {
      el.scrollTop = 0;
      el.scrollLeft = 0;
    },
    { passive: true },
  );
}

const tabs = getElectronBridge()?.tabs;
// Install before React mounts any window-level shortcut listeners. It
// blocks input only while frozen: a desktop close or a sign-out.
const removeInputGuard =
  tabs?.context.role !== 'shell' ? installDesktopInputGuard() : undefined;

const root = ReactDOM.createRoot(rootElement);

import.meta.hot?.dispose(() => {
  // Retire content save subscriptions before an updated entry mounts again.
  root.unmount();
  removeInputGuard?.();
});

root.render(
  <React.StrictMode>
    {getElectronBridge()?.tabs?.context.role === 'shell' ? (
      <Suspense fallback={null}>
        <DesktopTabShell />
      </Suspense>
    ) : (
      <SignInGate>
        <Suspense fallback={null}>
          <App />
        </Suspense>
      </SignInGate>
    )}
  </React.StrictMode>,
);
