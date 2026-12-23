import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { join } from 'path';
import type { ImmutableArtifactLocator } from '../../contract/artifact-locator';
import { fetchArrayBufferWithTimeout } from '../../registry-fetch';
import { ensureContainedDir, removeContainedPath } from '../../registry-path';
import { extractTarballToStaging } from '../../registry-tarball';
import { npmPackageRegistryPath } from '../../source/validation';
import type { PluginSourceDescriptor } from '../../source/types';
import type { SupplyResourceLimits } from '../limits';

const defaultNpmRegistryUrl = 'https://registry.npmjs.org';
const maxNpmMetadataBytes = 1024 * 1024;

interface NpmVersionMetadata {
  name?: unknown;
  version?: unknown;
  dist?: {
    integrity?: unknown;
    tarball?: unknown;
  };
}

interface ResolvedNpmVersionMetadata {
  name: string;
  version: string;
  dist: {
    integrity: string;
    tarball: string;
  };
}

export interface PreparedNpmRegistryPackage {
  pluginDir: string;
  finalPluginDir: string;
  preparedRootDir: string;
  finalRootDir: string;
  cleanupRequired: true;
  restoreLocator: Extract<ImmutableArtifactLocator, { kind: 'npm' }>;
}

export function normalizeNpmRegistryUrl(value = defaultNpmRegistryUrl): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    void error;
    throw new Error('npm registry URL must be an absolute HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('npm registry URL must use HTTP(S)');
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('npm registry URL must not contain credentials, query parameters, or fragments');
  }
  return url.toString().replace(/\/$/, '');
}

export async function prepareNpmRegistryPackage(
  source: PluginSourceDescriptor,
  options: {
    pluginsDir: string;
    registryUrl?: string;
    authorization?: string;
    timeoutMs: number;
    limits: SupplyResourceLimits;
    signal?: AbortSignal;
    expectedLocator?: Extract<ImmutableArtifactLocator, { kind: 'npm' }>;
  },
): Promise<PreparedNpmRegistryPackage> {
  if (source.type !== 'npm' || !source.version) throw new Error('Exact npm package version is required');
  options.signal?.throwIfAborted();
  const registryUrl = new URL(normalizeNpmRegistryUrl(options.registryUrl ?? source.registry));
  assertExpectedLocator(source, options.expectedLocator);
  const headers = authorizationHeaders(options.authorization);
  const metadataUrl = new URL(
    `${registryUrl.toString().replace(/\/$/, '')}/${npmPackageRegistryPath(source.ref)}/${encodeURIComponent(source.version)}`,
  );
  const metadataResponse = await fetchArrayBufferWithTimeout(
    metadataUrl.toString(),
    options.timeoutMs,
    Math.min(options.limits.maxCompressedBytes, maxNpmMetadataBytes),
    { headers, signal: options.signal },
  );
  if (!metadataResponse.ok || !metadataResponse.body) {
    throw new Error(`Failed to fetch npm package metadata: ${source.ref}@${source.version} (HTTP ${metadataResponse.status})`);
  }
  const metadata = parseMetadata(metadataResponse.body, source);
  const tarballUrl = parseTarballUrl(metadata.dist.tarball);
  const tarballHeaders = tarballUrl.origin === registryUrl.origin ? headers : undefined;
  const tarballResponse = await fetchArrayBufferWithTimeout(
    tarballUrl.toString(),
    options.timeoutMs,
    options.limits.maxCompressedBytes,
    { headers: tarballHeaders, signal: options.signal },
  );
  if (!tarballResponse.ok || !tarballResponse.body) {
    throw new Error(`Failed to fetch npm package tarball: ${source.ref}@${source.version} (HTTP ${tarballResponse.status})`);
  }
  verifySubresourceIntegrity(tarballResponse.body, metadata.dist.integrity, source);
  if (options.expectedLocator) {
    verifySubresourceIntegrity(tarballResponse.body, options.expectedLocator.integrity, source);
  }

  const stagingDir = ensureContainedDir(
    options.pluginsDir,
    join(options.pluginsDir, `.npm-acquisition-${Date.now()}-${randomUUID()}`),
    'npm acquisition staging',
  );
  try {
    await extractTarballToStaging(
      tarballResponse.body,
      options.pluginsDir,
      stagingDir,
      'npm-acquisition',
      options.limits,
    );
    const locator: Extract<ImmutableArtifactLocator, { kind: 'npm' }> = {
      kind: 'npm',
      package: source.ref,
      version: source.version,
      integrity: metadata.dist.integrity,
      registry: registryUrl.toString().replace(/\/$/, ''),
    };
    return {
      pluginDir: stagingDir,
      finalPluginDir: stagingDir,
      preparedRootDir: stagingDir,
      finalRootDir: stagingDir,
      cleanupRequired: true,
      restoreLocator: options.expectedLocator ?? locator,
    };
  } catch (error) {
    removeContainedPath(options.pluginsDir, stagingDir, 'npm acquisition staging');
    throw error;
  }
}

