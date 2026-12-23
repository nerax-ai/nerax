import path from 'path';
import fs from 'fs/promises';
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'fs';
import { errorCode, StorageError } from './errors';

function assertRelative(input: string, label: string) {
  if (!input || path.isAbsolute(input) || path.win32.isAbsolute(input)) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${input}`);
  }
}

export function normalizeRelative(input: string, label: string): string[] {
  assertRelative(input, label);
  const unified = input.replace(/\\/g, '/');
  const rawParts = unified.split('/');
  if (rawParts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${input}`);
  }

  const normalized = path.posix.normalize(unified);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${input}`);
  }
  return normalized.split('/').filter(Boolean);
}

export function normalizeSegment(input: string): string {
  const parts = normalizeRelative(input, 'namespace');
  for (const part of parts) {
    if (!/^[a-zA-Z0-9._@-]+$/.test(part)) {
      throw new StorageError('unsafe_path', `Unsafe namespace: ${input}`);
    }
  }
  return parts.join('/');
}

export function normalizeAppName(input: string): string {
  if (input !== input.trim()) {
    throw new StorageError('unsafe_path', `Unsafe app name: ${input}`);
  }
  const parts = normalizeRelative(input, 'app name');
  if (parts.length !== 1 || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(parts[0])) {
    throw new StorageError('unsafe_path', `Unsafe app name: ${input}`);
  }
  return parts[0];
}

export function resolveLexical(base: string, file: string): string {
  const target = path.resolve(base, ...normalizeRelative(file, 'storage path'));
  const relative = path.relative(base, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new StorageError('unsafe_path', `Unsafe storage path: ${file}`);
  }
  return target;
}

export function isOutsideRoot(root: string, target: string) {
  const relative = path.relative(root, target);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

async function lstatIfExists(target: string) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

function pathPartsBetween(base: string, target: string): string[] {
  const relative = path.relative(base, target);
  return relative ? relative.split(path.sep).filter(Boolean) : [];
}

async function assertExistingAncestorContained(
  realRoot: string,
  candidate: string,
  label: string,
  displayTarget = candidate,
  allowSymlink = false,
) {
  const stat = await lstatIfExists(candidate);
  if (!stat) return undefined;
  if (!allowSymlink && stat.isSymbolicLink()) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${displayTarget}`);
  }
  const realCandidate = await fs.realpath(candidate);
  if (realCandidate && isOutsideRoot(realRoot, realCandidate)) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${displayTarget}`);
  }
  return realCandidate;
}

export async function ensureContainedDir(root: string, realRoot: string, targetDir: string, label: string): Promise<void> {
  const lexicalRoot = path.resolve(root);
  const lexicalTarget = path.resolve(targetDir);
  if (isOutsideRoot(lexicalRoot, lexicalTarget)) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${targetDir}`);
  }

  let cursor = lexicalRoot;
  await assertExistingAncestorContained(realRoot, cursor, label, targetDir, true);

  for (const part of pathPartsBetween(lexicalRoot, lexicalTarget)) {
    const next = path.join(cursor, part);
    const realNext = await assertExistingAncestorContained(realRoot, next, label, targetDir);
    if (!realNext) {
      try {
        await fs.mkdir(next, { mode: 0o700 });
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
      }
      await assertExistingAncestorContained(realRoot, next, label, targetDir);
    }
    cursor = next;
  }
}

export function assertContainedExistingAncestors(root: string, realRoot: string, targetDir: string, label: string): void {
  const lexicalRoot = path.resolve(root);
  const lexicalTarget = path.resolve(targetDir);
  if (isOutsideRoot(lexicalRoot, lexicalTarget)) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${targetDir}`);
  }

  let cursor = lexicalRoot;
  for (const part of pathPartsBetween(lexicalRoot, lexicalTarget)) {
    const next = path.join(cursor, part);
    if (!existsSync(next)) break;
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
}

export function ensureContainedDirSync(root: string, realRoot: string, targetDir: string, label: string): void {
  const lexicalRoot = path.resolve(root);
  const lexicalTarget = path.resolve(targetDir);
  if (isOutsideRoot(lexicalRoot, lexicalTarget)) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${targetDir}`);
  }

  let cursor = lexicalRoot;
  for (const part of pathPartsBetween(lexicalRoot, lexicalTarget)) {
    const next = path.join(cursor, part);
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
}

export async function assertContainedReadTarget(root: string, realRoot: string, target: string, label: string): Promise<void> {
  const parent = path.dirname(target);
  const lexicalRoot = path.resolve(root);
  const lexicalTarget = path.resolve(target);
  if (isOutsideRoot(lexicalRoot, lexicalTarget)) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${target}`);
  }

  let cursor = lexicalRoot;
  for (const part of pathPartsBetween(lexicalRoot, parent)) {
    const next = path.join(cursor, part);
    const realNext = await assertExistingAncestorContained(realRoot, next, label, target);
    if (!realNext) break;
    cursor = next;
  }

  await assertExistingAncestorContained(realRoot, target, label, target);
}
