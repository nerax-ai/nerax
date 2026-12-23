import { randomUUID } from 'crypto';
import { validateOptions, validateSchemaDefinition, type JsonObject, type JsonValue, type Schema } from './schema';

export interface SecretRef {
  backend: string;
  name: string;
  revision: string;
}

export interface PluginSecretScope {
  runtimeDomainId: string;
  pluginId: string;
  field: string;
}

export interface PluginSecretsBackend {
  readonly backendId: string;
  /** Stores an immutable revision without changing the plugin-owned current value. */
  prepare(scope: PluginSecretScope, value: string): Promise<SecretRef>;
  /** Writes a plugin-owned secret; configuration secrets use committed SecretRefs instead. */
  set(scope: PluginSecretScope, value: string): Promise<void>;
  resolve(scope: PluginSecretScope, ref: SecretRef): Promise<string | undefined>;
  current(scope: PluginSecretScope): Promise<string | undefined>;
  currentRef(scope: PluginSecretScope): Promise<SecretRef | undefined>;
  delete(scope: PluginSecretScope, ref: SecretRef): Promise<void>;
  deleteAll(scope: PluginSecretScope): Promise<void>;
}

export interface PreparedPluginConfiguration {
  configuration?: JsonObject;
  preparedRefs: Array<{ scope: PluginSecretScope; ref: SecretRef }>;
}

export function isSecretRef(value: unknown): value is SecretRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return (
    typeof ref.backend === 'string' &&
    ref.backend.length > 0 &&
    typeof ref.name === 'string' &&
    ref.name.length > 0 &&
    typeof ref.revision === 'string' &&
    ref.revision.length > 0 &&
    Object.keys(ref).every((key) => key === 'backend' || key === 'name' || key === 'revision')
  );
}

export async function preparePluginConfiguration(input: {
  runtimeDomainId: string;
  pluginId: string;
  schema?: Schema;
  configuration?: JsonObject;
  backend: PluginSecretsBackend;
}): Promise<PreparedPluginConfiguration> {
  if (input.configuration === undefined) return { configuration: undefined, preparedRefs: [] };
  const configuration = validateConfiguration(input.schema, input.configuration);
  const preparedRefs: PreparedPluginConfiguration['preparedRefs'] = [];
  try {
    for (const field of secretFieldNames(input.schema)) {
      const value = configuration[field];
      if (value === undefined) continue;
      if (isSecretRef(value)) {
        if (value.backend !== input.backend.backendId || value.name !== field) {
          throw new Error(`Secret backend mismatch for ${input.pluginId}.${field}`);
        }
        continue;
      }
      if (typeof value !== 'string') throw new Error(`Secret configuration must be a string or SecretRef: ${field}`);
      const scope = { runtimeDomainId: input.runtimeDomainId, pluginId: input.pluginId, field };
      const ref = await input.backend.prepare(scope, value);
      configuration[field] = ref as unknown as JsonValue;
      preparedRefs.push({ scope, ref });
    }
    return { configuration, preparedRefs };
  } catch (error) {
    await Promise.allSettled(preparedRefs.map(({ scope, ref }) => input.backend.delete(scope, ref)));
    throw error;
  }
}

export function validateDurablePluginConfiguration(
  schema: Schema | undefined,
  configuration?: JsonObject,
): JsonObject | undefined {
  if (configuration === undefined) return undefined;
  const durable = validateConfiguration(schema, configuration);
  for (const field of secretFieldNames(schema)) {
    if (durable[field] !== undefined && !isSecretRef(durable[field])) {
      throw new Error(`Raw secret configuration is not durable: ${field}`);
    }
  }
  return durable;
}

export function collectSecretRefs(
  schema: Schema | undefined,
  configuration?: JsonObject,
): Array<{ field: string; ref: SecretRef }> {
  if (!configuration) return [];
  return secretFieldNames(schema).flatMap((field) => {
    const ref = configuration[field];
    return isSecretRef(ref) ? [{ field, ref }] : [];
  });
}

export function createSecretRevision(): string {
  return randomUUID();
}

function validateConfiguration(schema: Schema | undefined, configuration: JsonObject): JsonObject {
  if (schema) {
    const definition = validateSchemaDefinition(schema);
    if (!definition.ok) throw new Error(definition.issues.map((issue) => issue.message).join('; '));
  }
  const value = structuredClone(configuration);
  // Referenced content was checked before preparation. Validate reference shape,
  // not the length/enum of a placeholder; preserve full constraints for plaintext.
  const referenced = new Set(collectSecretRefs(schema, configuration).map(({ field }) => field));
  for (const field of referenced) value[field] = '';
  const validationSchema = schema && {
    fields: schema.fields?.map((field) =>
      referenced.has(field.name) ? { name: field.name, type: 'string' as const, required: field.required } : field,
    ),
  };
  const validation = validateOptions(validationSchema, value);
  if (!validation.ok || !validation.value) {
    throw new Error(validation.issues.map((entry) => `${entry.field}: ${entry.message}`).join('; '));
  }
  for (const field of referenced) validation.value[field] = structuredClone(configuration[field]!);
  return validation.value;
}

function secretFieldNames(schema: Schema | undefined): string[] {
  return (schema?.fields ?? [])
    .filter((field) => field.type === 'string' && field.secret === true)
    .map((field) => field.name);
}
