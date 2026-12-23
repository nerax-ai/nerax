import path from 'path';
import fs from 'fs/promises';
import { constants } from 'fs';
import { randomUUID } from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import { errorCode, StorageError, toStorageError } from './errors';
import type { LockOptions } from './types';

interface LockQueue {
  running: boolean;
  entries: LockQueueEntry[];
}

interface LockQueueEntry {
  resume: () => void;
  cancel: () => void;
}

const defaultLockTimeoutMs = 5_000;
const lockQueues = new Map<string, LockQueue>();
const activeLockKeys = new AsyncLocalStorage<Map<string, { held: boolean }>>();
const noFollowFlag = 'O_NOFOLLOW' in constants ? constants.O_NOFOLLOW : 0;

function ignoreBestEffortError(error: unknown): void {
  void error;
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lockTimeout(target: string): StorageError {
  return new StorageError('lock_timeout', `Timed out waiting for lock: ${target}`);
}

function remainingLockTime(deadline: number, target: string): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw lockTimeout(target);
  return remaining;
}

async function waitForInProcessTurn(key: string, deadline: number): Promise<LockQueue> {
  let queue = lockQueues.get(key);
  if (!queue) {
    queue = { running: true, entries: [] };
    lockQueues.set(key, queue);
    return queue;
  }

  if (!queue.running) {
    queue.running = true;
    return queue;
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const entry: LockQueueEntry = {
      resume() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      },
      cancel() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(lockTimeout(key));
      },
    };

    const timer = setTimeout(
      () => {
        const index = queue!.entries.indexOf(entry);
        if (index !== -1) queue!.entries.splice(index, 1);
        entry.cancel();
        if (!queue!.running && queue!.entries.length === 0) lockQueues.delete(key);
      },
      remainingLockTime(deadline, key),
    );
    timer.unref?.();

    queue!.entries.push(entry);
  });

  return queue;
}

function releaseInProcessTurn(key: string, queue: LockQueue): void {
  const next = queue.entries.shift();
  if (next) {
    next.resume();
    return;
  }

  queue.running = false;
  if (lockQueues.get(key) === queue) lockQueues.delete(key);
}

async function withInProcessQueue<T>(key: string, deadline: number, fn: () => Promise<T>): Promise<T> {
  const queue = await waitForInProcessTurn(key, deadline);
  try {
    remainingLockTime(deadline, key);
    return await fn();
  } finally {
    releaseInProcessTurn(key, queue);
  }
}

async function readLockToken(lockPath: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as { token?: unknown };
    return typeof parsed.token === 'string' ? parsed.token : undefined;
  } catch (error) {
    void error;
    return undefined;
  }
}

function sameFile(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

async function tryRemoveStaleLock(lockPath: string, staleMs: number): Promise<void> {
  const first = await fs.lstat(lockPath);
  if (first.isSymbolicLink()) throw new StorageError('unsafe_path', `Unsafe lock path: ${lockPath}`);
  if (Date.now() - first.mtimeMs <= staleMs) return;
  const firstToken = await readLockToken(lockPath);

  await delay(Math.min(50, Math.max(1, Math.floor(staleMs / 2))));

  const second = await fs.lstat(lockPath);
  if (second.isSymbolicLink()) throw new StorageError('unsafe_path', `Unsafe lock path: ${lockPath}`);
  const secondToken = await readLockToken(lockPath);
  if (Date.now() - second.mtimeMs <= staleMs) return;
  if (first.mtimeMs !== second.mtimeMs || firstToken !== secondToken) return;

  let handle: fs.FileHandle | undefined;
  const reclaimToken = `reclaim:${randomUUID()}`;
  try {
    handle = await fs.open(lockPath, constants.O_RDWR | noFollowFlag);
    const handleStat = await handle.stat();
    const pathStat = await fs.lstat(lockPath);
    if (!sameFile(handleStat, pathStat)) return;
    if (Date.now() - pathStat.mtimeMs <= staleMs) return;
    if ((await readLockToken(lockPath)) !== secondToken) return;

    await handle.truncate(0);
    await handle.write(
      JSON.stringify({ token: reclaimToken, previousToken: secondToken, pid: process.pid, reclaimedAt: Date.now() }),
      0,
      'utf8',
    );
    await handle.sync();

    const claimedHandleStat = await handle.stat();
    const claimedPathStat = await fs.lstat(lockPath);
    if (!sameFile(claimedHandleStat, claimedPathStat)) return;
    if ((await readLockToken(lockPath)) !== reclaimToken) return;

    await fs.rm(lockPath, { force: true });
  } finally {
    await handle?.close();
  }
}

async function acquireFileLock(
  target: string,
  timeoutMs: number,
  staleMs: number | undefined,
): Promise<() => Promise<void>> {
  const lockPath = `${target}.lock`;
  const start = Date.now();

  while (true) {
    let handle: fs.FileHandle | undefined;
    let created = false;
    const token = randomUUID();
    try {
      handle = await fs.open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | noFollowFlag, 0o600);
      created = true;
      await handle.writeFile(JSON.stringify({ token, pid: process.pid, createdAt: Date.now() }), 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;

      const heartbeat =
        staleMs === undefined
          ? undefined
          : setInterval(
              () => {
                void fs.utimes(lockPath, new Date(), new Date()).catch(ignoreBestEffortError);
              },
              Math.max(5, Math.min(1_000, Math.floor(staleMs / 3))),
            );
      heartbeat?.unref?.();

      return async () => {
        if (heartbeat) clearInterval(heartbeat);
        const currentToken = await readLockToken(lockPath);
        if (currentToken === token) {
          await fs.rm(lockPath, { force: true }).catch(ignoreBestEffortError);
        }
      };
    } catch (error) {
      if (handle) {
        await handle.close().catch(ignoreBestEffortError);
      }
      if (created) {
        await fs.rm(lockPath, { force: true }).catch(ignoreBestEffortError);
      }
      if (errorCode(error) !== 'EEXIST') {
        throw toStorageError('filesystem', `Failed to acquire lock for ${target}`, error);
      }

      if (staleMs !== undefined) {
        try {
          await tryRemoveStaleLock(lockPath, staleMs);
        } catch (statError) {
          if (errorCode(statError) !== 'ENOENT')
            throw toStorageError('filesystem', `Failed to inspect lock for ${target}`, statError);
        }
      }

      if (Date.now() - start > timeoutMs) {
        throw new StorageError('lock_timeout', `Timed out waiting for lock: ${target}`);
      }
      await delay(10);
    }
  }
}

export async function withFileLock<T>(target: string, options: LockOptions, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(target);
  if (activeLockKeys.getStore()?.get(key)?.held) {
    throw new StorageError('lock_timeout', `Reentrant storage lock for ${target}`);
  }

  const deadline = Date.now() + (options.timeoutMs ?? defaultLockTimeoutMs);
  return withInProcessQueue(key, deadline, async () => {
    const release = await acquireFileLock(target, remainingLockTime(deadline, target), options.staleMs);
    // Contexts inherited by detached tasks outlive the critical section.
    // Share the lease object across nested maps, invalidating it on exit.
    const lease = { held: true };
    try {
      const active = new Map(activeLockKeys.getStore());
      active.set(key, lease);
      return await activeLockKeys.run(active, fn);
    } finally {
      lease.held = false;
      await release();
    }
  });
}
