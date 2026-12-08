// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useState } from 'react';
import { createRoot } from 'react-dom/client';

import { Button } from './components/Common/Button';
import './index.css';

import type {
  DesktopEulaApi,
  DesktopEulaDocument,
} from '@huabu/shared/desktop-eula';

declare global {
  interface Window {
    huabuEula?: DesktopEulaApi;
  }
}

export function EulaWindow({
  document,
  api,
}: {
  document: DesktopEulaDocument;
  api: DesktopEulaApi;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const respond = async (decision: 'agree' | 'decline' | 'close') => {
    setBusy(true);
    setError('');
    try {
      await api.respond(decision);
    } catch (error) {
      console.error('[eula] Could not submit decision:', error);
      setError(error instanceof Error ? error.message : String(error));
      setBusy(false);
    }
  };
  return (
    <main
      role="dialog"
      aria-modal="true"
      aria-labelledby="eula-title"
      className="bg-bg-default text-fg-default flex h-screen flex-col gap-4 p-6"
    >
      <header>
        <h1 id="eula-title" className="text-xl font-semibold">
          Huabu End-User License Agreement
        </h1>
        <p className="text-fg-muted mt-1 text-sm">
          {document.requiresAcceptance
            ? 'Read the complete agreement. You must agree before Huabu can start.'
            : 'License terms for this packaged application.'}
        </p>
      </header>
      {/* eslint-disable jsx-a11y/no-noninteractive-tabindex -- The complete agreement must support keyboard scrolling. */}
      <section
        tabIndex={0}
        aria-label="Full license agreement"
        className="border-edge-default bg-surface min-h-0 flex-1 overflow-y-auto rounded-md border p-4"
      >
        <pre className="font-sans text-sm leading-relaxed break-words whitespace-pre-wrap">
          {document.text}
        </pre>
      </section>
      {/* eslint-enable jsx-a11y/no-noninteractive-tabindex */}
      {error ? (
        <p role="alert" className="text-danger text-sm">
          {error}
        </p>
      ) : null}
      <footer className="flex justify-end gap-3">
        {document.requiresAcceptance ? (
          <>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void respond('decline')}
            >
              Decline
            </Button>
            <Button disabled={busy} onClick={() => void respond('agree')}>
              I Agree
            </Button>
          </>
        ) : (
          <Button disabled={busy} onClick={() => void respond('close')}>
            Close
          </Button>
        )}
      </footer>
    </main>
  );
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
