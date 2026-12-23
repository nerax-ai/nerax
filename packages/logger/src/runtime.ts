import { randomUUID } from 'crypto';
import { getStorage } from '@nerax-ai/storage';
import { normalizeLogArgs, redactRecord } from './format';
import { createConsoleSink, createJsonlFileSink, createTextFileSink } from './sinks';
import type {
  GlobalLoggerRuntimeOptions,
  LogConfig,
  LogContext,
  LogFailure,
  LogFlushResult,
  Logger,
  LoggerRuntime,
  LogLevel,
  LogRecord,
  LogSink,
  ManagedLogger,
} from './types';

const customSinkIds = new WeakMap<LogSink, number>();
let nextCustomSinkId = 1;
const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;

const levelPriority: Record<string, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function shouldLog(level: LogLevel, minimum: LogLevel | undefined): boolean {
  const current = levelPriority[level] ?? levelPriority.info;
  const threshold = levelPriority[minimum ?? 'info'] ?? levelPriority.info;
  return current >= threshold;
}

function normalizeNamespace(namespace?: string | string[]): string[] {
  if (!namespace) return [];
  return Array.isArray(namespace) ? namespace.filter(Boolean) : [namespace].filter(Boolean);
}

function objectIdentity(value: object): number {
  let id = objectIds.get(value);
  if (id === undefined) {
    id = nextObjectId;
    nextObjectId += 1;
    objectIds.set(value, id);
  }
  return id;
}

function sinkIdentity(sink: LogSink): number {
  let id = customSinkIds.get(sink);
  if (id === undefined) {
    id = nextCustomSinkId;
    nextCustomSinkId += 1;
    customSinkIds.set(sink, id);
  }
  return id;
}

function stableValueKey(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === undefined) return '[Undefined]';
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'function') return `[Function:${objectIdentity(value)}]`;
  if (typeof value === 'symbol') return value.toString();
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return `[Circular:${objectIdentity(value)}]`;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => stableValueKey(item, seen));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValueKey(item, seen)]),
  );
}

function stableConfigKey(config: LogConfig = {}): string {
  return JSON.stringify({
    level: config.level ?? 'info',
    appName: config.appName,
    context: stableValueKey(config.context ?? {}),
    console: config.console !== false,
    consoleFormat: config.consoleFormat ?? 'text',
    baseDir: config.baseDir,
    includeStack: config.includeStack !== false,
    clock: config.clock ? objectIdentity(config.clock) : undefined,
    redactKeys: (config.redactKeys ?? []).map((key) => (typeof key === 'string' ? `string:${key}` : `regex:${key}`)),
    redactor: config.redactor ? objectIdentity(config.redactor) : undefined,
    files: (config.files ?? []).map((file) => ({
      level: file.level ?? config.level ?? 'info',
      filename: file.filename,
      format: file.format ?? 'text',
      maxSize: file.maxSize,
      maxFiles: file.maxFiles,
      maxAgeDays: file.maxAgeDays,
      lockTimeoutMs: file.lockTimeoutMs,
      lockStaleMs: file.lockStaleMs,
    })),
    sinks: (config.sinks ?? []).map((sink) => ({
      id: sinkIdentity(sink),
      name: sink.name,
      level: sink.level,
    })),
    failurePolicy: config.failurePolicy ?? 'record',
  });
}

function createConfiguredSinks(config: LogConfig): LogSink[] {
  const sinks = [...(config.sinks ?? [])];
  const level = config.level ?? 'info';

  if (config.console !== false) {
    sinks.push(createConsoleSink({ level, format: config.consoleFormat ?? 'text' }));
  }

  if ((config.files?.length ?? 0) > 0) {
    const baseDir = config.baseDir ?? (config.appName ? getStorage(config.appName).state.path : undefined);
    for (const file of config.files ?? []) {
      const options = {
        level: file.level ?? level,
        filename: file.filename,
        baseDir,
        format: file.format ?? 'text',
        maxSize: file.maxSize,
        maxFiles: file.maxFiles,
        maxAgeDays: file.maxAgeDays,
        lockTimeoutMs: file.lockTimeoutMs,
        lockStaleMs: file.lockStaleMs,
        clock: config.clock,
      };
      sinks.push(options.format === 'json' ? createJsonlFileSink(options) : createTextFileSink(options));
    }
  }

  return sinks;
}

class RuntimeLogger implements ManagedLogger {
  constructor(
    readonly runtime: DefaultLoggerRuntime,
    private readonly namespace: string[] = [],
    private readonly context: LogContext = {},
  ) {}

  debug(...args: unknown[]): void {
    this.runtime.emit('debug', this.namespace, this.context, args);
  }

