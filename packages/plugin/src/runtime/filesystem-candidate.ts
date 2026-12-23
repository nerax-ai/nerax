import { assertPluginArtifactIntegrity } from '../supply/integrity';
import type { DesiredPluginState } from '../supply/state-store';
import { normalizeManifestOrThrow } from '../contract/manifest';
import type { DeclarativePlugin } from '../contract/plugin';
import { stableSerialize } from '../manager/desired-state';
import { importPluginModule } from './loader';
import { readManifestOrThrow } from '../supply/source/acquisition';
import type { ExternalPluginLoader } from './candidate-repository';

export interface FilesystemCandidateLoaderOptions {
  runtimeDomainId: string;
  runtimeCacheDir: string;
}

/** Loads only an already-published immutable artifact referenced by desired state. */
export function createFilesystemCandidateLoader(options: FilesystemCandidateLoaderOptions): ExternalPluginLoader {
  return async (desired: DesiredPluginState, signal: AbortSignal): Promise<DeclarativePlugin> => {
    signal.throwIfAborted();
    const pluginDir = desired.artifactKey;
    if (!pluginDir || pluginDir.startsWith('inline:')) {
      throw new Error(`Desired plugin has no filesystem artifact: ${desired.id}`);
    }
    const artifactManifest = readManifestOrThrow(pluginDir);
    if (stableSerialize(artifactManifest) !== stableSerialize(desired.manifest)) {
      throw new Error(`Published plugin Manifest drifted: ${desired.id}`);
    }
    assertPluginArtifactIntegrity(pluginDir, desired.integrity ?? artifactManifest.integrity, desired.id);
    signal.throwIfAborted();
    const module = await importPluginModule(
      pluginDir,
      desired.packageName,
      options.runtimeDomainId,
      options.runtimeCacheDir,
    );
    if (module.manifest) {
      const runtimeManifest = normalizeManifestOrThrow(module.manifest);
      if (stableSerialize(runtimeManifest) !== stableSerialize(desired.manifest)) {
        throw new Error(`Runtime plugin Manifest drifted: ${desired.id}`);
      }
    }
    return {
      manifest: desired.manifest,
      setup: module.setup,
    };
  };
}
