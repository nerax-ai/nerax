import { nextDesiredTimestamp } from './desired-clock';
import type { LockOptions, StorageDir } from '@nerax-ai/storage';
import { normalizedCandidateFingerprint } from '../contract/candidate-fingerprint';
import type { ImmutableArtifactLocator } from '../contract/artifact-locator';
import { normalizeImmutableArtifactLocator } from '../contract/artifact-locator';
import { normalizeManifestOrThrow, type PluginManifest } from '../contract/manifest';
import { isJsonValue, type JsonObject } from '../contract/schema';
import { validateDurablePluginConfiguration } from '../contract/secret';
import { isRecord } from '../object-utils';
import { sanitizePluginSourceDescriptor } from '../source/identity';
import { scrubSourceForLog } from '../source/redaction';
import type { PluginSourceDescriptor } from '../source/types';
import {
  createPersistentSupplyStateStoreInitializer,
  type PersistentSupplyStateStoreOptions,
} from './state-store-initialization';

export const SUPPLY_STATE_SCHEMA_VERSION = 2 as const;

export interface SupplyTerminalSummary {
  status: 'succeeded' | 'failed' | 'pending';
  code?: string;
  message?: string;
  retryable?: boolean;
  at: string;
}

export interface DesiredPluginState {
  id: string;
  packageName: string;
  version: string;
  manifest: PluginManifest;
  source?: PluginSourceDescriptor;
  sourceLabel?: string;
  integrity?: string | Record<string, unknown>;
  artifactKey?: string;
  artifactIdentity: string;
  restoreLocator?: ImmutableArtifactLocator;
  candidateFingerprint: string;
  enabled: boolean;
  configuration?: JsonObject;
  retryNonce: number;
  installedAt: string;
  updatedAt: string;
  lastTerminalSummary?: SupplyTerminalSummary;
}

export interface SupplyStateSnapshot {
  schemaVersion: typeof SUPPLY_STATE_SCHEMA_VERSION;
  runtimeDomainId: string;
  revision: number;
  updatedAt: string;
  plugins: Record<string, DesiredPluginState>;
}

export interface DesiredStateCommit {
  expectedRevision?: number;
  upsert?: DesiredPluginState[];
  remove?: string[];
}

export interface AcceptedDesiredStateCommit {
  accepted: true;
  previousRevision: number;
  revision: number;
  snapshot: SupplyStateSnapshot;
}

export interface RejectedDesiredStateCommit {
  accepted: false;
  reason: 'revision_conflict';
  expectedRevision: number;
  currentRevision: number;
  snapshot: SupplyStateSnapshot;
}

export type DesiredStateCommitResult = AcceptedDesiredStateCommit | RejectedDesiredStateCommit;

export interface SupplyTerminalSummaryUpdate {
  pluginId: string;
  expectedUpdatedAt: string;
  summary: SupplyTerminalSummary;
}

export type SupplyTerminalSummaryUpdateResult = 'updated' | 'missing' | 'superseded';

export interface SupplyStateStore {
  readonly runtimeDomainId: string;
  read(): Promise<SupplyStateSnapshot>;
  commit(change: DesiredStateCommit): Promise<DesiredStateCommitResult>;
  updateTerminalSummary(update: SupplyTerminalSummaryUpdate): Promise<SupplyTerminalSummaryUpdateResult>;
}

