import { noopLogger } from '@nerax-ai/logger';
import { cpSync, existsSync, renameSync, rmSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import type { ImmutableArtifactLocator } from '../contract/artifact-locator';
import type { PluginSourceAdapter, PreparedPluginInstall } from '../registry';
import type { PluginCompatibilityConfig } from '../compatibility';
import type { PluginPermissionPolicy } from '../permissions';
import { stableSerialize } from '../manager/desired-state';
import { ensureContainedDir, shortHash } from '../registry-path';
import { canonicalSubdirParts, packageNameForSource, sourceLabelForLog } from '../source/identity';
import { parsePluginSource } from '../source/parse';
import type { PluginSourceDescriptor } from '../source/types';
import type { PluginLogger } from '../types';
import { assertPluginArtifactIntegrity, computePluginArtifactDigest } from './integrity';
import { preparePluginDependencies, type PreparePluginDependenciesOptions } from './installer';
import {
  authorizeSupplySource,
  preflightSupplyCandidate,
  type CandidateAuthorizer,
  type SourceAuthorizer,
} from './preflight';
import {
  checkPluginSourceVersion,
  cleanupPreparedPluginSource,
  inspectPreparedPluginSource,
  readManifestOrThrow,
} from './source/acquisition';
import { createDesiredPluginState, type DesiredPluginState } from './state-store';
import {
  assertSupplyStagingLimits,
  normalizeSupplyResourceLimits,
  PreparationLimiter,
  shouldIncludeSupplyStagingPath,
  supplyResourceLimits,
  type SupplyResourceLimits,
} from './limits';
import type { PluginLockEntry } from './lock';
import { normalizeNpmRegistryUrl } from './source/npm-registry';

export interface FilesystemPluginSourceOptions {
  runtimeDomainId: string;
  pluginsDir: string;
  authorizeSource?: SourceAuthorizer;
  authorizeCandidate?: CandidateAuthorizer;
  permissionPolicy?: PluginPermissionPolicy;
  compatibility?: PluginCompatibilityConfig;
  logger?: PluginLogger;
  remoteFetchTimeoutMs?: number;
  npmRegistryUrl?: string;
  npmRegistryAuthorization?: string;
  installDependencies?: PreparePluginDependenciesOptions['installDependencies'];
  allowDependencyInstallScripts?: boolean;
  dependencyInstaller?: PreparePluginDependenciesOptions['dependencyInstaller'];
  dependencyInstallerTrusted?: boolean;
  dependencyInstallerIntegrity?: string;
  dependencyInstallTimeoutMs?: number;
  bunChecksum?: string | Record<string, string>;
  resolveArtifactLocator?: (
    locator: Extract<ImmutableArtifactLocator, { kind: 'artifact' }>,
    signal: AbortSignal,
  ) => string | Promise<string>;
}

/** Acquires and publishes immutable filesystem artifacts without executing plugin runtime code. */
export class FilesystemPluginSource implements PluginSourceAdapter {
  readonly runtimeDomainId: string;
  readonly #options: FilesystemPluginSourceOptions;
  readonly #limits: SupplyResourceLimits;
  readonly #preparation: PreparationLimiter;

  constructor(options: FilesystemPluginSourceOptions) {
    if (!options.runtimeDomainId.trim()) throw new Error('runtimeDomainId is required');
    this.#options = options;
    this.runtimeDomainId = options.runtimeDomainId;
    this.#limits = normalizeSupplyResourceLimits(
      (options as FilesystemPluginSourceOptions & { [supplyResourceLimits]?: Partial<SupplyResourceLimits> })[
        supplyResourceLimits
      ],
    );
    this.#preparation = new PreparationLimiter(this.#limits.maxConcurrentPreparation);
  }

  prepareInstall(
    source: string,
    options: {
      enabled: boolean;
      configuration?: DesiredPluginState['configuration'];
      previous?: DesiredPluginState;
      signal?: AbortSignal;
    },
  ): Promise<PreparedPluginInstall> {
    return this.#prepare(parsePluginSource(source), source, options);
  }

  prepareRefresh(desired: DesiredPluginState, options: { signal?: AbortSignal }): Promise<PreparedPluginInstall> {
    if (!desired.source) throw new Error(`Plugin has no refreshable source: ${desired.id}`);
    return this.#prepare(desired.source, desired.sourceLabel ?? desired.source.installArg, {
      enabled: desired.enabled,
      configuration: desired.configuration,
      previous: desired,
      signal: options.signal,
    });
  }

  async prepareLockEntry(entry: PluginLockEntry, options: { signal: AbortSignal }): Promise<PreparedPluginInstall> {
    const source = await this.#sourceForLocator(entry.locator, options.signal);
    const descriptor =
      entry.locator.kind === 'npm'
        ? {
            type: 'npm' as const,
            ref: entry.locator.package,
            version: entry.locator.version,
            installArg: source,
            registry: entry.locator.registry,
          }
        : parsePluginSource(source);
    return this.#prepare(descriptor, source, {
      enabled: entry.enabled,
      configuration: entry.configuration,
      signal: options.signal,
      restoreLocator: entry.locator,
    });
  }

  validateExistingArtifact(desired: DesiredPluginState, entry: PluginLockEntry): boolean {
    if (!desired.artifactKey || !existsSync(desired.artifactKey)) return false;
    try {
      const manifest = readManifestOrThrow(desired.artifactKey);
      if (stableSerialize(manifest) !== stableSerialize(entry.manifest)) return false;
      const digest =
        assertPluginArtifactIntegrity(desired.artifactKey, manifest.integrity, manifest.id) ??
        computePluginArtifactDigest(desired.artifactKey);
      return digest.integrity === desired.artifactIdentity;
    } catch {
      return false;
    }
  }

  async inspect(source: string) {
    const descriptor = this.#configuredSource(parsePluginSource(source));
    const authorized = await authorizeSupplySource(
      descriptor,
      sourceLabelForLog(descriptor, source),
      this.#options.authorizeSource ?? allowSource,
    );
    const subdirParts = canonicalSubdirParts(authorized.subdir);
    const prepared = await inspectPreparedPluginSource(authorized, {
      pluginsDir: this.#options.pluginsDir,
      subdirParts,
      canonicalSubdir: subdirParts.length ? subdirParts.join('/') : undefined,
      remoteFetchTimeoutMs: this.#options.remoteFetchTimeoutMs ?? 30_000,
      maxCompressedBytes: this.#limits.maxCompressedBytes,
      limits: this.#limits,
      npmRegistryUrl: this.#options.npmRegistryUrl,
      npmRegistryAuthorization: this.#options.npmRegistryAuthorization,
      logger: this.#options.logger ?? noopLogger,
    });
    try {
      return {
        id: prepared.manifest.id,
        packageName: packageNameForSource(authorized),
        version: prepared.manifest.version,
        manifest: prepared.manifest,
        source: authorized,
        integrity: prepared.manifest.integrity,
      };
    } finally {
      cleanupPreparedPluginSource(this.#options.pluginsDir, prepared, authorized.type);
    }
  }

  async checkVersion(source: string): Promise<string | undefined> {
    const descriptor = this.#configuredSource(parsePluginSource(source));
    const authorized = await authorizeSupplySource(
      descriptor,
      sourceLabelForLog(descriptor, source),
      this.#options.authorizeSource ?? allowSource,
    );
    if (authorized.type === 'npm' && authorized.version) return authorized.version;
    return checkPluginSourceVersion(authorized, this.#options.pluginsDir, this.#options.remoteFetchTimeoutMs ?? 30_000);
  }

  async #prepare(
    descriptor: PluginSourceDescriptor,
    rawSource: string,
    options: {
      enabled: boolean;
      configuration?: DesiredPluginState['configuration'];
      previous?: DesiredPluginState;
      signal?: AbortSignal;
      restoreLocator?: ImmutableArtifactLocator;
    },
  ): Promise<PreparedPluginInstall> {
    return this.#preparation.run(() => this.#prepareUnbounded(descriptor, rawSource, options));
  }

  async #prepareUnbounded(
    descriptor: PluginSourceDescriptor,
    rawSource: string,
    options: {
      enabled: boolean;
      configuration?: DesiredPluginState['configuration'];
      previous?: DesiredPluginState;
      signal?: AbortSignal;
      restoreLocator?: ImmutableArtifactLocator;
    },
  ): Promise<PreparedPluginInstall> {
    options.signal?.throwIfAborted();
    const configuredDescriptor = this.#configuredSource(descriptor);
    const sourceLabel = sourceLabelForLog(configuredDescriptor, rawSource);
    const source = await authorizeSupplySource(
      configuredDescriptor,
      sourceLabel,
      this.#options.authorizeSource ?? allowSource,
    );
    const subdirParts = canonicalSubdirParts(source.subdir);
    const canonicalSubdir = subdirParts.length ? subdirParts.join('/') : undefined;
    const prepared = await inspectPreparedPluginSource(source, {
      pluginsDir: this.#options.pluginsDir,
      subdirParts,
      canonicalSubdir,
      remoteFetchTimeoutMs: this.#options.remoteFetchTimeoutMs ?? 30_000,
      maxCompressedBytes: this.#limits.maxCompressedBytes,
      limits: this.#limits,
      npmRegistryUrl: this.#options.npmRegistryUrl,
      npmRegistryAuthorization: this.#options.npmRegistryAuthorization,
      expectedNpmLocator: options.restoreLocator?.kind === 'npm' ? options.restoreLocator : undefined,
      signal: options.signal,
      logger: this.#options.logger ?? noopLogger,
    });
    const restoreLocator = options.restoreLocator ?? prepared.restoreLocator;
    let artifactKey: string | undefined;
    try {
      assertSupplyStagingLimits(prepared.pluginDir, this.#limits);
      options.signal?.throwIfAborted();
      const initialDigest =
        assertPluginArtifactIntegrity(prepared.pluginDir, prepared.manifest.integrity, prepared.manifest.id) ??
        computePluginArtifactDigest(prepared.pluginDir);
      const authorization = await preflightSupplyCandidate({
        source,
        sourceLabel,
        manifest: prepared.manifest,
        integrity: prepared.manifest.integrity ?? initialDigest.integrity,
        artifactIdentity: initialDigest.integrity,
        restoreLocator,
        permissionPolicy: this.#options.permissionPolicy,
        compatibility: this.#options.compatibility,
        authorize: this.#options.authorizeCandidate ?? allowCandidate,
      });
      await preparePluginDependencies({
        signal: options.signal,
        sourceType: source.type,
        pluginDir: prepared.pluginDir,
        manifest: prepared.manifest,
        sourceLabel,
        installDependencies: this.#options.installDependencies,
        allowDependencyInstallScripts: this.#options.allowDependencyInstallScripts,
        dependencyInstaller: this.#options.dependencyInstaller,
        customPreparationAuthorized: authorization.decision.allowExecutablePreparation === true,
        customToolingTrusted: this.#options.dependencyInstallerTrusted,
        customToolingIntegrity: this.#options.dependencyInstallerIntegrity,
        bunChecksum: this.#options.bunChecksum,
        timeoutMs: this.#options.dependencyInstallTimeoutMs,
        logger: this.#options.logger ?? noopLogger,
      });
      options.signal?.throwIfAborted();
      assertSupplyStagingLimits(prepared.pluginDir, this.#limits);
      const preparedManifest = readManifestOrThrow(prepared.pluginDir);
      const preparedDigest =
        assertPluginArtifactIntegrity(prepared.pluginDir, preparedManifest.integrity, preparedManifest.id) ??
        computePluginArtifactDigest(prepared.pluginDir);
      const afterAuthorization = await preflightSupplyCandidate({
        source,
        sourceLabel,
        manifest: preparedManifest,
        integrity: preparedManifest.integrity ?? preparedDigest.integrity,
        artifactIdentity: preparedDigest.integrity,
        restoreLocator,
        permissionPolicy: this.#options.permissionPolicy,
        compatibility: this.#options.compatibility,
        authorize: this.#options.authorizeCandidate ?? allowCandidate,
      });
      if (
        preparedManifest.integrity !== undefined &&
        afterAuthorization.request.fingerprint !== authorization.request.fingerprint
      ) {
        throw new Error('Candidate declarations changed after preparation');
      }
      if (stableSerialize(preparedManifest) !== stableSerialize(prepared.manifest)) {
        throw new Error('Candidate Manifest changed after preparation');
      }
      artifactKey = publishImmutableArtifact(this.#options.pluginsDir, prepared.pluginDir, prepared.manifest.id);
      const desired = createDesiredPluginState({
        packageName: packageNameForSource({ ...source, subdir: canonicalSubdir }),
        manifest: preparedManifest,
        source: { ...source, subdir: canonicalSubdir },
        sourceLabel,
        integrity: preparedManifest.integrity ?? preparedDigest.integrity,
        artifactKey,
        artifactIdentity: preparedDigest.integrity,
        restoreLocator,
        enabled: options.enabled,
        configuration: options.configuration,
        previous: options.previous,
      });
      const published = artifactKey;
      return {
        desired,
        reclaim: () => rmSync(published, { recursive: true, force: true }),
      };
    } catch (error) {
      if (artifactKey) rmSync(artifactKey, { recursive: true, force: true });
      throw error;
    } finally {
      cleanupPreparedPluginSource(this.#options.pluginsDir, prepared, source.type);
    }
  }

  async #sourceForLocator(locator: ImmutableArtifactLocator, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (locator.kind === 'npm') return `${locator.package}@${locator.version}`;
    if (locator.kind === 'git') {
      const subdir = locator.subdir ? `#${locator.subdir}` : '';
      return `github:${locator.repository}@${locator.commit}${subdir}`;
    }
    if (!this.#options.resolveArtifactLocator) throw new Error(`No resolver for artifact locator: ${locator.uri}`);
    return this.#options.resolveArtifactLocator(locator, signal);
  }

  #configuredSource(source: PluginSourceDescriptor): PluginSourceDescriptor {
    if (source.type !== 'npm' || !source.version) return source;
    return {
      ...source,
      registry: normalizeNpmRegistryUrl(source.registry ?? this.#options.npmRegistryUrl),
    };
  }
}

function publishImmutableArtifact(root: string, source: string, pluginId: string): string {
  const artifacts = ensureContainedDir(root, join(root, 'artifacts'), 'plugin artifacts');
  const owner = ensureContainedDir(root, join(artifacts, shortHash(pluginId)), 'plugin artifacts');
  const target = join(owner, `${Date.now()}-${randomUUID()}`);
  const staging = `${target}.stage`;
  cpSync(source, staging, {
    recursive: true,
    errorOnExist: true,
    filter: (path) => shouldIncludeSupplyStagingPath(source, path),
  });
  try {
    if (existsSync(target)) throw new Error(`Plugin artifact already exists: ${target}`);
    renameSync(staging, target);
    return target;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function allowSource(): true {
  return true;
}

function allowCandidate(): { allowed: true } {
  return { allowed: true };
}
