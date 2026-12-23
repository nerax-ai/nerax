import { randomUUID } from 'crypto';

export type RuntimeOperationStatus = 'succeeded' | 'failed' | 'cancelled' | 'stuck';
export type RuntimeOperationAbortKind = 'cancelled' | 'timeout' | 'superseded' | 'shutdown' | 'provider-loss';

export class RuntimeOperationAbortError extends Error {
  constructor(
    readonly kind: RuntimeOperationAbortKind,
    readonly operationLabel: string,
    message = `${operationLabel} aborted: ${kind}`,
  ) {
    super(message);
    this.name = 'RuntimeOperationAbortError';
  }
}

export interface RuntimeOperationResult<T> {
  id: string;
  label: string;
  status: RuntimeOperationStatus;
  timedOut: boolean;
  value?: T;
  cause?: unknown;
  cleanupFailure?: unknown;
  abortReason?: unknown;
}

export interface RuntimeOperationLateSettlement {
  execution: SettledOutcome<unknown>;
  cleanup?: SettledOutcome<void>;
}

export interface StartRuntimeOperationOptions<T> {
  label: string;
  execute(signal: AbortSignal): T | Promise<T>;
  cleanup(reason: unknown): void | Promise<void>;
  timeoutMs: number;
  cleanupGraceMs: number;
  controller?: AbortController;
  signal?: AbortSignal;
}

export interface RuntimeOperationHandle<T> {
  readonly id: string;
  readonly label: string;
  readonly signal: AbortSignal;
  readonly result: Promise<RuntimeOperationResult<T>>;
  readonly lateSettlement: Promise<RuntimeOperationLateSettlement>;
  cancel(kind?: RuntimeOperationAbortKind, message?: string): boolean;
}

interface SettledOutcome<T> {
  ok: boolean;
  value?: T;
  error?: unknown;
}

/** Runs one cooperatively-cancelled operation without serializing unrelated work. */
export function startRuntimeOperation<T>(options: StartRuntimeOperationOptions<T>): RuntimeOperationHandle<T> {
  assertBudget('timeoutMs', options.timeoutMs);
  assertBudget('cleanupGraceMs', options.cleanupGraceMs);
  const id = randomUUID();
  const controller = options.controller ?? new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let cleanupPromise: Promise<SettledOutcome<void>> | undefined;
  let cleanupStarted = false;

  const startCleanup = (): Promise<SettledOutcome<void>> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupStarted = true;
    cleanupPromise = settlePromise(Promise.resolve().then(() => options.cleanup(controller.signal.reason)));
    return cleanupPromise;
  };

  if (options.signal?.aborted) controller.abort(options.signal.reason);
  else {
    options.signal?.addEventListener('abort', () => controller.abort(options.signal?.reason), { once: true });
  }

  const execution = settlePromise(Promise.resolve().then(() => options.execute(controller.signal)));
  const aborted = waitForAbort(controller.signal);
  if (!controller.signal.aborted) {
    timeout = setTimeout(() => {
      controller.abort(new RuntimeOperationAbortError('timeout', options.label));
    }, options.timeoutMs);
  }

  const result = runOperationResult({
    id,
    label: options.label,
    signal: controller.signal,
    execution,
    aborted,
    cleanupGraceMs: options.cleanupGraceMs,
    startCleanup,
    clearTimeout: () => {
      if (timeout !== undefined) clearTimeout(timeout);
      timeout = undefined;
    },
  });

  const lateSettlement = result.then(async () => ({
    execution: (await execution) as SettledOutcome<unknown>,
    ...(cleanupStarted ? { cleanup: await startCleanup() } : {}),
  }));

  return {
    id,
    label: options.label,
    signal: controller.signal,
    result,
    lateSettlement,
    cancel(kind = 'cancelled', message) {
      if (controller.signal.aborted) return false;
      controller.abort(new RuntimeOperationAbortError(kind, options.label, message));
      return true;
    },
  };
}

interface RunResultOptions<T> {
  id: string;
  label: string;
  signal: AbortSignal;
  execution: Promise<SettledOutcome<T>>;
  aborted: Promise<unknown>;
  cleanupGraceMs: number;
  startCleanup(): Promise<SettledOutcome<void>>;
  clearTimeout(): void;
}

async function runOperationResult<T>(options: RunResultOptions<T>): Promise<RuntimeOperationResult<T>> {
  const first = await Promise.race([
    options.execution.then((outcome) => ({ kind: 'execution' as const, outcome })),
    options.aborted.then((reason) => ({ kind: 'abort' as const, reason })),
  ]);
  options.clearTimeout();

  if (first.kind === 'execution' && !options.signal.aborted) {
    if (first.outcome.ok) {
      return baseResult(options, 'succeeded', { value: first.outcome.value as T });
    }
    const cleanup = options.startCleanup();
    const cleanupWithinGrace = await withinGrace(cleanup, options.cleanupGraceMs);
    if (!cleanupWithinGrace.settled) {
      return baseResult(options, 'stuck', { cause: first.outcome.error });
    }
    return baseResult(options, 'failed', {
      cause: first.outcome.error,
      ...(cleanupWithinGrace.value?.ok === false ? { cleanupFailure: cleanupWithinGrace.value.error } : {}),
    });
  }

  const abortReason = options.signal.reason ?? (first.kind === 'abort' ? first.reason : undefined);
  const cleanup = options.startCleanup();
  const allSettled = Promise.all([options.execution, cleanup]);
  const settledWithinGrace = await withinGrace(allSettled, options.cleanupGraceMs);
  const timedOut = abortReason instanceof RuntimeOperationAbortError && abortReason.kind === 'timeout';
  if (!settledWithinGrace.settled) {
    return baseResult(options, 'stuck', { abortReason, timedOut });
  }
  const [executionOutcome, cleanupOutcome] = settledWithinGrace.value!;
  return baseResult(options, 'cancelled', {
    abortReason,
    timedOut,
    ...(executionOutcome.ok === false ? { cause: executionOutcome.error } : {}),
    ...(cleanupOutcome.ok === false ? { cleanupFailure: cleanupOutcome.error } : {}),
  });
}

function baseResult<T>(
  options: Pick<RunResultOptions<T>, 'id' | 'label'>,
  status: RuntimeOperationStatus,
  details: Partial<RuntimeOperationResult<T>> = {},
): RuntimeOperationResult<T> {
  return { id: options.id, label: options.label, status, timedOut: false, ...details };
}

async function settlePromise<T>(promise: Promise<T>): Promise<SettledOutcome<T>> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

function waitForAbort(signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) return Promise.resolve(signal.reason);
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(signal.reason), { once: true }));
}

async function withinGrace<T>(
  promise: Promise<T>,
  graceMs: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
  const graceElapsed = Symbol('grace-elapsed');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    promise,
    new Promise<typeof graceElapsed>((resolve) => {
      timer = setTimeout(() => resolve(graceElapsed), graceMs);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome === graceElapsed ? { settled: false } : { settled: true, value: outcome as T };
}

function assertBudget(label: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${label} must be a finite non-negative number`);
}
