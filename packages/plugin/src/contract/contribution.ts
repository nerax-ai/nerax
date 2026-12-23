import {
  isJsonValue,
  validateOptions,
  validateSchemaDefinition,
  type JsonObject,
  type JsonValue,
  type Schema,
} from './schema';

export interface ManifestContributionDescriptor {
  id: string;
  displayName?: string;
  description?: string;
  executable?: boolean;
  defaultOptions?: JsonObject;
  schema?: Schema;
  metadata?: JsonObject;
  [key: string]: JsonValue | Schema | undefined;
}

export interface ContributionDescriptor<TType extends string = string> extends ManifestContributionDescriptor {
  type: TType;
  executable: boolean;
}

export type PluginContributionMap = Record<
  string,
  ManifestContributionDescriptor | readonly ManifestContributionDescriptor[]
>;

export type ContributionFactory<TValue = unknown, THostContext = undefined> = (
  options: Readonly<JsonObject>,
  hostContext: THostContext,
) => TValue | Promise<TValue>;

export interface ContributionBinding<TType extends string = string, TValue = unknown, THostContext = undefined> {
  type: TType;
  id: string;
  factory: ContributionFactory<TValue, THostContext>;
}

export interface ContributionHostContext<TValue = unknown> {
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
  dispose(value: TValue, reason?: unknown): void | Promise<void>;
}

export interface ContributionLease<TValue = unknown, THostContext extends ContributionHostContext<TValue> = ContributionHostContext<TValue>> {
  readonly pluginId: string;
  readonly canonicalId: string;
  /** Identity of the published candidate owning this lease, not the catalog's desired candidate. */
  readonly candidateFingerprint: string;
  readonly descriptor: ContributionDescriptor;
  readonly generation: number;
  readonly signal: AbortSignal;
  invoke(options: unknown, hostContext: THostContext): Promise<TValue>;
}

export class ContributionLeaseRevokedError extends Error {
  constructor(readonly pluginId: string, readonly generation: number) {
    super(`Contribution lease generation is revoked: ${pluginId}@${generation}`);
    this.name = 'ContributionLeaseRevokedError';
  }
}

/** Erased storage form; hosts restore their contribution-specific value and context types at resolution boundaries. */
export type AnyContributionBinding = ContributionBinding<string, unknown, any>;

export type ContributionIssueCode =
  | 'invalid_contribution_map'
  | 'invalid_contribution_type'
  | 'invalid_descriptor'
  | 'invalid_contribution_id'
  | 'duplicate_descriptor'
  | 'non_json_descriptor'
  | 'invalid_descriptor_schema'
  | 'invalid_default_options'
  | 'invalid_binding'
  | 'undeclared_binding'
  | 'duplicate_binding'
  | 'binding_type_mismatch'
  | 'metadata_redeclaration'
  | 'non_executable_binding'
  | 'missing_binding';

export interface ContributionIssue {
  code: ContributionIssueCode;
  field: string;
  message: string;
}

export interface ContributionDescriptorValidationResult {
  ok: boolean;
  descriptors?: ContributionDescriptor[];
  issues: ContributionIssue[];
}

export interface ContributionBindingValidationResult {
  ok: boolean;
  bindings?: AnyContributionBinding[];
  issues: ContributionIssue[];
}

export class ContributionContractError extends Error {
  readonly issues: readonly ContributionIssue[];

  constructor(issues: readonly ContributionIssue[]) {
    super(issues.map((entry) => `${entry.field}: ${entry.code}: ${entry.message}`).join('; '));
    this.name = 'ContributionContractError';
    this.issues = issues;
  }
}

const contributionTypePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const contributionIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const bindingKeys = new Set(['type', 'id', 'factory']);
const descriptorMetadataKeys = new Set([
  'displayName',
  'description',
  'executable',
  'defaultOptions',
  'schema',
  'metadata',
]);

