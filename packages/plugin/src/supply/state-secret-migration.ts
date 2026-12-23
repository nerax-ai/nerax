import { normalizeManifestOrThrow } from '../contract/manifest';
import { isJsonValue, type JsonObject } from '../contract/schema';
import {
  preparePluginConfiguration,
  type PluginSecretsBackend,
  type PreparedPluginConfiguration,
} from '../contract/secret';
import { isRecord } from '../object-utils';
import type { SupplyStateSnapshot } from './state-store';

type SupplyStateNormalizer = (raw: unknown, runtimeDomainId: string) => SupplyStateSnapshot;

export async function preparePersistentSupplyState(
  raw: unknown,
  runtimeDomainId: string,
  secretsBackend: PluginSecretsBackend | undefined,
  normalize: SupplyStateNormalizer,
): Promise<{ snapshot: SupplyStateSnapshot; preparedRefs: PreparedPluginConfiguration['preparedRefs'] }> {
  if (!secretsBackend || raw === undefined || raw === null || !isRecord(raw)) {
    return { snapshot: normalize(raw, runtimeDomainId), preparedRefs: [] };
  }
  const copy = structuredClone(raw);
  const records = 'schemaVersion' in copy ? copy.plugins : copy;
  if (!isRecord(records)) return { snapshot: normalize(copy, runtimeDomainId), preparedRefs: [] };

  const identities = new Set<string>();
  const prepared: Awaited<ReturnType<typeof preparePluginConfiguration>>['preparedRefs'] = [];
  try {
    for (const [key, value] of Object.entries(records)) {
      if (!isRecord(value)) throw new Error(`Invalid legacy plugin state: ${key}`);
      const manifest = normalizeManifestOrThrow(value.manifest);
      if (identities.has(manifest.id)) throw new Error(`Duplicate plugin Manifest id: ${manifest.id}`);
      identities.add(manifest.id);
    }
    for (const value of Object.values(records)) {
      const record = value as Record<string, unknown>;
      const manifest = normalizeManifestOrThrow(record.manifest);
      const configuration = jsonObjectValue(record.configuration ?? record.config);
      if (!configuration) continue;
      const result = await preparePluginConfiguration({
        runtimeDomainId,
        pluginId: manifest.id,
        schema: manifest.config,
        configuration,
        backend: secretsBackend,
      });
      record.configuration = result.configuration;
      delete record.config;
      prepared.push(...result.preparedRefs);
    }
    return { snapshot: normalize(copy, runtimeDomainId), preparedRefs: prepared };
  } catch (error) {
    await Promise.allSettled(prepared.map(({ scope, ref }) => secretsBackend.delete(scope, ref)));
    throw error;
  }
}

function jsonObjectValue(value: unknown): JsonObject | undefined {
  return isRecord(value) && isJsonValue(value) ? (value as JsonObject) : undefined;
}
