import type { LockOptions, StorageDir } from '@nerax-ai/storage';
import type { PluginSecretsBackend } from '../contract/secret';
import { preparePersistentSupplyState } from './state-secret-migration';
import type { SupplyStateSnapshot } from './state-store';

type SupplyStateNormalizer = (raw: unknown, runtimeDomainId: string) => SupplyStateSnapshot;

export interface LegacySupplyStateImport {
  dir: StorageDir;
  file?: string;
  marker?: string;
  /** May fill artifact locators before commit; returns reclamation for a failed state write. */
  migrateResources?(
    snapshot: SupplyStateSnapshot,
    raw: unknown,
  ): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
}

export interface PersistentSupplyStateStoreOptions {
  file?: string;
  lock?: LockOptions;
  secretsBackend?: PluginSecretsBackend;
  legacy?: LegacySupplyStateImport;
}

export function createPersistentSupplyStateStoreInitializer(options: {
  runtimeDomainId: string;
  dir: StorageDir;
  file: string;
  lock: LockOptions;
  secretsBackend?: PluginSecretsBackend;
  legacy?: LegacySupplyStateImport;
  normalize: SupplyStateNormalizer;
  empty: () => SupplyStateSnapshot;
}): () => Promise<void> {
  let initialized: Promise<void> | undefined;
  return () => (initialized ??= initializePersistentSupplyStateStore(options));
}

async function initializePersistentSupplyStateStore(options: {
  runtimeDomainId: string;
  dir: StorageDir;
  file: string;
  lock: LockOptions;
  secretsBackend?: PluginSecretsBackend;
  legacy?: LegacySupplyStateImport;
  normalize: SupplyStateNormalizer;
  empty: () => SupplyStateSnapshot;
}): Promise<void> {
  const legacyFile = options.legacy?.file ?? 'installed.json';
  const legacyMarker = options.legacy?.marker ?? 'legacy-app-state-v1.json';
  const marker = options.legacy ? await options.dir.readJSON<unknown>(legacyMarker) : undefined;
  const legacyRaw =
    options.legacy && marker === undefined ? await options.legacy.dir.readJSON<unknown>(legacyFile) : undefined;
  let prepared: Awaited<ReturnType<typeof preparePersistentSupplyState>> | undefined;
  let reclaim: void | (() => void | Promise<void>);
  try {
    await options.dir.updateJSON<unknown>(
      options.file,
      () => legacyRaw ?? options.empty(),
      async (raw) => {
        prepared = await preparePersistentSupplyState(
          raw,
          options.runtimeDomainId,
          options.secretsBackend,
          options.normalize,
        );
        const needsArtifacts = Object.values(prepared.snapshot.plugins).some(
          (plugin) => plugin.enabled && !plugin.artifactKey,
        );
        if (legacyRaw !== undefined || needsArtifacts) {
          reclaim = await options.legacy?.migrateResources?.(prepared.snapshot, legacyRaw);
        }
        return options.normalize(prepared.snapshot, options.runtimeDomainId);
      },
      options.lock,
    );
  } catch (error) {
    await Promise.allSettled([
      Promise.resolve().then(() => reclaim?.()),
      ...(prepared?.preparedRefs ?? []).map(({ scope, ref }) => options.secretsBackend!.delete(scope, ref)),
    ]);
    throw error;
  }
  if (!options.legacy || marker !== undefined) return;
  await options.dir.writeJSON(legacyMarker, {
    schemaVersion: 1,
    imported: legacyRaw !== undefined,
    completedAt: new Date().toISOString(),
  });
}
