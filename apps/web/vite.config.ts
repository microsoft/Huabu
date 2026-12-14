// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';

import { decideViteAccess } from './vite-access';
import { resolveBuildVersion } from '../../scripts/build-version.mjs';
import {
  readDeploymentSettings,
  resolveAuthenticationMode,
  resolveDeploymentEnvironment,
} from '../server/src/security/deployment-settings';
import { SECRET_IDS } from '../server/src/security/secret-ids';

/**
 * Inline `startup-prefetch.inline.js` into `index.html` where it carries the
 * `<!-- startup-prefetch -->` marker, so the page's first reads start before
 * any module is fetched. Skipped when the API lives on another origin
 * (`VITE_API_BASE`): its paths are not this origin's, and the app's own
 * requests would never take the responses.
 */
export function startupPrefetchPlugin(apiBase: string | undefined): Plugin {
  let script: string | undefined;
  return {
    name: 'huabu-startup-prefetch',
    transformIndexHtml(html) {
      if (apiBase) return html.replace('<!-- startup-prefetch -->', '');
      script ??= `<script>${readFileSync(
        fileURLToPath(new URL('./startup-prefetch.inline.js', import.meta.url)),
        'utf8',
      )
        // The source file's leading comments are for readers, not the page.
        .replace(/^(?:\s*(?:\/\/.*|\/\*[\s\S]*?\*\/)\s*\n)+/, '')
        .trim()}</script>`;
      return html.replace('<!-- startup-prefetch -->', script);
    },
  };
}

/**
 * Single-owner access gate for the dev server. Loopback keeps its
 * zero-configuration workflow; remote HTTP requests must pass Basic Auth
 * unless login was explicitly disabled. The gate does NOT cover
 * the HMR WebSocket upgrade (which carries hot reload payloads, no app data).
 *
 * Note: this is plaintext over HTTP. Combine with a firewall / VPN for
 * anything beyond a quick team share on a trusted network.
 */
function accessGatePlugin(
  user?: string,
  pass?: string,
  authenticationDisabled = false,
): Plugin {
  const expected =
    user && pass
      ? 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')
      : null;
  const install: NonNullable<Plugin['configureServer']> = (server) => {
    server.middlewares.use((req, res, next) => {
      if (req.method === 'OPTIONS') return next();
      const decision = decideViteAccess({
        peer: req.socket.remoteAddress,
        expectedAuthorization: expected,
        receivedAuthorization: req.headers.authorization,
        authenticationDisabled,
      });
      if (decision === 'allow') return next();
      if (decision === 'remote-auth-configuration-required') {
        res.statusCode = 403;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(
          'Remote Vite access requires HUABU_BASIC_AUTH_USER and HUABU_BASIC_AUTH_PASS',
        );
        return;
      }
      res.statusCode = 401;
      res.setHeader('WWW-Authenticate', 'Basic realm="Huabu"');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Authentication required');
    });
  };
  return {
    name: 'huabu-access-gate',
    configureServer: install,
    configurePreviewServer: install,
  };
}