function parseMetadata(body: ArrayBuffer, source: PluginSourceDescriptor): ResolvedNpmVersionMetadata {
  let metadata: NpmVersionMetadata;
  try {
    metadata = JSON.parse(new TextDecoder().decode(body)) as NpmVersionMetadata;
  } catch (error) {
    void error;
    throw new Error(`Invalid npm package metadata: ${source.ref}@${source.version}`);
  }
  if (metadata.name !== source.ref || metadata.version !== source.version) {
    throw new Error(`npm package metadata identity mismatch: ${source.ref}@${source.version}`);
  }
  if (
    !metadata.dist ||
    typeof metadata.dist.integrity !== 'string' ||
    !metadata.dist.integrity.trim() ||
    typeof metadata.dist.tarball !== 'string' ||
    !metadata.dist.tarball.trim()
  ) {
    throw new Error(`npm package metadata is missing immutable distribution data: ${source.ref}@${source.version}`);
  }
  return metadata as ResolvedNpmVersionMetadata;
}

function parseTarballUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    void error;
    throw new Error('npm package tarball URL must be an absolute HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('npm package tarball URL must use HTTP(S)');
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('npm package tarball URL must not contain credentials, query parameters, or fragments');
  }
  return url;
}

function authorizationHeaders(value: string | undefined): HeadersInit | undefined {
  return value ? { Authorization: value } : undefined;
}

function assertExpectedLocator(
  source: PluginSourceDescriptor,
  locator: Extract<ImmutableArtifactLocator, { kind: 'npm' }> | undefined,
): void {
  if (!locator) return;
  if (locator.package !== source.ref || locator.version !== source.version) {
    throw new Error(`npm locator identity mismatch: ${source.ref}@${source.version}`);
  }
  if (locator.registry && normalizeNpmRegistryUrl(locator.registry) !== normalizeNpmRegistryUrl(source.registry)) {
    throw new Error(`npm locator registry mismatch: ${source.ref}@${source.version}`);
  }
}

function verifySubresourceIntegrity(body: ArrayBuffer, integrity: string, source: PluginSourceDescriptor): void {
  const supported = integrity
    .trim()
    .split(/\s+/)
    .flatMap((token) => {
      const match = /^(sha(?:1|256|384|512))-([A-Za-z0-9+/=]+)(?:\?.*)?$/.exec(token);
      return match ? [{ algorithm: match[1]!, digest: match[2]! }] : [];
    });
  if (supported.length === 0) throw new Error(`Unsupported npm package integrity: ${source.ref}@${source.version}`);
  const bytes = new Uint8Array(body);
  const valid = supported.some(({ algorithm, digest }) => {
    const expected = Buffer.from(digest, 'base64');
    const actual = createHash(algorithm).update(bytes).digest();
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  });
  if (!valid) throw new Error(`npm package integrity mismatch: ${source.ref}@${source.version}`);
}
