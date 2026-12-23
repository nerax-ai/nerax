import { lstat, readdir } from 'fs/promises';
import { basename, dirname, isAbsolute, join } from 'path';
import { createStorageDir, StorageError, type FileStorageDir } from '@nerax-ai/storage';
import { formatLogRecord } from './format';
import type { LogFormat, LogLevel, LogRecord, LogSink, MemoryLogSink } from './types';

export interface ConsoleSinkOptions {
  level?: LogLevel;
  format?: LogFormat;
}

export interface MemorySinkOptions {
  level?: LogLevel;
  records?: LogRecord[];
}

export interface FileSinkOptions {
  level?: LogLevel;
  filename: string;
  baseDir?: string;
  format?: LogFormat;
  maxSize?: string | number;
  maxFiles?: number;
  maxAgeDays?: number;
  lockTimeoutMs?: number;
  lockStaleMs?: number;
  clock?: () => Date;
}

interface FileLockOptions {
  timeoutMs?: number;
  staleMs?: number;
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function validateRelativeFilename(filename: string): string {
  if (isAbsolute(filename) || /^[a-zA-Z]:[\\/]/.test(filename)) {
    throw new Error(`Log filename must be relative: ${filename}`);
  }
  const normalized = filename.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`Log filename contains unsafe path segment: ${filename}`);
  }
  return normalized;
}

function resolveStorageTarget(options: FileSinkOptions): { dir: FileStorageDir; file: string } {
  const filename = validateRelativeFilename(
    options.filename.replace(/%DATE%/g, formatDate((options.clock ?? (() => new Date()))())),
  );
  if (options.baseDir) return { dir: createStorageDir(options.baseDir), file: filename };

  const parent = dirname(filename);
  return {
    dir: createStorageDir(parent === '.' ? '.' : parent),
    file: basename(filename),
  };
}

function parseSize(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number') return value;
  const match = value.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(b|kb|k|mb|m|gb|g)?$/);
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2] ?? 'b';
  if (unit === 'g' || unit === 'gb') return Math.floor(amount * 1024 * 1024 * 1024);
  if (unit === 'm' || unit === 'mb') return Math.floor(amount * 1024 * 1024);
  if (unit === 'k' || unit === 'kb') return Math.floor(amount * 1024);
  return Math.floor(amount);
}

function parseMaxFileCount(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

async function rotateFile(dir: FileStorageDir, file: string, maxFiles: number | undefined) {
  const count = parseMaxFileCount(maxFiles) ?? 5;
  for (let index = count; index >= 1; index -= 1) {
    const source = index === 1 ? file : `${file}.${index - 1}`;
    const target = `${file}.${index}`;
    await dir.move(source, target);
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function templateRegex(filename: string): RegExp {
  const pattern = escapeRegExp(basename(filename)).replace(/%DATE%/g, '\\d{4}-\\d{2}-\\d{2}');
  return new RegExp(`^${pattern}(?:\\.\\d+)?$`);
}

async function cleanupRetention(options: FileSinkOptions, dir: FileStorageDir, file: string) {
  const count = parseMaxFileCount(options.maxFiles);
  const days = options.maxAgeDays && options.maxAgeDays > 0 ? options.maxAgeDays : undefined;
  if (count === undefined && days === undefined) return;

  const parent = dirname(file);
  const listDir = parent === '.' ? dir : dir.namespace(parent);
  const regex = templateRegex(options.filename);
  const files = (await readdir(listDir.path).catch((error) => {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }))
    .filter((file) => regex.test(file))
    .map(async (file) => ({ file, stat: await lstat(join(listDir.path, file)) }));
  const entries = (await Promise.all(files))
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);

  if (days !== undefined) {
    const now = (options.clock ?? (() => new Date()))().getTime();
    const cutoff = now - days * 24 * 60 * 60 * 1000;
    for (const entry of entries) {
      if (entry.stat.mtimeMs < cutoff) await listDir.delete(entry.file);
    }
  }

  if (count !== undefined) {
    for (const entry of entries.slice(Math.max(0, count))) {
      await listDir.delete(entry.file);
    }
  }
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function lockFileFor(file: string): string {
  return `${Buffer.from(file).toString('hex')}.json`;
}

function lockOptions(options: FileSinkOptions): FileLockOptions {
  return {
    timeoutMs: options.lockTimeoutMs,
    staleMs: options.lockStaleMs,
  };
}

async function withLogFileLock<T>(
  dir: FileStorageDir,
  file: string,
  options: FileLockOptions,
  fn: () => Promise<T>,
): Promise<T> {
  return dir.withLock(join('.locks', lockFileFor(file)), options, fn);
}

export function createMemorySink(options: MemorySinkOptions = {}): MemoryLogSink {
  const records = options.records ?? [];
  return {
    name: 'memory',
    level: options.level,
    records,
    write(record) {
      records.push({
        ...record,
        namespace: [...record.namespace],
        context: { ...record.context },
        runtime: { ...record.runtime },
      });
    },
    clear() {
      records.length = 0;
    },
  };
}

export function createConsoleSink(options: ConsoleSinkOptions = {}): LogSink {
  return {
    name: 'console',
    level: options.level,
    write(record) {
      const line = formatLogRecord(record, options.format ?? 'text');
      if (record.level === 'error') console.error(line);
      else if (record.level === 'warn') console.warn(line);
      else console.log(line);
    },
  };
}

export function createTextFileSink(options: FileSinkOptions): LogSink {
  return createFileSink({ ...options, format: 'text' });
}

export function createJsonlFileSink(options: FileSinkOptions): LogSink {
  return createFileSink({ ...options, format: 'json' });
}

function createFileSink(options: FileSinkOptions): LogSink {
  const maxSize = parseSize(options.maxSize);
  return {
    name: `${options.format ?? 'text'}-file:${options.filename}`,
    level: options.level,
    async write(record) {
      const { dir, file } = resolveStorageTarget(options);
      const line = `${formatLogRecord(record, options.format ?? 'text')}\n`;
      const write = async () => {
        try {
          if (maxSize) {
            const current = await dir.size(file);
            if (current !== undefined && current + Buffer.byteLength(line) > maxSize) {
              await rotateFile(dir, file, options.maxFiles);
            }
          }
          await dir.append(file, line, lockOptions(options));
          await cleanupRetention(options, dir, file);
        } catch (error) {
          throw error instanceof StorageError ? error : new Error(`Failed to write log file ${file}`, { cause: error });
        }
      };
      await withLogFileLock(dir, file, lockOptions(options), write);
    },
  };
}