export function canonicalContributionId(pluginId: string, contributionId: string): string {
  if (!isValidPluginId(pluginId)) throw new Error(`Invalid canonical plugin id: ${pluginId}`);
  if (!contributionIdPattern.test(contributionId)) throw new Error(`Invalid contribution id: ${contributionId}`);
  return `${pluginId}/${contributionId}`;
}

export function normalizeContributionDescriptors(raw: unknown): ContributionDescriptorValidationResult {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      issues: [
        contributionIssue('invalid_contribution_map', 'contributes', 'Contribution declarations must be an object'),
      ],
    };
  }
  const issues: ContributionIssue[] = [];
  const descriptors: ContributionDescriptor[] = [];
  const ids = new Set<string>();
  for (const [type, declared] of Object.entries(raw).sort(([left], [right]) => left.localeCompare(right))) {
    if (!contributionTypePattern.test(type)) {
      issues.push(
        contributionIssue('invalid_contribution_type', `contributes.${type}`, `Invalid contribution type: ${type}`),
      );
      continue;
    }
    const items = Array.isArray(declared) ? declared : [declared];
    for (const [index, value] of items.entries()) {
      const field = `contributes.${type}[${index}]`;
      if (!isPlainObject(value)) {
        issues.push(contributionIssue('invalid_descriptor', field, 'Contribution descriptor must be a plain object'));
        continue;
      }
      if (!isJsonValue(value)) {
        issues.push(
          contributionIssue('non_json_descriptor', field, 'Contribution descriptor must be JSON-serializable'),
        );
        continue;
      }
      if (typeof value.id !== 'string' || !contributionIdPattern.test(value.id)) {
        issues.push(
          contributionIssue(
            'invalid_contribution_id',
            `${field}.id`,
            'Contribution id is required and must be canonical',
          ),
        );
        continue;
      }
      if (ids.has(value.id)) {
        issues.push(contributionIssue('duplicate_descriptor', `${field}.id`, `Duplicate contribution id: ${value.id}`));
      } else {
        ids.add(value.id);
      }
      for (const key of ['displayName', 'description']) {
        if (value[key] !== undefined && typeof value[key] !== 'string') {
          issues.push(contributionIssue('invalid_descriptor', `${field}.${key}`, `${key} must be a string`));
        }
      }
      if (value.executable !== undefined && typeof value.executable !== 'boolean') {
        issues.push(contributionIssue('invalid_descriptor', `${field}.executable`, 'executable must be a boolean'));
      }
      if (
        value.defaultOptions !== undefined &&
        (!isPlainObject(value.defaultOptions) || !isJsonValue(value.defaultOptions))
      ) {
        issues.push(
          contributionIssue(
            'invalid_default_options',
            `${field}.defaultOptions`,
            'defaultOptions must be a JSON object',
          ),
        );
      }
      if (value.metadata !== undefined && (!isPlainObject(value.metadata) || !isJsonValue(value.metadata))) {
        issues.push(contributionIssue('non_json_descriptor', `${field}.metadata`, 'metadata must be a JSON object'));
      }
      if (value.schema !== undefined) {
        const schema = validateSchemaDefinition(value.schema, `${field}.schema`);
        for (const schemaIssue of schema.issues) {
          issues.push(
            contributionIssue(
              'invalid_descriptor_schema',
              schemaIssue.field,
              `${schemaIssue.code}: ${schemaIssue.message}`,
            ),
          );
        }
      }
      descriptors.push({
        ...(cloneData(value) as ManifestContributionDescriptor),
        type,
        id: value.id,
        executable: value.executable === true,
      });
    }
  }
  return issues.length === 0 ? { ok: true, descriptors, issues } : { ok: false, issues };
}

