import { expect, test, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noopLogger } from '@nerax-ai/logger';
import { inspectPreparedPluginSource } from '../src/registry-source';
import { preparePluginDependencies } from '../src/supply/installer';

const manifest = {
  manifestVersion: 1 as const,
  id: 'cancel',
  name: 'cancel',
  version: '1.0.0',
  runtime: { main: 'index.ts' },
};

for (const cached of [false, true]) {
  test(`remote ${cached ? 'manifest probe' : 'tarball'} observes caller cancellation`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'nerax-cancel-'));
    if (cached) {
      mkdirSync(join(root, 'owner/repo'), { recursive: true });
      writeFileSync(join(root, 'owner/repo/manifest.json'), JSON.stringify(manifest));
    }
    const controller = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let received: AbortSignal | undefined;
    const fetchMock = spyOn(globalThis, 'fetch').mockImplementation(((_url: unknown, init: RequestInit) => {
      received = init.signal!;
      entered();
      return new Promise<Response>((_resolve, reject) =>
        received!.addEventListener('abort', () => reject(received!.reason), { once: true }),
      );
    }) as typeof fetch);
    const operation = inspectPreparedPluginSource(
      { type: 'github', ref: 'owner/repo', installArg: 'github:owner/repo' },
      {
        pluginsDir: root,
        subdirParts: [],
        remoteFetchTimeoutMs: 1000,
        signal: controller.signal,
      },
    ).catch((error) => error);
    try {
      await started;
      controller.abort(new Error('cancel request'));
      expect(received?.aborted).toBe(true);
      expect(await operation).toBe(controller.signal.reason);
      expect(readdirSync(root, { recursive: true }).some((entry) => String(entry).includes('.staging'))).toBe(false);
    } finally {
      controller.abort();
      fetchMock.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('custom dependency installer receives caller abort and finishes cleanup before returning', async () => {
  const controller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let cleaned = false;
  let observed: AbortSignal | undefined;
  const operation = preparePluginDependencies({
    sourceType: 'file',
    pluginDir: '/unused',
    manifest,
    sourceLabel: 'fixture',
    logger: noopLogger,
    installDependencies: true,
    customPreparationAuthorized: true,
    customToolingTrusted: true,
    signal: controller.signal,
    timeoutMs: 1000,
    async dependencyInstaller(_path, context) {
      observed = context.signal;
      entered();
      await new Promise<void>((resolve) =>
        context.signal.addEventListener(
          'abort',
          () => {
            cleaned = true;
            resolve();
          },
          { once: true },
        ),
      );
    },
  }).catch((error) => error);
  await started;
  controller.abort(new Error('cancel request'));
  expect(observed?.aborted).toBe(true);
  expect(await operation).toBe(controller.signal.reason);
  expect(cleaned).toBe(true);
});

test('Bun dependency installation kills and waits for the child on cancellation', async () => {
  const controller = new AbortController();
  let exit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    exit = resolve;
  });
  let killed = false;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const which = spyOn(Bun, 'which').mockReturnValue('/fixture/bun');
  const spawn = spyOn(Bun, 'spawn').mockImplementation((() => {
    entered();
    return {
      exited,
      stderr: new ReadableStream({
        start(c) {
          c.close();
        },
      }),
      kill() {
        killed = true;
        exit(137);
      },
    };
  }) as unknown as typeof Bun.spawn);
  try {
    const operation = preparePluginDependencies({
      sourceType: 'file',
      pluginDir: '/unused',
      manifest,
      sourceLabel: 'fixture',
      logger: noopLogger,
      installDependencies: true,
      signal: controller.signal,
      timeoutMs: 1000,
    }).catch((error) => error);
    await started;
    controller.abort(new Error('cancel request'));
    expect(await operation).toBe(controller.signal.reason);
    expect(killed).toBe(true);
  } finally {
    exit(0);
    which.mockRestore();
    spawn.mockRestore();
  }
});

test('custom installer timeout does not release staging while cooperative cleanup is running', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let aborted!: () => void;
  const cancelled = new Promise<void>((resolve) => {
    aborted = resolve;
  });
  let settled = false;
  const operation = preparePluginDependencies({
    sourceType: 'file',
    pluginDir: '/unused',
    manifest,
    sourceLabel: 'fixture',
    logger: noopLogger,
    installDependencies: true,
    customPreparationAuthorized: true,
    customToolingTrusted: true,
    timeoutMs: 5,
    async dependencyInstaller(_path, { signal }) {
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            aborted();
            resolve();
          },
          { once: true },
        ),
      );
      await held;
    },
  })
    .catch((error) => error)
    .finally(() => {
      settled = true;
    });
  try {
    await cancelled;
    await Bun.sleep(0);
    expect(settled).toBe(false);
  } finally {
    release();
  }
  expect((await operation).message).toContain('timed out');
});
