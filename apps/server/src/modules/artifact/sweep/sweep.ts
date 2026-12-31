// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * The artifact sweep: remove artifacts nothing uses any more.
 *
 * Deleting a node, replacing its file or abandoning an upload leaves bytes in
 * a Space's `artifacts` area with nothing pointing at them. One pass over a
 * Workspace does these to every Space:
 *
 * 1. **Put back** an artifact that was set aside and is in use again.
 * 2. **Delete** an artifact that has been set aside for {@link SweepOptions.holdMs}
 *    and is still unused.
 * 3. **Set aside** an artifact that nothing uses and that was last written
 *    more than {@link SweepOptions.unusedAgeMs} ago, by moving it to the
 *    Space's `held` area. It is no longer served from there.
 *
 * The hold is a margin, not a second judgement: a file set aside by mistake
 * is put back by the next pass once anything names it again, or by hand
 * until it is deleted. So the judgement still errs towards keeping.
 *
 * An artifact is in use when its name is mentioned by any of:
 *
 * - a Space of the Workspace: its record, the stored content of its nodes,
 *   its tasks, or its memory document;
 * - the Workspace's own `setting/` folder (user memory and skills);
 * - a change an agent made that is still waiting for review;
 * - a conversation that still exists: what the person sent and the text of
 *   the agent's replies (see `agent/conversation/artifact-mentions.ts`);
 * - an artifact that is itself in use and is text — an HTML page citing its
 *   images.
 *
 * Use is decided across the whole Workspace because a node may cite another
 * Space's artifact by URL. Logs of what happened (the event log, the delta
 * log, stored save results) are not read: they name files that used to be.
 * Server records (settings, Agent Profiles, credentials) belong to no
 * Workspace and hold no artifact name. `docs/architecture/canvas-storage.md`
 * §3.4 lists every place that was weighed.
 *
 * Only a file the Server named itself is ever set aside
 * ({@link GENERATED_NAME}). A file with any other name was put there by an
 * agent or a person, possibly to be loaded by a page under a name computed at
 * run time, and this module cannot tell.
 *
 * Outside Disk maintenance, a pass also removes the conversations nobody can reach — owned by no node
 * and unused for {@link SweepOptions.unusedAgeMs}. They are found first and
 * left out of what counts as use, so what only they mentioned goes with them
 * (see `agent/conversation/stale-conversations.ts`). One that turns out to be
 * alive after all — used, taken up by a node, or running a turn — is read
 * like any other.
 *
 * A pass reads everything before it changes anything. Anything that cannot
 * be read ends it there, and while the node records of any Space do not line
 * up no file is set aside anywhere: that Space may be citing another's. The
 * age comes from the blob's last write, so a file is never judged in the
 * minutes between its upload and the node that claims it.
 *
 * Reading takes minutes and writes go on meanwhile, so nothing is removed on
 * what was read alone. A file is first copied to `held` with nothing taken
 * from `artifacts`; then, in batches, with the Spaces' writes held back, the
 * Workspace is read once more for the names of the batch, and only a name
 * still unmentioned has its original removed.
 */

import { MD_BACKED_NODE_TYPES } from '@huabu/shared/canvas-engine';

import { createMentionScanner, type MentionScanner } from './mentions.js';
import { feedWorkspaceSettings } from './workspace-settings.js';
import { getLogger } from '../../../utils/logger.js';
import { InboxStore } from '../../agent/inbox-store.js';
import { withCanvasMutexes } from '../../canvas/write-coordinator.js';
import {
  SPACE_MEMORY_BLOB_NAME,
  getArchiveStore,
  getStructuredStore,
  space,
  type ArchiveTarget,
  type BlobInfo,
  type BlobScope,
} from '../../storage/index.js';
import { getWorkspaceKey } from '../../workspace.js';

const log = getLogger('artifact-sweep');

/** Every conversation of one Space and where it stood, by thread id. */
export type ConversationStamps = ReadonlyMap<string, string>;

/** What is known of a conversation whose event log has a damaged line. */
export interface ConversationDamage {
  readonly file: string;
  /** The 1-based line of the first damage, when known. */
  readonly line?: number | undefined;
}

/** Told of each conversation whose event log is damaged. */
export type OnConversationDamaged = (
  threadId: string,
  damage: ConversationDamage,
) => void;

/**
 * What the sweep asks of conversations. Supplied by the agent domain, which
 * owns them. Every read rejects when any part of a conversation cannot be
 * read, except a damaged event log: that conversation is read as whole text
 * (so that every name in it counts as used) and never found stale, and
 * `onDamaged` hears of it, possibly more than once.
 */
