import path from 'path';
import fs from 'fs/promises';
import { constants } from 'fs';
import { randomUUID } from 'crypto';
import { errorCode, StorageError, toStorageError } from './errors';

const noFollowFlag = 'O_NOFOLLOW' in constants ? constants.O_NOFOLLOW : 0;

function ignoreBestEffortError(error: unknown): void {
  void error;
}

export async function assertRegularTarget(target: string, file: string): Promise<void> {
  try {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink()) {
      throw new StorageError('unsafe_path', `Unsafe storage path: ${file}`);
    }
  } catch (error) {
    if (error instanceof StorageError) throw error;
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

async function fsyncFile(filePath: string) {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    await handle.sync();
  } finally {
    await handle?.close();
  }
}

async function fsyncDir(dir: string) {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(dir, 'r');
    await handle.sync();
  } catch (error) {
    // Some platforms/filesystems do not support fsync on directories.
    // Other errors should surface because they weaken durability guarantees.
    if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EISDIR'].includes(errorCode(error) ?? '')) throw error;
  } finally {
    await handle?.close();
  }
}

export async function durableWriteFile(filePath: string, content: string) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`);
  try {
    const mode = await fs
      .stat(filePath)
      .then((stat) => stat.mode & 0o777)
      .catch(() => 0o600);
    await fs.writeFile(tmp, content, { encoding: 'utf8', mode });
    await fsyncFile(tmp);
    await fs.rename(tmp, filePath);
    await fsyncDir(dir);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(ignoreBestEffortError);
    throw toStorageError('filesystem', `Failed to write ${filePath}`, error);
  }
}

export function openAppendFlags(): number {
  return constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | noFollowFlag;
}
