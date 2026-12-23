import { logLabel } from './locales/zh-CN';
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { createStorage, createStorageDir, getStorage, StorageError } from '../src/index';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'nerax-storage-test-'));
  process.env.XDG_CONFIG_HOME = join(tmpDir, 'config');
  process.env.XDG_DATA_HOME = join(tmpDir, 'data');
  process.env.XDG_CACHE_HOME = join(tmpDir, 'cache');
  process.env.XDG_STATE_HOME = join(tmpDir, 'state');
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.XDG_CONFIG_HOME;
  delete process.env.XDG_DATA_HOME;
  delete process.env.XDG_CACHE_HOME;
  delete process.env.XDG_STATE_HOME;
});

async function waitForFile(file: string, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function readProcessText(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return '';
  return await new Response(stream).text();
}

describe('createStorage', () => {
  test('paths resolve to xdg dirs with app name', () => {
    const s = createStorage('test-app');
    expect(s.config.path).toBe(join(tmpDir, 'config', 'test-app'));
    expect(s.data.path).toBe(join(tmpDir, 'data', 'test-app'));
    expect(s.cache.path).toBe(join(tmpDir, 'cache', 'test-app'));
    expect(s.state.path).toBe(join(tmpDir, 'state', 'test-app'));
  });

  test('allows simple portable app names', () => {
    const s = createStorage('my.app');
    expect(s.config.path).toBe(join(tmpDir, 'config', 'my.app'));
    expect(s.data.path).toBe(join(tmpDir, 'data', 'my.app'));
  });

  test('rejects unsafe app names before creating xdg directories', () => {
    const unsafeNames = [
      '',
      ' ',
      ' app',
      'app ',
      '../escape',
      'safe/../escape',
      'safe/app',
      'safe\\app',
      '/absolute',
      'C:\\absolute',
      'https://example.com/app',
      'a:b',
      'a?b',
      '@scope',
    ];

    for (const name of unsafeNames) {
      expect(() => createStorage(name)).toThrow(StorageError);
    }
    expect(existsSync(join(tmpDir, 'escape'))).toBe(false);
    expect(existsSync(join(tmpDir, 'data', 'safe'))).toBe(false);
  });

  test('read returns undefined for missing file', async () => {
    const s = createStorage('test-app');
    expect(await s.config.read('missing.txt')).toBeUndefined();
  });

  test('write then read', async () => {
    const s = createStorage('test-app');
    await s.config.write('hello.txt', 'world');
    expect(await s.config.read('hello.txt')).toBe('world');
  });

  test('createStorageDir creates a protected storage view for a raw directory', async () => {
    const dir = createStorageDir(join(tmpDir, 'custom-root'));
    await dir.updateJSON<Record<string, number>>('state.json', {}, (current) => ({
      ...current,
      count: 1,
    }));

    expect(await dir.readJSON('state.json')).toEqual({ count: 1 });
    await expect(dir.write('../escape.txt', 'nope')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
  });

  test('write creates nested directories', async () => {
    const s = createStorage('test-app');
    await s.data.write('a/b/c.txt', 'nested');
    expect(await s.data.read('a/b/c.txt')).toBe('nested');
  });

  test('writeJSON then readJSON', async () => {
    const s = createStorage('test-app');
    await s.cache.writeJSON('data.json', { x: 1 });
    expect(await s.cache.readJSON<{ x: number }>('data.json')).toEqual({ x: 1 });
  });

  test('readJSON returns undefined for missing file', async () => {
    const s = createStorage('test-app');
    expect(await s.state.readJSON('nope.json')).toBeUndefined();
  });

  test('readJSON throws a StorageError for corrupt JSON', async () => {
    const s = createStorage('test-app');
    await s.state.write('bad.json', '{{not-json');
    await expect(s.state.readJSON('bad.json')).rejects.toMatchObject({
      code: 'corrupt_json',
    });
  });

  test('rejects parent-directory traversal', async () => {
    const s = createStorage('test-app');
    await expect(s.config.write('../outside.txt', 'nope')).rejects.toBeInstanceOf(StorageError);
    expect(existsSync(join(tmpDir, 'config', 'outside.txt'))).toBe(false);
  });

  test('rejects normalized traversal aliases before resolving paths', async () => {
    const s = createStorage('test-app');

    await expect(s.config.write('safe/../victim.txt', 'nope')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    await expect(s.config.write('safe/./victim.txt', 'nope')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    expect(() => s.data.namespace('safe/../victim')).toThrow(StorageError);
    expect(() => s.data.namespace('safe/./victim')).toThrow(StorageError);
  });

  test('rejects empty path segment aliases before resolving paths', async () => {
    const s = createStorage('test-app');

    await expect(s.config.write('safe//victim.txt', 'nope')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    await expect(s.config.write('safe/victim.txt/', 'nope')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    await expect(s.config.updateJSON<Record<string, number>>('safe//state.json', {}, (current) => current)).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    expect(() => s.data.namespace('plugins//plugin-a')).toThrow(StorageError);
    expect(() => s.data.namespace('plugins/plugin-a/')).toThrow(StorageError);
  });

  test('rejects absolute paths', async () => {
    const s = createStorage('test-app');
    await expect(s.config.write(join(tmpDir, 'outside.txt'), 'nope')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    expect(existsSync(join(tmpDir, 'outside.txt'))).toBe(false);
  });

  test('rejects writes through a symlinked parent outside the root', async () => {
    const s = createStorage('test-app');
    const outside = join(tmpDir, 'outside');
    mkdirSync(outside, { recursive: true });
    mkdirSync(s.config.path, { recursive: true });
    symlinkSync(outside, join(s.config.path, 'linked'), 'dir');

    await expect(s.config.write('linked/escape.txt', 'nope')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    expect(existsSync(join(outside, 'escape.txt'))).toBe(false);
  });

  test('rejects nested writes through a symlinked ancestor without creating outside dirs', async () => {
    const s = createStorage('test-app');
    const outside = join(tmpDir, 'outside-nested');
    mkdirSync(outside, { recursive: true });
    mkdirSync(s.config.path, { recursive: true });
    symlinkSync(outside, join(s.config.path, 'linked'), 'dir');

    await expect(s.config.write('linked/sub/escape.txt', 'nope')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    expect(existsSync(join(outside, 'sub'))).toBe(false);
  });

  test('rejects writes through a symlinked namespace outside the root', async () => {
    const s = createStorage('test-app');
    const outside = join(tmpDir, 'outside-namespace');
    mkdirSync(outside, { recursive: true });
    mkdirSync(s.data.path, { recursive: true });
    symlinkSync(outside, join(s.data.path, 'linked-plugin'), 'dir');

    expect(() => s.data.namespace('linked-plugin')).toThrow(StorageError);
    expect(existsSync(join(outside, 'state.json'))).toBe(false);
  });

  test('rejects symlinked namespace ancestors without creating outside dirs', () => {
    const s = createStorage('test-app');
    const outside = join(tmpDir, 'outside-namespace-nested');
    mkdirSync(outside, { recursive: true });
    mkdirSync(s.data.path, { recursive: true });
    symlinkSync(outside, join(s.data.path, 'linked-plugin'), 'dir');

    expect(() => s.data.namespace('linked-plugin/sub')).toThrow(StorageError);
    expect(existsSync(join(outside, 'sub'))).toBe(false);
  });

  test('rejects reads through symlinked files outside the root', async () => {
    const s = createStorage('test-app');
    const outside = join(tmpDir, 'outside-read.txt');
    writeFileSync(outside, JSON.stringify({ secret: true }), 'utf8');
    mkdirSync(s.config.path, { recursive: true });
    symlinkSync(outside, join(s.config.path, 'linked.json'), 'file');

    await expect(s.config.read('linked.json')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    await expect(s.config.readJSON('linked.json')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
  });

  test('rejects windows-style absolute paths', async () => {
    const s = createStorage('test-app');
    await expect(s.config.write('C:\\outside.txt', 'nope')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
  });

  test('writeJSON overwrites existing documents completely', async () => {
    const s = createStorage('test-app');
    await s.config.writeJSON('settings.json', { old: true });
    await s.config.writeJSON('settings.json', { next: true });
    expect(await s.config.readJSON('settings.json')).toEqual({ next: true });
  });

  test('updateJSON creates and updates a document safely', async () => {
    const s = createStorage('test-app');
    const first = await s.data.updateJSON<Record<string, number>>('state.json', {}, (current) => ({
      ...current,
      a: 1,
    }));
    const second = await s.data.updateJSON<Record<string, number>>('state.json', {}, (current) => ({
      ...current,
      b: 2,
    }));

    expect(first).toEqual({ a: 1 });
    expect(second).toEqual({ a: 1, b: 2 });
    expect(await s.data.readJSON('state.json')).toEqual({ a: 1, b: 2 });
  });

  test('updateJSON awaits lazy defaults only when the document is missing', async () => {
    const s = createStorage('test-app');
    let defaultCalls = 0;

    const first = await s.data.updateJSON<Record<string, number>>(
      'lazy-default.json',
      async () => {
        defaultCalls += 1;
        return { seed: 1 };
      },
      (current) => ({ ...current, first: 1 }),
    );
    const second = await s.data.updateJSON<Record<string, number>>(
      'lazy-default.json',
      async () => {
        defaultCalls += 1;
        return { seed: 99 };
      },
      (current) => ({ ...current, second: 2 }),
    );

    expect(defaultCalls).toBe(1);
    expect(first).toEqual({ seed: 1, first: 1 });
    expect(second).toEqual({ seed: 1, first: 1, second: 2 });
    expect(await s.data.readJSON('lazy-default.json')).toEqual({ seed: 1, first: 1, second: 2 });
  });

  test('updateJSON coordinates concurrent updates to the same document', async () => {
    const s1 = createStorage('test-app');
    const s2 = createStorage('test-app');

    await Promise.all([
      s1.data.updateJSON<Record<string, number>>('concurrent.json', {}, (current) => ({
        ...current,
        a: 1,
      })),
      s2.data.updateJSON<Record<string, number>>('concurrent.json', {}, (current) => ({
        ...current,
        b: 2,
      })),
    ]);

    expect(await s1.data.readJSON('concurrent.json')).toEqual({ a: 1, b: 2 });
  });

  test('updateJSON accepts default objects with a defaultValue property', async () => {
    const s = createStorage('test-app');
    const result = await s.data.updateJSON<{ defaultValue: string; other: boolean }>(
      'object-default.json',
      { defaultValue: 'domain', other: true },
      (current) => current,
    );

    expect(result).toEqual({ defaultValue: 'domain', other: true });
    expect(await s.data.readJSON('object-default.json')).toEqual({ defaultValue: 'domain', other: true });
  });

  test('updateJSON accepts default objects with only a defaultValue property', async () => {
    const s = createStorage('test-app');
    const result = await s.data.updateJSON<{ defaultValue: string }>(
      'default-value-object.json',
      { defaultValue: 'domain' },
      (current) => current,
    );

    expect(result).toEqual({ defaultValue: 'domain' });
    expect(await s.data.readJSON('default-value-object.json')).toEqual({ defaultValue: 'domain' });
  });

  test('updateJSON accepts default objects with timeout-like domain fields', async () => {
    const s = createStorage('test-app');
    const result = await s.data.updateJSON<{ timeoutMs: number; staleMs: number }>(
      'timeout-domain-object.json',
      { timeoutMs: 123, staleMs: 456 },
      (current) => current,
    );

    expect(result).toEqual({ timeoutMs: 123, staleMs: 456 });
    expect(await s.data.readJSON('timeout-domain-object.json')).toEqual({ timeoutMs: 123, staleMs: 456 });
  });

  test('updateJSON accepts explicit lock options as a fourth argument', async () => {
    const s = createStorage('test-app');
    const result = await s.data.updateJSON<Record<string, number>>(
      'options-default.json',
      { a: 1 },
      (current) => ({ ...current, b: 2 }),
      { timeoutMs: 1_000 },
    );

    expect(result).toEqual({ a: 1, b: 2 });
  });

  test('updateJSON timeout includes same-process queue wait', async () => {
    const s = createStorage('test-app');
    let releaseBlocker!: () => void;
    let markBlockerReady!: () => void;
    const blockerReady = new Promise<void>((resolve) => {
      markBlockerReady = resolve;
    });
    const blocker = s.data.updateJSON<Record<string, number>>(
      'queued.json',
      {},
      async (current) => {
        markBlockerReady();
        await new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        });
        return { ...current, blocker: 1 };
      },
      { timeoutMs: 1_000 },
    );
    await blockerReady;

    await expect(
      s.data.updateJSON<Record<string, number>>(
        'queued.json',
        {},
        (current) => ({ ...current, queued: 1 }),
        { timeoutMs: 30 },
      ),
    ).rejects.toMatchObject({
      code: 'lock_timeout',
    });

    releaseBlocker();
    await expect(blocker).resolves.toEqual({ blocker: 1 });
  });

  test('updateJSON rejects same-file reentry instead of deadlocking', async () => {
    const s = createStorage('test-app');

    await expect(
      s.data.updateJSON<Record<string, number>>(
        'reentrant.json',
        {},
        async (current) => {
          await s.data.updateJSON<Record<string, number>>(
            'reentrant.json',
            {},
            (nested) => ({ ...nested, nested: 1 }),
            { timeoutMs: 1_000 },
          );
          return { ...current, outer: 1 };
        },
        { timeoutMs: 1_000 },
      ),
    ).rejects.toMatchObject({
      code: 'lock_timeout',
    });

    expect(await s.data.readJSON('reentrant.json')).toBeUndefined();
  });

  test('updateJSON times out while a fresh lock is held', async () => {
    const s = createStorage('test-app');
    mkdirSync(s.data.path, { recursive: true });
    writeFileSync(join(s.data.path, 'locked.json.lock'), JSON.stringify({ token: 'held' }), 'utf8');

    await expect(
      s.data.updateJSON<Record<string, number>>('locked.json', {}, (current) => current, {
        timeoutMs: 30,
        staleMs: 10_000,
      }),
    ).rejects.toMatchObject({
      code: 'lock_timeout',
    });
  });

  test('updateJSON reclaims stale locks', async () => {
    const s = createStorage('test-app');
    mkdirSync(s.data.path, { recursive: true });
    const lockPath = join(s.data.path, 'stale.json.lock');
    writeFileSync(lockPath, JSON.stringify({ token: 'stale' }), 'utf8');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);

    const result = await s.data.updateJSON<Record<string, number>>(
      'stale.json',
      {},
      (current) => ({ ...current, ok: 1 }),
      { timeoutMs: 1_000, staleMs: 10 },
    );

    expect(result).toEqual({ ok: 1 });
    expect(await s.data.readJSON('stale.json')).toEqual({ ok: 1 });
  });

  test('updateJSON does not reclaim stale locks unless staleMs is explicit', async () => {
    const s = createStorage('test-app');
    mkdirSync(s.data.path, { recursive: true });
    const lockPath = join(s.data.path, 'default-stale.json.lock');
    writeFileSync(lockPath, JSON.stringify({ token: 'stale' }), 'utf8');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);

    await expect(
      s.data.updateJSON<Record<string, number>>(
        'default-stale.json',
        {},
        (current) => ({ ...current, ok: 1 }),
        { timeoutMs: 30 },
      ),
    ).rejects.toMatchObject({
      code: 'lock_timeout',
    });
    expect(existsSync(lockPath)).toBe(true);
  });

  test('updateJSON does not reclaim stale symlink lock paths outside the root', async () => {
    const s = createStorage('test-app');
    mkdirSync(s.data.path, { recursive: true });
    const outsideLockTarget = join(tmpDir, 'outside-lock-target.json');
    writeFileSync(outsideLockTarget, JSON.stringify({ token: 'outside' }), 'utf8');
    const old = new Date(Date.now() - 60_000);
    utimesSync(outsideLockTarget, old, old);
    symlinkSync(outsideLockTarget, join(s.data.path, 'symlink-lock.json.lock'));

    await expect(
      s.data.updateJSON<Record<string, number>>(
        'symlink-lock.json',
        {},
        (current) => ({ ...current, ok: 1 }),
        { timeoutMs: 80, staleMs: 10 },
      ),
    ).rejects.toMatchObject({
      code: 'unsafe_path',
    });

    expect(readFileSync(outsideLockTarget, 'utf8')).toBe(JSON.stringify({ token: 'outside' }));
    expect(existsSync(outsideLockTarget)).toBe(true);
  });

  test('updateJSON does not reap an active long-running lock', async () => {
    const s = createStorage('test-app');
    mkdirSync(s.data.path, { recursive: true });
    const lockPath = join(s.data.path, 'active-lock.json.lock');
    writeFileSync(lockPath, JSON.stringify({ token: 'active' }), 'utf8');
    const heartbeat = setInterval(() => {
      const now = new Date();
      utimesSync(lockPath, now, now);
    }, 25);

    try {
      await expect(
        createStorage('test-app').data.updateJSON<Record<string, number>>(
          'active-lock.json',
          {},
          (current) => ({ ...current, contender: 1 }),
          { timeoutMs: 250, staleMs: 120 },
        ),
      ).rejects.toMatchObject({
        code: 'lock_timeout',
      });

      expect(existsSync(lockPath)).toBe(true);
    } finally {
      clearInterval(heartbeat);
    }
  });

  test('updateJSON lock coordination works across processes', async () => {
    const readyFile = join(tmpDir, 'child-ready');
    const env = {
      ...process.env,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME!,
      NERAX_READY_FILE: readyFile,
    };
    const holder = Bun.spawn(
      [
        'bun',
        '-e',
        `
          import { createStorage } from './packages/storage/src/index.ts';
          import { writeFileSync } from 'fs';
          const storage = createStorage('test-app');
          await storage.data.updateJSON('cross-process.json', {}, async (current) => {
            writeFileSync(process.env.NERAX_READY_FILE, 'ready');
            await new Promise((resolve) => setTimeout(resolve, 250));
            return { ...current, holder: 1 };
          }, { timeoutMs: 1_000 });
        `,
      ],
      { cwd: process.cwd(), env, stdout: 'pipe', stderr: 'pipe' },
    );

    await waitForFile(readyFile);
    const contender = Bun.spawn(
      [
        'bun',
        '-e',
        `
          import { createStorage } from './packages/storage/src/index.ts';
          const storage = createStorage('test-app');
          try {
            await storage.data.updateJSON('cross-process.json', {}, (current) => ({ ...current, contender: 1 }), {
              timeoutMs: 50,
            });
            console.log('unexpected-success');
            process.exit(2);
          } catch (error) {
            console.log(error?.code ?? error?.message ?? String(error));
            process.exit(error?.code === 'lock_timeout' ? 0 : 1);
          }
        `,
      ],
      { cwd: process.cwd(), env, stdout: 'pipe', stderr: 'pipe' },
    );

    const contenderExit = await contender.exited;
    const contenderOutput = await readProcessText(contender.stdout);
    const contenderError = await readProcessText(contender.stderr);
    expect(contenderExit).toBe(0);
    expect(contenderOutput).toContain('lock_timeout');
    expect(contenderError).toBe('');

    const holderExit = await holder.exited;
    const holderError = await readProcessText(holder.stderr);
    expect(holderExit).toBe(0);
    expect(holderError).toBe('');
    expect(await createStorage('test-app').data.readJSON('cross-process.json')).toEqual({ holder: 1 });
  });

  test('namespace scopes operations under a contained subdirectory', async () => {
    const s = createStorage('test-app');
    const pluginA = s.data.namespace('plugins').namespace('@scope/plugin-a');
    const pluginB = s.data.namespace('plugins').namespace('@scope/plugin-b');

    await pluginA.writeJSON('state.json', { a: true });
    await pluginB.writeJSON('state.json', { b: true });

    expect(await pluginA.readJSON('state.json')).toEqual({ a: true });
    expect(await pluginB.readJSON('state.json')).toEqual({ b: true });
    expect(() => s.data.namespace('../escape')).toThrow(StorageError);
  });

  test('namespace creates its scoped directory for raw path interop', () => {
    const s = createStorage('test-app');
    const database = s.data.namespace('database');

    expect(existsSync(database.path)).toBe(true);
  });

  test('namespace rejects same-root symlink escapes into another namespace', async () => {
    const s = createStorage('test-app');
    const pluginA = s.data.namespace('plugins').namespace('plugin-a');
    const pluginB = s.data.namespace('plugins').namespace('plugin-b');
    await pluginB.writeJSON('state.json', { owner: 'plugin-b' });
    symlinkSync(pluginB.path, join(pluginA.path, 'linked'), 'dir');

    await expect(pluginA.readJSON('linked/state.json')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    await expect(pluginA.writeJSON('linked/state.json', { owner: 'plugin-a' })).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    await expect(
      pluginA.updateJSON<Record<string, string>>('linked/state.json', {}, () => ({ owner: 'plugin-a' })),
    ).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    await expect(pluginA.append('linked/events.log', 'nope\n')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    await expect(pluginA.delete('linked/state.json')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    expect(await pluginB.readJSON('state.json')).toEqual({ owner: 'plugin-b' });
  });

  test('namespace rejects same-root symlink targets during namespace creation', () => {
    const s = createStorage('test-app');
    const plugins = s.data.namespace('plugins');
    const pluginB = plugins.namespace('plugin-b');

    symlinkSync(pluginB.path, join(plugins.path, 'plugin-a'), 'dir');

    expect(() => plugins.namespace('plugin-a')).toThrow(StorageError);
    expect(() => plugins.namespace('plugin-a/sub')).toThrow(StorageError);
  });

  test('namespace rejects unsupported characters instead of colliding', () => {
    const s = createStorage('test-app');

    expect(() => s.data.namespace('a:b')).toThrow(StorageError);
    expect(() => s.data.namespace('a?b')).toThrow(StorageError);
  });

  test('append preserves complete records', async () => {
    const s = createStorage('test-app');
    await Promise.all([
      s.state.append('events/log.txt', 'one\n'),
      s.state.append('events/log.txt', 'two\n'),
    ]);

    const lines = readFileSync(join(s.state.path, 'events', 'log.txt'), 'utf8')
      .trim()
      .split('\n')
      .sort();
    expect(lines).toEqual(['one', 'two']);
  });

  test('append does not reclaim stale locks unless staleMs is explicit', async () => {
    const s = createStorage('test-app');
    mkdirSync(join(s.state.path, 'events'), { recursive: true });
    const lockPath = join(s.state.path, 'events', 'stale.log.lock');
    writeFileSync(lockPath, JSON.stringify({ token: 'stale' }), 'utf8');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);

    await expect(s.state.append('events/stale.log', 'nope\n', { timeoutMs: 30 })).rejects.toMatchObject({
      code: 'lock_timeout',
    });
    expect(existsSync(lockPath)).toBe(true);
  });

  test('append can explicitly reclaim stale locks', async () => {
    const s = createStorage('test-app');
    mkdirSync(join(s.state.path, 'events'), { recursive: true });
    const lockPath = join(s.state.path, 'events', 'recover.log.lock');
    writeFileSync(lockPath, JSON.stringify({ token: 'stale' }), 'utf8');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);

    await s.state.append('events/recover.log', 'ok\n', { timeoutMs: 1_000, staleMs: 10 });

    expect(readFileSync(join(s.state.path, 'events', 'recover.log'), 'utf8')).toBe('ok\n');
    expect(existsSync(lockPath)).toBe(false);
  });

  test('append rejects symlinked files outside the root', async () => {
    const s = createStorage('test-app');
    const outside = join(tmpDir, 'append-outside.txt');
    writeFileSync(outside, 'keep\n', 'utf8');
    mkdirSync(join(s.state.path, 'events'), { recursive: true });
    symlinkSync(outside, join(s.state.path, 'events', 'log.txt'), 'file');

    await expect(s.state.append('events/log.txt', 'nope\n')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    expect(readFileSync(outside, 'utf8')).toBe('keep\n');
  });

  test('delete removes file', async () => {
    const s = createStorage('test-app');
    await s.config.write('del.txt', 'bye');
    await s.config.delete('del.txt');
    expect(await s.config.read('del.txt')).toBeUndefined();
  });

  test('delete is a no-op for missing file', async () => {
    const s = createStorage('test-app');
    await expect(s.config.delete('ghost.txt')).resolves.toBeUndefined();
  });

  test('delete rejects unsafe paths', async () => {
    const s = createStorage('test-app');
    writeFileSync(join(tmpDir, 'outside-delete.txt'), 'keep', 'utf8');
    await expect(s.config.delete('../../outside-delete.txt')).rejects.toMatchObject({
      code: 'unsafe_path',
    });
    expect(readFileSync(join(tmpDir, 'outside-delete.txt'), 'utf8')).toBe('keep');
  });
});

describe('getStorage', () => {
  test('returns same instance for same appName', () => {
    expect(getStorage('my-app')).toBe(getStorage('my-app'));
  });
});

test('a detached child can reacquire after release, but the active updater cannot', async () => {
  const dir = createStorageDir(tmpDir);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let child!: Promise<number>;
  await dir.updateJSON('n', 0, async value => {
    child = gate.then(() => dir.updateJSON('n', 0, n => n + 1));
    await expect(dir.updateJSON('n', 0, n => n)).rejects.toThrow('Reentrant');
    return value + 1;
  });
  release();
  expect(await child).toBe(2);
});

test('writeJSON and delete serialize behind a pending updater', async () => {
  const dir = createStorageDir(tmpDir);
  for (const deleting of [false, true]) {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const change = dir.updateJSON('n', 0, async () => { entered(); await gate; return 1; });
    await started;
    const other = deleting ? dir.delete('n') : dir.writeJSON('n', 3);
    await Bun.sleep(15);
    release();
    await Promise.all([change, other]);
    expect(await dir.readJSON('n')).toBe(deleting ? undefined : 3);
  }
});

test('rotation observes byte length and never moves or replaces symbolic links', async () => {
  const dir = createStorageDir(tmpDir);
  await dir.write('log', logLabel);
  expect(await dir.size('log')).toBe(6);
  symlinkSync(join(tmpDir, 'log'), join(tmpDir, 'alias'));
  await expect(dir.size('alias')).rejects.toThrow();
  await expect(dir.move('log', 'alias')).rejects.toThrow();
  await expect(dir.move('alias', 'out')).rejects.toThrow();
  expect(await dir.move('log', 'log.1')).toBe(true);
  expect(await dir.read('log.1')).toBe(logLabel);
});
