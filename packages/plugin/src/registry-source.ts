import { randomUUID } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { readManifestFile } from './supply/catalog';
import { manifestFileName, normalizeManifestOrThrow } from './manifest';
import {
  canonicalSubdirParts,
  sanitizePluginSourceDescriptor,
  sourceLabelForLog,
  sourceRefPartsForCache,
} from './source/identity';
import { stripFileSourceDecorators } from './source/parse';
import { assertContainedPath, normalizePathParts } from './source/path';
import { scrubSourceForLog } from './source/redaction';
import {
  assertSafeGithubBranch,
  encodeGithubPath,
  npmPackagePathParts,
  parseGithubPluginSource,
} from './source/validation';
import type { PluginSourceDescriptor, PluginSourceType } from './source/types';
import type { DesiredPluginState } from './supply/state-store';
import type { PluginManifest } from './types';
import {
  assertContainedExistingPath,
  ensureContainedDir,
  removeContainedPath,
  replaceContainedPath,
  shortHash,
} from './registry-path';
import { defaultRemoteFetchTimeoutMs, fetchArrayBufferWithTimeout } from './registry-fetch';
import { fetchRemoteManifest } from './registry-source-version';
import { extractTarballToStaging } from './registry-tarball';
import type { ImmutableArtifactLocator } from './contract/artifact-locator';
import { defaultSupplyResourceLimits, type SupplyResourceLimits } from './supply/limits';
import { prepareNpmRegistryPackage } from './supply/source/npm-registry';

export { defaultRemoteFetchTimeoutMs, fetchArrayBufferWithTimeout } from './registry-fetch';
export { checkPluginSourceVersion, fetchNpmVersion, fetchRemoteManifest } from './registry-source-version';
export { extractTarballToStaging } from './registry-tarball';

export interface PreparedPluginSource {
  pluginDir: string;
  finalPluginDir: string;
  manifest: PluginManifest;
  preparedRootDir: string;
  finalRootDir: string;
  cleanupRequired?: boolean;
  restoreLocator?: Extract<ImmutableArtifactLocator, { kind: 'npm' }>;
}

export type PreparedPluginDirectory = Omit<PreparedPluginSource, 'manifest'>;

export interface InspectPluginSourceOptions {
  pluginsDir: string;
  subdirParts: string[];
  canonicalSubdir?: string;
  remoteFetchTimeoutMs: number;
  maxCompressedBytes?: number;
  limits?: SupplyResourceLimits;
  npmRegistryUrl?: string;
  npmRegistryAuthorization?: string;
  expectedNpmLocator?: Extract<ImmutableArtifactLocator, { kind: 'npm' }>;
  signal?: AbortSignal;
  logger?: { info(message: string): void };
}

export interface PrepareRemotePluginDirectoryOptions {
  signal?: AbortSignal;
  type: Exclude<PluginSourceType, 'file' | 'npm'>;
  ref: string;
  branch?: string;
  subdirParts: string[];
  canonicalSubdir?: string;
  refLabel: string;
  pluginsDir: string;
  timeoutMs: number;
  maxCompressedBytes?: number;
  limits?: SupplyResourceLimits;
  logger?: { info(message: string): void };
}

export function refPartsForRemoteCache(ref: string, branch: string | undefined): string[] {
  const refParts = sourceRefPartsForCache(ref);
  return branch ? [...refParts, `branch-${shortHash(branch)}`] : refParts;
}

export function resolvePluginDir(
  type: PluginSourceType,
  ref: string,
  branch: string | undefined,
  subdir: string | undefined,
  pluginsDir: string,
): string {
  if (type === 'file') return stripFileSourceDecorators(ref);
  if (type === 'npm') {
    return assertContainedExistingPath(
      pluginsDir,
      join(pluginsDir, 'node_modules', ...npmPackagePathParts(ref)),
      'plugin directory',
    );
  }
  const refParts = refPartsForRemoteCache(ref, branch);
  const subdirParts = canonicalSubdirParts(subdir);
  return assertContainedExistingPath(
    pluginsDir,
    join(pluginsDir, ...(refParts.length > 0 ? refParts : ['unknown']), ...subdirParts),
    'plugin directory',
  );
}

export function resolveInstalledPluginDirectory(
  packageName: string,
  state: Pick<DesiredPluginState, 'source'>,
  pluginsDir: string,
  remembered?: string,
): string {
  if (remembered) return remembered;
  if (!state.source) throw new Error(`Cannot activate plugin without installed directory: ${packageName}`);
  const source = sanitizePluginSourceDescriptor(state.source);
  return resolvePluginDir(source.type, source.ref, source.branch, source.subdir, pluginsDir);
}

