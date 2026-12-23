import { randomUUID } from 'crypto';
import type { ManagerDiagnostic } from './diagnostic';
import { projectManagerOperation, type ManagerActualState, type ObservationProjection } from './snapshot';

export type ManagerOperationStatus = 'running' | 'succeeded' | 'pending' | 'failed' | 'stuck' | 'cancelled';

export interface ManagerOperationResult {
  id: string;
  managerEpoch: string;
  affectedPluginIds: string[];
  status: ManagerOperationStatus;
  desiredRevision: number;
  targetGenerations: Record<string, number>;
  diagnostic?: ManagerDiagnostic;
}

export interface ManagerOperationHandle {
  readonly id: string;
  readonly managerEpoch: string;
  readonly affectedPluginIds: readonly string[];
  readonly acceptedDesiredRevision: number;
  readonly targetGenerations: Record<string, number>;
  query(context?: unknown): Promise<ManagerOperationResult>;
  wait(context?: unknown): Promise<ManagerOperationResult>;
  cancel(context?: unknown): Promise<boolean>;
}

export interface ManagerOperationTarget {
  pluginId: string;
  expectation: 'active' | 'installed' | 'absent';
  generation: number;
  desiredFingerprint?: string;
}

export interface ManagerOperationTargetObservation {
  state?: ManagerActualState;
  generation?: number;
  desiredFingerprint?: string;
  diagnostic?: ManagerDiagnostic;
}

export interface ManagerOperationEvaluation {
  status: Exclude<ManagerOperationStatus, 'running' | 'cancelled'> | 'running';
  diagnostic?: ManagerDiagnostic;
}

interface OperationRecord {
  result: ManagerOperationResult;
  targets: ManagerOperationTarget[];
  promise: Promise<ManagerOperationResult>;
  resolve(value: ManagerOperationResult): void;
  controller: AbortController;
}

export interface ManagerOperationStoreOptions {
  managerEpoch: string;
  capacity?: number;
  authorizeObservation(
    action: 'query' | 'wait',
    operationId: string,
    affectedPluginIds: readonly string[],
    context: unknown,
  ): Promise<ObservationProjection>;
  authorizeCancel(operationId: string, affectedPluginIds: readonly string[], context: unknown): Promise<void>;
  observe(pluginId: string): ManagerOperationTargetObservation | undefined;
  onStart?(result: ManagerOperationResult): void;
  onFinish(result: ManagerOperationResult): void;
}

export class ManagerOperationStore {
  readonly #options: ManagerOperationStoreOptions;
  readonly #records = new Map<string, OperationRecord>();

  constructor(options: ManagerOperationStoreOptions) {
    this.#options = options;
  }

