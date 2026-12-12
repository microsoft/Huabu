// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Shared sandbox + filesystem primitives for canvas-scoped tools.
 *
 * Every tool that touches disk (`grep`, `find`, `ls`, `read`, future
 * `write`/`edit`) routes through these helpers so the security model
 * is defined exactly once:
 *
 *  - `safeResolve` is the only place that maps a user-supplied
 *    relative path to an absolute path. It always resolves under the
 *    **current canvas folder** (`<workspace>/<canvasDir>/`). Any escape
 *    attempt throws — the agent cannot read or list anything outside
 *    the active canvas.
 *  - `walk` is the only directory traversal. It skips symlinks so an
 *    attacker cannot point a symlink outside the sandbox.
 *  - `ALWAYS_SKIP` is a single source of truth for "directories the
 *    agent should never see" (`.history`, `.git`, `node_modules`).
 *
 * Centralising these means a vulnerability fix is a one-file change
 * and every tool inherits it automatically.
 *
 * The file also owns the small glob dialect (`globToRegExp`) and the
 * canvas-aware path conventions (`CANVAS_NODE_RE`, `makeNodeLookup`)
 * since both `grep`/`find` and `read` need to recognise node files.
 */

import { readFileSync, readdirSync, statSync, type Dirent } from 'node:fs';
import path from 'node:path';

import { parseFrontmatter } from '../../../../utils/markdown-frontmatter.js';
import {
  space,
  storageServes,
  unavailableCapabilityMessage,
} from '../../../storage/index.js';

// ─── Always-skipped directory names ─────────────────────────────────────────

/**
 * Directories never traversed by `grep` / `find` / `ls` / `read`.
 *
 * - `.history` — chat transcripts, append-only event log.
 * - `.git`, `node_modules` — defensive: should never appear under a
 *   canvas root, but cheap to skip in case a workspace happens to live
 *   inside a repo.
 * - `.memory` — canvas-scoped canvas memory + worker state; written
 *   exclusively by the memory sub-agent. Keeping it out of the chat
 *   agent's read surface avoids it leaking back into prompts via
 *   tool calls (the preamble injection in PR-E is the only intended
 *   read path).
 * - `.held` — artifacts nothing uses any more, set aside by the artifact
 *   sweep before it deletes them.
 */
export const ALWAYS_SKIP: ReadonlySet<string> = new Set([
  '.history',
  '.git',
  '.held',
  '.memory',
  'node_modules',
]);

// ─── Virtual read-region prefixes ───────────────────────────────────────────

/**
 * Clean virtual prefixes and the hidden on-disk `.`-dir they map onto.
 *
 * The canvas layout stores uploads and artifacts under hidden dirs
 * (`.upload/`, `.artifacts/`), but both the external RFS surface and
 * agent-authored references (canvas prompts, node `src`) speak the clean
 * form (`upload/`, `artifacts/`). Resolving both through one map keeps a
 * single path vocabulary across the RFS, the built-in agent's fs-tools, and
 * the node-src import hook.
 */
const VIRTUAL_PREFIX: ReadonlyArray<readonly [string, string]> = [
  ['artifacts/', '.artifacts/'],
  ['upload/', '.upload/'],
];

/**
 * Whether an already-resolved, Space-relative physical path denotes something
 * under `.artifacts/`.
 *
 * Callers must first resolve the original ref with {@link safeResolve}, then
 * make that absolute target relative to the actual Space root. The second
 * step matters for refs such as `../Canvas/.artifacts/pic.png`, which leave
 * and re-enter the same Space before resolving inside `.artifacts/`.
 *
 * Resolving the resulting relative path against a synthetic root keeps this
 * membership check independent of storage while preserving segment-aware
 * normalization and sibling-prefix protection.
 */
export function isArtifactsRel(resolvedPhysicalRel: string): boolean {
  const [, artifactsPhysical] = VIRTUAL_PREFIX[0];
  const root = path.resolve('/', artifactsPhysical);
  const target = path.resolve('/', resolvedPhysicalRel);
  return target === root || target.startsWith(root + path.sep);
}

/**
 * Rewrite a request path's virtual prefix (`artifacts/`, `upload/`) to its
 * hidden on-disk counterpart. Idempotent: an already-physical `.upload/…`
 * path, `nodes/…`, `space.json`, etc. pass through unchanged.
 */
export function toPhysicalRel(requestRel: string): string {
  const norm = requestRel.replace(/^\/+/, '');
  for (const [virtual, physical] of VIRTUAL_PREFIX) {
    // Prefixed form: `upload/foo` → `.upload/foo`.
    if (norm.startsWith(virtual)) return physical + norm.slice(virtual.length);
    // Bare directory name (no trailing slash): `upload` → `.upload`.
    if (norm === virtual.slice(0, -1)) return physical.slice(0, -1);
  }
  return norm;
}

