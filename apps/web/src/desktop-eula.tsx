// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createRoot } from 'react-dom/client';

import { EulaWindow } from './desktop-eula/EulaWindow';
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
if (!api) {
  root.render(
    <p role="alert">
      The desktop license bridge is unavailable. Close Huabu and try again.
    </p>,
  );
} else {
  void api.read().then(
    (document) => root.render(<EulaWindow document={document} api={api} />),
    (error: unknown) => {
      console.error('[eula] Could not load the agreement:', error);
      root.render(
        <p role="alert">
          Could not load the license agreement. Close Huabu and try again.
        </p>,
      );
    },
  );
}