export function validateContributionBindings(
  descriptors: readonly ContributionDescriptor[],
  rawBindings: readonly unknown[],
  options: { requireExecutableBindings?: boolean } = {},
): ContributionBindingValidationResult {
  const issues: ContributionIssue[] = [];
  const bindings: AnyContributionBinding[] = [];
  const descriptorsById = new Map(descriptors.map((descriptor) => [descriptor.id, descriptor]));
  const seen = new Set<string>();

  for (const [index, value] of rawBindings.entries()) {
    const field = `bindings[${index}]`;
    if (!isPlainObject(value)) {
      issues.push(contributionIssue('invalid_binding', field, 'Contribution binding must be a plain object'));
      continue;
    }
    for (const key of Object.keys(value)) {
      if (bindingKeys.has(key)) continue;
      const code = descriptorMetadataKeys.has(key) ? 'metadata_redeclaration' : 'invalid_binding';
      issues.push(contributionIssue(code, `${field}.${key}`, `Runtime binding cannot declare ${key}`));
    }
    if (typeof value.type !== 'string' || !contributionTypePattern.test(value.type)) {
      issues.push(contributionIssue('invalid_binding', `${field}.type`, 'Binding type must be canonical'));
      continue;
    }
    if (typeof value.id !== 'string' || !contributionIdPattern.test(value.id)) {
      issues.push(contributionIssue('invalid_binding', `${field}.id`, 'Binding id must be canonical'));
      continue;
    }
    if (typeof value.factory !== 'function') {
      issues.push(contributionIssue('invalid_binding', `${field}.factory`, 'Binding factory must be a function'));
      continue;
    }
    if (seen.has(value.id)) {
      issues.push(contributionIssue('duplicate_binding', `${field}.id`, `Duplicate binding: ${value.id}`));
    } else {
      seen.add(value.id);
    }
    const descriptor = descriptorsById.get(value.id);
    if (!descriptor) {
      issues.push(
        contributionIssue('undeclared_binding', `${field}.id`, `Undeclared contribution binding: ${value.id}`),
      );
      continue;
    }
    if (descriptor.type !== value.type) {
      issues.push(
        contributionIssue(
          'binding_type_mismatch',
          `${field}.type`,
          `Binding ${value.id} declares ${value.type}; descriptor declares ${descriptor.type}`,
        ),
      );
      continue;
    }
    if (!descriptor.executable) {
      issues.push(
        contributionIssue(
          'non_executable_binding',
          `${field}.id`,
          `Metadata-only contribution cannot be bound: ${value.id}`,
        ),
      );
      continue;
    }
    bindings.push(value as unknown as AnyContributionBinding);
  }

  if (options.requireExecutableBindings !== false) {
    for (const descriptor of descriptors) {
      if (descriptor.executable && !bindings.some((binding) => binding.id === descriptor.id)) {
        issues.push(
          contributionIssue(
            'missing_binding',
            `contributes.${descriptor.type}.${descriptor.id}`,
            `Missing binding: ${descriptor.id}`,
          ),
        );
      }
    }
  }
  return issues.length === 0 ? { ok: true, bindings, issues } : { ok: false, issues };
}

export function invokeContributionBinding<TValue, THostContext = undefined>(
  descriptor: ContributionDescriptor,
  binding: ContributionBinding<string, TValue, THostContext>,
  options: unknown = {},
  hostContext?: THostContext,
): TValue | Promise<TValue> {
  const bindingValidation = validateContributionBindings([descriptor], [binding]);
  if (!bindingValidation.ok) throw new ContributionContractError(bindingValidation.issues);
  const validation = validateOptions(descriptor.schema, options, descriptor.defaultOptions);
  if (!validation.ok || !validation.value) {
    throw new Error(
      validation.issues.map((entry) => `${entry.field}: options.${entry.code}: ${entry.message}`).join('; '),
    );
  }
  return binding.factory(validation.value, hostContext as THostContext);
}

export function createContributionLease<
  TValue,
  THostContext extends ContributionHostContext<TValue> = ContributionHostContext<TValue>,
