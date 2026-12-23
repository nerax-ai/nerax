import { stableSerialize } from '../contract/candidate-fingerprint';
import { normalizeImmutableArtifactLocator, type ImmutableArtifactLocator } from '../contract/artifact-locator';
import { normalizeManifestOrThrow, type PluginManifest } from '../contract/manifest';
import { validateDurablePluginConfiguration } from '../contract/secret';
import { sanitizePluginSourceDescriptor } from '../source/identity';
import type { PluginSourceDescriptor } from '../source/types';
import {
  createDesiredPluginState,
  type DesiredPluginState,
  type DesiredStateCommitResult,
  type SupplyStateSnapshot,
  type SupplyStateStore,
} from './state-store';

export interface PluginLockEntry {
  id: string;
  packageName: string;
  version: string;
  manifest: PluginManifest;
  locator: ImmutableArtifactLocator;
  integrity?: string | Record<string, unknown>;
  candidateFingerprint: string;
  enabled: boolean;
  configuration?: DesiredPluginState['configuration'];
}

export interface PluginLockSnapshot {
  lockfileVersion: 1;
  revision: number;
  generatedAt: string;
  plugins: PluginLockEntry[];
}

export type LockReconcileAction = 'install' | 'update' | 'enable' | 'disable' | 'remove';

export interface LockReconcileIntent {
  pluginId: string;
  actions: LockReconcileAction[];
}

export type PluginLockApplyResult = DesiredStateCommitResult & { intents: LockReconcileIntent[] };

export interface PreparedLockArtifact {
  desired: DesiredPluginState;
  reclaim?(): void | Promise<void>;
}

export interface PluginLockApplyOptions {
  expectedRevision?: number;
  maxEntries?: number;
  maxBytes?: number;
  maxConcurrentPreparation?: number;
  signal?: AbortSignal;
  validateExisting?(
    desired: DesiredPluginState,
    entry: PluginLockEntry,
    signal: AbortSignal,
  ): boolean | Promise<boolean>;
  prepare?(entry: PluginLockEntry, signal: AbortSignal): PreparedLockArtifact | Promise<PreparedLockArtifact>;
}

export interface SupplyCatalogEntry {
  id: string;
  packageName?: string;
  version: string;
  manifest: PluginManifest;
  source?: PluginSourceDescriptor;
  integrity?: string | Record<string, unknown>;
  candidateFingerprint: string;
  portable: boolean;
  locator?: ImmutableArtifactLocator;
}

export class PluginLockLimitError extends Error {
  constructor(
    readonly limit: 'entries' | 'bytes' | 'concurrency',
    message: string,
  ) {
    super(message);
    this.name = 'PluginLockLimitError';
  }
}

export function createPluginLock(input: {
  revision: number;
  plugins: PluginLockEntry[];
  generatedAt?: string;
  maxEntries?: number;
  maxBytes?: number;
}): PluginLockSnapshot {
  const maxEntries = positiveInteger(input.maxEntries ?? 1_024, 'lock entries');
  if (input.plugins.length > maxEntries) {
    throw new PluginLockLimitError('entries', `Plugin lock exceeds entry limit: ${input.plugins.length}/${maxEntries}`);
  }
  const seen = new Set<string>();
  const plugins = input.plugins.map((entry) => normalizeLockEntry(entry, seen));
  const lock: PluginLockSnapshot = {
    lockfileVersion: 1,
    revision: input.revision,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    plugins: plugins.sort((left, right) => left.id.localeCompare(right.id)),
  };
  const maxBytes = positiveInteger(input.maxBytes ?? 4 * 1024 * 1024, 'lock bytes');
  const bytes = Buffer.byteLength(stableSerialize(lock));
  if (bytes > maxBytes) throw new PluginLockLimitError('bytes', `Plugin lock exceeds byte limit: ${bytes}/${maxBytes}`);
  return lock;
}

export function lockFromSupplyState(snapshot: SupplyStateSnapshot): PluginLockSnapshot {
  return createPluginLock({
    revision: snapshot.revision,
    plugins: Object.values(snapshot.plugins).map((state) => {
      if (!state.restoreLocator) throw new Error(`Plugin cannot be exported to a portable lock: ${state.id}`);
      return {
        id: state.id,
        packageName: state.packageName,
        version: state.version,
        manifest: state.manifest,
        locator: state.restoreLocator,
        integrity: state.integrity,
        candidateFingerprint: state.candidateFingerprint,
        enabled: state.enabled,
        configuration: state.configuration,
      };
    }),
  });
}

export async function applyPluginLock(
  store: SupplyStateStore,
  rawLock: PluginLockSnapshot,
  options: PluginLockApplyOptions = {},
): Promise<PluginLockApplyResult> {
  const lock = createPluginLock({
    ...rawLock,
    maxEntries: options.maxEntries,
    maxBytes: options.maxBytes,
  });
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const current = await store.read();
  const prepared: PreparedLockArtifact[] = [];
  try {
    const desired = await mapConcurrent(
      lock.plugins,
      positiveInteger(options.maxConcurrentPreparation ?? 4, 'lock preparation concurrency'),
      async (entry) => {
        try {
          signal.throwIfAborted();
          const existing = current.plugins[entry.id];
          if (
            existing?.candidateFingerprint === entry.candidateFingerprint &&
            existing.artifactKey &&
            (await options.validateExisting?.(existing, entry, signal)) === true
          ) {
            return createDesiredPluginState({
              ...existing,
              enabled: entry.enabled,
              configuration: entry.configuration,
              previous: existing,
            });
          }
          if (!options.prepare) throw new Error(`Fresh-root lock preparation is required: ${entry.id}`);
          const artifact = await options.prepare(entry, signal);
          prepared.push(artifact);
          assertPreparedEntry(entry, artifact.desired);
          return createDesiredPluginState({
            ...artifact.desired,
            enabled: entry.enabled,
            configuration: entry.configuration,
            restoreLocator: entry.locator,
            previous: existing,
          });
        } catch (error) {
          controller.abort(error);
          throw error;
        }
      },
    );
    signal.throwIfAborted();
    const intents = buildIntents(current, desired, new Set(lock.plugins.map((entry) => entry.id)));
    const result = await store.commit({
      expectedRevision: options.expectedRevision ?? current.revision,
      upsert: desired,
      remove: Object.keys(current.plugins).filter((id) => !lock.plugins.some((entry) => entry.id === id)),
    });
    if (!result.accepted) await reclaimPrepared(prepared);
    return { ...result, intents };
  } catch (error) {
    controller.abort(error);
    await reclaimPrepared(prepared);
    throw error;
  }
}

