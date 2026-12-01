// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The artifact sweep: remove artifacts nothing uses any more.
 *
 * Deleting a node, replacing its file or abandoning an upload leaves bytes in
 * a Space's `artifacts` area with nothing pointing at them. One pass over a
 * Workspace does two things to every Space:
 *
 * 1. **Delete** an artifact that has been set aside for {@link SweepOptions.holdMs}.
 * 2. **Set aside** an artifact that nothing uses and that was last written
 *    more than {@link SweepOptions.unusedAgeMs} ago, by moving it to the
 *    Space's `held` area. It is no longer served from there.
 *
 * The hold is a margin for a person, not a second judgement: a file set aside
 * by mistake can be moved back by hand until it is deleted, and the sweep
 * itself never puts one back. So the judgement errs towards keeping.
 *
 * An artifact is in use when its name is mentioned by any of:
 *
 * - a Space of the Workspace: its record, the stored content of its nodes,
 *   or its memory document;
 * - a change an agent made that is still waiting for review;
 * - a conversation that still exists: what the person sent and the text of
 *   the agent's replies (see `agent/conversation/artifact-mentions.ts`);
 * - an artifact that is itself in use and is text — an HTML page citing its
 *   images.
 *
 * Use is decided across the whole Workspace because a node may cite another
 * Space's artifact by URL. Logs of what happened (the event log, the delta
 * log, stored save results) are not read: they name files that used to be.
 *
 * Only a file the Server named itself is ever set aside
 * ({@link GENERATED_NAME}). A file with any other name was put there by an
 * agent or a person, possibly to be loaded by a page under a name computed at
 * run time, and this module cannot tell.
 *
 * A pass also removes the conversations nobody can reach — owned by no node
 * and unused for {@link SweepOptions.unusedAgeMs} — before it decides use, so
 * what only they mentioned goes with them (see
 * `agent/conversation/stale-conversations.ts`).
 *
 * Anything that cannot be read ends the pass before it changes anything, and
 * a Space whose records do not line up is left alone. The age comes from the
 * blob's last write, so a file is never judged in the minutes between its
 * upload and the node that claims it.
 */

import { createMentionScanner, type MentionScanner } from './mentions.js';
import { getLogger } from '../../../utils/logger.js';
import {
  SPACE_MEMORY_BLOB_NAME,
  getStructuredStore,
  space,
  type BlobInfo,
  type BlobScope,
} from '../../storage/index.js';
import { getWorkspaceKey } from '../../workspace.js';

const log = getLogger('artifact-sweep');

/**
 * What the sweep asks of conversations. Supplied by the agent domain, which
 * owns them.
 */
export interface SweepConversations {
  /**
   * Feed a scanner what one Space's conversations mention, and resolve to
   * the ids of the threads read. An empty `canvasId` means the conversations
   * of no Space.
   */
  mentions(
    canvasId: string,
    scanner: MentionScanner,
    signal?: AbortSignal,
  ): Promise<readonly string[]>;
  /**
   * Remove the conversations of one Space that none of `ownedThreadIds`
   * names and that saw no activity since `before`. Resolves to the ones
   * removed (in `report` mode, the ones that would be) and to how many could
   * not be dated.
   */
  removeStale(
    canvasId: string,
    ownedThreadIds: ReadonlySet<string>,
    options: {
      readonly before: number;
      readonly mode: 'report' | 'on';
      readonly signal?: AbortSignal;
    },
  ): Promise<{ readonly removed: readonly string[]; readonly undated: number }>;
}