export function createDesiredPluginState(input: {
  packageName: string;
  manifest: PluginManifest;
  source?: PluginSourceDescriptor;
  sourceLabel?: string;
  integrity?: string | Record<string, unknown>;
  artifactKey?: string;
  artifactIdentity?: string;
  restoreLocator?: ImmutableArtifactLocator;
  enabled?: boolean;
  configuration?: JsonObject;
  retryNonce?: number;
  installedAt?: string;
  updatedAt?: string;
  lastTerminalSummary?: SupplyTerminalSummary;
  previous?: DesiredPluginState;
}): DesiredPluginState {
  const manifest = normalizeManifestOrThrow(input.manifest);
  const now = new Date().toISOString();
  const configuration = sanitizeConfiguration(manifest, input.configuration ?? input.previous?.configuration);
  const artifactKey = sanitizeArtifactKey(input.artifactKey ?? input.previous?.artifactKey);
  const artifactIdentity =
    input.artifactIdentity ??
    input.previous?.artifactIdentity ??
    artifactKey ??
    `declarative:${manifest.id}:${manifest.version}`;
  const restoreLocator = input.restoreLocator
    ? normalizeImmutableArtifactLocator(input.restoreLocator)
    : input.previous?.restoreLocator;
  const source = sanitizeSource(input.source ?? input.previous?.source);
  const integrity = cloneIntegrity(input.integrity ?? manifest.integrity ?? input.previous?.integrity);
  return {
    id: manifest.id,
    packageName: input.packageName,
    version: manifest.version,
    manifest: clone(manifest),
    source,
    sourceLabel: sanitizeLabel(input.sourceLabel ?? input.previous?.sourceLabel),
    integrity,
    artifactKey,
    artifactIdentity,
    restoreLocator,
    candidateFingerprint: normalizedCandidateFingerprint({
      manifest,
      source,
      integrity,
      artifactIdentity,
      restoreLocator,
    }),
    enabled: input.enabled ?? input.previous?.enabled ?? false,
    configuration,
    retryNonce: input.retryNonce ?? input.previous?.retryNonce ?? 0,
    installedAt: input.installedAt ?? input.previous?.installedAt ?? now,
    updatedAt: input.updatedAt ?? now,
    lastTerminalSummary: sanitizeTerminalSummary(input.lastTerminalSummary ?? input.previous?.lastTerminalSummary),
  };
}

export function sanitizeConfiguration(
  manifest: PluginManifest,
  configuration: JsonObject | undefined,
): JsonObject | undefined {
  if (configuration === undefined) return undefined;
  return validateDurablePluginConfiguration(manifest.config, configuration);
}

export function sanitizeTerminalSummary(summary: SupplyTerminalSummary | undefined): SupplyTerminalSummary | undefined {
  if (!summary) return undefined;
  return {
    status: summary.status,
    code: summary.code ? scrubSensitiveText(summary.code) : undefined,
    message: summary.message ? scrubSensitiveText(summary.message) : undefined,
    retryable: summary.retryable,
    at: summary.at,
  };
}

export class MemorySupplyStateStore implements SupplyStateStore {
  private snapshot: SupplyStateSnapshot;

  constructor(
    readonly runtimeDomainId: string,
    initial?: unknown,
  ) {
    this.snapshot = normalizeSupplyState(initial, runtimeDomainId);
  }

  async read(): Promise<SupplyStateSnapshot> {
    return clone(this.snapshot);
  }

  async commit(change: DesiredStateCommit): Promise<DesiredStateCommitResult> {
    const result = applyDesiredStateCommit(this.snapshot, change);
    if (result.accepted) this.snapshot = result.snapshot;
    return clone(result);
  }

  async updateTerminalSummary(update: SupplyTerminalSummaryUpdate): Promise<SupplyTerminalSummaryUpdateResult> {
    const { snapshot, result } = applyTerminalSummaryUpdate(this.snapshot, update);
    this.snapshot = snapshot;
    return result;
  }
}

export class FileSupplyStateStore implements SupplyStateStore {
  private readonly file: string;
  private readonly initialize: () => Promise<void>;

