import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync } from 'fs';
import { randomUUID } from 'crypto';
import { isAbsolute, join, relative, resolve, sep } from 'path';
import { StorageError } from '@nerax-ai/storage';
import { assertContainedPath } from './source/path';
export { shortHash } from './registry-utils';

export function isOutsideRoot(root: string, target: string): boolean {
  const pathFromRoot = relative(root, target);
  return pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot);
}

function pathPartsBetween(root: string, target: string): string[] {
  const pathFromRoot = relative(root, target);
  return pathFromRoot ? pathFromRoot.split(sep).filter(Boolean) : [];
}

export function ensureContainedDir(root: string, targetDir: string, label: string): string {
  const resolvedRoot = resolve(root);
  const resolvedTarget = assertContainedPath(resolvedRoot, targetDir, label);

  if (!existsSync(resolvedRoot)) {
    mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
  }
  const realRoot = realpathSync(resolvedRoot);

  let cursor = resolvedRoot;
  for (const part of pathPartsBetween(resolvedRoot, resolvedTarget)) {
    const next = join(cursor, part);
    if (!existsSync(next)) {
      mkdirSync(next, { mode: 0o700 });
    }
    const stat = lstatSync(next);
    if (stat.isSymbolicLink()) {
      throw new StorageError('unsafe_path', `Unsafe ${label}: ${targetDir}`);
    }
    const realNext = realpathSync(next);
    if (isOutsideRoot(realRoot, realNext)) {
      throw new StorageError('unsafe_path', `Unsafe ${label}: ${targetDir}`);
    }
    cursor = next;
  }

  return resolvedTarget;
}

export function assertContainedExistingPath(root: string, target: string, label: string): string {
  const resolvedRoot = resolve(root);
  const resolvedTarget = assertContainedPath(resolvedRoot, target, label);
  if (!existsSync(resolvedRoot)) return resolvedTarget;

  const realRoot = realpathSync(resolvedRoot);
  let cursor = resolvedRoot;
  for (const part of pathPartsBetween(resolvedRoot, resolvedTarget)) {
    const next = join(cursor, part);
    if (!existsSync(next)) break;
    const stat = lstatSync(next);
    if (stat.isSymbolicLink()) {
      throw new StorageError('unsafe_path', `Unsafe ${label}: ${target}`);
    }
    const realNext = realpathSync(next);
    if (isOutsideRoot(realRoot, realNext)) {
      throw new StorageError('unsafe_path', `Unsafe ${label}: ${target}`);
    }
    cursor = next;
  }

  return resolvedTarget;
}

export function assertContainedRealPath(root: string, target: string, label: string): string {
  const resolvedRoot = resolve(root);
  const resolvedTarget = assertContainedPath(resolvedRoot, target, label);
  const realRoot = realpathSync(resolvedRoot);
  const stat = lstatSync(resolvedTarget);
  if (stat.isSymbolicLink()) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${target}`);
  }
  const realTarget = realpathSync(resolvedTarget);
  if (isOutsideRoot(realRoot, realTarget)) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${target}`);
  }
  return realTarget;
}

export function removeContainedPath(root: string, target: string, label: string): void {
  const safeTarget = assertContainedExistingPath(root, target, label);
  rmSync(safeTarget, { recursive: true, force: true });
}

export function replaceContainedPath(root: string, from: string, to: string, label: string): void {
  const safeFrom = assertContainedExistingPath(root, from, label);
  const safeTo = assertContainedExistingPath(root, to, label);
  if (!existsSync(safeTo)) {
    renameSync(safeFrom, safeTo);
    return;
  }

  const backup = assertContainedExistingPath(root, `${safeTo}.replace-${Date.now()}-${randomUUID()}`, label);
  renameSync(safeTo, backup);
  try {
    renameSync(safeFrom, safeTo);
    removeContainedPath(root, backup, label);
  } catch (error) {
    if (!existsSync(safeTo) && existsSync(backup)) renameSync(backup, safeTo);
    throw error;
  }
}