export default defineConfig(async ({ mode, command }) => {
  // Resolve env with the same precedence as the server:
  //   shell `process.env`  >  apps/web/.env  >  <repo-root>/.env
  // `loadEnv` only reads .env files, so we explicitly merge `process.env` on
  // top — otherwise running `SERVER_PORT=4000 pnpm dev` would leave the Vite
  // proxy pointing at the default 3001 while the backend listens on 4000.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, '../..');
  const env: Record<string, string | undefined> = {
    ...loadEnv(mode, repoRoot, ''),
    ...loadEnv(mode, here, ''),
    ...process.env,
  };

  const apiPort = env.SERVER_PORT || '3001';
  const apiTarget = env.VITE_API_PROXY_TARGET || `http://localhost:${apiPort}`;
  const parsedDevPort = Number.parseInt(
    env.WEB_PORT || env.VITE_PORT || '',
    10,
  );
  const devPort =
    Number.isFinite(parsedDevPort) && parsedDevPort > 0 ? parsedDevPort : 5173;

  let deploymentEnv = env;
  if (command === 'serve') {
    const settings = readDeploymentSettings(env);
    let password: string | null = null;
    if (
      settings?.remoteAccess.enabled &&
      (env.HUABU_AUTH_MODE ?? settings.remoteAccess.authentication) !==
        'none' &&
      env.HUABU_BASIC_AUTH_USER === undefined &&
      env.HUABU_BASIC_AUTH_PASS === undefined
    ) {
      // Read-only: the dev server neither opens, upgrades, nor imports into
      // the Server's database; the Server does that when it starts.
      const { readSavedSecret } =
        await import('../server/src/security/saved-secret');
      const { closeServerRecords } =
        await import('../server/src/modules/storage/server-records');
      try {
        password = await readSavedSecret(SECRET_IDS.remoteAccessPassword, env);
      } finally {
        await closeServerRecords();
      }
    }
    deploymentEnv = resolveDeploymentEnvironment(env, settings, password);
  }
  const authUser = deploymentEnv.HUABU_BASIC_AUTH_USER;
  const authPass = deploymentEnv.HUABU_BASIC_AUTH_PASS;
  if (Boolean(authUser) !== Boolean(authPass)) {
    throw new Error(
      'HUABU_BASIC_AUTH_USER and HUABU_BASIC_AUTH_PASS must be configured together',
    );
  }
  const authEnabled = Boolean(authUser && authPass);
  if (authEnabled) {
    console.log('[huabu] Vite dev server: Basic Auth enabled');
  }
  const authenticationDisabled =
    resolveAuthenticationMode(deploymentEnv) === 'none';
  if (authenticationDisabled) {
    console.warn(
      '[huabu] Vite login disabled: anyone who can reach this server has owner access.',
    );
  }

  // Inline this build's identity (`X.Y.Z+g<sha7>`, or the nightly version)
  // so the Settings panel can show exactly which build is running without a
  // runtime fetch. scripts/build-version.mjs owns the format; the product
  // version comes from `apps/desktop/package.json` (web's own is `0.0.0`).
  const appVersion = resolveBuildVersion(process.env);

  return {
    plugins: [
      react(),
      startupPrefetchPlugin(env.VITE_API_BASE),
      accessGatePlugin(authUser, authPass, authenticationDisabled),
    ],
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
      // Milkdown/Crepe mounts Vue components internally. Declare Vue's
      // esm-bundler flags explicitly using its fallback defaults so dev
      // does not warn and production can tree-shake the guarded branches.
      __VUE_OPTIONS_API__: JSON.stringify(true),
      __VUE_PROD_DEVTOOLS__: JSON.stringify(false),
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: JSON.stringify(false),
    },
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    server: {
      // Pre-transform the heavy CanvasPage import graph in the background
      // right after `pnpm dev` finishes starting, so by the time you open the
      // browser the modules are already cached and there is no on-demand
      // compile penalty on first navigation.
      //
      // Only list the *entry* files of the slowest route; Vite recursively
      // crawls their imports. Keep this list small — listing too many files
      // burns extra CPU at server start without proportional benefit.
      warmup: {
        clientFiles: [
          './src/App.tsx',
          './src/pages/CanvasPage/CanvasPage.tsx',
          './src/pages/CanvasPage/MainLayout.tsx',
          './src/pages/CanvasPage/CenterArea.tsx',
          './src/components/Panels/Canvas/Canvas.tsx',
          './src/store/canvasStore.ts',
        ],
      },
      host: true,
      port: devPort,
      // `strictPort: true` makes Vite ABORT instead of silently sliding
      // to the next free port when its requested one is taken. Silent
      // sliding is dangerous in orchestrated dev (scripts/dev-desktop.mjs):
      // the orchestrator commits a specific port to Electron's
      // WEB_DEV_SERVER_URL *before* Vite finishes binding, and if Vite
      // slides we lose URL-port sync and Electron loads a phantom
      // backend on the original port (e.g. a stale Vite from a previous
      // session). Aborting surfaces the conflict immediately. For plain
      // `pnpm dev:web` this just turns the rare \"hidden\" port-slide
      // into a loud error, which is the better default UX anyway.
      strictPort: true,
      proxy: {
        '/api': {
          target: apiTarget,
          changeOrigin: true,
          ws: true,
        },
        // Bubble identity serves its login discovery beside the API.
        '/bubble': {
          target: apiTarget,
          changeOrigin: true,
          ws: true,
        },
      },
    },
    // `vite preview` serves the production build but does NOT inherit
    // `server.proxy`, so mirror the `/api` proxy here to let preview builds
    // talk to the same backend (useful for profiling real production output
    // without the dev module-compilation overhead).
    preview: {
      port: devPort,
      strictPort: true,
      proxy: {
        '/api': {
          target: apiTarget,
          changeOrigin: true,
          ws: true,
        },
        // Bubble identity serves its login discovery beside the API.
        '/bubble': {
          target: apiTarget,
          changeOrigin: true,
          ws: true,
        },
      },
    },
    build: {
      // The app ships inside Electron (modern Chromium) and targets evergreen
      // browsers only, so raise the output target above Vite's conservative
      // default. This lets esbuild emit native async/await, class fields and
      // logical-assignment operators instead of down-levelled helpers, which
      // shaves a bit off every chunk.
      target: 'es2022',
      rollupOptions: {
        output: {
          // Split heavy third-party libraries out of the single application
          // chunk. Without this, React + Milkdown + CodeMirror + xyflow +
          // KaTeX all land in one ~4.4 MB bundle that must be parsed before
          // first paint and re-downloaded on every app-code change. Grouping
          // by library gives long-lived, independently-cached vendor chunks
          // and lets the browser download them in parallel.
          manualChunks(id) {
            // Vite's dynamic-import preload helper is a virtual module, so it
            // falls outside the `node_modules` guard below. Left unassigned,
            // Rollup parks it in whichever chunk imports it first — in
            // practice `vendor-editor`, and that single edge was enough to
            // make the 2.3 MB editor bundle a static dependency of the entry.
            // `vendor-react` is loaded by the app entry regardless, so it is
            // the cheapest place to put it.
            if (id.includes('vite/preload-helper')) return 'vendor-react';
            if (!id.includes('node_modules')) return undefined;
            // React runtime + router: changes rarely, shared by everything.
            if (
              /node_modules\/(react|react-dom|react-router|react-router-dom|scheduler)\//.test(
                id,
              )
            ) {
              return 'vendor-react';
            }
            // Markdown parsing/serialisation (unified / remark / micromark /
            // mdast / hast and their leaf helpers).
            //
            // This and `vendor-ui` below exist to keep small *shared*
            // libraries out of `vendor-editor`. A module with no explicit
            // home lands in a chunk its importers have in common, which for
            // anything the editor also uses means `vendor-editor` — and that
            // made the 2.4 MB editor bundle a static dependency of the entry
            // for the sake of `clsx` and a markdown parser.
            if (
              /node_modules\/(unified|remark[^/]*|micromark[^/]*|mdast[^/]*|unist[^/]*|vfile[^/]*|hast[^/]*|character-entities[^/]*|decode-named-character-reference|stringify-entities|property-information|space-separated-tokens|comma-separated-tokens|html-void-elements|web-namespaces|markdown-table|longest-streak|zwitch|ccount|devlop|trim-lines)\//.test(
                id,
              )
            ) {
              return 'vendor-markdown';
            }
            // Positioning + class-name helpers, used by the app shell and by
            // the editor's own popovers alike.
            if (
              id.includes('@floating-ui') ||
              /node_modules\/(clsx|tailwind-merge)\//.test(id)
            ) {
              return 'vendor-ui';
            }
            // Preserve lazy language loads. Markdown's static HTML/JS/CSS
            // dependencies stay with the editor core to avoid chunk cycles.
            const syntaxPackage = id.match(
              /node_modules\/(?:@codemirror\/lang-|@lezer\/)([^/]+)\//,
            )?.[1];
            if (
              syntaxPackage &&
              ![
                'common',
                'highlight',
                'lr',
                'markdown',
                'html',
                'javascript',
                'css',
              ].includes(syntaxPackage)
            )
              return `syntax-${syntaxPackage}`;
            const legacyMode = id.match(
              /node_modules\/@codemirror\/legacy-modes\/mode\/([^/]+)\.js$/,
            )?.[1];
            if (legacyMode) return `syntax-legacy-${legacyMode}`;
            // Editor stack: Milkdown/ProseMirror and CodeMirror/Lezer are
            // interdependent (Milkdown's code-block plugin embeds CodeMirror),
            // so keeping them in separate manual chunks creates a circular
            // chunk graph. Keep the shared core together, not lazy languages.
            if (
              id.includes('@milkdown') ||
              id.includes('prosemirror') ||
              id.includes('@codemirror') ||
              id.includes('@lezer') ||
              /node_modules\/codemirror\//.test(id)
            ) {
              return 'vendor-editor';
            }
            // React Flow canvas engine.
            if (id.includes('@xyflow')) {
              return 'vendor-xyflow';
            }
            // PDF rendering (already partly lazy-loaded at the component level).
            if (id.includes('pdfjs-dist') || id.includes('react-pdf')) {
              return 'vendor-pdf';
            }
            // Math typesetting.
            if (id.includes('katex')) {
              return 'vendor-katex';
            }
            return undefined;
          },
        },
      },
    },
  };
});
