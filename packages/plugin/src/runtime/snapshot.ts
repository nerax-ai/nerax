import { createHash } from 'crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'fs';
import { basename, dirname, join, relative, resolve } from 'path';
import { StorageError } from '@nerax-ai/storage';
import { isOutsideRoot } from '../registry-path';

const runtimeSnapshotIgnoredEntries = new Set([
  '.git',
  '.hg',
  '.svn',
  '.nerax-plugin-runtime',
  '.nerax-runtime-cache',
  '.turbo',
  '.vite',
  'coverage',
  'node_modules/.nerax-runtime-cache',
  'node_modules/.cache',
]);

export function hashPluginDirectory(root: string): string {
  const hash = createHash('sha256');
  const realRoot = realpathSync(root);
  const visit = (dir: string, prefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (runtimeSnapshotIgnoredEntries.has(entry.name)) continue;
      const absolute = join(dir, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!shouldIncludeRuntimeSnapshotPath(root, absolute)) continue;
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) {
        throw new StorageError('unsafe_path', `Unsafe plugin runtime snapshot entry: ${absolute}`);
      }
      if (stat.isDirectory()) {
        const realDir = realpathSync(absolute);
        if (isOutsideRoot(realRoot, realDir)) {
          throw new StorageError('unsafe_path', `Unsafe plugin runtime snapshot entry: ${absolute}`);
        }
        visit(absolute, relativePath);
        continue;
      }
      if (!stat.isFile()) continue;
      hash.update(relativePath);
      hash.update('\0');
      hash.update(String(stat.size));
      hash.update('\0');
      hash.update(readFileSync(absolute));
      hash.update('\0');
    }
  };
  visit(root);
  return hash.digest('hex').slice(0, 16);
}

export function shouldIncludeRuntimeSnapshotPath(root: string, source: string): boolean {
  const pathFromRoot = relative(root, source).replace(/\\/g, '/');
  return pathFromRoot
    .split('/')
    .filter(Boolean)
    .every(
      (part, index, parts) =>
        !runtimeSnapshotIgnoredEntries.has(parts.slice(0, index + 1).join('/')) &&
        !runtimeSnapshotIgnoredEntries.has(part),
    );
}

function isRealDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch (error) {
    void error;
    return false;
  }
}

export function nearestNodeModulesAncestor(path: string): string | undefined {
  let cursor = resolve(path);
  while (true) {
    if (basename(cursor) === 'node_modules' && isRealDirectory(cursor)) return cursor;
    const next = dirname(cursor);
    if (next === cursor) return undefined;
    cursor = next;
  }
}
