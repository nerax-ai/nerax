import path from 'path';
import fs from 'fs/promises';
import { mkdirSync, realpathSync } from 'fs';
import { errorCode, StorageError, toStorageError } from './errors';
import { assertRegularTarget, durableWriteFile, openAppendFlags } from './file-io';
import { withFileLock } from './lock';
import {
  assertContainedExistingAncestors,
  assertContainedReadTarget,
  ensureContainedDir,
  ensureContainedDirSync,
  isOutsideRoot,
  normalizeSegment,
  resolveLexical,
} from './path-safety';
import type { StorageDir, LockOptions, UpdateJSONOptions } from './types';

async function resolveForRead(root: string, realRoot: string, base: string, file: string): Promise<string> {
  const target = resolveLexical(base, file);
  try {
    await assertContainedReadTarget(root, realRoot, target, 'storage path');
  } catch (error) {
    if (error instanceof StorageError) throw error;
    if (errorCode(error) !== 'ENOENT') throw toStorageError('filesystem', `Failed to resolve ${file}`, error);
  }
  return target;
}

async function resolveForWrite(root: string, realRoot: string, base: string, file: string): Promise<string> {
  const target = resolveLexical(base, file);
  const parent = path.dirname(target);

  try {
    await ensureContainedDir(root, realRoot, parent, 'storage path');
  } catch (error) {
    if (error instanceof StorageError) throw error;
    throw toStorageError('filesystem', `Failed to resolve parent for ${file}`, error);
  }

  return target;
}

async function resolveForDelete(root: string, realRoot: string, base: string, file: string): Promise<string> {
  const target = resolveLexical(base, file);

  try {
    await assertContainedReadTarget(root, realRoot, target, 'storage path');
  } catch (error) {
    if (error instanceof StorageError) throw error;
    if (errorCode(error) !== 'ENOENT') throw toStorageError('filesystem', `Failed to resolve parent for ${file}`, error);
  }

  return target;
}

function createDir(base: string): FileStorageDir {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return createDirWithin(base, realpathSync(base));
}

export interface FileStorageDir extends StorageDir {
  size(file: string): Promise<number | undefined>;
  move(source: string, destination: string): Promise<boolean>;
  withLock<T>(file: string, options: LockOptions, fn: () => Promise<T>): Promise<T>;
}

export function createStorageDir(basePath: string): FileStorageDir {
  return createDir(basePath);
}

function createDirWithin(base: string, realRoot: string): FileStorageDir {
  const dir: FileStorageDir = {
    path: base,

    async read(file) {
      const p = await resolveForRead(base, realRoot, base, file);
      try {
        await assertRegularTarget(p, file);
        return await fs.readFile(p, 'utf8');
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return undefined;
        throw toStorageError('filesystem', `Failed to read ${file}`, error);
      }
    },

    async write(file, content) {
      const p = await resolveForWrite(base, realRoot, base, file);
      await withFileLock(p, {}, () => durableWriteFile(p, content));
    },

    async withLock(file, options, fn) {
      return withFileLock(await resolveForWrite(base, realRoot, base, file), options, fn);
    },

    async size(file) {
      const target = await resolveForRead(base, realRoot, base, file);
      try {
        const stat = await fs.lstat(target);
        if (!stat.isFile()) throw new StorageError('unsafe_path', `Unsafe storage file: ${file}`);
        return stat.size;
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return undefined;
        throw toStorageError('filesystem', `Failed to stat ${file}`, error);
      }
    },

    async move(source, destination) {
      const from = await resolveForRead(base, realRoot, base, source);
      const to = await resolveForWrite(base, realRoot, base, destination);
      if (from === to) throw new StorageError('unsafe_path', 'Source and destination must differ');
      const [first, second] = from < to ? [from, to] : [to, from];
      return withFileLock(first, {}, () => withFileLock(second, {}, async () => {
        if (await dir.size(source) === undefined) return false;
        await dir.size(destination); // reject non-regular targets, including symlinks
        await fs.rename(from, to);
        return true;
      }));
    },

    async append(file, content, options = {}) {
      const p = await resolveForWrite(base, realRoot, base, file);
      await withFileLock(p, options, async () => {
        await assertRegularTarget(p, file);
        let handle: fs.FileHandle | undefined;
        try {
          handle = await fs.open(p, openAppendFlags(), 0o600);
          await handle.write(content, undefined, 'utf8');
          await handle.sync();
        } catch (error) {
          if (errorCode(error) === 'ELOOP') throw new StorageError('unsafe_path', `Unsafe storage path: ${file}`, error);
          throw toStorageError('filesystem', `Failed to append ${file}`, error);
        } finally {
          await handle?.close();
        }
      });
    },

    async readJSON<T>(file: string) {
      const raw = await this.read(file);
      if (raw === undefined) return undefined;
      try {
        return JSON.parse(raw) as T;
      } catch (error) {
        throw new StorageError('corrupt_json', `Corrupt JSON: ${file}`, error);
      }
    },

    async writeJSON(file, data) {
      await this.write(file, JSON.stringify(data, null, 2));
    },

    async updateJSON<T>(
      file: string,
      defaultValue: T | (() => T | Promise<T>),
      updater: (current: T) => T | Promise<T>,
      options: UpdateJSONOptions = {},
    ): Promise<T> {
      const p = await resolveForWrite(base, realRoot, base, file);

      return withFileLock(p, options, async () => {
        const existing = await this.readJSON<T>(file);
        const current: T =
          existing === undefined
            ? typeof defaultValue === 'function'
              ? await (defaultValue as () => T | Promise<T>)()
              : defaultValue
            : existing;
        const next = await updater(current);
        await durableWriteFile(p, JSON.stringify(next, null, 2));
        return next;
      });
    },

    async delete(file) {
      const p = await resolveForDelete(base, realRoot, base, file);
      try {
        await fs.lstat(path.dirname(p));
        await withFileLock(p, {}, () => fs.unlink(p));
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return;
        throw toStorageError('filesystem', `Failed to delete ${file}`, error);
      }
    },

    namespace(name: string) {
      const target = resolveLexical(base, normalizeSegment(name));
      assertContainedExistingAncestors(base, realRoot, target, 'namespace');
      ensureContainedDirSync(base, realRoot, target, 'namespace');
      const namespaceRoot = realpathSync(target);
      if (isOutsideRoot(realRoot, namespaceRoot)) {
        throw new StorageError('unsafe_path', `Unsafe namespace: ${name}`);
      }
      return createDirWithin(target, namespaceRoot);
    },
  };

  return dir;
}
