import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createLogger,
  createLoggerRuntime,
  createMemorySink,
  getLogger,
  logger,
  noopLogger,
  replaceGlobalLoggerRuntime,
  resetGlobalLoggerRuntime,
  setGlobalLoggerRuntime,
  type LogRecord,
} from '../src/index';
import { createStorage } from '../../storage/src/index';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

let tmpDir: string;
const originalCwd = process.cwd();

beforeEach(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nerax-logger-test-'));
  process.env.XDG_STATE_HOME = join(tmpDir, 'state');
  await resetGlobalLoggerRuntime({ closePrevious: true });
});

afterEach(async () => {
  process.chdir(originalCwd);
  await resetGlobalLoggerRuntime({ closePrevious: true });
  rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.XDG_STATE_HOME;
});

function readLog(dir: string) {
  const file = readdirSync(dir).find((f) => f.endsWith('.log'))!;
  return readFileSync(join(dir, file), 'utf-8');
}

function listLogFiles(dir: string) {
  return readdirSync(dir).filter((file) => file.endsWith('.log')).sort();
}

function outerLockPath(baseDir: string, file: string) {
  return join(baseDir, '.locks', `${Buffer.from(file).toString('hex')}.json.lock`);
}

function captureConsole() {
  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error,
  };
  const calls: string[] = [];
  console.log = (...args: unknown[]) => {
    calls.push(String(args[0] ?? ''));
  };
  console.warn = (...args: unknown[]) => {
    calls.push(String(args[0] ?? ''));
  };
  console.error = (...args: unknown[]) => {
    calls.push(String(args[0] ?? ''));
  };
  return {
    calls,
    restore() {
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
    },
  };
}