>(input: {
  pluginId: string;
  candidateFingerprint: string;
  descriptor: ContributionDescriptor;
  binding: ContributionBinding<string, TValue, THostContext>;
  generation: number;
  signal: AbortSignal;
  isCurrent(): boolean;
}): ContributionLease<TValue, THostContext> {
  if (typeof input.candidateFingerprint !== 'string' || !input.candidateFingerprint.trim()) {
    throw new Error('Contribution lease requires a candidate fingerprint');
  }
  const canonicalId = canonicalContributionId(input.pluginId, input.descriptor.id);
  const descriptor = Object.freeze(structuredClone(input.descriptor));
  return Object.freeze({
    pluginId: input.pluginId,
    canonicalId,
    candidateFingerprint: input.candidateFingerprint,
    descriptor,
    generation: input.generation,
    signal: input.signal,
    async invoke(options: unknown, hostContext: THostContext): Promise<TValue> {
      assertHostContext(hostContext);
      assertCurrent(input);
      if (hostContext.signal.aborted) throw new ContributionLeaseRevokedError(input.pluginId, input.generation);
      const bindingValidation = validateContributionBindings([descriptor], [input.binding]);
      if (!bindingValidation.ok) throw new ContributionContractError(bindingValidation.issues);
      const validation = validateOptions(descriptor.schema, options, descriptor.defaultOptions);
      if (!validation.ok || !validation.value) {
        throw new Error(
          validation.issues.map((entry) => `${entry.field}: options.${entry.code}: ${entry.message}`).join('; '),
        );
      }
      const releaseListeners = () => {
        input.signal.removeEventListener('abort', abortHost);
        hostContext.signal.removeEventListener('abort', releaseListeners);
      };
      const abortHost = () => {
        releaseListeners();
        hostContext.abort(input.signal.reason ?? new ContributionLeaseRevokedError(input.pluginId, input.generation));
      };
      input.signal.addEventListener('abort', abortHost, { once: true });
      hostContext.signal.addEventListener('abort', releaseListeners, { once: true });
      try {
        assertCurrent(input);
        if (hostContext.signal.aborted) throw new ContributionLeaseRevokedError(input.pluginId, input.generation);
        const value = await input.binding.factory(validation.value, hostContext);
        if (input.signal.aborted || hostContext.signal.aborted || !input.isCurrent()) {
          releaseListeners();
          const reason = input.signal.reason ?? new ContributionLeaseRevokedError(input.pluginId, input.generation);
          if (!hostContext.signal.aborted) hostContext.abort(reason);
          await hostContext.dispose(value, reason);
          throw new ContributionLeaseRevokedError(input.pluginId, input.generation);
        }
        // A returned resource still belongs to this Host until its signal ends.
        return value;
      } catch (error) {
        releaseListeners();
        throw error;
      }
    },
  });
}

function assertHostContext(value: unknown): asserts value is ContributionHostContext {
  if (!value || typeof value !== 'object') throw new Error('Non-empty Host context is required');
  const context = value as Partial<ContributionHostContext>;
  if (!(context.signal instanceof AbortSignal) || typeof context.abort !== 'function' || typeof context.dispose !== 'function') {
    throw new Error('Non-empty Host context with signal, abort, and dispose is required');
  }
}

function assertCurrent(input: { pluginId: string; generation: number; signal: AbortSignal; isCurrent(): boolean }): void {
  if (input.signal.aborted || !input.isCurrent()) throw new ContributionLeaseRevokedError(input.pluginId, input.generation);
}

function isValidPluginId(value: string): boolean {
  if (value !== value.trim() || value.includes('..') || value.includes('\\') || value.includes(':')) return false;
  return /^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function cloneData(value: Record<string, unknown>): Record<string, JsonValue> {
  return JSON.parse(JSON.stringify(value)) as Record<string, JsonValue>;
}

function contributionIssue(code: ContributionIssueCode, field: string, message: string): ContributionIssue {
  return { code, field, message };
}
