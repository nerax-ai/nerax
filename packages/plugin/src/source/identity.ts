import { basename, resolve } from 'path';
import { shortHash } from '../registry-utils';
import { remoteInstallArg, stripFileSourceDecorators } from './parse';
import { normalizePathParts, normalizeRemotePathParts } from './path';
import {
  scrubUnsafeSourceForLog,
  stripSensitiveQueryParams,
  stripSourceCredentials,
} from './redaction';
import { npmPackagePathParts } from './validation';
import type { PluginSourceDescriptor } from './types';

export function canonicalSubdirForIdentity(subdir: string | undefined): string | undefined {
  return subdir ? stripSensitiveQueryParams(subdir) : undefined;
}

export function canonicalSubdirParts(subdir: string | undefined): string[] {
  const canonicalSubdir = canonicalSubdirForIdentity(subdir);
  return canonicalSubdir ? normalizePathParts(canonicalSubdir, 'plugin subdir') : [];
}

export function canonicalRefForIdentity(ref: string): string {
  return stripSourceCredentials(ref);
}

export function sanitizePluginSourceDescriptor(source: PluginSourceDescriptor): PluginSourceDescriptor {
  const ref = source.type === 'file' ? stripFileSourceDecorators(source.ref) : canonicalRefForIdentity(source.ref);
  const branch = source.branch ? stripSourceCredentials(source.branch) : undefined;
  const subdir = canonicalSubdirForIdentity(source.subdir);
  const installArg =
    source.type === 'github'
      ? remoteInstallArg('github:', ref, branch, subdir)
      : source.type === 'npm' && source.version
        ? `${ref}@${source.version}`
        : ref;

  return {
    ...source,
    ref,
    installArg,
    branch,
    subdir,
    registry: source.registry ? stripSourceCredentials(source.registry) : undefined,
  };
}

export function sourceRefPartsForCache(ref: string): string[] {
  const canonical = canonicalRefForIdentity(ref);
  try {
    const url = new URL(canonical);
    const pathParts = url.pathname
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean);
    return normalizeRemotePathParts([url.hostname, ...pathParts].filter(Boolean), 'plugin source');
  } catch (error) {
    void error;
    return normalizeRemotePathParts(
      canonical
        .replace(/^\/+|\/+$/g, '')
        .split('/')
        .filter(Boolean),
      'plugin source',
    );
  }
}

function safePackageNamePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._@-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
}

export function packageNameForSource(
  source: Pick<PluginSourceDescriptor, 'type' | 'ref' | 'branch' | 'subdir'>,
): string {
  if (source.type === 'file') {
    const ref = resolve(stripFileSourceDecorators(source.ref));
    return `file/${safePackageNamePart(basename(ref))}-${shortHash(ref)}`;
  }
  if (source.type === 'npm') {
    return npmPackagePathParts(source.ref).join('/');
  }
  const parts = sourceRefPartsForCache(source.ref);
  let canonical = parts.length > 0 ? parts.join('/') : 'unknown';
  if (source.branch) canonical = `${canonical}@${shortHash(source.branch)}`;
  const subdirParts = canonicalSubdirParts(source.subdir);
  return subdirParts.length > 0 ? `${canonical}/${subdirParts.join('/')}` : canonical;
}

export function sourceLabelForLog(source: PluginSourceDescriptor, rawSource: string): string {
  if (source.type === 'file') return `file:${basename(stripFileSourceDecorators(source.ref))}`;
  return scrubUnsafeSourceForLog(rawSource);
}