  constructor(
    readonly runtimeDomainId: string,
    private readonly dir: StorageDir,
    options: PersistentSupplyStateStoreOptions = {},
  ) {
    this.file = options.file ?? 'installed.json';
    this.lockOptions = options.lock ?? { timeoutMs: 300_000, staleMs: 600_000 };
    this.initialize = createPersistentSupplyStateStoreInitializer({
      runtimeDomainId,
      dir,
      file: this.file,
      lock: this.lockOptions,
      secretsBackend: options.secretsBackend,
      legacy: options.legacy,
      normalize: normalizeSupplyState,
      empty: () => emptySupplyState(runtimeDomainId),
    });
  }

  private readonly lockOptions: LockOptions;

  async read(): Promise<SupplyStateSnapshot> {
    await this.initialize();
    return clone(normalizeSupplyState(await this.dir.readJSON<unknown>(this.file), this.runtimeDomainId));
  }

  async commit(change: DesiredStateCommit): Promise<DesiredStateCommitResult> {
    await this.initialize();
    let result!: DesiredStateCommitResult;
    await this.dir.updateJSON<unknown>(
      this.file,
      () => emptySupplyState(this.runtimeDomainId),
      (raw) => {
        const current = normalizeSupplyState(raw, this.runtimeDomainId);
        result = applyDesiredStateCommit(current, change);
        return result.accepted ? result.snapshot : current;
      },
      this.lockOptions,
    );
    return clone(result);
  }

  async updateTerminalSummary(update: SupplyTerminalSummaryUpdate): Promise<SupplyTerminalSummaryUpdateResult> {
    await this.initialize();
    let result!: SupplyTerminalSummaryUpdateResult;
    await this.dir.updateJSON<unknown>(
      this.file,
      () => emptySupplyState(this.runtimeDomainId),
      (raw) => {
        const next = applyTerminalSummaryUpdate(normalizeSupplyState(raw, this.runtimeDomainId), update);
        result = next.result;
        return next.snapshot;
      },
      this.lockOptions,
    );
    return result;
  }
}

// Compare against the affected plugin, not the global revision: other plugins may have changed.
function applyTerminalSummaryUpdate(
  snapshot: SupplyStateSnapshot,
  { pluginId, expectedUpdatedAt, summary }: SupplyTerminalSummaryUpdate,
): { snapshot: SupplyStateSnapshot; result: SupplyTerminalSummaryUpdateResult } {
  if (!Object.hasOwn(snapshot.plugins, pluginId)) return { snapshot, result: 'missing' };
  const plugin = snapshot.plugins[pluginId]!;
  if (plugin.updatedAt !== expectedUpdatedAt) return { snapshot, result: 'superseded' };
  if (!isTerminalSummary(summary)) throw new Error('Invalid terminal summary');
  return {
    result: 'updated',
    snapshot: {
      ...snapshot,
      plugins: {
        ...snapshot.plugins,
        [pluginId]: { ...plugin, lastTerminalSummary: sanitizeTerminalSummary(summary) },
      },
    },
  };
}

export function applyDesiredStateCommit(
  current: SupplyStateSnapshot,
  change: DesiredStateCommit,
): DesiredStateCommitResult {
  if (change.expectedRevision !== undefined && change.expectedRevision !== current.revision) {
    return {
      accepted: false,
      reason: 'revision_conflict',
      expectedRevision: change.expectedRevision,
      currentRevision: current.revision,
      snapshot: clone(current),
    };
  }

  const updatedAt = nextDesiredTimestamp(current);
  const plugins = { ...current.plugins };
  const upsertIds = new Set<string>();
  for (const raw of change.upsert ?? []) {
    const state = normalizeDesiredPluginState(raw);
    if (upsertIds.has(state.id)) throw new Error(`Duplicate plugin Manifest id in desired mutation: ${state.id}`);
    upsertIds.add(state.id);
    plugins[state.id] = { ...state, updatedAt };
  }
  for (const id of change.remove ?? []) delete plugins[id];
  const revision = current.revision + 1;
  const snapshot = normalizeSupplyState({
    schemaVersion: SUPPLY_STATE_SCHEMA_VERSION,
    runtimeDomainId: current.runtimeDomainId,
    revision,
    updatedAt,
    plugins,
  }, current.runtimeDomainId);
  return { accepted: true, previousRevision: current.revision, revision, snapshot };
}

