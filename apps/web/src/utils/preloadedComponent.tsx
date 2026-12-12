// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { useEffect, useState } from 'react';

import type { ComponentType } from 'react';

/**
 * A component whose code starts loading now and renders nothing until it has
 * arrived, in place of `React.lazy` inside `<Suspense fallback={null}>`.
 *
 * It exists for the gate to the app. Suspense commits its fallback first and
 * then holds the real content back until 300 ms after that commit, even when
 * the code is already in the HTTP cache, so the app appeared a fixed 300 ms
 * late on every start. Here the code is requested before the gate has
 * decided, a plain state update shows it the moment both are ready, and
 * nothing suspends. The code is only requested when this is called, so the
 * desktop Shell page, which never shows the app, never downloads it.
 */
export function preloadComponent<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
): ComponentType<P> {
  let loaded: ComponentType<P> | undefined;
  const pending = load().then((module) => {
    loaded = module.default;
    return loaded;
  });
  // Surface a failed load where the component renders, not as an unhandled
  // rejection here; the effect below rethrows it into the nearest boundary.
  pending.catch(() => undefined);

  return function Preloaded(props: P) {
    const [Component, setComponent] = useState<ComponentType<P> | undefined>(
      () => loaded,
    );
    const [failure, setFailure] = useState<unknown>(null);
    useEffect(() => {
      if (loaded) {
        setComponent(() => loaded);
        return;
      }
      let live = true;
      pending.then(
        (component) => live && setComponent(() => component),
        (error: unknown) => live && setFailure({ error }),
      );
      return () => {
        live = false;
      };
    }, []);
    if (failure) throw (failure as { error: unknown }).error;
    return Component ? <Component {...props} /> : null;
  };
}