// ─── Path defaulting ────────────────────────────────────────────────────────

/**
 * Choose the effective canvas-relative path. When the caller omits
 * `path`, default to the canvas root (".") so a bare grep/find/ls
 * walks the whole canvas folder.
 */
export function effectivePath(userPath: string | undefined): string {
  if (userPath !== undefined && userPath.length > 0) return userPath;
  return '.';
}

// ─── Sandbox resolution ─────────────────────────────────────────────────────

/**
 * Resolve a user-supplied path against the current canvas folder,
 * refusing any value that escapes the sandbox. Returns an absolute
 * path that lives under `<workspace>/<canvasDir>/`.
 *
 * The check is intentionally a strict prefix match on `root + path.sep`
 * so that a path that happens to *start with the canvas folder name*
 * (e.g. a sibling `huabu-evil/` next to `huabu/`) cannot be accepted.
 *
 * `canvasId` itself is also validated to prevent traversal via the
 * canvas id (e.g. `..`, `foo/bar`).
 */
export function safeResolve(canvasId: string, rel: string): string {
  if (
    !canvasId ||
    canvasId.includes('/') ||
    canvasId.includes('\\') ||
    canvasId === '.' ||
    canvasId === '..'
  ) {
    throw new Error(`Invalid canvasId: ${canvasId}`);
  }
  // Disk-only, and declared as such: `builtin-file-tools` is a
  // capability-matrix entry, so an operator learns this when they select a
  // profile rather than when an agent calls a tool. Refusing here is the
  // backstop behind that declaration, phrased the same way.
  // The matrix decides; `diskTree` supplies the root. These tools address the
  // byte areas through `upload/` and `artifacts/` aliases as well as `nodes/`,
  // so the requirement spans both axes and must not be re-derived here.
  const tree = storageServes('builtin-file-tools')
    ? space(canvasId).diskTree
    : null;
  if (!tree)
    throw new Error(unavailableCapabilityMessage('builtin-file-tools'));
  const root = tree.directory();
  // Accept the clean virtual prefixes (`upload/`, `artifacts/`) as aliases
  // for their hidden on-disk dirs so agents can reference either form.
  const target = path.resolve(root, toPhysicalRel(rel));
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(
      `Path "${rel}" escapes the canvas root and is not allowed.`,
    );
  }
  return target;
}

/**
 * The sandbox root for one Space.
 *
 * Exported because classifying a resolved path as "inside this Space" is a
 * question about the sandbox, not about storage: the caller that asks is
 * already working in sandbox coordinates, and routing it through storage
 * would make it a consumer of a backend capability it has no stake in
 * (proposal §6.4.3).
 */
export function sandboxRoot(canvasId: string): string {
  return safeResolve(canvasId, '');
}

/** Normalise a relative path to forward slashes. */
export function normalizeRel(rel: string): string {
  return rel.split(path.sep).join('/');
}

// ─── Glob → RegExp ──────────────────────────────────────────────────────────

/**
 * Convert a small glob dialect to a RegExp. Supports:
 *  - `*`     — any chars except `/`
 *  - `**`    — any chars including `/` (consumes adjacent `/`)
 *  - `?`     — single char except `/`
 *  - `{a,b}` — alternation
 *
 * Patterns are anchored to the full relative path. We deliberately do
 * not pull in `picomatch` / `minimatch` — adding 50 KB of deps for
 * three glob features the agent will actually use is not worth it.
 */
export function globToRegExp(glob: string): RegExp {
  let out = '^';
  let i = 0;
  while (i < glob.length) {
    const c = glob.charAt(i);
    if (c === '*') {
      if (glob.charAt(i + 1) === '*') {
        out += '.*';
        i += 2;
        if (glob.charAt(i) === '/') i++;
      } else {
        out += '[^/]*';
        i++;
      }
    } else if (c === '?') {
      out += '[^/]';
      i++;
    } else if (c === '{') {
      const close = glob.indexOf('}', i);
      if (close < 0) {
        out += '\\{';
        i++;
      } else {
        const opts = glob.slice(i + 1, close).split(',');
        out += `(?:${opts
          .map((o) => o.replace(/[\\^$+.()|[\]{}*?]/g, '\\$&'))
          .join('|')})`;
        i = close + 1;
      }
    } else if ('\\^$+.()|[]'.includes(c)) {
      out += '\\' + c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  out += '$';
  return new RegExp(out);
}

// ─── Recursive walk ─────────────────────────────────────────────────────────

export interface WalkEntry {
  /** Path relative to the walk root, using forward slashes. */
  relPath: string;
  /** Absolute path on disk. */
  absPath: string;
  isDirectory: boolean;
}

/**
 * Iterative walker. Skips `ALWAYS_SKIP` directory names and never
 * follows symlinks (entries with `isSymbolicLink()` are skipped to
 * keep the sandbox tight).
 */
export function* walk(rootAbs: string): Generator<WalkEntry> {
  const stack: Array<{ abs: string; rel: string }> = [
    { abs: rootAbs, rel: '' },
  ];
  while (stack.length) {
    const next = stack.pop();
    if (!next) break;
    const { abs, rel } = next;
    let entries: Dirent[];
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ALWAYS_SKIP.has(ent.name)) continue;
      if (ent.isSymbolicLink()) continue;
      const childAbs = path.join(abs, ent.name);
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        yield { relPath: childRel, absPath: childAbs, isDirectory: true };
        stack.push({ abs: childAbs, rel: childRel });
      } else if (ent.isFile()) {
        yield { relPath: childRel, absPath: childAbs, isDirectory: false };
      }
    }
  }
}

