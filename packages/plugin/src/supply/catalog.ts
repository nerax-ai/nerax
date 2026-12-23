import { readFileSync } from 'fs';
import { join } from 'path';
import { manifestFileName, normalizeManifest } from '../manifest';
import type { PluginManifest } from '../types';
import type { SupplyCatalogEntry } from './lock';
import type { SupplyStateStore } from './state-store';

export function readManifestFile(dir: string): PluginManifest | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, manifestFileName), 'utf-8'));
    return normalizeManifest(parsed).manifest;
  } catch (error) {
    void error;
    return undefined;
  }
}

export class SupplyCatalog {
  constructor(private readonly stateStore: SupplyStateStore) {}

  async revision(): Promise<number> {
    return (await this.stateStore.read()).revision;
  }

  async list(): Promise<SupplyCatalogEntry[]> {
    const snapshot = await this.stateStore.read();
    return Object.values(snapshot.plugins).map((state) => ({
      id: state.id,
      packageName: state.packageName,
      version: state.version,
      manifest: state.manifest,
      source: state.source,
      integrity: state.integrity,
      candidateFingerprint: state.candidateFingerprint,
      portable: state.restoreLocator !== undefined,
    }));
  }

  async get(pluginId: string): Promise<SupplyCatalogEntry | undefined> {
    const state = (await this.stateStore.read()).plugins[pluginId];
    return state
      ? {
          id: state.id,
          packageName: state.packageName,
          version: state.version,
          manifest: state.manifest,
          source: state.source,
          integrity: state.integrity,
          candidateFingerprint: state.candidateFingerprint,
          portable: state.restoreLocator !== undefined,
        }
      : undefined;
  }
}
