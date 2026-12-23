import { createHash, randomUUID } from 'crypto';
import { createStorageDir, getStorage } from '@nerax-ai/storage';
import { cp, mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PluginSecretsBackend } from './contract/secret';
import type { PluginLogger } from './types';
import { PluginRegistry, type PluginRegistryConfig } from './registry';
import { FilePluginSecretsBackend, FilePluginStorage } from './registry-storage';
import { PluginCandidateRepository } from './runtime/candidate-repository';
import type { ExternalCandidateLoaderWrapper } from './manager/candidate';
import { createFilesystemCandidateLoader } from './runtime/filesystem-candidate';
import { FilesystemPluginSource, type FilesystemPluginSourceOptions } from './supply/filesystem-source';
import { FileSupplyStateStore } from './supply/state-store';
import { restoreLegacyArtifacts } from './supply/legacy-artifacts';
import { PluginRuntimeDomain, type PluginRuntimeDomainPaths, type SecretRetentionPolicy } from './runtime-domain';

export interface FilesystemPluginRegistryOptions extends Omit<
  FilesystemPluginSourceOptions,
  'runtimeDomainId' | 'pluginsDir' | 'logger'
> {
  appName: string;
  runtimeDomainId: string;
  secretsBackend: PluginSecretsBackend;
  secretRetention?: SecretRetentionPolicy;
  logger?: PluginLogger;
  managerOptions?: PluginRegistryConfig['managerOptions'];
  authorizeConfiguration?: PluginRegistryConfig['authorizeConfiguration'];
  wrapExternalCandidateLoader?: ExternalCandidateLoaderWrapper;
  /** Place runtime snapshots inside the Host module tree when audited plugins consume Host peer dependencies. */
  runtimeCacheDir?: string;
}

export interface FilesystemPluginSecretsBackendOptions {
  appName: string;
  runtimeDomainId: string;
  backendId?: string;
}

export function createFilesystemPluginSecretsBackend(
  options: FilesystemPluginSecretsBackendOptions,
): FilePluginSecretsBackend {
  const { paths, key } = filesystemRuntimeDomainPaths(options.appName, options.runtimeDomainId);
  return new FilePluginSecretsBackend(
    options.backendId ?? `file:${key}`,
    options.runtimeDomainId,
    createStorageDir(paths.secrets),
  );
}

/** Production composition root: every mutable collaborator is derived from one Host-owned runtimeDomainId. */
export function createFilesystemPluginRegistry(options: FilesystemPluginRegistryOptions): PluginRegistry {
  const {
    appName,
    runtimeDomainId,
    secretsBackend,
    secretRetention,
    logger,
    managerOptions,
    authorizeConfiguration,
    wrapExternalCandidateLoader,
    runtimeCacheDir,
    ...sourceOptions
  } = options;
  if (!runtimeDomainId.trim()) throw new Error('runtimeDomainId is required');
  const { paths } = filesystemRuntimeDomainPaths(appName, runtimeDomainId);
  const appStorage = getStorage(appName);
  const candidates = new PluginCandidateRepository({
    runtimeDomainId,
    secretsBackend,
    loadExternal: createFilesystemCandidateLoader({
      runtimeDomainId,
      runtimeCacheDir: runtimeCacheDir ?? paths.runtimeCache,
    }),
    wrapExternalCandidateLoader,
    logger,
    storageFactory: (pluginId) => new FilePluginStorage(createStorageDir(paths.pluginStorage).namespace(pluginId)),
    settingsFactory: (pluginId) => new FilePluginStorage(createStorageDir(paths.settings).namespace(pluginId)),
    cacheFactory: (pluginId) => new FilePluginStorage(createStorageDir(paths.cache).namespace(pluginId)),
  });
  const source = new FilesystemPluginSource({
    ...sourceOptions,
    runtimeDomainId,
    pluginsDir: paths.artifacts,
    logger,
  });
  const domain = new PluginRuntimeDomain({
    runtimeDomainId,
    paths,
    store: new FileSupplyStateStore(runtimeDomainId, createStorageDir(paths.desiredState), {
      secretsBackend,
      legacy: {
        dir: appStorage.data.namespace('plugin-state'),
        async migrateResources(snapshot) {
          const reclaim = await restoreLegacyArtifacts(snapshot, source);
          try {
            await migrateLegacyPluginResources(appStorage, paths, snapshot);
          } catch (error) {
            await reclaim();
            throw error;
          }
          return reclaim;
        },
      },
    }),
    candidates,
    secretsBackend,
    source,
    secretRetention,
  });
  return new PluginRegistry({ domain, managerOptions, authorizeConfiguration });
}

async function migrateLegacyPluginResources(
  storage: ReturnType<typeof getStorage>,
  paths: PluginRuntimeDomainPaths,
  snapshot: Awaited<ReturnType<FileSupplyStateStore['read']>>,
): Promise<void> {
  const areas = [
    { source: storage.data.namespace('plugins').path, destination: paths.pluginStorage },
    { source: storage.data.namespace('plugin-settings').path, destination: paths.settings },
    { source: storage.data.namespace('plugin-cache').path, destination: paths.cache },
  ];
  for (const plugin of Object.values(snapshot.plugins)) {
    for (const area of areas) {
      await copyLegacyDirectory(join(area.source, plugin.packageName), join(area.destination, plugin.id));
    }
  }
}

async function copyLegacyDirectory(source: string, destination: string): Promise<void> {
  if (!(await directoryExists(source)) || (await pathExists(destination))) return;
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const staging = `${destination}.legacy-${randomUUID()}`;
  try {
    await cp(source, staging, { recursive: true, errorOnExist: true, force: false });
    try {
      await rename(staging, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function filesystemRuntimeDomainPaths(
  appName: string,
  runtimeDomainId: string,
): { key: string; paths: PluginRuntimeDomainPaths } {
  if (!runtimeDomainId.trim()) throw new Error('runtimeDomainId is required');
  const storage = getStorage(appName);
  const key = createHash('sha256').update(runtimeDomainId).digest('hex');
  const paths: PluginRuntimeDomainPaths = Object.freeze({
    runtimeDomainId,
    root: storage.data.namespace('plugin-domains').namespace(key).path,
    desiredState: storage.data.namespace('plugin-domains').namespace(key).namespace('desired-state').path,
    writerLease: storage.state.namespace('plugin-domains').namespace(key).namespace('writer-lease').path,
    artifacts: storage.data.namespace('plugin-domains').namespace(key).namespace('artifacts').path,
    runtimeCache: storage.cache.namespace('plugin-domains').namespace(key).namespace('runtime-cache').path,
    pluginStorage: storage.data.namespace('plugin-domains').namespace(key).namespace('plugin-storage').path,
    settings: storage.config.namespace('plugin-domains').namespace(key).namespace('settings').path,
    secrets: storage.config.namespace('plugin-domains').namespace(key).namespace('secrets').path,
    cache: storage.cache.namespace('plugin-domains').namespace(key).namespace('plugin-cache').path,
  });
  return { key, paths };
}
