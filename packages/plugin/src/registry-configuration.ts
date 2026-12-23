import { createHash } from 'crypto';
import { stableSerialize } from './contract/candidate-fingerprint';
import type { JsonObject } from './contract/schema';
import {
  preparePluginConfiguration,
  validateDurablePluginConfiguration,
  type PluginSecretsBackend,
} from './contract/secret';
import { ManagerAuthorizationError } from './manager/types';

export interface SensitiveConfigurationAuthorizationRequest {
  runtimeDomainId: string;
  pluginId: string;
  fingerprint: string;
  configuration: JsonObject;
  context?: unknown;
}

export type SensitiveConfigurationAuthorizationPolicy = (
  request: SensitiveConfigurationAuthorizationRequest,
) => boolean | Promise<boolean>;

export async function prepareAuthorizedPluginConfiguration(
  input: Parameters<typeof preparePluginConfiguration>[0] & { previous?: JsonObject },
  authorize: SensitiveConfigurationAuthorizationPolicy | undefined,
  context: unknown,
) {
  const prepared = await preparePluginConfiguration(input);
  try {
    await authorizeSensitivePluginConfiguration(
      input.runtimeDomainId,
      input.pluginId,
      input.schema,
      prepared.configuration ?? input.previous,
      authorize,
      context,
    );
    return prepared;
  } catch (error) {
    await reclaimPreparedPluginSecrets(input.backend, prepared.preparedRefs);
    throw error;
  }
}

export async function authorizeSensitivePluginConfiguration(
  runtimeDomainId: string,
  pluginId: string,
  schema: Parameters<typeof validateDurablePluginConfiguration>[0],
  configuration: JsonObject | undefined,
  authorize: SensitiveConfigurationAuthorizationPolicy | undefined,
  context: unknown,
): Promise<void> {
  if (!authorize || configuration === undefined) return;
  const durable = validateDurablePluginConfiguration(schema, configuration)!;
  const fingerprint = createHash('sha256')
    .update(stableSerialize({ pluginId, configuration: durable }))
    .digest('hex');
  const allowed = await authorize({ runtimeDomainId, pluginId, fingerprint, configuration: durable, context });
  if (!allowed) throw new ManagerAuthorizationError('configuration');
}

export async function reclaimPreparedPluginSecrets(
  backend: PluginSecretsBackend,
  prepared: Awaited<ReturnType<typeof preparePluginConfiguration>>['preparedRefs'],
): Promise<void> {
  await Promise.allSettled(prepared.map(({ scope, ref }) => backend.delete(scope, ref)));
}
