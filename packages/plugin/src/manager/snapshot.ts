import type { ManagerDiagnostic } from './diagnostic';
import type { ManagerOperationResult } from './operation';
import type { EventDelivery, EventSubscription } from './events';
import type { RuntimeRecord } from './runtime-record';

export function runtimeSnapshot(runtime: RuntimeRecord, desiredRevision: number): ManagerPluginSnapshot {
  const { state, diagnostic, bindings } = runtime;
  return {
    id: runtime.desired.id,
    state,
    version: runtime.desired.version,
    desiredRevision,
    ...(runtime.generation ? { generation: runtime.generation } : {}),
    ...(diagnostic ? { diagnostic } : {}),
    ...(runtime.degraded || runtime.cleanupBlocked ? { degraded: true } : {}),
    ...(runtime.pinnedArtifacts.size ? { pinnedArtifacts: [...runtime.pinnedArtifacts].sort() } : {}),
    ...(bindings.length ? { contributions: bindings.map(({ type, id }) => ({ type, id })) } : {}),
  };
}

export function projectSubscription<T>(
  source: EventSubscription<T>,
  project: (delivery: EventDelivery<T>) => EventDelivery<T> | undefined | Promise<EventDelivery<T> | undefined>,
): EventSubscription<T> {
  return {
    async next() {
      while (true) {
        const result = await source.next();
        if (result.done) return result;
        const value = await project(result.value);
        if (value) return { done: false, value };
      }
    },
    return: () => source.return(),
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

export type ManagerActualState =
  | 'absent'
  | 'installed'
  | 'pending'
  | 'activating'
  | 'active'
  | 'replacing'
  | 'stopping'
  | 'failed'
  | 'stuck';

export interface ManagerPluginSnapshot {
  id: string;
  state: ManagerActualState;
  version?: string;
  desiredRevision?: number;
  generation?: number;
  diagnostic?: ManagerDiagnostic;
  degraded?: boolean;
  pinnedArtifacts?: string[];
  contributions?: Array<{ type: string; id: string }>;
}

export interface ManagerSnapshot {
  managerEpoch: string;
  desiredRevision: number;
  watermark: number;
  plugins: Record<string, ManagerPluginSnapshot>;
  operations?: Record<string, ManagerOperationResult>;
}

export type ManagerPluginField = keyof ManagerPluginSnapshot;

export interface ObservationProjection {
  pluginIds?: readonly string[];
  fields?: readonly ManagerPluginField[];
  project?(value: unknown): unknown;
}

export function projectManagerSnapshot(snapshot: ManagerSnapshot, projection: ObservationProjection): ManagerSnapshot {
  const allowedPlugins = projection.pluginIds ? new Set(projection.pluginIds) : undefined;
  const fields = projection.fields ? new Set<ManagerPluginField>(projection.fields) : undefined;
  const plugins: Record<string, ManagerPluginSnapshot> = {};
  for (const [id, plugin] of Object.entries(snapshot.plugins)) {
    if (allowedPlugins && !allowedPlugins.has(id)) continue;
    if (!fields) {
      plugins[id] = structuredClone(plugin);
      continue;
    }
    const projected: Partial<ManagerPluginSnapshot> = {};
    for (const field of fields)
      if (field in plugin) (projected as Record<string, unknown>)[field] = structuredClone(plugin[field]);
    plugins[id] = projected as ManagerPluginSnapshot;
  }
  const operations = projectOperations(snapshot.operations, allowedPlugins, fields);
  return {
    managerEpoch: snapshot.managerEpoch,
    desiredRevision: snapshot.desiredRevision,
    watermark: snapshot.watermark,
    plugins,
    ...(operations && Object.keys(operations).length > 0 ? { operations } : {}),
  };
}

function projectOperations(
  source: ManagerSnapshot['operations'],
  allowedPlugins: Set<string> | undefined,
  fields: Set<ManagerPluginField> | undefined,
): Record<string, ManagerOperationResult> | undefined {
  if (!source) return undefined;
  const operations: Record<string, ManagerOperationResult> = {};
  for (const [id, operation] of Object.entries(source)) {
    const targets = Object.fromEntries(
      Object.entries(operation.targetGenerations).filter(
        ([pluginId]) => !allowedPlugins || allowedPlugins.has(pluginId),
      ),
    );
    if (allowedPlugins && Object.keys(operation.targetGenerations).length > 0 && Object.keys(targets).length === 0)
      continue;
    const projected = structuredClone(operation);
    projected.targetGenerations = targets;
    projected.affectedPluginIds = operation.affectedPluginIds.filter(
      (pluginId) => !allowedPlugins || allowedPlugins.has(pluginId),
    );
    if (fields && !fields.has('diagnostic')) delete projected.diagnostic;
    operations[id] = projected;
  }
  return operations;
}

export function projectManagerOperation(
  operation: ManagerOperationResult,
  projection: ObservationProjection,
): ManagerOperationResult {
  const allowed = projection.pluginIds ? new Set(projection.pluginIds) : undefined;
  const projected = structuredClone(operation);
  projected.affectedPluginIds = projected.affectedPluginIds.filter((pluginId) => !allowed || allowed.has(pluginId));
  projected.targetGenerations = Object.fromEntries(
    Object.entries(projected.targetGenerations).filter(([pluginId]) => !allowed || allowed.has(pluginId)),
  );
  if (projection.fields && !projection.fields.includes('diagnostic')) delete projected.diagnostic;
  return applyCustomProjection(projected, projection);
}

export function applyCustomProjection<T>(value: T, projection: ObservationProjection): T {
  return (projection.project ? projection.project(structuredClone(value)) : value) as T;
}
