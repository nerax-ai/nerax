import { stableSerialize } from '../contract/candidate-fingerprint';
import type { FilesystemPluginSource } from './filesystem-source';
import { assertPluginArtifactIntegrity } from './integrity';
import type { SupplyStateSnapshot } from './state-store';
import { createDesiredPluginState } from './state-store';

/** Restore missing artifacts through the normal non-executing, authorized supply path. */
export async function restoreLegacyArtifacts(snapshot: SupplyStateSnapshot, source: FilesystemPluginSource) {
  const reclaimers: Array<() => void | Promise<void>> = [];
  const reclaim = async () => {
    await Promise.allSettled(reclaimers.map((release) => Promise.resolve().then(release)));
  };
  try {
    for (const plugin of Object.values(snapshot.plugins)) {
      if (plugin.artifactKey || (!plugin.enabled && !plugin.source)) continue;
      if (!plugin.source) throw new Error(`Legacy plugin has no restorable source: ${plugin.id}`);
      const prepared = await source.prepareRefresh(plugin, {});
      if (prepared.reclaim) reclaimers.push(prepared.reclaim);
      if (stableSerialize(prepared.desired.manifest) !== stableSerialize(plugin.manifest)) {
        throw new Error(`Legacy plugin source changed: ${plugin.id}`);
      }
      assertPluginArtifactIntegrity(prepared.desired.artifactKey!, plugin.integrity, plugin.id);
      snapshot.plugins[plugin.id] = createDesiredPluginState({
        ...plugin,
        artifactKey: prepared.desired.artifactKey,
        artifactIdentity: prepared.desired.artifactIdentity,
        integrity: plugin.integrity ?? prepared.desired.integrity,
        restoreLocator: prepared.desired.restoreLocator,
      });
    }
    return reclaim;
  } catch (error) {
    await reclaim();
    throw error;
  }
}
