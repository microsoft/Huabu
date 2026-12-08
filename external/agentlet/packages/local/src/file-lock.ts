import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import {
  link,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
} from 'node:fs/promises';

/** Contents of a held lock file; identifies its holder for stale recovery. */
interface LockOwner {
  pid: number;
  host: string;
  /** Unique per acquisition, so a release never removes a successor's lock. */
  token: string;
}

const POLL_MS = 25;
/** An unreadable lock this old was left by a holder that died while writing it. */
const ORPHAN_MS = 10_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readOwner(path: string): Promise<LockOwner | null> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as LockOwner;
    return typeof value?.pid === 'number' && typeof value.token === 'string'
      ? value
      : null;
  } catch {
    return null;
  }
}

/**
 * Remove a lock whose holder on this host has exited. The file is first moved
 * aside, so it can be checked to be the one judged stale; a lock taken
 * meanwhile by a live process is put back instead of being removed.
 */
async function breakStale(path: string, stale: LockOwner): Promise<void> {
  const aside = `${path}.${process.pid}.${randomUUID()}.stale`;
  try {
    await rename(path, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const moved = await readOwner(aside);
  if (moved && moved.token !== stale.token) {
    await link(aside, path).catch(() => undefined);
  }
  await unlink(aside).catch(() => undefined);
}

/**
 * Exclusive advisory lock shared by every local process that uses one device
 * credential. A lock left by a process that died is recovered when its holder
 * is on this host and no longer running. Waiting is bounded.
 */
export async function withFileLock<T>(
  path: string,
  work: () => Promise<T>,
  timeoutMs = 60_000,
): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const owner: LockOwner = {
    pid: process.pid,
    host: hostname(),
    token: randomUUID(),
  };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const handle = await open(path, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(owner));
        await handle.sync();
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const holder = await readOwner(path);
    if (holder && holder.host === owner.host && !alive(holder.pid)) {
      await breakStale(path, holder);
      continue;
    }
    if (!holder) {
      const age = await stat(path).then(
        (info) => Date.now() - info.mtimeMs,
        () => 0,
      );
      if (age > ORPHAN_MS) {
        await breakStale(path, { pid: 0, host: owner.host, token: '' });
        continue;
      }
    }
    if (Date.now() > deadline)
      throw new Error(
        `Timed out waiting for the device credential lock at ${path}`,
      );
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  try {
    return await work();
  } finally {
    const current = await readOwner(path);
    if (current?.token === owner.token) await unlink(path).catch(() => {});
  }
}