export interface SweepOptions {
  /** `report` counts what a pass would do and changes nothing. */
  readonly mode: 'report' | 'on';
  /**
   * How long an artifact must have gone unwritten before it is set aside,
   * and a conversation no node owns unused before it is removed.
   */
  readonly unusedAgeMs: number;
  /** How long a set-aside artifact waits before it is deleted. */
  readonly holdMs: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

export interface SweepTally {
  count: number;
  bytes: number;
}

/** What one pass over a Workspace found and did (or, in `report`, would do). */
export interface SweepReport {
  spaces: number;
  /** Every artifact the Workspace's Spaces hold. */
  artifacts: SweepTally;
  /** Unused but written too recently to judge. */
  recent: SweepTally;
  /** Unused and old, but not named by the Server: never set aside. */
  foreign: SweepTally;
  /** Moved from `artifacts` to `held`. */
  setAside: SweepTally;
  /** Deleted from `held`. */
  deleted: SweepTally;
  /** Left in `held`, waiting out the hold. */
  waiting: SweepTally;
  /** Spaces left alone because their records did not line up. */
  skippedSpaces: number;
  /** Conversations no node owned and nobody had used, removed. */
  conversationsRemoved: number;
  /** Conversations no node owns that could not be dated, left alone. */
  conversationsUndated: number;
}

/**
 * The names the Server gives the files it writes: an upload or a snapshot
 * (`artifact-<uuid>.<ext>`), a generated image (`gen-<uuid>.png`), a video
 * cover (`cover_<uuid>.jpg`), a sketch raster, and the resized copies of any
 * of them.
 */
const GENERATED_NAME =
  /^(?:artifact-|gen-|cover_|sketch-raster-)[a-z0-9_.-]+$/i;

/** Artifacts that are text and may cite other artifacts. */
const TEXT_ARTIFACT =
  /\.(?:html?|xhtml|mhtml?|svg|xml|css|m?js|json|webmanifest|md|txt|csv)$/i;

/** A soft line break of quoted-printable text, which `.mhtml` parts use. */
const SOFT_BREAK = /=\r?\n/g;

function emptyReport(): SweepReport {
  const tally = (): SweepTally => ({ count: 0, bytes: 0 });
  return {
    spaces: 0,
    artifacts: tally(),
    recent: tally(),
    foreign: tally(),
    setAside: tally(),
    deleted: tally(),
    waiting: tally(),
    skippedSpaces: 0,
    conversationsRemoved: 0,
    conversationsUndated: 0,
  };
}

function add(tally: SweepTally, blob: BlobInfo): void {
  tally.count += 1;
  tally.bytes += blob.size;
}

/** What reading one Space's nodes says about it. */
interface SpaceNodesRead {
  /** The threads its Agent Nodes own. */
  readonly threadIds: readonly string[];
  /**
   * Whether the stored node contents line up with the Space's nodes.
   *
   * A node file whose header was damaged by hand reads back without the
   * `src` the header carried, as a plain note, and under the file's name
   * when that is not the node's id. Either way it shows as a mismatch: a
   * content of another type than its node, or a content with no node beside
   * a node with no content. Nothing such a Space holds can be called unused.
   */
  readonly consistent: boolean;
}

/**
 * The names one Space's nodes mention: its record and every node's content.
 * Resolves to `null` when the Space has been deleted since the Spaces were
 * listed.
 */
async function feedSpaceNodes(
  canvasId: string,
  scanner: MentionScanner,
): Promise<SpaceNodesRead | null> {
  const handle = space(canvasId);
  const record = await handle.read();
  if (!record) return null;
  // The whole record, not only its nodes: whatever a Space says about itself.
  scanner.feedValue(record);
  const nodes = record.state.nodes as readonly {
    id?: unknown;
    type?: unknown;
    data?: { threadId?: unknown };
  }[];
  const typeById = new Map(nodes.map((node) => [node.id, node.type]));
  const contents = await handle.nodes.list();
  let strayContent = false;
  let otherType = false;
  for (const [nodeId, snapshot] of contents) {
    scanner.feedValue(snapshot.record);
    if (!typeById.has(nodeId)) strayContent = true;
    else if (typeById.get(nodeId) !== snapshot.record.type) otherType = true;
  }
  const bareNode = nodes.some(
    (node) => typeof node.id !== 'string' || !contents.has(node.id),
  );
  const consistent = !otherType && !(strayContent && bareNode);
  const threadIds: string[] = [];
  for (const node of nodes) {
    if (typeof node.data?.threadId === 'string')
      threadIds.push(node.data.threadId);
  }
  return { threadIds, consistent };
}

/**
 * Everything of one Space that keeps an artifact in use. Resolves to whether
 * the Space may have files set aside: it exists and its records line up.
 *
 * Conversations nobody can reach go first, so what only they mentioned is
 * unused within the same pass.
 */
async function feedSpace(
  canvasId: string,
  scanner: MentionScanner,
  conversations: SweepConversations,
  report: SweepReport,
  stale: { readonly before: number; readonly mode: 'report' | 'on' },
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const handle = space(canvasId);
  const read = await feedSpaceNodes(canvasId, scanner);
  if (!read) return false;
  const threadIds = new Set(read.threadIds);
  const { removed, undated } = await conversations.removeStale(
    canvasId,
    threadIds,
    { ...stale, signal },
  );
  report.conversationsRemoved += removed.length;
  report.conversationsUndated += undated;
  if (removed.length > 0)
    log.info(
      { canvasId, threadIds: removed },
      stale.mode === 'on'
        ? 'Artifact sweep removed these conversations'
        : 'Artifact sweep would remove these conversations',
    );
  const memory = await handle.memory.read(SPACE_MEMORY_BLOB_NAME);
  if (memory) scanner.feedText(memory.toString('utf8'));
  for (const threadId of await conversations.mentions(
    canvasId,
    scanner,
    signal,
  ))
    threadIds.add(threadId);
  // Reverting a change waiting for review puts back the nodes it removed.
  for (const threadId of threadIds)
    scanner.feedValue(await handle.changes.read(threadId));
  return read.consistent;
}

interface SpaceBlobsFound {
  readonly canvasId: string;
  readonly artifacts: readonly BlobInfo[];
  readonly held: readonly BlobInfo[];
}

/**
 * Feed a scanner one text artifact, a chunk at a time.
 *
 * Each chunk is fed together with the end of the one before, so a name that
 * straddles two chunks is still seen whole.
 */
async function feedTextArtifact(
  scope: BlobScope,
  name: string,
  scanner: MentionScanner,
  longestName: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const opened = await scope.open(name);
  if (!opened) return;
  let decoder: TextDecoder | null = null;
  let carry = '';
  for await (const chunk of opened.body) {
    signal?.throwIfAborted();
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    // UTF-8 unless the file says otherwise with a byte-order mark.
    decoder ??= new TextDecoder(
      bytes[0] === 0xff && bytes[1] === 0xfe
        ? 'utf-16le'
        : bytes[0] === 0xfe && bytes[1] === 0xff
          ? 'utf-16be'
          : 'utf-8',
    );
    const text = (carry + decoder.decode(bytes, { stream: true })).replace(
      SOFT_BREAK,
      '',
    );
    scanner.feedText(text);
    // Long enough to hold a name and a soft break cut in two.
    carry = text.slice(-(longestName + 2));
  }
}

/**
 * Follow artifacts that cite artifacts: a page in use keeps its images.
 *
 * Repeats until a round finds no new text artifact in use, so a page citing a
 * page citing an image is followed to the end.
 */
async function feedTextArtifacts(
  found: readonly SpaceBlobsFound[],
  scanner: MentionScanner,
  longestName: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const read = new Set<string>();
  for (;;) {
    let progressed = false;
    for (const { canvasId, artifacts } of found) {
      const scope = space(canvasId).artifacts;
      for (const blob of artifacts) {
        const key = `${canvasId}\0${blob.name}`;
        if (
          read.has(key) ||
          !TEXT_ARTIFACT.test(blob.name) ||
          !scanner.mentioned.has(blob.name)
        )
          continue;
        read.add(key);
        const before = scanner.mentioned.size;
        await feedTextArtifact(scope, blob.name, scanner, longestName, signal);
        progressed ||= scanner.mentioned.size > before;
      }
    }
    if (!progressed || scanner.complete) return;
  }
}

/** Copy one blob into another area, then remove it from the first. */
async function move(
  from: BlobScope,
  to: BlobScope,
  name: string,
): Promise<boolean> {
  const opened = await from.open(name);
  if (!opened) return false;
  await to.put(name, opened.body);
  await from.delete(name);
  return true;
}

/**
 * Sweep the Workspace this call runs in.
 *
 * Rejects without having changed anything when a Space, a conversation or an
 * artifact cannot be read; a failure while moving or deleting leaves the
 * files already handled as they are, and the next pass continues.
 */
export async function sweepWorkspace(
  conversations: SweepConversations,
  options: SweepOptions,
): Promise<SweepReport> {
  const { signal, mode, unusedAgeMs, holdMs } = options;
  const now = (options.now ?? Date.now)();
  const report = emptyReport();
  // Every step below resolves the Workspace afresh. Should the open
  // Workspace change mid-pass, what was read is about another one.
  const workspaceKey = getWorkspaceKey();
  const sameWorkspace = (): void => {
    if (getWorkspaceKey() !== workspaceKey)
      throw new Error('The Workspace changed during the artifact sweep');
  };

  const spaces = getStructuredStore().spaces();
  const canvasIds = [await spaces.worldId(), ...(await spaces.listIds())];
  const found: SpaceBlobsFound[] = [];
  const names = new Set<string>();
  let longestName = 0;
  for (const canvasId of canvasIds) {
    signal?.throwIfAborted();
    const blobs = space(canvasId);
    const artifacts = await blobs.artifacts.list();
    const held = await blobs.held.list();
    found.push({ canvasId, artifacts, held });
    for (const blob of artifacts) {
      names.add(blob.name);
      longestName = Math.max(longestName, blob.name.length);
      add(report.artifacts, blob);
    }
  }
  report.spaces = found.length;

  const scanner = createMentionScanner(names);
  // Spaces that were read in full and may have files set aside.
  const sweepable = new Set<string>();
  // The conversations of no Space first, then every Space.
  await conversations.mentions('', scanner, signal);
  const stale = { before: now - unusedAgeMs, mode };
  for (const canvasId of canvasIds) {
    signal?.throwIfAborted();
    sameWorkspace();
    if (
      await feedSpace(canvasId, scanner, conversations, report, stale, signal)
    )
      sweepable.add(canvasId);
  }
  await feedTextArtifacts(found, scanner, longestName, signal);
  const used = scanner.mentioned;

  for (const { canvasId, artifacts, held } of found) {
    signal?.throwIfAborted();
    sameWorkspace();
    const blobs = space(canvasId);

    const expired: string[] = [];
    for (const blob of held) {
      if (blob.updatedAt > 0 && now - blob.updatedAt >= holdMs) {
        if (mode === 'on') await blobs.held.delete(blob.name);
        add(report.deleted, blob);
        expired.push(blob.name);
      } else {
        add(report.waiting, blob);
      }
    }
    if (expired.length > 0)
      log.info(
        { canvasId, names: expired },
        mode === 'on'
          ? 'Artifact sweep deleted these'
          : 'Artifact sweep would delete these',
      );

    const old: BlobInfo[] = [];
    for (const blob of artifacts) {
      if (used.has(blob.name)) continue;
      // A blob whose backend reports no time is never old enough.
      if (!(blob.updatedAt > 0 && now - blob.updatedAt >= unusedAgeMs))
        add(report.recent, blob);
      else if (!GENERATED_NAME.test(blob.name)) add(report.foreign, blob);
      else old.push(blob);
    }
    if (old.length === 0) continue;
    if (!sweepable.has(canvasId)) {
      report.skippedSpaces += 1;
      log.warn(
        { canvasId, files: old.length },
        'Artifact sweep left a Space alone: its node records do not line up',
      );
      continue;
    }
    if (mode === 'report') {
      for (const blob of old) add(report.setAside, blob);
      // The names are what someone checks before switching the sweep on.
      log.info(
        { canvasId, names: old.map((blob) => blob.name) },
        'Artifact sweep would set these aside',
      );
      continue;
    }

    // The reading above took a while. Look at this Space's nodes once more,
    // so a file a node started using meanwhile stays where it is.
    const again = createMentionScanner(old.map((blob) => blob.name));
    const reread = await feedSpaceNodes(canvasId, again);
    // Deleted meanwhile, and its files with it; or no longer lining up.
    if (!reread?.consistent) continue;
    const moved: string[] = [];
    for (const blob of old) {
      signal?.throwIfAborted();
      sameWorkspace();
      if (again.mentioned.has(blob.name)) continue;
      // Replaced since it was listed: the new bytes are not old.
      const current = await blobs.artifacts.head(blob.name);
      if (!current || current.updatedAt !== blob.updatedAt) continue;
      if (await move(blobs.artifacts, blobs.held, blob.name)) {
        add(report.setAside, blob);
        moved.push(blob.name);
      }
    }
    // The names are what someone needs to move a file back by hand.
    if (moved.length > 0)
      log.info({ canvasId, names: moved }, 'Artifact sweep set these aside');
  }

  log.info({ mode, ...report }, 'Artifact sweep finished');
  return report;
}