describe('createLogger', () => {
  test('creates a managed logger with the lightweight consumer surface', async () => {
    const log = createLogger({ console: false });
    expect(log).toHaveProperty('debug');
    expect(log).toHaveProperty('info');
    expect(log).toHaveProperty('warn');
    expect(log).toHaveProperty('error');
    expect(log).toHaveProperty('scope');
    expect(log).toHaveProperty('withContext');
    expect(await log.flush()).toMatchObject({ ok: true, failures: [] });
    expect(await log.close()).toMatchObject({ ok: true, failures: [] });
  });

  test('nested scopes and context are emitted as structured record fields', async () => {
    const sink = createMemorySink();
    const log = createLogger({
      appName: 'my-app',
      console: false,
      sinks: [sink],
    });

    log.scope('plugin').scope('setup').withContext({ pluginId: 'demo' }).info('hello', { phase: 'load' });
    await log.flush();

    expect(sink.records).toHaveLength(1);
    expect(sink.records[0].namespace).toEqual(['my-app', 'plugin', 'setup']);
    expect(sink.records[0].message).toBe('hello');
    expect(sink.records[0].context).toEqual({ pluginId: 'demo', phase: 'load' });
  });

  test('string-style calls remain convenient and preserve object fields', async () => {
    const sink = createMemorySink();
    const log = createLogger({ console: false, sinks: [sink] });

    log.info('hello %s', 'world', { requestId: 'r1' });
    await log.flush();

    expect(sink.records[0].message).toBe('hello world');
    expect(sink.records[0].context).toEqual({ requestId: 'r1' });
  });

  test('errors are serialized and sensitive fields are redacted before sinks receive records', async () => {
    const sink = createMemorySink();
    const log = createLogger({ console: false, sinks: [sink] });
    const error = new Error('boom') as Error & { token?: string };
    error.token = 'secret-token';

    log.error('failed', error, { apiKey: 'secret-key', nested: { password: 'secret-password' } });
    await log.flush();

    expect(sink.records[0].error?.message).toBe('boom');
    expect(sink.records[0].error?.fields?.token).toBe('[Redacted]');
    expect(sink.records[0].context.apiKey).toBe('[Redacted]');
    expect(sink.records[0].context.nested).toEqual({ password: '[Redacted]' });
  });

  test('custom redactor transforms records before sinks receive them', async () => {
    const sink = createMemorySink();
    const log = createLogger({
      console: false,
      sinks: [sink],
      redactor(record) {
        return {
          ...record,
          message: 'redacted message',
          context: { kept: record.context.keep },
        };
      },
    });

    log.info('original message', { keep: 'yes', drop: 'no' });
    await log.flush();

    expect(sink.records).toHaveLength(1);
    expect(sink.records[0].message).toBe('redacted message');
    expect(sink.records[0].context).toEqual({ kept: 'yes' });
  });

  test('object-only structured calls do not copy sensitive context into message', async () => {
    const sink = createMemorySink();
    const log = createLogger({ console: false, sinks: [sink] });

    log.info({ apiKey: 'secret-key', requestId: 'r1' });
    await log.flush();

    expect(sink.records[0].message).toBe('');
    expect(sink.records[0].context).toEqual({ apiKey: '[Redacted]', requestId: 'r1' });
    expect(JSON.stringify(sink.records[0])).not.toContain('secret-key');
  });

  test('global redaction regexes are deterministic across repeated object keys', async () => {
    const sink = createMemorySink();
    const log = createLogger({
      console: false,
      sinks: [sink],
      redactKeys: [/token/g],
    });

    log.info('redact repeated keys', { token: 'outer-secret', nested: { token: 'inner-secret' } });
    await log.flush();

    expect(sink.records[0].context).toEqual({
      token: '[Redacted]',
      nested: { token: '[Redacted]' },
    });
  });

  test('cyclic error causes are serialized without recursive overflow', async () => {
    const sink = createMemorySink();
    const log = createLogger({ console: false, sinks: [sink] });
    const error = new Error('loop') as Error & { cause?: unknown };
    error.cause = error;

    expect(() => log.error(error)).not.toThrow();
    await log.flush();

    expect(sink.records[0].error?.message).toBe('loop');
    expect(sink.records[0].error?.cause).toEqual({ name: 'Error', message: '[Circular]' });
  });

  test('includeStack false applies to nested context errors', async () => {
    const sink = createMemorySink();
    const log = createLogger({ console: false, sinks: [sink], includeStack: false });

    log.error('nested context error', { nested: { error: new Error('hidden stack') } });
    await log.flush();

    const nested = sink.records[0].context.nested as { error: { message: string; stack?: string } };
    expect(nested.error.message).toBe('hidden stack');
    expect(nested.error.stack).toBeUndefined();
  });

  test('error-only calls use the serialized error message as the log message', async () => {
    const sink = createMemorySink();
    const log = createLogger({ console: false, sinks: [sink] });

    log.error(new Error('only boom'));
    await log.flush();

    expect(sink.records[0].message).toBe('only boom');
    expect(sink.records[0].error?.message).toBe('only boom');
  });

  test('baseDir prefixes file paths and flush is deterministic', async () => {
    const baseDir = join(tmpDir, 'logs');
    const log = createLogger({
      console: false,
      baseDir,
      files: [{ filename: 'app-%DATE%.log', level: 'info' }],
    });

    log.info('test message');
    await log.flush();

    expect(existsSync(baseDir)).toBe(true);
    expect(readLog(baseDir)).toContain('test message');
  });

  test('date-token filenames use the runtime clock deterministically', async () => {
    const baseDir = join(tmpDir, 'dated-logs');
    const log = createLogger({
      console: false,
      baseDir,
      clock: () => new Date('2026-02-03T04:05:06Z'),
      files: [{ filename: 'app-%DATE%.log', level: 'info' }],
    });

    log.info('dated message');
    await log.flush();

    expect(listLogFiles(baseDir)).toEqual(['app-2026-02-03.log']);
  });

  test('relative static file paths follow the current working directory on each write', async () => {
    const firstDir = join(tmpDir, 'relative-first');
    const secondDir = join(tmpDir, 'relative-second');
    mkdirSync(firstDir, { recursive: true });
    mkdirSync(secondDir, { recursive: true });

    process.chdir(firstDir);
    const log = createLogger({
      console: false,
      failurePolicy: 'throw-immediately',
      files: [{ filename: 'out.log', level: 'info' }],
    });

    log.info('first cwd');
    await log.flush();

    process.chdir(secondDir);
    log.info('second cwd');
    await log.flush();

    expect(readFileSync(join(firstDir, 'out.log'), 'utf-8')).toContain('first cwd');
    expect(readFileSync(join(secondDir, 'out.log'), 'utf-8')).toContain('second cwd');
  });

  test('with storage: uses state dir as baseDir only when file output is configured', async () => {
    const storage = createStorage('test-app');
    const log = createLogger({
      console: false,
      baseDir: storage.state.path,
      files: [{ filename: 'app-%DATE%.log', level: 'info' }],
    });

    log.info('storage-backed log');
    await log.flush();

    expect(existsSync(storage.state.path)).toBe(true);
    expect(readLog(storage.state.path)).toContain('storage-backed log');
  });

  test('appName file output defaults to the app state directory', async () => {
    const log = createLogger({
      appName: 'state-default-app',
      console: false,
      files: [{ filename: 'state-%DATE%.log', level: 'info' }],
    });

    log.info('default state dir log');
    await log.flush();

    const stateDir = join(process.env.XDG_STATE_HOME!, 'state-default-app');
    expect(existsSync(stateDir)).toBe(true);
    expect(readLog(stateDir)).toContain('default state dir log');
  });

  test('unsafe relative file paths are rejected and stay inside the log root', async () => {
    const baseDir = join(tmpDir, 'safe-logs');
    const log = createLogger({
      console: false,
      baseDir,
      files: [{ filename: '../outside.log', level: 'info' }],
    });

    log.info('path traversal attempt');
    const result = await log.flush();

    expect(result.ok).toBe(false);
    expect(result.failures[0].sink).toBe('text-file:../outside.log');
    expect(existsSync(join(tmpDir, 'outside.log'))).toBe(false);
    expect(existsSync(baseDir)).toBe(false);
  });

  test('symlinked log targets are rejected without writing outside the log root', async () => {
    const baseDir = join(tmpDir, 'symlink-target-logs');
    const outsideDir = join(tmpDir, 'outside-target');
    const outsideLog = join(outsideDir, 'captured.log');
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(outsideLog, 'original');
    symlinkSync(outsideLog, join(baseDir, 'out.log'));
    const log = createLogger({
      console: false,
      baseDir,
      files: [{ filename: 'out.log', level: 'info' }],
    });

    log.info('must not escape');
    const result = await log.flush();

    expect(result.ok).toBe(false);
    expect(result.failures[0].sink).toBe('text-file:out.log');
    expect(readFileSync(outsideLog, 'utf-8')).toBe('original');
  });

  test('symlinked log parents are rejected without writing outside the log root', async () => {
    const baseDir = join(tmpDir, 'symlink-parent-logs');
    const outsideDir = join(tmpDir, 'outside-parent');
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(baseDir, 'nested'));
    const log = createLogger({
      console: false,
      baseDir,
      files: [{ filename: 'nested/out.log', level: 'info' }],
    });

    log.info('must not escape through parent');
    const result = await log.flush();

    expect(result.ok).toBe(false);
    expect(result.failures[0].sink).toBe('text-file:nested/out.log');
    expect(existsSync(join(outsideDir, 'out.log'))).toBe(false);
  });

  test('multiple files share baseDir and respect level filters', async () => {
    const baseDir = join(tmpDir, 'multi-file');
    const log = createLogger({
      console: false,
      baseDir,
      files: [
        { filename: 'info-%DATE%.log', level: 'info' },
        { filename: 'error-%DATE%.log', level: 'error' },
      ],
    });

    log.info('info msg');
    log.error('error msg');
    await log.flush();

    const files = listLogFiles(baseDir);
    expect(files).toHaveLength(2);
    expect(readFileSync(join(baseDir, files[0]), 'utf-8')).toContain('error msg');
    expect(readFileSync(join(baseDir, files[1]), 'utf-8')).toContain('info msg');
  });

  test('text file output contains readable namespace tags', async () => {
    const baseDir = join(tmpDir, 'scope-logs');
    const log = createLogger({
      console: false,
      baseDir,
      files: [{ filename: 'out-%DATE%.log', level: 'debug' }],
    });

    log.scope('a').scope('b').info('nested');
    await log.flush();

    const content = readLog(baseDir);
    expect(content).toContain('[a][b]');
    expect(content).toContain('nested');
  });

  test('text file output escapes namespace control characters', async () => {
    const baseDir = join(tmpDir, 'escaped-scope-logs');
    const log = createLogger({
      console: false,
      baseDir,
      files: [{ filename: 'out-%DATE%.log', level: 'debug' }],
    });

    log.scope('plugin]\nforged').info('safe line');
    await log.flush();

    const content = readLog(baseDir);
    expect(content).toContain('[plugin\\]\\nforged]');
    expect(content).not.toContain('plugin]\nforged');
  });

  test('text file output escapes message, context, and error control characters', async () => {
    const baseDir = join(tmpDir, 'escaped-text-logs');
    const log = createLogger({
      console: false,
      baseDir,
      files: [{ filename: 'out-%DATE%.log', level: 'debug' }],
    });
    const error = new Error('boom\nforged error');
    error.name = 'Named\nError';

    log.info('safe\nforged message', { detail: 'value\nforged context' }, error);
    await log.flush();

    const content = readLog(baseDir);
    expect(content.trim().split('\n')).toHaveLength(1);
    expect(content).toContain('safe\\nforged message');
    expect(content).toContain('value\\nforged context');
    expect(content).toContain('Named\\nError: boom\\nforged error');
    expect(content).not.toContain('safe\nforged message');
    expect(content).not.toContain('value\nforged context');
    expect(content).not.toContain('boom\nforged error');
  });

  test('jsonl file output keeps fields queryable', async () => {
    const baseDir = join(tmpDir, 'jsonl-logs');
    const log = createLogger({
      appName: 'json-app',
      console: false,
      baseDir,
      files: [{ filename: 'out-%DATE%.log', level: 'debug', format: 'json' }],
    });

    log.scope('worker').warn('careful', { requestId: 'r1', secret: 'hide-me' });
    await log.flush();

    const record = JSON.parse(readLog(baseDir).trim()) as LogRecord;
    expect(record.namespace).toEqual(['json-app', 'worker']);
    expect(record.context).toEqual({ requestId: 'r1', secret: '[Redacted]' });
  });

  test('jsonl file output preserves structured control characters', async () => {
    const baseDir = join(tmpDir, 'jsonl-control-logs');
    const log = createLogger({
      console: false,
      baseDir,
      files: [{ filename: 'out-%DATE%.log', level: 'debug', format: 'json' }],
    });

    log.warn('safe\nstructured', { detail: 'value\nstructured' }, new Error('boom\nstructured'));
    await log.flush();

    const record = JSON.parse(readLog(baseDir).trim()) as LogRecord;
    expect(record.message).toBe('safe\nstructured');
    expect(record.context.detail).toBe('value\nstructured');
    expect(record.error?.message).toBe('boom\nstructured');
  });

  test('jsonl file output serializes bigint context values without dropping records', async () => {
    const baseDir = join(tmpDir, 'jsonl-bigint-logs');
    const log = createLogger({
      console: false,
      baseDir,
      files: [{ filename: 'out-%DATE%.log', level: 'debug', format: 'json' }],
    });

    log.info('bigint value', { amount: 123n });
    const result = await log.flush();

    expect(result.ok).toBe(true);
    const record = JSON.parse(readLog(baseDir).trim()) as LogRecord;
    expect(record.message).toBe('bigint value');
    expect(record.context.amount).toBe('123');
  });

  test('console output can be suppressed for TUI runtimes', async () => {
    const capture = captureConsole();
    try {
      const sink = createMemorySink();
      const log = createLogger({ console: false, sinks: [sink] });
      log.info('silent console');
      await log.flush();

      expect(capture.calls).toHaveLength(0);
      expect(sink.records[0].message).toBe('silent console');
    } finally {
      capture.restore();
    }
  });

  test('TUI-safe file logging suppresses console while writing diagnostics', async () => {
    const baseDir = join(tmpDir, 'tui-file-logs');
    const capture = captureConsole();
    try {
      const log = createLogger({
        console: false,
        baseDir,
        files: [{ filename: 'tui-%DATE%.log', level: 'debug' }],
      });

      log.info('file only diagnostic');
      await log.flush();

      expect(capture.calls).toHaveLength(0);
      expect(readLog(baseDir)).toContain('file only diagnostic');
    } finally {
      capture.restore();
    }
  });

  test('rotation keeps unrelated files in the log directory', async () => {
    const baseDir = join(tmpDir, 'rotate-logs');
    const unrelated = join(baseDir, 'keep.txt');
    const log = createLogger({
      console: false,
      baseDir,
      files: [{ filename: 'out-%DATE%.log', level: 'debug', maxSize: 8, maxFiles: 2 }],
    });

    log.info('first line');
    await log.flush();
    writeFileSync(unrelated, 'do not delete');
    log.info('second line');
    await log.flush();

    expect(existsSync(unrelated)).toBe(true);
    expect(readdirSync(baseDir).filter((file) => file.startsWith('out-'))).toHaveLength(2);
  });

  test('rotation keeps exact current and rotated contents', async () => {
    const baseDir = join(tmpDir, 'rotate-content-logs');
    const log = createLogger({
      console: false,
      baseDir,
      clock: () => new Date('2026-01-01T00:00:00Z'),
      files: [{ filename: 'out-%DATE%.log', level: 'debug', maxSize: 8, maxFiles: 2 }],
    });

    log.info('first line');
    await log.flush();
    log.info('second line');
    await log.flush();

    const current = readFileSync(join(baseDir, 'out-2026-01-01.log'), 'utf-8');
    const rotated = readFileSync(join(baseDir, 'out-2026-01-01.log.1'), 'utf-8');
    expect(current).toContain('second line');
    expect(current).not.toContain('first line');
    expect(rotated).toContain('first line');
    expect(rotated).not.toContain('second line');
  });

  test('day-based retention uses the runtime clock and keeps unrelated files', async () => {
    const baseDir = join(tmpDir, 'retention-logs');
    const staleLog = join(baseDir, 'out-2026-01-01.log');
    const unrelated = join(baseDir, 'other-2026-01-01.log');
    const oldDate = new Date('2026-01-01T00:00:00Z');
    mkdirSync(baseDir, { recursive: true });
    writeFileSync(staleLog, 'stale');
    writeFileSync(unrelated, 'keep');
    utimesSync(staleLog, oldDate, oldDate);
    utimesSync(unrelated, oldDate, oldDate);
    const log = createLogger({
      console: false,
      baseDir,
      clock: () => new Date('2026-01-10T00:00:00Z'),
      files: [{ filename: 'out-%DATE%.log', level: 'debug', maxAgeDays: 1 }],
    });

    log.info('fresh');
    await log.flush();

    expect(existsSync(staleLog)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(join(baseDir, 'out-2026-01-10.log'))).toBe(true);
  });

  test('retention directory read failures are reported instead of ignored', async () => {
    if (process.platform === 'win32') return;
    const baseDir = join(tmpDir, 'unreadable-retention-logs');
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    chmodSync(baseDir, 0o300);
    try {
      try {
        readdirSync(baseDir);
        return;
      } catch {
        // The platform enforces unreadable directories for the current user.
      }

      const log = createLogger({
        console: false,
        baseDir,
        files: [{ filename: 'out-%DATE%.log', level: 'debug', maxFiles: 1 }],
      });

      log.info('fresh');
      const result = await log.flush();

      expect(result.ok).toBe(false);
      expect(result.failures[0].sink).toBe('text-file:out-%DATE%.log');
    } finally {
      chmodSync(baseDir, 0o700);
    }
  });

  test('file sink does not reclaim stale append locks unless configured', async () => {
    const baseDir = join(tmpDir, 'default-stale-file-lock');
    mkdirSync(baseDir, { recursive: true });
    const lockPath = join(baseDir, 'out-2026-01-01.log.lock');
    writeFileSync(lockPath, JSON.stringify({ token: 'stale' }), 'utf8');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    const log = createLogger({
      console: false,
      baseDir,
      clock: () => new Date('2026-01-01T00:00:00Z'),
      files: [{ filename: 'out-%DATE%.log', level: 'debug', lockTimeoutMs: 30 }],
    });

    log.info('blocked by stale lock');
    const result = await log.flush();

    expect(result.ok).toBe(false);
    expect(result.failures[0].sink).toBe('text-file:out-%DATE%.log');
    expect(existsSync(lockPath)).toBe(true);
  });

  test('file sink can explicitly reclaim stale append locks', async () => {
    const baseDir = join(tmpDir, 'explicit-stale-file-lock');
    mkdirSync(baseDir, { recursive: true });
    const lockPath = join(baseDir, 'out-2026-01-01.log.lock');
    writeFileSync(lockPath, JSON.stringify({ token: 'stale' }), 'utf8');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    const log = createLogger({
      console: false,
      baseDir,
      clock: () => new Date('2026-01-01T00:00:00Z'),
      files: [{ filename: 'out-%DATE%.log', level: 'debug', lockTimeoutMs: 1_000, lockStaleMs: 10 }],
    });

    log.info('recovered stale lock');
    const result = await log.flush();

    expect(result.ok).toBe(true);
    expect(readLog(baseDir)).toContain('recovered stale lock');
    expect(existsSync(lockPath)).toBe(false);
  });

  test('file sink does not reclaim stale outer locks unless configured', async () => {
    const baseDir = join(tmpDir, 'default-stale-outer-lock');
    const lockPath = outerLockPath(baseDir, 'out-2026-01-01.log');
    mkdirSync(join(baseDir, '.locks'), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ token: 'stale' }), 'utf8');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    const log = createLogger({
      console: false,
      baseDir,
      clock: () => new Date('2026-01-01T00:00:00Z'),
      files: [{ filename: 'out-%DATE%.log', level: 'debug', lockTimeoutMs: 30 }],
    });

    log.info('blocked by stale outer lock');
    const result = await log.flush();

    expect(result.ok).toBe(false);
    expect(result.failures[0].sink).toBe('text-file:out-%DATE%.log');
    expect(existsSync(lockPath)).toBe(true);
    expect(existsSync(join(baseDir, 'out-2026-01-01.log'))).toBe(false);
  });

  test('file sink can explicitly reclaim stale outer locks', async () => {
    const baseDir = join(tmpDir, 'explicit-stale-outer-lock');
    const lockPath = outerLockPath(baseDir, 'out-2026-01-01.log');
    mkdirSync(join(baseDir, '.locks'), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ token: 'stale' }), 'utf8');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    const log = createLogger({
      console: false,
      baseDir,
      clock: () => new Date('2026-01-01T00:00:00Z'),
      files: [{ filename: 'out-%DATE%.log', level: 'debug', lockTimeoutMs: 1_000, lockStaleMs: 10 }],
    });

    log.info('recovered stale outer lock');
    const result = await log.flush();

    expect(result.ok).toBe(true);
    expect(readLog(baseDir)).toContain('recovered stale outer lock');
    expect(existsSync(lockPath)).toBe(false);
  });

  test('sink failures are recorded and reported on flush by default', async () => {
    const log = createLogger({
      console: false,
      sinks: [
        {
          name: 'broken',
          write() {
            throw new Error('sink failed');
          },
        },
      ],
    });

    expect(() => log.info('will not throw from leaf log call')).not.toThrow();
    const result = await log.flush();

    expect(result.ok).toBe(false);
    expect(result.failures[0].sink).toBe('broken');
  });

  test('async sink writes are drained before flush resolves', async () => {
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const writes: string[] = [];
    const log = createLogger({
      console: false,
      sinks: [
        {
          name: 'async',
          async write(record) {
            await writeGate;
            writes.push(record.message);
          },
        },
      ],
    });

    log.info('async message');
    const flush = log.flush();
    expect(writes).toEqual([]);

    releaseWrite();
    await expect(flush).resolves.toEqual({ ok: true, failures: [] });
    expect(writes).toEqual(['async message']);
  });

  test('async sink write failures are reported on flush', async () => {
    const log = createLogger({
      console: false,
      sinks: [
        {
          name: 'async-broken',
          async write() {
            throw new Error('async sink failed');
          },
        },
      ],
    });

    log.info('will fail asynchronously');
    const result = await log.flush();

    expect(result.ok).toBe(false);
    expect(result.failures[0].sink).toBe('async-broken');
    expect(result.failures[0].error).toBeInstanceOf(Error);
  });

  test('throw-immediately propagates async sink write failures from flush', async () => {
    const log = createLogger({
      console: false,
      failurePolicy: 'throw-immediately',
      sinks: [
        {
          name: 'async-immediate',
          async write() {
            throw new Error('async immediate failed');
          },
        },
      ],
    });

    log.info('will fail immediately during drain');
    await expect(log.flush()).rejects.toThrow('async immediate failed');
  });

  test('throw-immediately propagates synchronous sink write failures from leaf calls', async () => {
    const log = createLogger({
      console: false,
      failurePolicy: 'throw-immediately',
      sinks: [
        {
          name: 'sync-immediate',
          write() {
            throw new Error('sync immediate failed');
          },
        },
      ],
    });

    expect(() => log.info('will fail synchronously')).toThrow('sync immediate failed');
    expect(log.runtime.failures).toHaveLength(1);
    expect(log.runtime.failures[0].sink).toBe('sync-immediate');
  });

  test('throw-immediately flush waits for other accepted writes before rejecting', async () => {
    let releaseSlowWrite!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlowWrite = resolve;
    });
    const writes: string[] = [];
    const log = createLogger({
      console: false,
      failurePolicy: 'throw-immediately',
      sinks: [
        {
          name: 'fast-broken',
          async write() {
            throw new Error('fast failed');
          },
        },
        {
          name: 'slow-ok',
          async write(record) {
            await slowGate;
            writes.push(record.message);
          },
        },
      ],
    });

    log.info('accepted slow write');
    const flush = log.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes).toEqual([]);

    releaseSlowWrite();
    await expect(flush).rejects.toThrow('fast failed');
    expect(writes).toEqual(['accepted slow write']);
  });

  test('drop failure policy suppresses sink failures', async () => {
    const log = createLogger({
      console: false,
      failurePolicy: 'drop',
      sinks: [
        {
          name: 'dropped',
          write() {
            throw new Error('dropped failure');
          },
        },
      ],
    });

    expect(() => log.info('dropped')).not.toThrow();
    await expect(log.flush()).resolves.toEqual({ ok: true, failures: [] });
  });

  test('close is idempotent and write-after-close does not throw from leaf calls', async () => {
    const log = createLogger({ console: false, sinks: [createMemorySink()] });
    log.info('before close');

    await log.close();
    await expect(log.close()).resolves.toMatchObject({ ok: true });
    expect(() => log.info('after close')).not.toThrow();
    const result = await log.flush();
    expect(result.ok).toBe(false);
  });

  test('concurrent close calls close sinks only once', async () => {
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    let closeCount = 0;
    const log = createLogger({
      console: false,
      sinks: [
        {
          name: 'counted-close',
          write() {},
          async close() {
            closeCount += 1;
            await closeGate;
          },
        },
      ],
    });

    const first = log.close();
    const second = log.close();
    releaseClose();

    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true, failures: [] },
      { ok: true, failures: [] },
    ]);
    expect(closeCount).toBe(1);
  });

  test('close still closes sinks when throw-on-flush reports earlier sink failures', async () => {
    let closed = false;
    const log = createLogger({
      console: false,
      failurePolicy: 'throw-on-flush',
      sinks: [
        {
          name: 'broken',
          write() {
            throw new Error('sink failed');
          },
          close() {
            closed = true;
          },
        },
      ],
    });

    log.info('will record a failure');
    await expect(log.close()).rejects.toThrow('Logger close failed');
    expect(closed).toBe(true);
  });

  test('throw-on-flush rejects flush when sink failures were recorded', async () => {
    const log = createLogger({
      console: false,
      failurePolicy: 'throw-on-flush',
      sinks: [
        {
          name: 'broken',
          write() {
            throw new Error('sink failed');
          },
        },
      ],
    });

    log.info('will record a failure');
    await expect(log.flush()).rejects.toThrow('Logger flush failed');
    expect(log.runtime.failures).toHaveLength(1);
    expect(log.runtime.failures[0].sink).toBe('broken');
  });

  test('close still closes sinks when throw-immediately reports earlier sink failures', async () => {
    let closed = false;
    const log = createLogger({
      console: false,
      failurePolicy: 'throw-immediately',
      sinks: [
        {
          name: 'broken-flush',
          write() {},
          flush() {
            throw new Error('flush failed');
          },
          close() {
            closed = true;
          },
        },
      ],
    });

    await expect(log.close()).rejects.toThrow('flush failed');
    expect(closed).toBe(true);
  });
});

