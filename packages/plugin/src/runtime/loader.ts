import { createHash, randomUUID } from 'crypto';
import { cpSync, existsSync, realpathSync, renameSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { StorageError } from '@nerax-ai/storage';
import { stableSerialize } from '../contract/candidate-fingerprint';
import { normalizeManifestOrThrow } from '../manifest';
import {
  assertContainedExistingPath,
  assertContainedRealPath,
  ensureContainedDir,
  isOutsideRoot,
  shortHash,
} from '../registry-path';
import { readManifest } from '../registry-source';
import { normalizePathParts } from '../source/path';
import type { DeclarativePlugin } from '../contract/plugin';
import { hashPluginDirectory, nearestNodeModulesAncestor, shouldIncludeRuntimeSnapshotPath } from './snapshot';

function runtimeSnapshotRootFor(pluginDir: string, runtimeCacheDir: string): string {
  const nodeModules = nearestNodeModulesAncestor(pluginDir);
  if (nodeModules) return join(nodeModules, '.nerax-runtime-cache');
  return runtimeCacheDir;
}

function prepareRuntimeSnapshot(
  pluginDir: string,
  packageName: string,
  importKey: string,
  runtimeCacheDir: string,
): string {
  const cacheDir = runtimeSnapshotRootFor(pluginDir, runtimeCacheDir);
  const root = ensureContainedDir(cacheDir, cacheDir, 'plugin runtime cache');
  if (!isOutsideRoot(realpathSync(pluginDir), resolve(root))) {
    throw new StorageError('unsafe_path', 'Plugin runtime cache cannot be inside the plugin directory');
  }
  const packageKey = shortHash(packageName);
  const snapshotsRoot = ensureContainedDir(root, join(root, packageKey), 'plugin runtime cache');
  const target = assertContainedExistingPath(snapshotsRoot, join(snapshotsRoot, importKey), 'plugin runtime cache');
  if (existsSync(target)) return target;

  const staging = ensureContainedDir(
    snapshotsRoot,
    join(snapshotsRoot, `.${importKey}.stage-${Date.now()}-${randomUUID()}`),
    'plugin runtime cache',
  );
  try {
    cpSync(pluginDir, staging, {
      recursive: true,
      filter: (source) => shouldIncludeRuntimeSnapshotPath(pluginDir, source),
    });
    if (existsSync(target)) {
      rmSync(staging, { recursive: true, force: true });
    } else {
      try {
        renameSync(staging, target);
      } catch (error) {
        if (existsSync(target) && ['EEXIST', 'ENOTEMPTY', 'EISDIR'].includes(errorCode(error) ?? '')) {
          rmSync(staging, { recursive: true, force: true });
        } else {
          throw error;
        }
      }
    }
    return target;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export interface PluginRuntimeModule {
  manifest?: import('../contract/manifest').PluginManifest;
  setup: DeclarativePlugin['setup'];
}

export async function importPluginModule(
  pluginDir: string,
  packageName: string,
  runtimeDomainId: string,
  runtimeCacheDir: string,
): Promise<PluginRuntimeModule> {
  const manifest = normalizeManifestOrThrow(readManifest(pluginDir));
  assertContainedRealPath(
    pluginDir,
    join(pluginDir, ...normalizePathParts(manifest.runtime.main, 'plugin runtime entry')),
    'plugin runtime entry',
  );
  const directoryHash = hashPluginDirectory(pluginDir);
  const importKey = createHash('sha256')
    .update(
      stableSerialize({
        packageName,
        runtimeDomainId,
        manifestId: manifest.id,
        version: manifest.version,
        runtimeMain: manifest.runtime.main,
        pluginDir: realpathSync(pluginDir),
        directoryHash,
      }),
    )
    .digest('hex')
    .slice(0, 16);
  const runtimeDir = prepareRuntimeSnapshot(pluginDir, packageName, importKey, runtimeCacheDir);
  const entry = assertContainedRealPath(
    runtimeDir,
    join(runtimeDir, ...normalizePathParts(manifest.runtime.main, 'plugin runtime entry')),
    'plugin runtime entry',
  );

  const imported = await import(pathToFileURL(entry).href);
  if (!imported) throw new Error(`Cannot find entry point: ${packageName}`);
  const mod = (imported.default ?? imported) as PluginRuntimeModule;
  if (typeof mod.setup !== 'function') throw new Error(`Invalid plugin module: ${packageName}`);
  if ('teardown' in mod) throw new Error(`Plugin ${packageName}: return cleanup from setup instead of teardown`);
  return mod;
}