  listIds(): string[] {
    return [...this.#records.keys()].sort();
  }

  snapshotResults(): Record<string, ManagerOperationResult> {
    return Object.fromEntries(
      [...this.#records]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([id, record]) => [id, structuredClone(record.result)]),
    );
  }

  assertCanCreate(): void {
    this.#prune();
    if (this.#records.size >= (this.#options.capacity ?? 128)) {
      throw new Error('Manager operation capacity is exhausted');
    }
  }

  create(revision: number, targets: ManagerOperationTarget[]): ManagerOperationHandle {
    this.assertCanCreate();
    const id = `${this.#options.managerEpoch}:${randomUUID()}`;
    const targetGenerations = Object.fromEntries(targets.map((target) => [target.pluginId, target.generation]));
    const affectedPluginIds = [...new Set(targets.map((target) => target.pluginId))].sort();
    let resolve!: (value: ManagerOperationResult) => void;
    const promise = new Promise<ManagerOperationResult>((done) => {
      resolve = done;
    });
    const record: OperationRecord = {
      result: {
        id,
        managerEpoch: this.#options.managerEpoch,
        affectedPluginIds,
        status: 'running',
        desiredRevision: revision,
        targetGenerations,
      },
      targets,
      promise,
      resolve,
      controller: new AbortController(),
    };
    this.#records.set(id, record);
    this.#options.onStart?.(structuredClone(record.result));
    return {
      id,
      managerEpoch: this.#options.managerEpoch,
      affectedPluginIds,
      acceptedDesiredRevision: revision,
      targetGenerations: { ...targetGenerations },
      query: (context) => this.query(id, context),
      wait: (context) => this.wait(id, context),
      cancel: (context) => this.cancel(id, context),
    };
  }

  async query(id: string, context?: unknown): Promise<ManagerOperationResult> {
    await this.#options.authorizeObservation('query', id, [], context);
    const record = this.#requireEpoch(id);
    const projection = await this.#options.authorizeObservation('query', id, record.result.affectedPluginIds, context);
    return projectManagerOperation(record.result, projection);
  }

  async wait(id: string, context?: unknown): Promise<ManagerOperationResult> {
    await this.#options.authorizeObservation('wait', id, [], context);
    const record = this.#requireEpoch(id);
    await this.#options.authorizeObservation('wait', id, record.result.affectedPluginIds, context);
    const settled = await record.promise;
    const projection = await this.#options.authorizeObservation('wait', id, settled.affectedPluginIds, context);
    return projectManagerOperation(settled, projection);
  }

  async cancel(id: string, context?: unknown): Promise<boolean> {
    await this.#options.authorizeCancel(id, [], context);
    const record = this.#requireEpoch(id);
    await this.#options.authorizeCancel(id, record.result.affectedPluginIds, context);
    if (record.result.status !== 'running') return false;
    record.controller.abort(new Error('Operation cancelled'));
    this.finish(record, 'cancelled', {
      code: 'cancelled',
      message: 'Operation cancelled',
      retryable: true,
    });
    return true;
  }

  isRunning(id: string): boolean {
    return this.#records.get(id)?.result.status === 'running';
  }

  signal(id: string): AbortSignal | undefined {
    return this.#records.get(id)?.controller.signal;
  }

  settle(id: string): void {
    const record = this.#records.get(id);
    if (!record || record.result.status !== 'running') return;
    const evaluation = evaluateManagerOperation(record.targets, this.#options.observe);
    if (evaluation.status !== 'running') this.finish(record, evaluation.status, evaluation.diagnostic);
  }

  settleAll(): void {
    for (const id of this.#records.keys()) this.settle(id);
  }

  finishById(id: string, status: ManagerOperationStatus, diagnostic?: ManagerDiagnostic): void {
    const record = this.#records.get(id);
    if (record?.result.status === 'running') this.finish(record, status, diagnostic);
  }

  cancelAll(message: string): void {
    for (const record of this.#records.values()) {
      if (record.result.status !== 'running') continue;
      record.controller.abort(new Error(message));
      this.finish(record, 'cancelled', {
        code: 'cancelled',
        message,
        retryable: true,
      });
    }
  }

  private finish(record: OperationRecord, status: ManagerOperationStatus, diagnostic?: ManagerDiagnostic): void {
    record.result = { ...record.result, status, ...(diagnostic ? { diagnostic } : {}) };
    record.resolve(record.result);
    this.#options.onFinish(record.result);
  }

  #prune(): void {
    const capacity = this.#options.capacity ?? 128;
    for (const [id, record] of this.#records) {
      if (this.#records.size < capacity) break;
      if (record.result.status !== 'running') this.#records.delete(id);
    }
  }

  #require(id: string): OperationRecord {
    const record = this.#records.get(id);
    if (!record) throw new Error(`Unknown manager operation: ${id}`);
    return record;
  }

  #requireEpoch(id: string): OperationRecord {
    if (!id.startsWith(`${this.#options.managerEpoch}:`)) throw new Error(`Unknown manager operation epoch: ${id}`);
    return this.#require(id);
  }
}

export function evaluateManagerOperation(
  targets: readonly ManagerOperationTarget[],
  observe: (pluginId: string) => ManagerOperationTargetObservation | undefined,
): ManagerOperationEvaluation {
  let pending: ManagerDiagnostic | undefined;
  let running = false;
  for (const target of targets) {
    const observation = observe(target.pluginId);
    if (satisfied(target, observation)) continue;
    if (observation?.state === 'stuck') {
      return {
        status: 'stuck',
        diagnostic:
          observation.diagnostic ??
          outcomeDiagnostic('operation_stuck', `Target runtime is stuck: ${target.pluginId}`, false),
      };
    }
    if (observation?.state === 'failed' || (observation?.state === 'active' && observation.diagnostic)) {
      return {
        status: 'failed',
        diagnostic:
          observation.diagnostic ??
          outcomeDiagnostic('setup_failed', `Target generation did not converge: ${target.pluginId}`, false),
      };
    }
    if (
      !observation ||
      observation.state === 'absent' ||
      observation.state === 'installed' ||
      observation.state === 'pending' ||
      observation.state === 'active'
    ) {
      pending ??=
        observation?.diagnostic ??
        outcomeDiagnostic('dependency_missing', `Target runtime is pending: ${target.pluginId}`, true);
    } else running = true;
  }
  if (running) return { status: 'running' };
  if (pending) return { status: 'pending', diagnostic: pending };
  return { status: 'succeeded' };
}

function satisfied(
  target: ManagerOperationTarget,
  observation: ManagerOperationTargetObservation | undefined,
): boolean {
  if (target.expectation === 'absent') return !observation || observation.state === 'absent';
  if (target.expectation === 'installed') return observation?.state === 'installed';
  return (
    observation?.state === 'active' &&
    observation.generation !== undefined &&
    observation.generation >= target.generation &&
    observation.desiredFingerprint === target.desiredFingerprint
  );
}

function outcomeDiagnostic(code: ManagerDiagnostic['code'], message: string, retryable: boolean): ManagerDiagnostic {
  return { code, message, retryable };
}
