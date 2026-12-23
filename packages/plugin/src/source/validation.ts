import { StorageError } from '@nerax-ai/storage';
import {
  hasUrlCredentialsOrQuery,
  scrubSourceForLog,
  scrubUnsafeSourceForLog,
} from './redaction';
import type { GithubPluginSource, PluginSourceDescriptor } from './types';

const sourceIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const npmNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9._~-]*$/;

export function assertCredentialFreePluginSource(source: PluginSourceDescriptor): void {
  if (source.type === 'file') return;
  const values = [source.ref, source.branch, source.subdir, source.registry].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  if (values.some(hasUrlCredentialsOrQuery)) {
    throw new StorageError('unsafe_path', `Unsafe plugin source: ${scrubUnsafeSourceForLog(source.installArg)}`);
  }
}

export function parseGithubPluginSource(ref: string): GithubPluginSource {
  if (hasUrlCredentialsOrQuery(ref)) {
    throw new StorageError('unsafe_path', `Unsafe plugin source: ${scrubSourceForLog(ref)}`);
  }
  const parts = ref.replace(/\.git$/, '').split('/');
  if (parts.length !== 2) {
    throw new StorageError('unsafe_path', `Unsafe GitHub plugin source: ${scrubSourceForLog(ref)}`);
  }
  const [owner, repo] = parts;
  if (!sourceIdPattern.test(owner) || !sourceIdPattern.test(repo) || owner.includes('..') || repo.includes('..')) {
    throw new StorageError('unsafe_path', `Unsafe GitHub plugin source: ${scrubSourceForLog(ref)}`);
  }
  return { owner, repo };
}

export function assertSafeGithubBranch(branch: string | undefined): string | undefined {
  if (branch === undefined) return undefined;
  if (
    !branch ||
    branch !== branch.trim() ||
    hasUrlCredentialsOrQuery(branch) ||
    branch.includes('\\') ||
    /[\0-\x1f\x7f]/.test(branch)
  ) {
    throw new StorageError('unsafe_path', `Unsafe GitHub plugin branch: ${scrubUnsafeSourceForLog(branch)}`);
  }
  const parts = branch.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new StorageError('unsafe_path', `Unsafe GitHub plugin branch: ${scrubUnsafeSourceForLog(branch)}`);
  }
  return branch;
}

export function encodeGithubPath(value: string): string {
  return value
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

export function githubRefForUrl(ref: string): string {
  const { owner, repo } = parseGithubPluginSource(ref);
  return `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

export function assertValidNpmPackageRef(ref: string): string {
  if (!ref || ref !== ref.trim() || hasUrlCredentialsOrQuery(ref) || ref.includes('\\')) {
    throw new StorageError('unsafe_path', `Unsafe npm plugin source: ${scrubUnsafeSourceForLog(ref)}`);
  }
  const parts = ref.split('/');
  const valid =
    parts.length === 1
      ? npmNamePattern.test(parts[0]) && !parts[0].includes('..')
      : parts.length === 2 &&
        parts[0].startsWith('@') &&
        npmNamePattern.test(parts[0].slice(1)) &&
        npmNamePattern.test(parts[1]) &&
        !parts[0].includes('..') &&
        !parts[1].includes('..');
  if (!valid) {
    throw new StorageError('unsafe_path', `Unsafe npm plugin source: ${scrubUnsafeSourceForLog(ref)}`);
  }
  return ref;
}

export function assertExactNpmVersion(version: string | undefined): string | undefined {
  if (version === undefined) return undefined;
  if (!isExactNpmVersion(version)) {
    throw new StorageError('unsafe_path', `Unsafe npm plugin version: ${scrubUnsafeSourceForLog(version)}`);
  }
  return version;
}

export function isExactNpmVersion(version: string): boolean {
  return /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version);
}

export function npmPackagePathParts(ref: string): string[] {
  return assertValidNpmPackageRef(ref).split('/');
}

export function npmPackageRegistryPath(ref: string): string {
  return encodeURIComponent(assertValidNpmPackageRef(ref));
}