  info(...args: unknown[]): void {
    this.runtime.emit('info', this.namespace, this.context, args);
  }

  warn(...args: unknown[]): void {
    this.runtime.emit('warn', this.namespace, this.context, args);
  }

  error(...args: unknown[]): void {
    this.runtime.emit('error', this.namespace, this.context, args);
  }

  scope(name: string): ManagedLogger {
    return new RuntimeLogger(this.runtime, [...this.namespace, name], this.context);
  }

  withContext(context: LogContext): ManagedLogger {
    return new RuntimeLogger(this.runtime, this.namespace, { ...this.context, ...context });
  }

  flush(): Promise<LogFlushResult> {
    return this.runtime.flush();
  }

  close(): Promise<LogFlushResult> {
    return this.runtime.close();
  }
}

class DefaultLoggerRuntime implements LoggerRuntime {
  readonly id = randomUUID();
  readonly appName?: string;
  readonly configurationKey: string;
  readonly failures: LogFailure[] = [];
  private readonly level: LogLevel;
  private readonly sinks: LogSink[];
  private readonly clock: () => Date;
  private readonly includeStack: boolean;
  private readonly context: LogContext;
  private readonly failurePolicy: NonNullable<LogConfig['failurePolicy']>;
  private readonly redactKeys?: LogConfig['redactKeys'];
  private readonly redactor?: LogConfig['redactor'];
  private undelivered?: { error: unknown };
  private readonly pending = new Set<Promise<void>>();
  private closed = false;
  private closing = false;
  private closePromise?: Promise<LogFlushResult>;

  constructor(config: LogConfig = {}) {
    this.level = config.level ?? 'info';
    this.appName = config.appName;
    this.context = config.context ?? {};
    this.sinks = createConfiguredSinks(config);
    this.clock = config.clock ?? (() => new Date());
    this.includeStack = config.includeStack !== false;
    this.failurePolicy = config.failurePolicy ?? 'record';
    this.redactKeys = config.redactKeys;
    this.redactor = config.redactor;
    this.configurationKey = stableConfigKey(config);
  }

  getLogger(namespace?: string | string[], context: LogContext = {}): ManagedLogger {
    return new RuntimeLogger(this, normalizeNamespace(namespace), { ...this.context, ...context });
  }

  isClosed(): boolean {
    return this.closed;
  }

  emit(level: LogLevel, namespace: string[], context: LogContext, args: unknown[]) {
    if (this.closed || this.closing) {
      this.recordFailure(undefined, new Error('Logger runtime is closed'), undefined);
      return;
    }
    if (!shouldLog(level, this.level)) return;

    const normalized = normalizeLogArgs(args, {
      redactKeys: this.redactKeys,
      includeStack: this.includeStack,
    });
    const record: LogRecord = redactRecord(
      {
        level,
        timestamp: this.clock().toISOString(),
        namespace: [...namespace],
        message: normalized.message,
        context: { ...context, ...normalized.context },
        error: normalized.error,
        runtime: {
          id: this.id,
          appName: this.appName,
        },
      },
      {
        redactKeys: this.redactKeys,
        includeStack: this.includeStack,
        redactor: this.redactor,
      },
    );

    for (const sink of this.sinks) {
      if (!shouldLog(level, sink.level ?? this.level)) continue;
      try {
        const result = sink.write(record);
        if (result && typeof (result as Promise<void>).then === 'function') {
          const pending = (result as Promise<void>).catch((error) => {
            try { this.recordFailure(sink.name, error, record); }
            catch (failure) { this.undelivered ??= { error: failure }; }
          });
          this.pending.add(pending);
          void pending.then(
            () => this.pending.delete(pending),
            () => this.pending.delete(pending),
          );
        }
      } catch (error) {
        this.recordFailure(sink.name, error, record);
      }
    }
  }

  async flush(): Promise<LogFlushResult> {
    await this.drain();
    return this.resultOrThrow('flush');
  }

