import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { readManifestFile } from './supply/catalog';
import { fetchJsonWithTimeout, defaultRemoteFetchTimeoutMs } from './registry-fetch';
import { canonicalSubdirParts } from './source/identity';
import {
  assertSafeGithubBranch,
  encodeGithubPath,
  githubRefForUrl,
  npmPackagePathParts,
  npmPackageRegistryPath,
} from './source/validation';
import type { PluginSourceDescriptor } from './source/types';
import type { PluginManifest } from './types';

interface NpmLatestResponse {
  version?: unknown;
}

function readNpmVersion(pluginsDir: string, ref: string): string | undefined {
  try {
    const p = join(pluginsDir, 'node_modules', ...npmPackagePathParts(ref), 'package.json');
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf-8')).version : undefined;
  } catch (error) {
    void error;
    return undefined;
  }
}

export async function fetchNpmVersion(
  pluginsDir: string,
  pkg: string,
  timeoutMs = defaultRemoteFetchTimeoutMs,
): Promise<string | undefined> {
  try {
    const localVersion = readNpmVersion(pluginsDir, pkg) ?? readNpmVersion(globalThis.process?.cwd?.() ?? '.', pkg);
    if (localVersion) return localVersion;
    const latest = await fetchJsonWithTimeout<NpmLatestResponse>(
      `https://registry.npmjs.org/${npmPackageRegistryPath(pkg)}/latest`,
      timeoutMs,
    );
    return typeof latest.version === 'string' ? latest.version : undefined;
  } catch (error) {
    void error;
    return undefined;
  }
}

export async function fetchRemoteManifest(
  type: 'github',
  ref: string,
  branch: string | undefined,
  subdir: string | undefined,
  timeoutMs = defaultRemoteFetchTimeoutMs,
  signal?: AbortSignal,
): Promise<PluginManifest | undefined> {
  try {
    const b = encodeGithubPath(assertSafeGithubBranch(branch) ?? 'main');
    const path = subdir ? `${encodeGithubPath(subdir)}/manifest.json` : 'manifest.json';
    const url = `https://raw.githubusercontent.com/${githubRefForUrl(ref)}/${b}/${path}`;
    return await fetchJsonWithTimeout<PluginManifest>(url, timeoutMs, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    void error;
    return undefined;
  }
}

export async function checkPluginSourceVersion(
  descriptor: PluginSourceDescriptor,
  pluginsDir: string,
  timeoutMs = defaultRemoteFetchTimeoutMs,
): Promise<string | undefined> {
  const subdirParts = canonicalSubdirParts(descriptor.subdir);
  const canonicalSubdir = subdirParts.length > 0 ? subdirParts.join('/') : undefined;
  if (descriptor.type === 'file') return readManifestFile(descriptor.ref)?.version;
  if (descriptor.type === 'npm') return fetchNpmVersion(pluginsDir, descriptor.ref, timeoutMs);
  return (
    await fetchRemoteManifest(
      descriptor.type,
      githubRefForUrl(descriptor.ref),
      assertSafeGithubBranch(descriptor.branch),
      canonicalSubdir,
      timeoutMs,
    )
  )?.version;
}