export function normalizeSupplyState(raw: unknown, runtimeDomainId: string): SupplyStateSnapshot {
  assertRuntimeDomainId(runtimeDomainId);
  if (raw === undefined || raw === null) return emptySupplyState(runtimeDomainId);
  if (!isRecord(raw)) throw new Error('Plugin supply state must be an object');
  if ('schemaVersion' in raw) return normalizeVersionedState(raw, runtimeDomainId);
  return migrateLegacyState(raw, runtimeDomainId);
}

export function migrateLegacyState(raw: Record<string, unknown>, runtimeDomainId: string): SupplyStateSnapshot {
  const plugins: Record<string, DesiredPluginState> = {};
  let updatedAt = new Date().toISOString();
  for (const [packageName, value] of Object.entries(raw)) {
    if (!isRecord(value)) throw new Error(`Invalid legacy plugin state: ${packageName}`);
    const manifest = normalizeManifestOrThrow(value.manifest);
    if (plugins[manifest.id]) throw new Error(`Duplicate plugin Manifest id: ${manifest.id}`);
    const installedAt = stringValue(value.installedAt) ?? updatedAt;
    const recordUpdatedAt = stringValue(value.updatedAt) ?? installedAt;
    updatedAt = recordUpdatedAt > updatedAt ? recordUpdatedAt : updatedAt;
    plugins[manifest.id] = createDesiredPluginState({
      packageName: stringValue(value.packageName) ?? packageName,
      manifest,
      source: isPluginSource(value.source) ? value.source : undefined,
      sourceLabel: stringValue(value.sourceLabel),
      integrity: isIntegrity(value.integrity) ? value.integrity : undefined,
      enabled: value.enabled === true,
      configuration: jsonObjectValue(value.configuration ?? value.config),
      retryNonce: nonNegativeInteger(value.retryNonce) ?? 0,
      installedAt,
      updatedAt: recordUpdatedAt,
    });
  }
  return {
    schemaVersion: SUPPLY_STATE_SCHEMA_VERSION,
    runtimeDomainId,
    revision: 0,
    updatedAt,
    plugins: sortPlugins(plugins),
  };
}

function normalizeVersionedState(raw: Record<string, unknown>, runtimeDomainId: string): SupplyStateSnapshot {
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== SUPPLY_STATE_SCHEMA_VERSION) {
    throw new Error(`Unsupported plugin supply state schema: ${String(raw.schemaVersion)}`);
  }
  if (raw.runtimeDomainId !== undefined && raw.runtimeDomainId !== runtimeDomainId) {
    throw new Error(`Plugin supply state runtimeDomainId collision: ${String(raw.runtimeDomainId)}`);
  }
  if (!isRecord(raw.plugins)) throw new Error('Plugin supply state plugins must be an object');
  const plugins: Record<string, DesiredPluginState> = {};
  for (const [id, value] of Object.entries(raw.plugins)) {
    const state = normalizeDesiredPluginState(value);
    if (id !== state.id) throw new Error(`Plugin supply state key does not match Manifest id: ${id}`);
    if (plugins[id]) throw new Error(`Duplicate plugin Manifest id: ${id}`);
    plugins[id] = state;
  }
  return {
    schemaVersion: SUPPLY_STATE_SCHEMA_VERSION,
    runtimeDomainId,
    revision: nonNegativeInteger(raw.revision) ?? 0,
    updatedAt: stringValue(raw.updatedAt) ?? new Date().toISOString(),
    plugins: sortPlugins(plugins),
  };
}