export function readManifest(dir: string): PluginManifest | undefined {
  return readManifestFile(dir);
}

export function readManifestOrThrow(dir: string): PluginManifest {
  return normalizeManifestOrThrow(JSON.parse(readFileSync(join(dir, manifestFileName), 'utf8')));
}

export async function inspectPreparedPluginSource(
  descriptor: PluginSourceDescriptor,
  options: InspectPluginSourceOptions,
): Promise<PreparedPluginSource> {
  const prepared = await preparePluginSourceDirectory(descriptor, options);
  try {
    return { ...prepared, manifest: readManifestOrThrow(prepared.pluginDir) };
  } catch (error) {
    cleanupPreparedPluginSource(options.pluginsDir, prepared, descriptor.type);
    if (isNoEntryError(error)) {
      throw new Error(
        `Cannot inspect plugin manifest before install: ${sourceLabelForLog(descriptor, descriptor.installArg)}`,
      );
    }
    throw error;
  }
}

async function preparePluginSourceDirectory(
  descriptor: PluginSourceDescriptor,
  options: InspectPluginSourceOptions,
): Promise<PreparedPluginDirectory> {
  if (descriptor.type === 'file') {
    return {
      pluginDir: descriptor.ref,
      finalPluginDir: descriptor.ref,
      preparedRootDir: descriptor.ref,
      finalRootDir: descriptor.ref,
    };
  }
  const limits = resourceLimitsFor(options.limits, options.maxCompressedBytes);
  if (descriptor.type === 'npm') {
    if (descriptor.version) {
      return prepareNpmRegistryPackage(descriptor, {
        pluginsDir: options.pluginsDir,
        registryUrl: options.npmRegistryUrl ?? descriptor.registry,
        authorization: options.npmRegistryAuthorization,
        timeoutMs: options.remoteFetchTimeoutMs,
        limits,
        signal: options.signal,
        expectedLocator: options.expectedNpmLocator,
      });
    }
    const pluginDir = resolvePluginDir(
      descriptor.type,
      descriptor.ref,
      descriptor.branch,
      options.canonicalSubdir,
      options.pluginsDir,
    );
    return {
      pluginDir,
      finalPluginDir: pluginDir,
      preparedRootDir: pluginDir,
      finalRootDir: pluginDir,
    };
  }
  return prepareRemotePluginDirectory({
    signal: options.signal,
    type: descriptor.type,
    ref: descriptor.ref,
    branch: descriptor.branch,
    subdirParts: options.subdirParts,
    canonicalSubdir: options.canonicalSubdir,
    refLabel: scrubSourceForLog(descriptor.ref),
    pluginsDir: options.pluginsDir,
    timeoutMs: options.remoteFetchTimeoutMs,
    limits,
    logger: options.logger,
  });
}

function resourceLimitsFor(
  limits: SupplyResourceLimits | undefined,
  maxCompressedBytes: number | undefined,
): SupplyResourceLimits {
  if (limits && maxCompressedBytes === undefined) return limits;
  return {
    ...(limits ?? defaultSupplyResourceLimits),
    ...(maxCompressedBytes === undefined ? {} : { maxCompressedBytes }),
  };
}

function isNoEntryError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT');
}

function remoteStagingDir(pluginsDir: string, parentDir: string, repo: string): string {
  const repoParts = normalizePathParts(repo, 'plugin tarball repo');
  return ensureContainedDir(
    pluginsDir,
    join(parentDir, `.${repoParts[0]}.download-${Date.now()}-${randomUUID()}`),
    'plugin directory',
  );
}

async function extractRemoteTarballToStaging(
  pluginsDir: string,
  body: ArrayBuffer,
  stagingDir: string,
  repo: string,
  limits?: SupplyResourceLimits,
): Promise<void> {
  try {
    await extractTarballToStaging(body, pluginsDir, stagingDir, repo, limits);
  } catch (error) {
    removeContainedPath(pluginsDir, stagingDir, 'plugin directory');
    throw error;
  }
}

function preparedRemoteDirectory(
  pluginsDir: string,
  preparedRootDir: string,
  finalRootDir: string,
  subdirParts: string[],
): PreparedPluginDirectory {
  return {
    pluginDir: assertContainedPath(pluginsDir, join(preparedRootDir, ...subdirParts), 'plugin directory'),
    finalPluginDir: assertContainedPath(pluginsDir, join(finalRootDir, ...subdirParts), 'plugin directory'),
    preparedRootDir,
    finalRootDir,
  };
}