export interface SweepConversations {
  /**
   * Feed a scanner what one Space's conversations mention, leaving out the
   * threads in `skip` and, given `only`, every thread not in it. Resolves to
   * the threads read, each with the stamp it had before it was read. An empty
   * `canvasId` means the conversations of no Space.
   */
  mentions(
    canvasId: string,
    scanner: MentionScanner,
    options?: {
      readonly skip?: ReadonlySet<string>;
      readonly only?: ReadonlySet<string>;
      readonly signal?: AbortSignal;
      readonly onDamaged?: OnConversationDamaged;
    },
  ): Promise<ConversationStamps>;
  /**
   * Every conversation of one Space with its stamp, without reading what it
   * says. A stamp differs from an earlier one once anything was added.
   */
  stamps(
    canvasId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ConversationStamps>;
  /**
   * Find the conversations of one Space that none of `ownedThreadIds` names
   * and that saw no activity since `before`, each with its stamp, and how
   * many could not be dated. Removes nothing.
   */
  stale(
    canvasId: string,
    ownedThreadIds: ReadonlySet<string>,
    options: {
      readonly before: number;
      readonly signal?: AbortSignal;
      readonly onDamaged?: OnConversationDamaged;
    },
  ): Promise<{
    readonly threads: ConversationStamps;
    readonly undated: number;
  }>;
  /**
   * Remove one conversation {@link stale} found, unless it has been used
   * since, a node or executable input retains it now (`stillUnowned`, asked
   * once no turn or admission can start), or a turn is running in it.
   * Resolves to whether it was removed.
   */
  remove(
    canvasId: string,
    threadId: string,
    options: {
      readonly before: number;
      readonly stillUnowned: () => Promise<boolean>;
    },
  ): Promise<boolean>;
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
  /** Disk maintenance retains all conversations and never expires legacy holds. */
  readonly maintenance?: {
    readonly target: Omit<ArchiveTarget, 'canvasId'>;
    readonly permanent: boolean;
  };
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
  /** Moved from `held` back to `artifacts`, being in use again. */
  restored: SweepTally;
  /** Expired from `held` or permanently deleted from `artifacts`. */
  deleted: SweepTally;
  /** Left in `held`, waiting out the hold. */
  waiting: SweepTally;
  /**
   * Spaces whose node records did not line up. While there is one, no file
   * of the Workspace is set aside or deleted.
   */
  skippedSpaces: number;
  /** Conversations no node owned and nobody had used, removed. */
  conversationsRemoved: number;
  /** Conversations no node owns that could not be dated, left alone. */
  conversationsUndated: number;
  /**
   * Conversations whose event log has a damaged line. Each was kept, and every
   * name anywhere in its log counted as in use.
   */
  damagedConversations: number;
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

const isTextName = (name: string): boolean => TEXT_ARTIFACT.test(name);

/** A soft line break of quoted-printable text, which `.mhtml` parts use. */
const SOFT_BREAK = /=\r?\n/g;

/**
 * Files judged under one hold on the Spaces' writes. Bounds how long writes
 * wait, and what one attempt redoes.
 */
const BATCH_SIZE = 100;

export function emptySweepReport(): SweepReport {
  const tally = (): SweepTally => ({ count: 0, bytes: 0 });
  return {
    spaces: 0,
    artifacts: tally(),
    recent: tally(),
    foreign: tally(),
    setAside: tally(),
    restored: tally(),
    deleted: tally(),
    waiting: tally(),
    skippedSpaces: 0,
    conversationsRemoved: 0,
    conversationsUndated: 0,
    damagedConversations: 0,
  };
}

function add(tally: SweepTally, blob: BlobInfo): void {
  tally.count += 1;
  tally.bytes += blob.size;
}

/**
 * `conversations`, with every damaged event log it meets logged and counted
 * once for the pass, however often the conversation is read.
 */
function noteDamage(
  conversations: SweepConversations,
  report: SweepReport,
): SweepConversations {
  const noted = new Set<string>();
  const onDamaged =
    (canvasId: string): OnConversationDamaged =>
    (threadId, { file, line }) => {
      const key = `${canvasId}/${threadId}`;
      if (noted.has(key)) return;
      noted.add(key);
      report.damagedConversations += 1;
      log.warn(
        { canvasId, threadId, file, line },
        'Artifact sweep keeps a conversation whose event log has a damaged line: every name in the log counts as in use',
      );
    };
  return {
    ...conversations,
    mentions: (canvasId, scanner, options) =>
      conversations.mentions(canvasId, scanner, {
        ...options,
        onDamaged: onDamaged(canvasId),
      }),
    stale: (canvasId, owned, options) =>
      conversations.stale(canvasId, owned, {
        ...options,
        onDamaged: onDamaged(canvasId),
      }),
  };
}

/** What reading one Space's own state says about it. */
interface SpaceStateRead {
  /** Threads owned by nodes or retained executable inputs. */
  readonly threadIds: readonly string[];
  /**
   * Whether the stored node contents line up with the Space's nodes.
   *
   * A node file whose header was damaged by hand reads back without the
   * `src` the header carried, as a plain note, and under the file's name
   * when that is not the node's id; a node file that is gone takes its `src`
   * with it. Either way it shows as a mismatch: a content of another type
   * than its node, or a node that should have a content and has none. What
   * such a Space cites cannot be told, so nothing can be called unused.
   */
  readonly consistent: boolean;
}

/**
 * The names one Space itself mentions: its record, every node's content, its
 * tasks and its memory document. Resolves to `null` when the Space has been
 * deleted since the Spaces were listed.
 */
async function feedSpaceState(
  canvasId: string,
  scanner: MentionScanner,
): Promise<SpaceStateRead | null> {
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
  let otherType = false;
  for (const [nodeId, snapshot] of contents) {
    scanner.feedValue(snapshot.record);
    if (typeById.has(nodeId) && typeById.get(nodeId) !== snapshot.record.type)
      otherType = true;
  }
  const bareNode = nodes.some(
    (node) =>
      typeof node.id !== 'string' ||
      (typeof node.type === 'string' &&
        MD_BACKED_NODE_TYPES.has(node.type) &&
        !contents.has(node.id)),
  );
  scanner.feedValue(await handle.tasks.read());
  const retained = await new InboxStore().retainedPayloads(canvasId);
  scanner.feedValue(retained);
  const memory = await handle.memory.read(SPACE_MEMORY_BLOB_NAME);
  if (memory) scanner.feedText(memory.toString('utf8'));
  const threadIds = retained.map((item) =>
    'threadId' in item ? item.threadId : item.config.targetThreadId,
  );
  for (const node of nodes) {
    if (typeof node.data?.threadId === 'string')
      threadIds.push(node.data.threadId);
  }
  return { threadIds, consistent: !otherType && !bareNode };
}

/**
 * The changes waiting for review in these conversations. Reverting one puts
 * back the nodes it removed.
 */
async function feedChanges(
  canvasId: string,
  scanner: MentionScanner,
  threadIds: Iterable<string>,
): Promise<void> {
  const handle = space(canvasId);
  for (const threadId of new Set(threadIds))
    scanner.feedValue(await handle.changes.read(threadId));
}

/** What the pass has seen of the conversations of each Space. */
type Seen = Map<string, Map<string, string>>;

/**
 * Feed a scanner the conversations of one Space that moved on since the pass
 * saw them (or that it never saw), or that it was told to read again.
 */
async function feedConversationsChangedSince(
  canvasId: string,
  scanner: MentionScanner,
  conversations: SweepConversations,
  seen: Seen,
  alsoRead: ReadonlySet<string>,
  signal: AbortSignal | undefined,
): Promise<ConversationStamps> {
  const earlier = seen.get(canvasId) ?? new Map<string, string>();
  const now = await conversations.stamps(canvasId, { signal });
  const changed = new Set<string>();
  for (const [threadId, stamp] of now) {
    if (earlier.get(threadId) !== stamp || alsoRead.has(threadId))
      changed.add(threadId);
  }
  if (changed.size > 0) {
    const read = await conversations.mentions(canvasId, scanner, {
      only: changed,
      signal,
    });
    for (const [threadId, stamp] of read) earlier.set(threadId, stamp);
    seen.set(canvasId, earlier);
  }
  return now;
}

/** What reading one Space for the names it keeps in use found. */
interface SpaceRead {
  /** Whether its node records line up. */
  readonly consistent: boolean;
  /** Its conversations nobody can reach, left out of what counts as use. */
  readonly stale: ConversationStamps;
}

/**
 * Everything of one Space that keeps an artifact in use. Resolves to `null`
 * when the Space has been deleted since the Spaces were listed.
 *
 * Conversations nobody can reach are found first and not read: what only
 * they mentioned is unused within the same pass.
 */
async function feedSpace(
  canvasId: string,
  scanner: MentionScanner,
  conversations: SweepConversations,
  report: SweepReport,
  seen: Seen,
  before: number | null,
  signal: AbortSignal | undefined,
): Promise<SpaceRead | null> {
  const read = await feedSpaceState(canvasId, scanner);
  if (!read) return null;
  const found =
    before === null
      ? { threads: new Map<string, string>(), undated: 0 }
      : await conversations.stale(canvasId, new Set(read.threadIds), {
          before,
          signal,
        });
  report.conversationsUndated += found.undated;
  const stamps = await conversations.mentions(canvasId, scanner, {
    skip: new Set(found.threads.keys()),
    signal,
  });
  seen.set(canvasId, new Map([...stamps, ...found.threads]));
  await feedChanges(canvasId, scanner, [...read.threadIds, ...stamps.keys()]);
  return { consistent: read.consistent, stale: found.threads };
}

/**
 * Remove the conversations a pass found nobody can reach, now that
 * everything has been read. Resolves to the ones removed.
 */
async function removeStale(
  canvasId: string,
  stale: ConversationStamps,
  conversations: SweepConversations,
  before: number,
  sameWorkspace: () => void,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  const owns = async (threadId: string): Promise<boolean> => {
    const record = await space(canvasId).read();
    // A Space deleted meanwhile takes its conversations with it elsewhere;
    // this is not the place to decide they are nobody's.
    if (!record) return true;
    if (
      (record.state.nodes as readonly { data?: { threadId?: unknown } }[]).some(
        (node) => node.data?.threadId === threadId,
      )
    )
      return true;
    return (await new InboxStore().retainedPayloads(canvasId)).some(
      (item) =>
        ('threadId' in item ? item.threadId : item.config.targetThreadId) ===
        threadId,
    );
  };
  const removed: string[] = [];
  for (const threadId of stale.keys()) {
    signal?.throwIfAborted();
    // Checked right before the removal takes its own hold on the Workspace.
    sameWorkspace();
    if (
      await conversations.remove(canvasId, threadId, {
        before,
        stillUnowned: async () => !(await owns(threadId)),
      })
    )
      removed.push(threadId);
  }
  return removed;
}

interface SweepScopes {
  readonly artifacts: BlobScope;
  readonly held: BlobScope;
}

interface SpaceBlobsFound {
  readonly canvasId: string;
  readonly scopes: SweepScopes;
  readonly artifacts: readonly BlobInfo[];
  readonly held: readonly { blob: BlobInfo; scopes: SweepScopes }[];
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
  const quotedPrintable = /\.mhtml?$/i.test(name);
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
    // `=2D` for a hyphen and the like: a snapshot's own encoding of a name.
    if (quotedPrintable)
      scanner.feedText(
        text.replace(/=([0-9A-F]{2})/gi, (_, hex: string) =>
          String.fromCharCode(parseInt(hex, 16)),
        ),
      );
    // Long enough to hold a name and a soft break cut in two.
    carry = text.slice(
      // A quoted-printable name is up to three times as long as it reads.
      -((quotedPrintable ? 3 * longestName : longestName) + 4),
    );
  }
  if (/\.mhtml?$/i.test(name)) await feedBase64Parts(scope, name, scanner);
}

/**
 * Feed a scanner the text parts of an `.mhtml` file that are base64 encoded,
 * decoded: the renderer shows them, and their raw form hides any name.
 */
async function feedBase64Parts(
  scope: BlobScope,
  name: string,
  scanner: MentionScanner,
): Promise<void> {
  const bytes = await scope.read(name);
  if (!bytes) return;
  for (const part of bytes.toString('latin1').split(/\r?\n--/)) {
    const split = /\r?\n\r?\n/.exec(part);
    if (!split) continue;
    const headers = part.slice(0, split.index);
    if (
      !/content-transfer-encoding:\s*base64/i.test(headers) ||
      !/content-type:\s*text\//i.test(headers)
    )
      continue;
    const body = Buffer.from(
      part.slice(split.index + split[0].length).replace(/\s+/g, ''),
      'base64',
    );
    scanner.feedText(body.toString('utf8'));
    // A name in another character set is found from the raw bytes too.
    scanner.feedText(body.toString('utf16le'));
  }
}

/**
 * Follow artifacts that cite artifacts: a page in use keeps its images.
 *
 * Returns a function that feeds `scanner` every text artifact it mentions
 * (and every one the Server did not name, which is always kept),
 * in `artifacts` and in `held` alike (the live one when a name is in both),
 * and repeats until a round finds no new one, so a page citing a page citing
 * an image is followed to the end. It remembers what it read, so calling it
 * again after the scanner learned more only reads what is new.
 */
function createTextFollower(
  found: readonly SpaceBlobsFound[],
  scanner: MentionScanner,
  longestName: number,
  signal: AbortSignal | undefined,
): () => Promise<void> {
  const read = new Set<string>();
  return async () => {
    for (;;) {
      let progressed = false;
      for (const { canvasId, artifacts, held, scopes: blobs } of found) {
        const live = new Set(artifacts.map((blob) => blob.name));
        const candidates = [
          ...artifacts.map((blob) => ({ blob, scope: blobs.artifacts })),
          ...held
            .filter(({ blob }) => !live.has(blob.name))
            .map(({ blob, scopes }) => ({ blob, scope: scopes.held })),
        ];
        for (const { blob, scope } of candidates) {
          const key = `${canvasId}\0${blob.name}`;
          if (
            read.has(key) ||
            !isTextName(blob.name) ||
            // A file the Server did not name is never set aside, so a page
            // among them is in use whether or not anything names it.
            !(GENERATED_NAME.test(blob.name)
              ? scanner.mentioned.has(blob.name)
              : true)
          )
            continue;
          read.add(key);
          const before = scanner.mentioned.size;
          await feedTextArtifact(
            scope,
            blob.name,
            scanner,
            longestName,
            signal,
          );
          progressed ||= scanner.mentioned.size > before;
        }
      }
      if (!progressed || scanner.complete) return;
    }
  };
}

function discard(
  scope: BlobScope,
  blob: BlobInfo,
  maintenance: SweepOptions['maintenance'],
) {
  return maintenance
    ? scope.deleteIfUnchanged(blob.name, blob.updatedAt)
    : scope.delete(blob.name);
}

/**
 * Copy one blob into another area, leaving the original where it is. Resolves
 * to the copy, or null when the original is gone, or was
 * written again while it was copied, in which case the copy is dropped.
 */
async function copy(
  from: BlobScope,
  to: BlobScope,
  blob: BlobInfo,
  maintenance: SweepOptions['maintenance'],
): Promise<BlobInfo | null> {
  const opened = await from.open(blob.name);
  if (!opened) return null;
  const written = await to.put(blob.name, opened.body);
  const current = await from.head(blob.name);
  if (current?.updatedAt === blob.updatedAt && written.size === blob.size)
    return written;
  await discard(to, written, maintenance);
  return null;
}

/** Whether a write failed because the disk has no room left. */
function isNoSpace(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOSPC';
}

/**
 * Whether this Space can move blobs between `artifacts` and `held` by renaming
 * them, which needs no free space. A full disk is when that matters most.
 */
async function movesInPlace({
  artifacts,
  held,
}: SweepScopes): Promise<boolean> {
  return (
    (await artifacts.canMoveTo?.('held')) === true &&
    (await held.canMoveTo?.('artifacts')) === true
  );
}

/**
 * Move one file to `held` by renaming it. Resolves to whether it moved; a
 * disk too full even to create `held` leaves the file where it is, for the
 * next pass, and does not end this one.
 */
async function renameAside(
  canvasId: string,
  blob: BlobInfo,
  artifacts: BlobScope,
): Promise<boolean> {
  try {
    return (
      (await artifacts.moveIfUnchanged?.(blob.name, blob.updatedAt, 'held')) ===
      true
    );
  } catch (err) {
    if (!isNoSpace(err)) throw err;
    log.warn(
      { canvasId, name: blob.name },
      'Artifact sweep has no room to set a file aside',
    );
    return false;
  }
}

/** Something the final look at the Workspace decides about. */
interface Pending {
  readonly canvasId: string;
  readonly scopes: SweepScopes;
  readonly blob: BlobInfo;
  /**
   * `aside`: to be moved to `held`; `moved` says whether by renaming it when
   * decided, or by a copy made beforehand with the original still in place.
   * `expired`: waiting in `held`.
   * `permanent`: delete directly from `artifacts` after the same second look.
   */
  readonly kind: 'aside' | 'expired' | 'permanent';
  readonly moved?: 'rename' | BlobInfo;
}

/** The names of the files a pass handled in one Space, for the log. */
interface Done {
  readonly aside: string[];
  readonly restored: string[];
  readonly deleted: string[];
}

function doneOf(done: Map<string, Done>, canvasId: string): Done {
  let record = done.get(canvasId);
  if (!record) {
    record = { aside: [], restored: [], deleted: [] };
    done.set(canvasId, record);
  }
  return record;
}

/**
 * Log the names, which are what someone checks before switching the sweep on
 * and needs to move a file back by hand.
 */
function logDone(
  done: ReadonlyMap<string, Done>,
  tense: 'would' | 'did',
): void {
  const would = tense === 'would';
  for (const [canvasId, { aside, restored, deleted }] of done) {
    if (aside.length > 0)
      log.info(
        { canvasId, names: aside },
        would
          ? 'Artifact sweep would set these aside'
          : 'Artifact sweep set these aside',
      );
    if (restored.length > 0)
      log.info(
        { canvasId, names: restored },
        would
          ? 'Artifact sweep would put these back'
          : 'Artifact sweep put these back',
      );
    if (deleted.length > 0)
      log.info(
        { canvasId, names: deleted },
        would
          ? 'Artifact sweep would delete these'
          : 'Artifact sweep deleted these',
      );
  }
}

/**
 * Read the Workspace once more for what a batch's names are mentioned by:
 * every Space's own state and the changes of its conversations, the
 * conversations that moved on since the pass read them, and the Workspace's
 * `setting/` folder. Resolves to `false`, with the scanner not to be trusted,
 * when the Spaces are no longer the ones the pass started from or a Space's
 * records no longer line up.
 */
async function feedWorkspaceAgain(
  scanner: MentionScanner,
  canvasIds: readonly string[],
  conversations: SweepConversations,
  seen: Seen,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const listed = new Set(await getStructuredStore().spaces().listIds());
  if (
    listed.size !== canvasIds.length ||
    !canvasIds.every((canvasId) => listed.has(canvasId))
  )
    return false;
  for (const canvasId of canvasIds) {
    signal?.throwIfAborted();
    const read = await feedSpaceState(canvasId, scanner);
    if (!read?.consistent) return false;
    const now = await feedConversationsChangedSince(
      canvasId,
      scanner,
      conversations,
      seen,
      new Set(),
      signal,
    );
    await feedChanges(canvasId, scanner, [...read.threadIds, ...now.keys()]);
  }
  await feedConversationsChangedSince(
    '',
    scanner,
    conversations,
    seen,
    new Set(),
    signal,
  );
  await feedWorkspaceSettings(scanner, signal);
  return true;
}

/** What every Space holds, and every name in it. */
interface Inventory {
  readonly found: SpaceBlobsFound[];
  /** Names in `artifacts` and in `held`: one that is named again is put back. */
  readonly names: Set<string>;
  readonly longestName: number;
}

async function listBlobs(
  canvasIds: readonly string[],
  signal: AbortSignal | undefined,
  maintenance: SweepOptions['maintenance'],
): Promise<Inventory> {
  const found: SpaceBlobsFound[] = [];
  const attachments = maintenance ? getArchiveStore().attachments : undefined;
  if (maintenance && !attachments)
    throw new Error('Attachment maintenance unavailable');
  const names = new Set<string>();
  let longestName = 0;
  for (const canvasId of canvasIds) {
    signal?.throwIfAborted();
    const blobs =
      maintenance && attachments
        ? attachments({ ...maintenance.target, canvasId })
        : space(canvasId);
    const artifacts = await blobs.artifacts.list();
    const held: { blob: BlobInfo; scopes: SweepScopes }[] = [];
    for (const scopes of 'legacy' in blobs ? [blobs, blobs.legacy] : [blobs])
      for (const blob of await scopes.held.list()) held.push({ blob, scopes });
    found.push({ canvasId, scopes: blobs, artifacts, held });
    for (const blob of [...artifacts, ...held.map((item) => item.blob)]) {
      names.add(blob.name);
      longestName = Math.max(longestName, blob.name.length);
    }
  }
  return { found, names, longestName };
}

/** What the second look at the Workspace needs of the pass that precedes it. */
interface SecondLook {
  readonly maintenance: SweepOptions['maintenance'];
  readonly canvasIds: readonly string[];
  readonly conversations: SweepConversations;
  /** What the pass saw of each conversation when it finished reading. */
  readonly seen: Seen;
  /** Every artifact name the pass listed, in `artifacts` and in `held`. */
  readonly names: ReadonlySet<string>;
  /** What the pass found in use from the places it will not read again. */
  readonly used: ReadonlySet<string>;
}

/**
 * Decide a batch with the writes of every Space held back: read the
 * Workspace once more for the batch's names, and remove only what is still
 * unmentioned. Anything mentioned, or written again, stays where it is and
 * a copy made for it is dropped. Keeps the whole batch when the second look
 * cannot be trusted ({@link feedWorkspaceAgain}).
 */
async function decide(
  batch: readonly Pending[],
  look: SecondLook,
  report: SweepReport,
  done: Map<string, Done>,
  sameWorkspace: () => void,
  signal: AbortSignal | undefined,
): Promise<void> {
  const ready: Pending[] = [];
  for (const item of batch) {
    signal?.throwIfAborted();
    sameWorkspace();
    if (look.maintenance && item.kind !== 'permanent') {
      const { moved, scopes, blob } = item;
      const source = moved === 'rename' ? scopes.artifacts : scopes.held;
      const candidate = moved && moved !== 'rename' ? moved : blob;
      if (
        source.prepareTransfer &&
        !(await source.prepareTransfer(candidate))
      ) {
        if (item.kind === 'expired') add(report.waiting, blob);
        continue;
      }
    }
    ready.push(item);
  }
  if (!ready.length) return;
  await withCanvasMutexes(look.canvasIds, async () => {
    sameWorkspace();
    // Every name, not only the batch's, and listed afresh: a page that a node
    // took up or an upload that arrived since the pass read keeps its
    // images, whichever batch they are in.
    const inventory = await listBlobs(look.canvasIds, signal, look.maintenance);
    const final = createMentionScanner(inventory.names);
    // What an unchanged conversation named is not read again, but a page it
    // named may have been edited since: its names are roots all the same.
    final.feedText([...look.used].join('\n'));
    // An artifact that arrived since the pass listed them may be named by a
    // conversation the pass will not read again: keep the batch, and judge
    // it in the next pass.
    const arrived = [...inventory.names].some((name) => !look.names.has(name));
    // The stamps are this batch's own; another batch reads what it needs.
    const seen: Seen = new Map(
      [...look.seen].map(([canvasId, stamps]) => [canvasId, new Map(stamps)]),
    );
    const steady =
      !arrived &&
      (await feedWorkspaceAgain(
        final,
        look.canvasIds,
        look.conversations,
        seen,
        signal,
      ));
    if (steady)
      await createTextFollower(
        inventory.found,
        final,
        inventory.longestName,
        signal,
      )();

    for (const { canvasId, blob, kind, moved, scopes: blobs } of ready) {
      signal?.throwIfAborted();
      // Each removal acts on the Workspace the pass started in.
      sameWorkspace();
      const record = doneOf(done, canvasId);
      const unused = steady && !final.mentioned.has(blob.name);
      if (kind !== 'aside') {
        const scope = kind === 'expired' ? blobs.held : blobs.artifacts;
        if (unused && (await discard(scope, blob, look.maintenance))) {
          add(report.deleted, blob);
          record.deleted.push(blob.name);
        } else if (kind === 'expired') {
          add(report.waiting, blob);
        }
        continue;
      }
      // Written again since it was listed: the new bytes are not old, and
      // are not moved or removed.
      if (!moved) continue;
      let retired = false;
      if (unused && moved === 'rename') {
        retired = await renameAside(canvasId, blob, blobs.artifacts);
      } else if (unused && moved !== 'rename') {
        // The verified copy must still be present and owned at retirement.
        if (
          !look.maintenance ||
          (await blobs.held.head(blob.name))?.updatedAt === moved.updatedAt
        )
          retired = await blobs.artifacts.deleteIfUnchanged(
            blob.name,
            blob.updatedAt,
          );
      }
      if (retired) {
        add(report.setAside, blob);
        record.aside.push(blob.name);
        continue;
      }
      // A renamed file has no copy to drop: `held` may hold an older one
      // that the next pass reads like any other.
      if (moved !== 'rename')
        await discard(blobs.held, moved, look.maintenance);
    }
  });
}

/**
 * Sweep the Workspace this call runs in.
 *
 * Rejects without having changed anything when a Space, a conversation or an
 * artifact cannot be read; a failure while removing, moving or deleting
 * leaves what was already handled as it is, and the next pass continues.
 */
export async function sweepWorkspace(
  source: SweepConversations,
  options: SweepOptions,
  report = emptySweepReport(),
): Promise<SweepReport> {
  const { signal, mode, unusedAgeMs, holdMs, maintenance } = options;
  const now = (options.now ?? Date.now)();
  const conversations = noteDamage(source, report);
  // Every step below resolves the Workspace afresh. Should the open
  // Workspace change mid-pass, what was read is about another one.
  const workspaceKey = getWorkspaceKey();
  const sameWorkspace = (): void => {
    if (getWorkspaceKey() !== workspaceKey)
      throw new Error('The Workspace changed during the artifact sweep');
  };

  const canvasIds = await getStructuredStore().spaces().listIds();
  const { found, names, longestName } = await listBlobs(
    canvasIds,
    signal,
    maintenance,
  );
  for (const { artifacts } of found)
    for (const blob of artifacts) add(report.artifacts, blob);
  report.spaces = found.length;

  const scanner = createMentionScanner(names);
  const before = now - unusedAgeMs;
  const seen: Seen = new Map();
  const stale = new Map<string, ConversationStamps>();
  // The conversations of no Space first, then every Space.
  seen.set('', new Map(await conversations.mentions('', scanner, { signal })));
  for (const canvasId of canvasIds) {
    signal?.throwIfAborted();
    sameWorkspace();
    const read = await feedSpace(
      canvasId,
      scanner,
      conversations,
      report,
      seen,
      maintenance ? null : before,
      signal,
    );
    if (!read) continue;
    if (!read.consistent) {
      report.skippedSpaces += 1;
      log.warn(
        { canvasId },
        'Artifact sweep sets no file aside: the node records of this Space do not line up',
      );
    }
    if (read.stale.size > 0) stale.set(canvasId, read.stale);
  }
  await feedWorkspaceSettings(scanner, signal);
  const followText = createTextFollower(found, scanner, longestName, signal);
  // Every read that can fail is done before anything is removed.
  await followText();

  // Everything has been read. Conversations nobody can reach go now, before
  // any file is judged, so that one found to be alive can still be read.
  const alive = new Map<string, Set<string>>();
  for (const [canvasId, threads] of stale) {
    signal?.throwIfAborted();
    sameWorkspace();
    const removed =
      mode === 'on'
        ? await removeStale(
            canvasId,
            threads,
            conversations,
            before,
            sameWorkspace,
            signal,
          )
        : [...threads.keys()];
    report.conversationsRemoved += removed.length;
    // Left standing in `on` (used, owned or running since): not nobody's.
    if (mode === 'on')
      alive.set(
        canvasId,
        new Set([...threads.keys()].filter((id) => !removed.includes(id))),
      );
    if (removed.length > 0)
      log.info(
        { canvasId, threadIds: removed },
        mode === 'on'
          ? 'Artifact sweep removed these conversations'
          : 'Artifact sweep would remove these conversations',
      );
  }
  // What moved on since it was read, or was never read, counts too; and so
  // does a conversation that was meant to go and did not.
  for (const canvasId of ['', ...canvasIds]) {
    signal?.throwIfAborted();
    await feedConversationsChangedSince(
      canvasId,
      scanner,
      conversations,
      seen,
      alive.get(canvasId) ?? new Set(),
      signal,
    );
  }
  await followText();
  const used = scanner.mentioned;
  // Use is decided across the Workspace, so one Space that cannot say what
  // it cites leaves every Space's files where they are.
  const judging = report.skippedSpaces === 0;

  const pending: Pending[] = [];
  const putBack: { canvasId: string; blob: BlobInfo; scopes: SweepScopes }[] =
    [];
  for (const { canvasId, artifacts, held, scopes } of found) {
    const live = new Set(artifacts.map((blob) => blob.name));
    for (const { blob, scopes: source } of held) {
      if (used.has(blob.name)) {
        if (!maintenance || !live.has(blob.name)) {
          putBack.push({ canvasId, blob, scopes: source });
          live.add(blob.name);
        }
      } else if (
        judging &&
        source === scopes &&
        !blob.restoreOnly &&
        !maintenance?.permanent &&
        blob.updatedAt > 0 &&
        now - blob.updatedAt >= holdMs
      ) {
        pending.push({ canvasId, blob, scopes, kind: 'expired' });
      } else {
        add(report.waiting, blob);
      }
    }
    for (const blob of artifacts) {
      if (used.has(blob.name)) continue;
      // A blob whose backend reports no time is never old enough.
      if (!(blob.updatedAt > 0 && now - blob.updatedAt >= unusedAgeMs))
        add(report.recent, blob);
      else if (!GENERATED_NAME.test(blob.name)) add(report.foreign, blob);
      else if (judging)
        pending.push({
          canvasId,
          blob,
          scopes,
          kind: maintenance?.permanent ? 'permanent' : 'aside',
        });
    }
  }
  const done = new Map<string, Done>();

  if (mode === 'report') {
    for (const { canvasId, blob, scopes } of putBack) {
      if (maintenance && !(await scopes.held.head(blob.name))) continue;
      add(report.restored, blob);
      doneOf(done, canvasId).restored.push(blob.name);
    }
    for (const { canvasId, blob, kind, scopes } of pending) {
      if (
        maintenance &&
        kind === 'expired' &&
        !(await scopes.held.head(blob.name))
      ) {
        add(report.waiting, blob);
        continue;
      }
      if (kind !== 'aside') {
        add(report.deleted, blob);
        doneOf(done, canvasId).deleted.push(blob.name);
      } else {
        add(report.setAside, blob);
        doneOf(done, canvasId).aside.push(blob.name);
      }
    }
    logDone(done, 'would');
    log.info({ mode, ...report }, 'Artifact sweep finished');
    return report;
  }

  // A file that is in use again goes back first: it is being served from
  // nowhere until it does.
  for (const { canvasId, blob, scopes: blobs } of putBack) {
    signal?.throwIfAborted();
    sameWorkspace();
    // One in `artifacts` under the same name is the one in use: this is a
    // copy left by a pass that stopped half way.
    if (!(await blobs.artifacts.head(blob.name))) {
      if (
        maintenance &&
        blobs.held.prepareTransfer &&
        !(await blobs.held.prepareTransfer(blob))
      )
        continue;
      const rename = await movesInPlace(blobs);
      try {
        const back = rename
          ? await blobs.held.moveIfUnchanged?.(
              blob.name,
              blob.updatedAt,
              'artifacts',
            )
          : await copy(blobs.held, blobs.artifacts, blob, maintenance);
        if (!back) continue;
      } catch (err) {
        if (!isNoSpace(err)) throw err;
        // No room to copy it back: it stays in `held` until there is.
        log.warn(
          { canvasId, name: blob.name },
          'Artifact sweep has no room to put a file back',
        );
        continue;
      }
      add(report.restored, blob);
      doneOf(done, canvasId).restored.push(blob.name);
      // A rename leaves nothing behind in `held`.
      if (rename) continue;
    } else if (maintenance) continue;
    await discard(blobs.held, blob, maintenance);
  }

  const look: SecondLook = {
    maintenance,
    canvasIds,
    conversations,
    seen,
    names,
    used,
  };
  const decideAll = async (items: readonly Pending[]): Promise<void> => {
    for (let start = 0; start < items.length; start += BATCH_SIZE)
      await decide(
        items.slice(start, start + BATCH_SIZE),
        look,
        report,
        done,
        sameWorkspace,
        signal,
      );
  };

  // What has waited out its hold goes first: on a full disk that is what
  // makes room for the rest.
  await decideAll(pending.filter((item) => item.kind !== 'aside'));

  // A file is moved by renaming it where the Space's areas allow it, at the
  // moment it is decided. Elsewhere it is copied now, which is the slow part
  // and needs no hold on anything: the originals stay until the batch is
  // decided. The copy needs room, so a full disk ends the copying, not the
  // pass; what was copied is decided, the rest is tried again next time.
  const inPlace = new Map<string, boolean>();
  const toMove: Pending[] = [];
  let outOfRoom = false;
  for (const item of pending) {
    if (item.kind !== 'aside') continue;
    signal?.throwIfAborted();
    sameWorkspace();
    let rename = inPlace.get(item.canvasId);
    if (rename === undefined) {
      rename = await movesInPlace(item.scopes);
      inPlace.set(item.canvasId, rename);
    }
    if (rename) {
      toMove.push({ ...item, moved: 'rename' });
      continue;
    }
    if (outOfRoom) continue;
    const blobs = item.scopes;
    try {
      if (
        maintenance &&
        blobs.artifacts.prepareTransfer &&
        !(await blobs.artifacts.prepareTransfer(item.blob, 'copy-source'))
      )
        continue;
      const copied = await copy(
        blobs.artifacts,
        blobs.held,
        item.blob,
        maintenance,
      );
      if (copied) toMove.push({ ...item, moved: copied });
    } catch (err) {
      if (!isNoSpace(err)) throw err;
      log.warn(
        { canvasId: item.canvasId, name: item.blob.name },
        'Artifact sweep ran out of disk space while setting files aside',
      );
      // Only copying is over: a Space that renames needs no room.
      outOfRoom = true;
    }
  }
  await decideAll(toMove);
  logDone(done, 'did');

  log.info({ mode, ...report }, 'Artifact sweep finished');
  return report;
}