  async close(): Promise<LogFlushResult> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      let immediateError: unknown;
      try {
        await this.drain();
      } catch (error) {
        immediateError = error;
      }
      for (const sink of this.sinks) {
        try {
          await sink.close?.();
        } catch (error) {
          try {
            this.recordFailure(sink.name, error, undefined);
          } catch (recordedError) {
            immediateError ??= recordedError;
          }
        }
      }
      this.closed = true;
      if (immediateError) throw immediateError;
      return this.resultOrThrow('close');
    })().finally(() => {
      this.closing = false;
    });
    return this.closePromise;
  }

  private async drain(): Promise<void> {
    let immediateError: unknown;
    await Promise.all([...this.pending]);
    if (this.undelivered) {
      immediateError = this.undelivered.error;
      this.undelivered = undefined;
    }
    for (const sink of this.sinks) {
      try {
        await sink.flush?.();
      } catch (error) {
        try {
          this.recordFailure(sink.name, error, undefined);
        } catch (recordedError) {
          immediateError ??= recordedError;
        }
      }
    }
    if (immediateError) throw immediateError;
  }

  private recordFailure(sink: string | undefined, error: unknown, record: LogRecord | undefined) {
    if (this.failurePolicy !== 'drop') {
      // Keep the newest diagnostic samples, not an unbounded log of the outage.
      if (this.failures.length >= 100) this.failures.shift();
      this.failures.push({
        sink,
        error,
        record,
        timestamp: this.clock().toISOString(),
      });
    }
    if (this.failurePolicy === 'throw-immediately') throw error || new Error('Logger sink failed');
  }

  private resultOrThrow(operation: 'flush' | 'close'): LogFlushResult {
    const result = { ok: this.failures.length === 0, failures: [...this.failures] };
    if (this.failurePolicy === 'throw-on-flush' && !result.ok) {
      throw new Error(`Logger ${operation} failed with ${result.failures.length} failure(s)`);
    }
    return result;
  }
}

class DynamicLogger implements Logger {
  constructor(
    private readonly namespace: string[] = [],
    private readonly context: LogContext = {},
  ) {}

  debug(...args: unknown[]): void {
    this.emit('debug', args);
  }

  info(...args: unknown[]): void {
    this.emit('info', args);
  }

  warn(...args: unknown[]): void {
    this.emit('warn', args);
  }

  error(...args: unknown[]): void {
    this.emit('error', args);
  }

  scope(name: string): Logger {
    return new DynamicLogger([...this.namespace, name], this.context);
  }

  withContext(context: LogContext): Logger {
    return new DynamicLogger(this.namespace, { ...this.context, ...context });
  }

  private emit(level: LogLevel, args: unknown[]) {
    const runtime = getGlobalLoggerRuntime();
    if (!runtime) return;
    const log = runtime.getLogger(this.namespace, this.context);
    if (level === 'debug') log.debug(...args);
    else if (level === 'warn') log.warn(...args);
    else if (level === 'error') log.error(...args);
    else log.info(...args);
  }
}

const proxyCache = new Map<string, Logger>();
let globalRuntime: LoggerRuntime | undefined;

export const noopLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  scope() {
    return noopLogger;
  },
  withContext() {
    return noopLogger;
  },
};

export function createLoggerRuntime(config: LogConfig = {}): LoggerRuntime {
  return new DefaultLoggerRuntime(config);
}

export function createLogger(config: LogConfig = {}): ManagedLogger {
  const runtime = createLoggerRuntime(config);
  return runtime.getLogger(config.appName);
}

export function getLogger(appName = 'nerax', config?: Omit<LogConfig, 'appName'>): Logger {
  if (config) {
    setGlobalLoggerRuntime(createLoggerRuntime({ ...config, appName }));
  }

  const key = appName;
  const existing = proxyCache.get(key);
  if (existing) return existing;
  const created = new DynamicLogger(appName ? [appName] : []);
  proxyCache.set(key, created);
  return created;
}

export const logger: Logger = new DynamicLogger();

export function setGlobalLoggerRuntime(runtime: LoggerRuntime): LoggerRuntime {
  if (runtime.isClosed()) {
    throw new Error('Cannot configure a closed logger runtime as global');
  }
  if (globalRuntime?.isClosed()) {
    globalRuntime = runtime;
    return runtime;
  }
  if (globalRuntime && globalRuntime.configurationKey !== runtime.configurationKey) {
    throw new Error('Global logger runtime is already configured with a different policy');
  }
  if (globalRuntime) return globalRuntime;
  globalRuntime = runtime;
  return runtime;
}

export async function replaceGlobalLoggerRuntime(
  runtime: LoggerRuntime,
  options: GlobalLoggerRuntimeOptions = {},
): Promise<LoggerRuntime> {
  const previous = globalRuntime;
  if (runtime.isClosed()) {
    throw new Error('Cannot configure a closed logger runtime as global');
  }
  globalRuntime = runtime;
  if (options.closePrevious && previous && previous !== runtime) await previous.close();
  return runtime;
}

export async function resetGlobalLoggerRuntime(options: GlobalLoggerRuntimeOptions = {}): Promise<void> {
  const previous = globalRuntime;
  globalRuntime = undefined;
  if (options.closePrevious) await previous?.close();
}

export function getGlobalLoggerRuntime(): LoggerRuntime | undefined {
  return globalRuntime;
}