// ─── Canvas-relative path conventions ──────────────────────────────────────

/**
 * Match a canvas-relative path of the form
 *   "nodes/<filename>.md"
 * Used to recognise node files within the active canvas. Filenames are
 * label-derived and not stable identifiers.
 */
export const CANVAS_NODE_RE = /^nodes\/[^/]+\.md$/;

/**
 * Compose a canvas-relative path from the walk root (canvas-relative)
 * and a path relative to that walk root.
 */
export function joinCanvasRel(
  walkRootCanvasRel: string,
  walkRel: string,
): string {
  if (!walkRel) return walkRootCanvasRel;
  if (!walkRootCanvasRel || walkRootCanvasRel === '.') return walkRel;
  return `${walkRootCanvasRel}/${walkRel}`;
}

// ─── Node enrichment ────────────────────────────────────────────────────────

export interface NodeMeta {
  nodeId: string;
  nodeType: string | undefined;
  label: string | undefined;
}

/**
 * Lazy single-Space node lookup. Reads `space.json` at most once,
 * returning a closure that maps a canvas-relative path to its
 * `NodeMeta` if it matches `nodes/<filename>.md` and can be resolved via
 * frontmatter `id:` plus `space.json` metadata.
 * Returns `null` otherwise.
 */
export async function makeNodeLookup(
  canvasId: string,
): Promise<(canvasRelPath: string) => NodeMeta | null> {
  // The Space record is read up front rather than inside the lazy build: the
  // returned lookup is called synchronously from the search passes, and only
  // this half of the work crosses the storage port. The directory scan below
  // stays where it is — the built-in file tools are Disk-only (§6.4.3,
  // disposition A) and this maps real filenames to records.
  let file;
  try {
    file = await space(canvasId).read();
  } catch {
    file = null;
  }

  let cache: Map<string, NodeMeta> | null = null;
  const ensure = (): Map<string, NodeMeta> => {
    if (cache) return cache;

    const byId = new Map<string, NodeMeta>();
    const byPath = new Map<string, NodeMeta>();
    if (file) {
      const nodes = (file.state.nodes ?? []) as Array<Record<string, unknown>>;
      for (const n of nodes) {
        const id = n.id;
        if (typeof id !== 'string') continue;
        const data = n.data as Record<string, unknown> | undefined;
        const nodeType = (n.type ?? data?.type) as string | undefined;
        const label = typeof data?.label === 'string' ? data.label : undefined;
        byId.set(id, { nodeId: id, nodeType, label });
      }
    }

    let nodesRoot: string;
    try {
      nodesRoot = safeResolve(canvasId, 'nodes');
    } catch {
      cache = byPath;
      return byPath;
    }

    let nodesStat;
    try {
      nodesStat = statSync(nodesRoot);
    } catch {
      cache = byPath;
      return byPath;
    }
    if (!nodesStat.isDirectory()) {
      cache = byPath;
      return byPath;
    }

    let entries: Dirent[];
    try {
      entries = readdirSync(nodesRoot, { withFileTypes: true });
    } catch {
      cache = byPath;
      return byPath;
    }

    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
      const abs = path.join(nodesRoot, ent.name);
      let raw: string;
      try {
        raw = readFileSync(abs, 'utf8');
      } catch {
        continue;
      }
      const { meta } = parseFrontmatter(raw);
      const fallbackId = ent.name.replace(/\.md$/, '');
      const fmId = typeof meta['id'] === 'string' ? meta['id'] : null;
      const nodeId = fmId && fmId.length > 0 ? fmId : fallbackId;
      const metaFromCanvas = byId.get(nodeId) ?? {
        nodeId,
        nodeType: undefined,
        label: undefined,
      };
      byPath.set(`nodes/${ent.name}`, metaFromCanvas);
    }

    cache = byPath;
    return byPath;
  };

  return (canvasRelPath) => {
    const normalized = canvasRelPath.replace(/^\.\//, '');
    if (!CANVAS_NODE_RE.test(normalized)) return null;
    return ensure().get(normalized) ?? null;
  };
}
