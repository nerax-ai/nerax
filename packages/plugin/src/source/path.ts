import { isAbsolute, relative, resolve, sep } from 'path';
import { StorageError } from '@nerax-ai/storage';

export function normalizePathParts(input: string, label: string): string[] {
  const unified = input.replace(/\\/g, '/');
  if (!unified || isAbsolute(unified) || /^[A-Za-z]:[\\/]/.test(unified)) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${input}`);
  }
  const parts = unified.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${input}`);
  }
  return parts;
}

export function normalizeRemotePathParts(parts: string[], label: string): string[] {
  const normalized: string[] = [];
  for (const part of parts) normalized.push(...normalizePathParts(part, label));
  return normalized;
}

export function assertContainedPath(root: string, target: string, label: string): string {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(target);
  const pathFromRoot = relative(resolvedRoot, resolvedTarget);
  if (pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
    throw new StorageError('unsafe_path', `Unsafe ${label}: ${target}`);
  }
  return resolvedTarget;
}