describe('global fallback logger', () => {
  test('getLogger without a global runtime is noop and has no console or storage side effects', () => {
    const capture = captureConsole();
    try {
      const appName = `fallback-${Date.now()}`;
      const log = getLogger(appName);
      log.info('no output');

      expect(capture.calls).toHaveLength(0);
      expect(existsSync(join(process.env.XDG_STATE_HOME!, appName))).toBe(false);
    } finally {
      capture.restore();
    }
  });

  test('captured fallback loggers route to a later global runtime', async () => {
    const captured = getLogger('synax').scope('dispatcher');
    const sink = createMemorySink();
    const runtime = createLoggerRuntime({ console: false, sinks: [sink] });

    setGlobalLoggerRuntime(runtime);
    captured.info('after setup');
    await runtime.flush();

    expect(sink.records[0].namespace).toEqual(['synax', 'dispatcher']);
    expect(sink.records[0].message).toBe('after setup');
  });

  test('package-level logger export is a dynamic noop/global proxy', async () => {
    const sink = createMemorySink();
    const runtime = createLoggerRuntime({ console: false, sinks: [sink] });

    logger.info('before setup');
    setGlobalLoggerRuntime(runtime);
    logger.scope('root').info('after setup');
    await runtime.flush();

    expect(sink.records).toHaveLength(1);
    expect(sink.records[0].namespace).toEqual(['root']);
  });

  test('incompatible global reconfiguration fails explicitly', () => {
    setGlobalLoggerRuntime(createLoggerRuntime({ console: false, level: 'info' }));

    expect(() => setGlobalLoggerRuntime(createLoggerRuntime({ console: false, level: 'debug' }))).toThrow(
      'Global logger runtime is already configured',
    );
  });

  test('global reconfiguration treats different custom sinks as incompatible', () => {
    setGlobalLoggerRuntime(createLoggerRuntime({ console: false, sinks: [createMemorySink()] }));

    expect(() => setGlobalLoggerRuntime(createLoggerRuntime({ console: false, sinks: [createMemorySink()] }))).toThrow(
      'Global logger runtime is already configured',
    );
  });

  test('global reconfiguration treats different output-affecting policy as incompatible', () => {
    setGlobalLoggerRuntime(createLoggerRuntime({ console: false, context: { host: 'one' } }));

    expect(() => setGlobalLoggerRuntime(createLoggerRuntime({ console: false, context: { host: 'two' } }))).toThrow(
      'Global logger runtime is already configured',
    );
  });

  test('equivalent global reconfiguration keeps the original runtime', () => {
    const first = createLoggerRuntime({ console: false });
    const second = createLoggerRuntime({ console: false });

    expect(setGlobalLoggerRuntime(first)).toBe(first);
    expect(setGlobalLoggerRuntime(second)).toBe(first);
  });

  test('closed global runtime can be replaced by an equivalent active runtime', async () => {
    const first = createLoggerRuntime({ console: false });
    const second = createLoggerRuntime({ console: false });

    expect(setGlobalLoggerRuntime(first)).toBe(first);
    await first.close();
    expect(setGlobalLoggerRuntime(second)).toBe(second);
  });

  test('closed runtimes cannot be configured as global', async () => {
    const runtime = createLoggerRuntime({ console: false });
    await runtime.close();

    expect(() => setGlobalLoggerRuntime(runtime)).toThrow('Cannot configure a closed logger runtime as global');
    await expect(replaceGlobalLoggerRuntime(runtime)).rejects.toThrow('Cannot configure a closed logger runtime as global');
  });

  test('replacing global runtime with the same instance does not close it', async () => {
    let closeCount = 0;
    const sink = createMemorySink();
    const runtime = createLoggerRuntime({
      console: false,
      sinks: [
        sink,
        {
          name: 'counted',
          write() {},
          close() {
            closeCount += 1;
          },
        },
      ],
    });

    setGlobalLoggerRuntime(runtime);
    await replaceGlobalLoggerRuntime(runtime, { closePrevious: true });
    getLogger('same-runtime').info('still active');
    await runtime.flush();

    expect(closeCount).toBe(0);
    expect(sink.records[0].message).toBe('still active');
  });

  test('replace affects dynamic proxies but not independently created managed loggers', async () => {
    const independentSink = createMemorySink();
    const independent = createLogger({ console: false, sinks: [independentSink] });
    const firstSink = createMemorySink();
    const secondSink = createMemorySink();
    const proxy = getLogger('app');

    setGlobalLoggerRuntime(createLoggerRuntime({ console: false, sinks: [firstSink] }));
    proxy.info('first');
    await replaceGlobalLoggerRuntime(createLoggerRuntime({ console: false, sinks: [secondSink] }));
    proxy.info('second');
    independent.info('independent');

    await independent.flush();
    expect(firstSink.records.map((record) => record.message)).toEqual(['first']);
    expect(secondSink.records.map((record) => record.message)).toEqual(['second']);
    expect(independentSink.records.map((record) => record.message)).toEqual(['independent']);
  });

  test('reset waits for previous runtime close failures when requested', async () => {
    const runtime = createLoggerRuntime({
      console: false,
      failurePolicy: 'throw-on-flush',
      sinks: [
        {
          name: 'close-fails',
          close() {
            throw new Error('close failed');
          },
        },
      ],
    });

    setGlobalLoggerRuntime(runtime);

    await expect(resetGlobalLoggerRuntime({ closePrevious: true })).rejects.toThrow('Logger close failed');
    expect(getLogger('after-reset')).toBeTruthy();
  });

  test('legacy top-level getLogger configures the global runtime once', async () => {
    const baseDir = join(tmpDir, 'legacy');
    const log = getLogger('legacy-app', {
      console: false,
      baseDir,
      files: [{ filename: 'out-%DATE%.log', level: 'debug' }],
    });

    log.info('legacy path');
    await getGlobalRuntimeFlush();

    expect(readLog(baseDir)).toContain('legacy path');
  });

  test('noopLogger is a reusable lightweight fallback', () => {
    expect(() => noopLogger.scope('anything').withContext({ requestId: 'r1' }).error('ignored')).not.toThrow();
  });
});

async function getGlobalRuntimeFlush() {
  const { getGlobalLoggerRuntime } = await import('../src/index');
  await getGlobalLoggerRuntime()?.flush();
}

test('delayed flush still delivers async failure; samples are bounded', async () => {
  const log = createLogger({ console: false, failurePolicy: 'throw-immediately', sinks: [{
    name: 'failed', async write() { throw new Error('offline'); },
  }] });
  for (let i = 0; i < 500; i++) log.info('record', i);
  await Bun.sleep(5);
  await expect(log.flush()).rejects.toThrow('offline');
  expect(log.runtime.failures.length).toBe(100);
  expect((await log.close()).ok).toBe(false);
});
