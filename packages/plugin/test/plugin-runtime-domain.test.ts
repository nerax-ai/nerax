import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getStorage } from '@nerax-ai/storage';
import {
  MemoryPluginSecretsBackend,
  PluginRuntimeDomain,
  PluginRegistry,
  createMemoryPluginRuntimeDomain,
  createFilesystemPluginRegistry,
  deriveRuntimeDomainPaths,
  resolveRuntimeDomainIdentity,
  resolveRuntimeDomainOrphanCleanup,
} from '../src/index';
import { MemorySupplyStateStore } from '../src/supply/state-store';

const roots: string[] = [];
const xdgKeys = ['XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME'] as const;
let previousXdg: Partial<Record<(typeof xdgKeys)[number], string | undefined>> | undefined;

afterEach(() => {
  if (previousXdg) {
    for (const key of xdgKeys) {
      const value = previousXdg[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    previousXdg = undefined;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('plugin runtime domains', () => {
  test('restart restores enabled plugins before start resolves, without reseeding or activating observers', async () => {
    const domain = createMemoryPluginRuntimeDomain({
      root: temporaryRoot(), runtimeDomainId: 'restart', secretsBackend: new MemoryPluginSecretsBackend('test'),
    });
    const starts: string[] = [];
    const first = new PluginRegistry({ domain });
    await first.start();
    for (const id of ['enabled', 'disabled']) {
      const change = await first.register({
        manifest: { manifestVersion: 1, id, name: id, version: '1.0.0', runtime: { main: 'inline' } },
        setup() { starts.push(id); },
      }, { enabled: id === 'enabled' });
      if (!change.accepted) throw Error('registration rejected');
      await change.operation.wait();
    }
    const revision = (await first.snapshot()).desiredRevision;
    await first.close();
    starts.length = 0;
    const observer = new PluginRegistry({ domain, managerOptions: { readOnly: true } });
    const writer = new PluginRegistry({ domain, managerOptions: { reconcileIntervalMs: 0 } });
    try {
      await observer.start();
      expect(starts).toEqual([]);
      await Promise.all([writer.start(), writer.start()]);
      expect(starts).toEqual(['enabled']);
      expect((await writer.snapshot()).desiredRevision).toBe(revision);
    } finally {
      await observer.close();
      await writer.close();
    }
  });

  test('isolates every mutable resource by runtimeDomainId and excludes a second writer', async () => {
    const root = temporaryRoot();
    const firstDomain = createMemoryPluginRuntimeDomain({
      runtimeDomainId: 'domain-a',
      root: join(root, 'a'),
      secretsBackend: new MemoryPluginSecretsBackend('test-memory'),
    });
    const secondDomain = createMemoryPluginRuntimeDomain({
      runtimeDomainId: 'domain-b',
      root: join(root, 'b'),
      secretsBackend: new MemoryPluginSecretsBackend('test-memory'),
    });
    const first = new PluginRegistry({ domain: firstDomain });
    const conflicting = new PluginRegistry({ domain: firstDomain });
    const second = new PluginRegistry({ domain: secondDomain });

    const plugin = {
      manifest: {
        manifestVersion: 1 as const,
        id: 'domain.plugin',
        name: 'Domain plugin',
        version: '1.0.0',
        runtime: { main: 'index.ts' },
        contributes: { command: [{ id: 'read', executable: true }] },
      },
      async setup(ctx: Parameters<Parameters<typeof first.register>[0]['setup']>[0]) {
        await ctx.storage.set('value', ctx.pluginId + ':' + ctx.generation);
        ctx.bind({
          type: 'command',
          id: 'read',
          factory: async () => ctx.storage.get('value'),
        });
      },
    };

    await first.start();
    await expect(conflicting.start()).rejects.toThrow('domain-a');
    await second.start();
    const firstMutation = await first.register(plugin, { enabled: true });
    const secondMutation = await second.register(plugin, { enabled: true });
    if (!firstMutation.accepted || !secondMutation.accepted) throw new Error('domain setup rejected');
    await firstMutation.operation.wait();
    await secondMutation.operation.wait();

    const firstLease = await first.resolveContribution('domain.plugin', 'command', 'read');
    const secondLease = await second.resolveContribution('domain.plugin', 'command', 'read');
    const firstContext = hostContext();
    const secondContext = hostContext();
    expect(await firstLease.invoke({}, firstContext)).toBe('domain.plugin:1');
    expect(await secondLease.invoke({}, secondContext)).toBe('domain.plugin:1');
    expect(firstDomain.paths).not.toEqual(secondDomain.paths);

    await first.close();
    await second.close();
  });

  test('Host filesystem composition derives storage, settings, secrets, cache, and leases from one domain id', async () => {
    isolateXdgStorage();
    const appName = `nerax-plugin-domain-test-${process.pid}-${Date.now()}`;
    const storage = getStorage(appName);
    roots.push(storage.data.path, storage.config.path, storage.cache.path, storage.state.path);
    const backend = new MemoryPluginSecretsBackend('host-memory');
    const first = createFilesystemPluginRegistry({
      appName,
      runtimeDomainId: 'host-domain-a',
      secretsBackend: backend,
      installDependencies: false,
    });
    const second = createFilesystemPluginRegistry({
      appName,
      runtimeDomainId: 'host-domain-b',
      secretsBackend: backend,
      installDependencies: false,
    });
    const plugin = (label: string) => ({
      manifest: {
        manifestVersion: 1 as const,
        id: 'host.domain.plugin',
        name: 'Host domain plugin',
        version: '1.0.0',
        runtime: { main: 'index.ts' },
        contributes: { command: [{ id: 'read', executable: true }] },
      },
      async setup(ctx: Parameters<Parameters<typeof first.register>[0]['setup']>[0]) {
        await ctx.storage.set('domain', `storage-${label}`);
        await ctx.settings.set('domain', `settings-${label}`);
        await ctx.secrets.set('domain', `secret-${label}`);
        await ctx.cache.set('domain', `cache-${label}`);
        ctx.bind({
          type: 'command',
          id: 'read',
          factory: async () => [
            await ctx.storage.get('domain'),
            await ctx.settings.get('domain'),
            await ctx.secrets.get('domain'),
            await ctx.cache.get('domain'),
          ],
        });
      },
    });

    await first.start();
    await second.start();
    const firstMutation = await first.register(plugin('a'), { enabled: true });
    const secondMutation = await second.register(plugin('b'), { enabled: true });
    if (!firstMutation.accepted || !secondMutation.accepted) throw new Error('host domain registration rejected');
    await firstMutation.operation.wait();
    await secondMutation.operation.wait();
    expect(
      await (await first.resolveContribution('host.domain.plugin', 'command', 'read')).invoke({}, hostContext()),
    ).toEqual(['storage-a', 'settings-a', 'secret-a', 'cache-a']);
    expect(
      await (await second.resolveContribution('host.domain.plugin', 'command', 'read')).invoke({}, hostContext()),
    ).toEqual(['storage-b', 'settings-b', 'secret-b', 'cache-b']);
    await first.close();
    await second.close();
  });

  test('loads audited filesystem plugins beside Host peer dependencies when a runtime cache is provided', async () => {
    isolateXdgStorage();
    const hostRoot = temporaryRoot();
    const nodeModules = join(hostRoot, 'node_modules');
    const peerPackage = join(nodeModules, 'host-contract');
    mkdirSync(peerPackage, { recursive: true });
    writeFileSync(
      join(peerPackage, 'package.json'),
      JSON.stringify({
        name: 'host-contract',
        version: '1.0.0',
        type: 'module',
        exports: './index.js',
      }),
      'utf8',
    );
    writeFileSync(join(peerPackage, 'index.js'), "export const contractValue = 'shared-host-contract';\n", 'utf8');

    const source = temporaryRoot();
    writeFileSync(
      join(source, 'manifest.json'),
      JSON.stringify({
        manifestVersion: 1,
        id: 'host.peer.plugin',
        name: 'Host peer plugin',
        version: '1.0.0',
        runtime: { main: 'index.js' },
        contributes: { command: [{ id: 'read', executable: true }] },
      }),
      'utf8',
    );
    writeFileSync(
      join(source, 'index.js'),
      "import { contractValue } from 'host-contract';\nexport default { setup(ctx) { ctx.bind({ type: 'command', id: 'read', factory: () => contractValue }); } };\n",
      'utf8',
    );

    const registry = createFilesystemPluginRegistry({
      appName: `nerax-plugin-host-peer-${process.pid}-${Date.now()}`,
      runtimeDomainId: 'host-peer-domain',
      secretsBackend: new MemoryPluginSecretsBackend('host-peer-memory'),
      installDependencies: false,
      runtimeCacheDir: join(nodeModules, '.nerax-runtime-cache'),
    });
    await registry.start();
    const installed = await registry.install(`file:${source}`, { enabled: true });
    if (!installed.accepted) throw new Error('host peer install rejected');

    expect((await installed.operation.wait()).status).toBe('succeeded');
    expect(
      await (await registry.resolveContribution('host.peer.plugin', 'command', 'read')).invoke({}, hostContext()),
    ).toBe('shared-host-contract');
    await registry.close();
  });

  test('routes external generations through the Host wrapper without invoking the ambient loader', async () => {
    isolateXdgStorage();
    const appName = `nerax-plugin-external-wrapper-${process.pid}-${Date.now()}`;
    const storage = getStorage(appName);
    roots.push(storage.data.path, storage.config.path, storage.cache.path, storage.state.path);
    const source = temporaryRoot();
    const manifestPath = join(source, 'manifest.json');
    const writeVersion = (version: string) => {
      writeFileSync(
        manifestPath,
        JSON.stringify({
          manifestVersion: 1,
          id: 'external.worker.plugin',
          name: 'External worker plugin',
          version,
          runtime: { main: 'index.js' },
          contributes: { command: [{ id: 'read', executable: true }] },
        }),
        'utf8',
      );
      writeFileSync(
        join(source, 'index.js'),
        "throw new Error('ambient loader must never import third-party code');\n",
        'utf8',
      );
    };
    writeVersion('1.0.0');
    let ambientLoads = 0;
    const activations: string[] = [];
    const unloads: string[] = [];
    const registry = createFilesystemPluginRegistry({
      appName,
      runtimeDomainId: 'external-wrapper-domain',
      secretsBackend: new MemoryPluginSecretsBackend('external-wrapper-memory'),
      installDependencies: false,
      wrapExternalCandidateLoader: (ambient) => async (desired, signal, context) => {
        if (desired.id !== 'external.worker.plugin') {
          ambientLoads++;
          return ambient(desired, signal, context);
        }
        if (desired.version === '2.0.0') throw new Error('worker replacement activation failed');
        const generation = `${desired.version}@${context.generation}`;
        activations.push(generation);
        return {
          setup(runtime) {
            runtime.defer(() => void unloads.push(generation), 'restricted-worker-unload');
            runtime.bind({ type: 'command', id: 'read', factory: () => generation });
          },
        };
      },
    });

    await registry.start();
    const installed = await registry.install(`file:${source}`, { enabled: true });
    if (!installed.accepted) throw new Error('external install rejected');
    expect((await installed.operation.wait()).status).toBe('succeeded');
    expect(
      await (await registry.resolveContribution('external.worker.plugin', 'command', 'read')).invoke({}, hostContext()),
    ).toBe('1.0.0@1');

    writeVersion('2.0.0');
    const failedRefresh = await registry.refresh('external.worker.plugin');
    if (!failedRefresh.accepted) throw new Error('external refresh rejected');
    await failedRefresh.operation.wait();
    expect((await registry.snapshot()).plugins['external.worker.plugin']).toMatchObject({
      state: 'active',
      generation: 1,
    });
    expect(
      await (await registry.resolveContribution('external.worker.plugin', 'command', 'read')).invoke({}, hostContext()),
    ).toBe('1.0.0@1');
    expect(unloads).toEqual([]);

    writeVersion('3.0.0');
    const refreshed = await registry.refresh('external.worker.plugin');
    if (!refreshed.accepted) throw new Error('external refresh rejected');
    expect((await refreshed.operation.wait()).status).toBe('succeeded');
    expect(
      await (await registry.resolveContribution('external.worker.plugin', 'command', 'read')).invoke({}, hostContext()),
    ).toBe('3.0.0@3');
    expect(unloads).toEqual(['1.0.0@1']);

    const disabled = await registry.disable('external.worker.plugin');
    if (!disabled.accepted) throw new Error('external disable rejected');
    expect((await disabled.operation.wait()).status).toBe('succeeded');
    expect(unloads).toEqual(['1.0.0@1', '3.0.0@3']);

    const enabled = await registry.enable('external.worker.plugin');
    if (!enabled.accepted) throw new Error('external enable rejected');
    expect((await enabled.operation.wait()).status).toBe('succeeded');
    const active = await registry.snapshot();
    expect(active.plugins['external.worker.plugin']).toMatchObject({ state: 'active', generation: 4 });

    const uninstalled = await registry.uninstall('external.worker.plugin');
    if (!uninstalled.accepted) throw new Error('external uninstall rejected');
    expect((await uninstalled.operation.wait()).status).toBe('succeeded');
    expect(unloads).toEqual(['1.0.0@1', '3.0.0@3', '3.0.0@4']);
    expect(activations).toEqual(['1.0.0@1', '3.0.0@3', '3.0.0@4']);
    expect(ambientLoads).toBe(0);
    await registry.close();
  });

  test('restores an enabled legacy artifact before activation and survives source removal', async () => {
    isolateXdgStorage();
    const appName = `nerax-legacy-enabled-${process.pid}-${Date.now()}`;
    const storage = getStorage(appName);
    roots.push(storage.data.path, storage.config.path, storage.cache.path, storage.state.path);
    const source = temporaryRoot();
    const manifest = {
      manifestVersion: 1,
      id: 'legacy.enabled',
      name: 'legacy',
      version: '1.0.0',
      runtime: { main: 'index.ts' },
      config: { fields: [{ name: 'value', type: 'string' }] },
      contributes: { command: { id: 'read', executable: true } },
    };
    writeFileSync(join(source, 'manifest.json'), JSON.stringify(manifest));
    writeFileSync(
      join(source, 'index.ts'),
      "export default { setup(ctx) { ctx.bind({ type: 'command', id: 'read', factory: () => ctx.configuration.value }); } };\n",
    );
    await storage.data.namespace('plugin-state').writeJSON('installed.json', {
      'old-package': {
        manifest,
        enabled: true,
        config: { value: 'migrated' },
        source: { type: 'file', ref: source, installArg: source },
      },
    });
    const options = {
      appName,
      runtimeDomainId: 'legacy-enabled',
      secretsBackend: new MemoryPluginSecretsBackend('legacy'),
      installDependencies: false,
    };
    for (let run = 0; run < 2; run++) {
      const registry = createFilesystemPluginRegistry(options);
      try {
        await registry.start();
        const reconcile = await registry.retry('legacy.enabled');
        if (!reconcile.accepted) throw new Error('reconcile rejected');
        await reconcile.operation.wait();
        const snapshot = await registry.snapshot();
        expect(snapshot.plugins['legacy.enabled']?.state).toBe('active');
        expect(
          await (await registry.resolveContribution('legacy.enabled', 'command', 'read')).invoke({}, hostContext()),
        ).toBe('migrated');
      } finally {
        await registry.close();
      }
      if (run === 0) rmSync(source, { recursive: true, force: true });
    }
  });

  test('imports the former app-level state and resource namespaces exactly once', async () => {
    isolateXdgStorage();
    const appName = `nerax-plugin-legacy-host-${process.pid}-${Date.now()}`;
    const runtimeDomainId = 'legacy-host-domain';
    const storage = getStorage(appName);
    roots.push(storage.data.path, storage.config.path, storage.cache.path, storage.state.path);
    const legacy = {
      'legacy-package': {
        packageName: 'legacy-package',
        manifest: {
          manifestVersion: 1,
          id: 'legacy.host.plugin',
          name: 'Legacy host plugin',
          version: '1.0.0',
          runtime: { main: 'index.ts' },
        },
        enabled: false,
      },
    };
    await storage.data.namespace('plugin-state').writeJSON('installed.json', legacy);
    for (const area of ['plugins', 'plugin-settings', 'plugin-cache']) {
      await storage.data.namespace(area).namespace('legacy-package').writeJSON('state.json', { migrated: area });
    }

    const registry = createFilesystemPluginRegistry({
      appName,
      runtimeDomainId,
      secretsBackend: new MemoryPluginSecretsBackend('legacy-host-memory'),
      installDependencies: false,
    });
    await registry.start();
    expect((await registry.snapshot()).plugins['legacy.host.plugin']).toMatchObject({ state: 'installed' });
    await registry.close();

    const key = createHash('sha256').update(runtimeDomainId).digest('hex');
    const domainData = storage.data.namespace('plugin-domains').namespace(key);
    expect(await domainData.namespace('plugin-storage').namespace('legacy.host.plugin').readJSON('state.json')).toEqual(
      {
        migrated: 'plugins',
      },
    );
    const settingsPath = storage.config
      .namespace('plugin-domains')
      .namespace(key)
      .namespace('settings')
      .namespace('legacy.host.plugin');
    expect(await settingsPath.readJSON('state.json')).toEqual({ migrated: 'plugin-settings' });
    const cachePath = storage.cache
      .namespace('plugin-domains')
      .namespace(key)
      .namespace('plugin-cache')
      .namespace('legacy.host.plugin');
    expect(await cachePath.readJSON('state.json')).toEqual({ migrated: 'plugin-cache' });
    expect(readFileSync(join(storage.data.namespace('plugin-state').path, 'installed.json'), 'utf8')).toContain(
      'legacy-package',
    );
    writeFileSync(
      join(domainData.namespace('plugin-storage').namespace('legacy.host.plugin').path, 'state.json'),
      '{"new":true}',
    );

    const restarted = createFilesystemPluginRegistry({
      appName,
      runtimeDomainId,
      secretsBackend: new MemoryPluginSecretsBackend('legacy-host-memory-restart'),
      installDependencies: false,
    });
    await restarted.start();
    await restarted.close();
    expect(await domainData.namespace('plugin-storage').namespace('legacy.host.plugin').readJSON('state.json')).toEqual(
      {
        new: true,
      },
    );
  });

  test('rejects split store/resource composition before startup', () => {
    const root = temporaryRoot();
    expect(() =>
      createMemoryPluginRuntimeDomain({
        runtimeDomainId: 'domain-a',
        root,
        store: new MemorySupplyStateStore('domain-b'),
        secretsBackend: new MemoryPluginSecretsBackend('test-memory'),
      }),
    ).toThrow('runtimeDomainId');

    const valid = createMemoryPluginRuntimeDomain({
      runtimeDomainId: 'domain-a',
      root,
      secretsBackend: new MemoryPluginSecretsBackend('test-memory'),
    });
    expect(
      () =>
        new PluginRuntimeDomain({
          runtimeDomainId: 'domain-b',
          paths: valid.paths,
          store: new MemorySupplyStateStore('domain-b'),
          candidates: createMemoryPluginRuntimeDomain({
            runtimeDomainId: 'domain-b',
            root: join(root, 'domain-b'),
            secretsBackend: new MemoryPluginSecretsBackend('test-memory'),
          }).candidates,
          secretsBackend: new MemoryPluginSecretsBackend('test-memory'),
        }),
    ).toThrow('paths runtimeDomainId mismatch');

    const other = createMemoryPluginRuntimeDomain({
      runtimeDomainId: 'domain-b',
      root: join(root, 'injected-domain-b'),
      secretsBackend: new MemoryPluginSecretsBackend('test-memory'),
    });
    expect(
      () =>
        new PluginRegistry({
          domain: valid,
          managerOptions: {
            runtimeDomainId: other.runtimeDomainId,
            store: other.store,
            leaseRoot: other.paths.writerLease,
            candidateSource: other.candidates,
          } as never,
        }),
    ).toThrow('managerOptions cannot override runtime domain composition');
  });

  test('creates only derived resource paths and never a cwd directory named after the domain', () => {
    const root = temporaryRoot();
    const runtimeDomainId = `no-relative-domain-${process.pid}-${Date.now()}`;
    const accidentalPath = join(process.cwd(), runtimeDomainId);
    roots.push(accidentalPath);

    createMemoryPluginRuntimeDomain({
      runtimeDomainId,
      root,
      secretsBackend: new MemoryPluginSecretsBackend('test-memory'),
    });

    expect(existsSync(accidentalPath)).toBe(false);
  });

  test('retains moves, rotates ordinary clones, and fails closed on identity collisions', () => {
    const retained = resolveRuntimeDomainIdentity({ mode: 'retain', storedRuntimeDomainId: 'domain-a' });
    const cloned = resolveRuntimeDomainIdentity({ mode: 'clone', storedRuntimeDomainId: 'domain-a' });
    expect(retained.runtimeDomainId).toBe('domain-a');
    expect(cloned.runtimeDomainId).not.toBe('domain-a');
    expect('orphanedRuntimeDomainId' in cloned).toBe(false);
    expect(() =>
      resolveRuntimeDomainIdentity({
        mode: 'import',
        importedRuntimeDomainId: 'domain-a',
        claimedRuntimeDomainIds: ['domain-a'],
      }),
    ).toThrow('collision');
    expect(
      resolveRuntimeDomainIdentity({
        mode: 'import',
        importedRuntimeDomainId: 'domain-a',
        claimedRuntimeDomainIds: [],
      }).runtimeDomainId,
    ).toBe('domain-a');

    const orphan = resolveRuntimeDomainOrphanCleanup({
      root: '/tmp/runtime-domains',
      runtimeDomainId: 'domain-a',
      claimedRuntimeDomainIds: [],
    });
    expect(orphan).toMatchObject({ runtimeDomainId: 'domain-a' });
    expect(orphan.path).toBe(deriveRuntimeDomainPaths('/tmp/runtime-domains', 'domain-a').root);
    expect(() =>
      resolveRuntimeDomainOrphanCleanup({
        root: '/tmp/runtime-domains',
        runtimeDomainId: 'domain-a',
        claimedRuntimeDomainIds: ['domain-a'],
      }),
    ).toThrow('still claimed');
  });
});

function isolateXdgStorage(): void {
  previousXdg = Object.fromEntries(xdgKeys.map((key) => [key, process.env[key]]));
  const root = temporaryRoot();
  process.env.XDG_DATA_HOME = join(root, 'data');
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.XDG_CACHE_HOME = join(root, 'cache');
  process.env.XDG_STATE_HOME = join(root, 'state');
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'nerax-runtime-domain-'));
  roots.push(root);
  return root;
}

function hostContext() {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    abort: (reason?: unknown) => controller.abort(reason),
    async dispose() {},
  };
}
