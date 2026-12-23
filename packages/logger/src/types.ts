export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogFormat = 'text' | 'json';

export type LogContext = Record<string, unknown>;

export type LogFailurePolicy = 'record' | 'drop' | 'throw-on-flush' | 'throw-immediately';

export interface FileLogConfig {
  level?: LogLevel;
  filename: string;
  format?: LogFormat;
  maxSize?: string | number;
  maxFiles?: number;
  maxAgeDays?: number;
  lockTimeoutMs?: number;
  lockStaleMs?: number;
}

export interface SerializedLogError {
  name: string;
  message: string;
  stack?: string;
  cause?: SerializedLogError | unknown;
  fields?: LogContext;
}

export interface LogRecord {
  level: LogLevel;
  timestamp: string;
  namespace: string[];
  message: string;
  context: LogContext;
  error?: SerializedLogError;
  runtime: {
    id: string;
    appName?: string;
  };
}

export interface LogFailure {
  sink?: string;
  error: unknown;
  record?: LogRecord;
  timestamp: string;
}

export interface LogFlushResult {
  ok: boolean;
  failures: LogFailure[];
}

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  scope(name: string): Logger;
  withContext(context: LogContext): Logger;
}

export interface ManagedLogger extends Logger {
  readonly runtime: LoggerRuntime;
  flush(): Promise<LogFlushResult>;
  close(): Promise<LogFlushResult>;
}

export interface LogSink {
  readonly name?: string;
  readonly level?: LogLevel;
  write(record: LogRecord): void | Promise<void>;
  flush?(): void | Promise<void>;
  close?(): void | Promise<void>;
}

export interface MemoryLogSink extends LogSink {
  readonly records: LogRecord[];
  clear(): void;
}

export interface LoggerRuntime {
  readonly id: string;
  readonly appName?: string;
  readonly failures: readonly LogFailure[];
  readonly configurationKey: string;
  getLogger(namespace?: string | string[], context?: LogContext): ManagedLogger;
  flush(): Promise<LogFlushResult>;
  close(): Promise<LogFlushResult>;
  isClosed(): boolean;
}

export interface LoggerRuntimeOptions {
  level?: LogLevel;
  appName?: string;
  context?: LogContext;
  sinks?: LogSink[];
  redactKeys?: Array<string | RegExp>;
  redactor?: (record: LogRecord) => LogRecord;
  failurePolicy?: LogFailurePolicy;
  clock?: () => Date;
  includeStack?: boolean;
}

export interface LogConfig extends LoggerRuntimeOptions {
  console?: boolean;
  consoleFormat?: LogFormat;
  baseDir?: string;
  files?: FileLogConfig[];
}

export interface GlobalLoggerRuntimeOptions {
  closePrevious?: boolean;
}
