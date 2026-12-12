// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/* global window, fetch, performance, BroadcastChannel */
// Inlined into index.html's <head> by `startupPrefetchPlugin` (vite.config.ts).
// Starts the first reads the app makes, before its script graph is downloaded.
// It runs as a classic script on purpose: it must not wait for any module. The
// app takes each response at most once and only after it has checked the
// caller's identity; see `src/api/startupPrefetch.ts`, which owns the rules.
// Keep the key names and paths in sync with STARTUP_PREFETCH_PATHS there; a
// test fails when they drift.
(function () {
  var bridge = window.electronBridge;
  var tabs = bridge && bridge.tabs;
  // The desktop Shell page reads nothing; only Home and Space pages do.
  if (tabs && tabs.context && tabs.context.role === 'shell') return;
  var start = function (url, init) {
    return fetch(url, init).catch(function () {
      return null;
    });
  };
  var batch = {
    startedAt: performance.now(),
    // Set when any Huabu tab announces a session write while the scripts load:
    // the listener in the app is not installed yet to hear it.
    stale: false,
    close: function () {},
    requests: {
      identity: start('/api/identity', { cache: 'no-store' }),
      workspace: start('/api/workspace'),
      workspaces: start('/api/workspaces'),
      canvas: start('/api/canvas'),
    },
  };
  try {
    var peers = new BroadcastChannel('huabu.session');
    peers.onmessage = function () {
      batch.stale = true;
    };
    batch.close = function () {
      peers.close();
    };
  } catch {
    // Without the channel the app's own checks still catch a session change.
  }
  window.__huabuStartupPrefetch = batch;
})();
