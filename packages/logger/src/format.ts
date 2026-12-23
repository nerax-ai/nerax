import { format as utilFormat, inspect } from 'util';
import type { LogContext, LogFormat, LogRecord, SerializedLogError } from './types';

const defaultRedactKeys = [
  /authorization/i,
  /api[-_]?key/i,
  /access[-_]?token/i,
  /refresh[-_]?token/i,
  /password/i,
  /passwd/i,
  /secret/i,
  /credential/i,
  /^token$/i,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  if (value instanceof Error) return false;
  if (Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSensitiveKey(key: string, redactKeys: Array<string | RegExp>): boolean {
  return redactKeys.some((candidate) => {
    if (typeof candidate === 'string') return candidate.toLowerCase() === key.toLowerCase();
    candidate.lastIndex = 0;
    return candidate.test(key);
  });
}

function redactValue(
  value: unknown,
  options: { redactKeys: Array<string | RegExp>; includeStack?: boolean },
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (depth > 12) return '[MaxDepth]';
  if (value instanceof Error) return serializeError(value, options, depth + 1, seen);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, options, depth + 1, seen));
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    output[key] = isSensitiveKey(key, options.redactKeys) ? '[Redacted]' : redactValue(item, options, depth + 1, seen);
  }
  return output;
}

export function redactRecord(
  record: LogRecord,
  options: {
    redactKeys?: Array<string | RegExp>;
    includeStack?: boolean;
    redactor?: (record: LogRecord) => LogRecord;
  } = {},
): LogRecord {
  const redactKeys = options.redactKeys ?? defaultRedactKeys;
  const redactOptions = { redactKeys, includeStack: options.includeStack };
  const redacted: LogRecord = {
    ...record,
    namespace: [...record.namespace],
    context: redactValue(record.context, redactOptions) as LogContext,
    error: record.error ? (redactValue(record.error, redactOptions) as SerializedLogError) : undefined,
    runtime: { ...record.runtime },
  };
  return options.redactor ? options.redactor(redacted) : redacted;
}

export function serializeError(
  error: Error,
  options: { redactKeys?: Array<string | RegExp>; includeStack?: boolean } = {},
  depth = 0,
  seen = new WeakSet<object>(),
): SerializedLogError {
  if (depth > 12) return { name: error.name, message: '[MaxDepth]' };
  if (seen.has(error)) return { name: error.name, message: '[Circular]' };
  seen.add(error);
  const redactKeys = options.redactKeys ?? defaultRedactKeys;
  const redactOptions = { redactKeys, includeStack: options.includeStack };
  const fields: LogContext = {};
  for (const [key, value] of Object.entries(error as unknown as Record<string, unknown>)) {
    if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause') continue;
    fields[key] = isSensitiveKey(key, redactKeys) ? '[Redacted]' : redactValue(value, redactOptions, depth + 1, seen);
  }

  const serialized: SerializedLogError = {
    name: error.name,
    message: error.message,
  };
  if (options.includeStack !== false && error.stack) serialized.stack = error.stack;
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause instanceof Error) serialized.cause = serializeError(cause, options, depth + 1, seen);
  else if (cause !== undefined) serialized.cause = redactValue(cause, redactOptions, depth + 1, seen);
  if (Object.keys(fields).length > 0) serialized.fields = fields;
  return serialized;
}

export function normalizeLogArgs(
  args: unknown[],
  options: { redactKeys?: Array<string | RegExp>; includeStack?: boolean } = {},
): Pick<LogRecord, 'message' | 'context' | 'error'> {
  const context: LogContext = {};
  let error: SerializedLogError | undefined;
  const messageArgs: unknown[] = [];

  for (const arg of args) {
    if (arg instanceof Error) {
      error ??= serializeError(arg, options);
      continue;
    }
    if (isRecord(arg)) {
      Object.assign(context, arg);
      continue;
    }
    messageArgs.push(arg);
  }

  const message =
    messageArgs.length === 0
      ? error?.message ?? ''
      : typeof messageArgs[0] === 'string'
        ? utilFormat(...messageArgs)
        : messageArgs.map((item) => (typeof item === 'string' ? item : inspect(item, { depth: 5 }))).join(' ');

  return { message, context, error };
}

function escapeNamespacePart(part: string): string {
  return part.replace(/[\\\]\r\n\t\x00-\x1f\x7f-\x9f\u2028\u2029]/g, (char) => {
    if (char === '\\') return '\\\\';
    if (char === ']') return '\\]';
    if (char === '\r') return '\\r';
    if (char === '\n') return '\\n';
    if (char === '\t') return '\\t';
    return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
}

function escapeTextField(value: string): string {
  return value.replace(/[\r\n\t\x00-\x1f\x7f-\x9f\u2028\u2029]/g, (char) => {
    if (char === '\r') return '\\r';
    if (char === '\n') return '\\n';
    if (char === '\t') return '\\t';
    return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
}

function formatNamespace(namespace: string[]): string {
  return namespace.map((part) => `[${escapeNamespacePart(part)}]`).join('');
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'symbol') return value.toString();
  return value;
}

export function formatLogRecord(record: LogRecord, format: LogFormat = 'text'): string {
  if (format === 'json') return JSON.stringify(record, jsonReplacer);
  const time = record.timestamp.slice(11, 19);
  const tag = formatNamespace(record.namespace);
  const message = escapeTextField(record.message);
  const context =
    Object.keys(record.context).length > 0 ? ` ${escapeTextField(inspect(record.context, { depth: 5, colors: false }))}` : '';
  const error = record.error ? ` ${escapeTextField(record.error.name)}: ${escapeTextField(record.error.message)}` : '';
  return tag
    ? `${time} ${record.level} ${tag}: ${message}${context}${error}`
    : `${time} ${record.level}: ${message}${context}${error}`;
}