export async function prepareRemotePluginDirectory(
  options: PrepareRemotePluginDirectoryOptions,
): Promise<PreparedPluginDirectory> {
  const {
    type,
    ref,
    branch,
    subdirParts,
    canonicalSubdir,
    refLabel,
    pluginsDir,
    timeoutMs,
    maxCompressedBytes,
    limits,
    logger,
    signal,
  } = options;
  signal?.throwIfAborted();
  const github = parseGithubPluginSource(ref);
  const safeRef = `${github.owner}/${github.repo}`;
  const refParts = refPartsForRemoteCache(ref, branch);
  const repo = github.repo;
  const ownerPath = refParts.slice(0, -1);
  const targetDir = assertContainedExistingPath(pluginsDir, join(pluginsDir, ...refParts), 'plugin directory');
  const tarballDir = ensureContainedDir(pluginsDir, join(pluginsDir, ...ownerPath), 'plugin directory');

  const needsDownload = await (async () => {
    if (!existsSync(targetDir)) return true;
    const localManifest = readManifest(
      assertContainedPath(pluginsDir, join(targetDir, ...subdirParts), 'plugin directory'),
    );
    if (!localManifest) return true;
    const remoteManifest = await fetchRemoteManifest(type, safeRef, branch, canonicalSubdir, timeoutMs, signal);
    if (!remoteManifest) return false;
    if (remoteManifest.version !== localManifest.version) {
      logger?.info(`Plugin update available: ${localManifest.version} → ${remoteManifest.version}`);
      return true;
    }
    return false;
  })();

  if (!needsDownload) {
    return preparedRemoteDirectory(pluginsDir, targetDir, targetDir, subdirParts);
  }

  const safeBranch = assertSafeGithubBranch(branch);
  const tarballUrl = branch
    ? `https://github.com/${safeRef}/archive/refs/heads/${encodeGithubPath(safeBranch!)}.tar.gz`
    : `https://github.com/${safeRef}/archive/refs/heads/main.tar.gz`;

  logger?.info(`Downloading ${scrubSourceForLog(tarballUrl)}`);

  const response = await fetchArrayBufferWithTimeout(
    tarballUrl,
    timeoutMs,
    maxCompressedBytes ?? limits?.maxCompressedBytes,
    { signal },
  );
  if (response.ok && response.body) {
    const stagingDir = remoteStagingDir(pluginsDir, tarballDir, repo);
    await extractRemoteTarballToStaging(pluginsDir, response.body, stagingDir, repo, limits);
    return preparedRemoteDirectory(pluginsDir, stagingDir, targetDir, subdirParts);
  }

  if (branch) throw new Error(`Failed to download: ${refLabel}`);

  const masterUrl = `https://github.com/${safeRef}/archive/refs/heads/master.tar.gz`;
  const masterResp = await fetchArrayBufferWithTimeout(
    masterUrl,
    timeoutMs,
    maxCompressedBytes ?? limits?.maxCompressedBytes,
    { signal },
  );
  if (!masterResp.ok || !masterResp.body) throw new Error(`Failed to download: ${refLabel}`);

  const stagingDir = remoteStagingDir(pluginsDir, tarballDir, repo);
  await extractRemoteTarballToStaging(pluginsDir, masterResp.body, stagingDir, repo, limits);
  return preparedRemoteDirectory(pluginsDir, stagingDir, targetDir, subdirParts);
}

export function publishPreparedPluginDirectory(root: string, preparedRootDir: string, finalRootDir: string): string {
  const safeFinalRoot = assertContainedExistingPath(root, finalRootDir, 'plugin directory');
  replaceContainedPath(root, preparedRootDir, safeFinalRoot, 'plugin directory');
  return safeFinalRoot;
}

export function publishPreparedPluginSource(
  pluginsDir: string,
  prepared: PreparedPluginDirectory,
  sourceType: PluginSourceType,
): string {
  if (prepared.preparedRootDir === prepared.finalRootDir || sourceType === 'file' || sourceType === 'npm') {
    return prepared.finalPluginDir;
  }
  publishPreparedPluginDirectory(pluginsDir, prepared.preparedRootDir, prepared.finalRootDir);
  return prepared.finalPluginDir;
}

export function cleanupPreparedPluginSource(
  pluginsDir: string,
  prepared: PreparedPluginDirectory,
  sourceType: PluginSourceType,
): void {
  if (sourceType === 'file') return;
  if (!prepared.cleanupRequired && prepared.preparedRootDir === prepared.finalRootDir) return;
  removeContainedPath(pluginsDir, prepared.preparedRootDir, 'plugin directory');
}