export type DependencySourceResolution =
  | {
      status: 'available';
      pluginId: string;
      source: PluginSourceDescriptor;
      integrity?: string | Record<string, unknown>;
    }
  | { status: 'pending'; pluginId: string; reason: 'explicit_source_required' }
  | { status: 'optional-missing'; pluginId: string };

export function resolveDependencySource(
  pluginId: string,
  options: { lock?: PluginLockSnapshot; catalog?: SupplyCatalogEntry[]; optional?: boolean; discover?: () => unknown },
): DependencySourceResolution {
  void options.discover;
  const lockEntry = options.lock?.plugins.find((entry) => entry.id === pluginId);
  const catalogEntry = options.catalog?.find((entry) => entry.id === pluginId);
  const source = catalogEntry?.source ?? (lockEntry ? sourceFromLocator(lockEntry.locator) : undefined);
  if (source) {
    return {
      status: 'available',
      pluginId,
      source: sanitizePluginSourceDescriptor(source),
      integrity: structuredClone(lockEntry?.integrity ?? catalogEntry?.integrity),
    };
  }
  return options.optional
    ? { status: 'optional-missing', pluginId }
    : { status: 'pending', pluginId, reason: 'explicit_source_required' };
}

function normalizeLockEntry(entry: PluginLockEntry, seen: Set<string>): PluginLockEntry {
  if (seen.has(entry.id)) throw new Error(`Duplicate plugin Manifest id in lock: ${entry.id}`);
  seen.add(entry.id);
  const manifest = normalizeManifestOrThrow(entry.manifest);
  if (manifest.id !== entry.id || manifest.version !== entry.version)
    throw new Error(`Lock Manifest identity mismatch: ${entry.id}`);
  if (!entry.candidateFingerprint.trim()) throw new Error(`Lock candidate fingerprint is required: ${entry.id}`);
  const configuration = validateDurablePluginConfiguration(manifest.config, entry.configuration);
  return {
    ...entry,
    manifest,
    locator: normalizeImmutableArtifactLocator(entry.locator),
    integrity: structuredClone(entry.integrity),
    configuration,
  };
}

function assertPreparedEntry(entry: PluginLockEntry, desired: DesiredPluginState): void {
  if (desired.id !== entry.id || desired.version !== entry.version)
    throw new Error(`Prepared lock identity mismatch: ${entry.id}`);
  if (!desired.artifactKey) throw new Error(`Prepared lock artifact is missing: ${entry.id}`);
  if (stableSerialize(desired.restoreLocator) !== stableSerialize(entry.locator)) {
    throw new Error(`Prepared lock locator mismatch: ${entry.id}`);
  }
  if (desired.candidateFingerprint !== entry.candidateFingerprint) {
    throw new Error(`Prepared lock candidate fingerprint mismatch: ${entry.id}`);
  }
}

function buildIntents(
  current: SupplyStateSnapshot,
  desired: DesiredPluginState[],
  lockedIds: Set<string>,
): LockReconcileIntent[] {
  const intents = desired.flatMap((state) => {
    const actions = reconcileActions(current.plugins[state.id], state);
    return actions.length > 0 ? [{ pluginId: state.id, actions }] : [];
  });
  for (const id of Object.keys(current.plugins).sort()) {
    if (!lockedIds.has(id)) intents.push({ pluginId: id, actions: ['remove'] });
  }
  return intents.sort((left, right) => left.pluginId.localeCompare(right.pluginId));
}

function reconcileActions(
  existing: DesiredPluginState | undefined,
  desired: DesiredPluginState,
): LockReconcileAction[] {
  if (!existing) return desired.enabled ? ['install', 'enable'] : ['install'];
  const actions: LockReconcileAction[] = [];
  if (existing.candidateFingerprint !== desired.candidateFingerprint) actions.push('update');
  if (!existing.enabled && desired.enabled) actions.push('enable');
  if (existing.enabled && !desired.enabled) actions.push('disable');
  return actions;
}

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  map: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, values.length)) }, async () => {
    while (cursor < values.length) {
      const index = cursor++;
      results[index] = await map(values[index]!);
    }
  });
  const settled = await Promise.allSettled(workers);
  const failed = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failed) throw failed.reason;
  return results;
}

async function reclaimPrepared(prepared: readonly PreparedLockArtifact[]): Promise<void> {
  await Promise.allSettled([...prepared].reverse().map((artifact) => artifact.reclaim?.()));
}

function sourceFromLocator(locator: ImmutableArtifactLocator): PluginSourceDescriptor | undefined {
  if (locator.kind === 'npm') {
    return {
      type: 'npm',
      ref: locator.package,
      version: locator.version,
      installArg: `${locator.package}@${locator.version}`,
      registry: locator.registry,
    };
  }
  return undefined;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new PluginLockLimitError('concurrency', `${label} must be positive`);
  return value;
}