function normalizeDesiredPluginState(raw: unknown): DesiredPluginState {
  if (!isRecord(raw)) throw new Error('Desired plugin state must be an object');
  const manifest = normalizeManifestOrThrow(raw.manifest);
  const packageName = stringValue(raw.packageName);
  if (!packageName) throw new Error(`Desired plugin packageName is required: ${manifest.id}`);
  return createDesiredPluginState({
    packageName,
    manifest,
    source: isPluginSource(raw.source) ? raw.source : undefined,
    sourceLabel: stringValue(raw.sourceLabel),
    integrity: isIntegrity(raw.integrity) ? raw.integrity : undefined,
    artifactKey: stringValue(raw.artifactKey),
    artifactIdentity: stringValue(raw.artifactIdentity),
    restoreLocator: isImmutableArtifactLocator(raw.restoreLocator) ? raw.restoreLocator : undefined,
    enabled: raw.enabled === true,
    configuration: jsonObjectValue(raw.configuration),
    retryNonce: nonNegativeInteger(raw.retryNonce) ?? 0,
    installedAt: stringValue(raw.installedAt),
    updatedAt: stringValue(raw.updatedAt),
    lastTerminalSummary: isTerminalSummary(raw.lastTerminalSummary) ? raw.lastTerminalSummary : undefined,
  });
}

function emptySupplyState(runtimeDomainId: string): SupplyStateSnapshot {
  return {
    schemaVersion: SUPPLY_STATE_SCHEMA_VERSION,
    runtimeDomainId,
    revision: 0,
    updatedAt: new Date().toISOString(),
    plugins: {},
  };
}

function assertRuntimeDomainId(value: string): void {
  if (!value.trim() || value !== value.trim()) throw new Error('runtimeDomainId is required');
}

function isImmutableArtifactLocator(value: unknown): value is ImmutableArtifactLocator {
  if (!isRecord(value) || typeof value.kind !== 'string') return false;
  try {
    normalizeImmutableArtifactLocator(value as unknown as ImmutableArtifactLocator);
    return true;
  } catch {
    return false;
  }
}

function sanitizeSource(source: PluginSourceDescriptor | undefined): PluginSourceDescriptor | undefined {
  return source ? sanitizePluginSourceDescriptor(source) : undefined;
}

function sanitizeLabel(value: string | undefined): string | undefined {
  return value ? scrubSourceForLog(value).slice(0, 1_000) : undefined;
}

function sanitizeArtifactKey(value: string | undefined): string | undefined {
  return value ? scrubSensitiveText(value).slice(0, 1_000) : undefined;
}

function scrubSensitiveText(value: string): string {
  return scrubSourceForLog(value)
    .replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
    .slice(0, 2_000);
}

function cloneIntegrity(value: string | Record<string, unknown> | undefined) {
  return value === undefined ? undefined : clone(value);
}

function sortPlugins(plugins: Record<string, DesiredPluginState>): Record<string, DesiredPluginState> {
  return Object.fromEntries(Object.entries(plugins).sort(([left], [right]) => left.localeCompare(right)));
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function isPluginSource(value: unknown): value is PluginSourceDescriptor {
  return (
    isRecord(value) &&
    (value.type === 'file' || value.type === 'npm' || value.type === 'github') &&
    typeof value.ref === 'string' &&
    typeof value.installArg === 'string'
  );
}

function isIntegrity(value: unknown): value is string | Record<string, unknown> {
  return typeof value === 'string' || isRecord(value);
}

function isTerminalSummary(value: unknown): value is SupplyTerminalSummary {
  return (
    isRecord(value) &&
    (value.status === 'succeeded' || value.status === 'failed' || value.status === 'pending') &&
    typeof value.at === 'string' &&
    (value.code === undefined || typeof value.code === 'string') &&
    (value.message === undefined || typeof value.message === 'string') &&
    (value.retryable === undefined || typeof value.retryable === 'boolean')
  );
}

function jsonObjectValue(value: unknown): JsonObject | undefined {
  return isRecord(value) && isJsonValue(value) ? (value as JsonObject) : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}
