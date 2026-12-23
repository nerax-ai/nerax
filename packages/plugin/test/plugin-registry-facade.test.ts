import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  MemorySupplyStateStore,
  MemoryPluginSecretsBackend,
  FilesystemPluginSource,
  PluginRegistry,
  createDesiredPluginState,
  createMemoryPluginRuntimeDomain,
  type ContributionHostContext,
  type DeclarativePlugin,
  type PluginSourceAdapter,
} from '../src/index';
import { ManagerAuthorizationError } from '../src/manager/types';
import { createFilesystemCandidateLoader } from '../src/runtime/filesystem-candidate';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('PluginRegistry facade', () => {
  it('submits inline desired state through the manager and resolves validated contributions', async () => {
    const runtimeDomainId = 'registry-facade';
    const root = leaseRoot();
    const domain = createMemoryPluginRuntimeDomain({
      runtimeDomainId,
      root,
      store: new MemorySupplyStateStore(runtimeDomainId),
      secretsBackend: new MemoryPluginSecretsBackend('registry-test'),
    });
    const registry = new PluginRegistry({ domain });
    const plugin: DeclarativePlugin = {
      manifest: {
        manifestVersion: 1,
        id: 'example.plugin',
        name: 'Example plugin',
        version: '1.0.0',
        runtime: { main: 'index.ts' },
        contributes: {
          command: [{ id: 'hello', executable: true, defaultOptions: { greeting: 'hello' } }],
        },
      },
      setup(ctx) {
        ctx.bind({
          type: 'command',
          id: 'hello',
          factory: (options) => ({ greeting: options.greeting }),
        });
      },
    };

    await registry.start();
    const mutation = await registry.register(plugin, { enabled: true });
    expect(mutation.accepted).toBe(true);
    if (!mutation.accepted) throw new Error('inline mutation was rejected');
    expect((await mutation.operation.wait()).status).toBe('succeeded');

    const resolved = await registry.resolveContribution('example.plugin', 'command', 'hello');
    expect(resolved.canonicalId).toBe('example.plugin/hello');
    expect(await resolved.invoke({ greeting: 'hi' }, hostContext())).toEqual({ greeting: 'hi' });
    expect((await registry.snapshot()).plugins['example.plugin']?.state).toBe('active');

    await registry.close();
  });

  it('keeps an enabled candidate pending when Host runtime grants are missing', async () => {
    const runtimeDomainId = 'registry-runtime-grant-pending';
    let setups = 0;
    const registry = new PluginRegistry({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId,
        root: leaseRoot(),
        secretsBackend: new MemoryPluginSecretsBackend('registry-grant-test'),
      }),
      managerOptions: {
        authorizeCandidate: () => ({ allowed: false, reason: 'Missing process.spawn grant' }),
      },
    });

    await registry.start();
    const mutation = await registry.register(
      {
        manifest: {
          manifestVersion: 1,
          id: 'workspace.tools',
          name: 'Workspace Tools',
          version: '1.0.0',
          runtime: { main: 'index.ts' },
          permissions: ['filesystem.read', 'filesystem.write', 'process.spawn'],
        },
        setup() {
          setups++;
        },
      },
      { enabled: true },
    );
    if (!mutation.accepted) throw new Error('inline mutation was rejected');

    expect(await mutation.operation.wait()).toMatchObject({
      status: 'pending',
      diagnostic: { code: 'authorization_denied', retryable: true },
    });
    expect(setups).toBe(0);
    expect((await registry.snapshot()).plugins['workspace.tools']).toMatchObject({
      state: 'pending',
      diagnostic: { code: 'authorization_denied', retryable: true },
    });

    await registry.close();
  });

  it('exposes only desired-state, observation, contribution, operation, supply, and catalog surfaces', () => {
    const runtimeDomainId = 'registry-surface';
    const registry = new PluginRegistry({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId,
        root: leaseRoot(),
        secretsBackend: new MemoryPluginSecretsBackend('registry-test'),
      }),
    }) as unknown as Record<string, unknown>;

    for (const removed of [
      'getInstance',
      'listInstances',
      'load',
      'activate',
      'deactivate',
      'unload',
      'create',
      'reinitialize',
      'startInstance',
      'stop',
      'health',
      'reconfigure',
      'destroy',
      'listLifecycleEvents',
      'manager',
      'mutate',
    ]) {
      expect(removed in registry).toBe(false);
    }

    for (const retained of [
      'start',
      'close',
      'snapshot',
      'subscribe',
      'resolveContribution',
      'queryOperation',
      'waitOperation',
      'cancelOperation',
      'register',
      'enable',
      'disable',
      'configure',
      'refresh',
      'retry',
      'uninstall',
      'exportLock',
      'applyLock',
      'listCatalog',
      'getCatalogEntry',
    ]) {
      expect(typeof registry[retained]).toBe('function');
    }
  });

  it('reclaims prepared install and refresh artifacts when the Manager write throws', async () => {
    class FailingCommitStore extends MemorySupplyStateStore {
      failCommit = false;

      override async commit(change: Parameters<MemorySupplyStateStore['commit']>[0]) {
        if (this.failCommit) throw new Error('simulated durable write failure');
        return super.commit(change);
      }
    }

    const runtimeDomainId = 'registry-write-failure';
    const store = new FailingCommitStore(runtimeDomainId);
    let installReclaimed = 0;
    let refreshReclaimed = 0;
    const installDesired = createDesiredPluginState({
      packageName: 'prepared.install',
      manifest: {
        manifestVersion: 1,
        id: 'prepared.install',
        name: 'Prepared install',
        version: '1.0.0',
        runtime: { main: 'index.ts' },
      },
      artifactKey: '/prepared/install',
      artifactIdentity: 'prepared-install-v1',
      enabled: false,
    });
    const refreshDesired = createDesiredPluginState({
      packageName: 'prepared.refresh',
      manifest: {
        manifestVersion: 1,
        id: 'prepared.refresh',
        name: 'Prepared refresh',
        version: '2.0.0',
        runtime: { main: 'index.ts' },
      },
      artifactKey: '/prepared/refresh',
      artifactIdentity: 'prepared-refresh-v2',
      enabled: false,
    });
    const source: PluginSourceAdapter = {
      runtimeDomainId,
      prepareInstall: async () => ({
        desired: installDesired,
        reclaim: () => void installReclaimed++,
      }),
      prepareRefresh: async () => ({
        desired: refreshDesired,
        reclaim: () => void refreshReclaimed++,
      }),
    };
    const domain = createMemoryPluginRuntimeDomain({
      runtimeDomainId,
      root: leaseRoot(),
      store,
      secretsBackend: new MemoryPluginSecretsBackend('registry-write-failure'),
      source,
    });
    const registry = new PluginRegistry({ domain });
    await registry.start();

    store.failCommit = true;
    await expect(registry.install('prepared:install')).rejects.toThrow('simulated durable write failure');
    expect(installReclaimed).toBe(1);

    store.failCommit = false;
    const registered = await registry.register({
      manifest: {
        manifestVersion: 1,
        id: 'prepared.refresh',
        name: 'Prepared refresh',
        version: '1.0.0',
        runtime: { main: 'index.ts' },
      },
      setup() {},
    }, { enabled: false });
    expect(registered.accepted).toBe(true);

    store.failCommit = true;
    await expect(registry.refresh('prepared.refresh')).rejects.toThrow('simulated durable write failure');
    expect(refreshReclaimed).toBe(1);
    await registry.close();
  });

  it('installs a filesystem source without executing it before the desired mutation', async () => {
    const root = leaseRoot();
    const pluginDir = join(root, 'source');
    const artifactsDir = join(root, 'packages');
    const runtimeCacheDir = join(root, 'runtime-cache');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'manifest.json'),
      JSON.stringify({
        manifestVersion: 1,
        id: 'filesystem.plugin',
        name: 'Filesystem plugin',
        version: '1.0.0',
        runtime: { main: 'index.js' },
        contributes: { command: [{ id: 'filesystem', executable: true }] },
      }),
      'utf8',
    );
    writeFileSync(
      join(pluginDir, 'index.js'),
      "export default { setup(ctx) { ctx.bind({ type: 'command', id: 'filesystem', factory: () => 'ready' }); } };\n",
      'utf8',
    );
    const runtimeDomainId = 'filesystem-registry';
    const source = new FilesystemPluginSource({
      runtimeDomainId,
      pluginsDir: artifactsDir,
      installDependencies: false,
    });
    const registry = new PluginRegistry({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId,
        root: join(root, 'domain'),
        secretsBackend: new MemoryPluginSecretsBackend('registry-test'),
        loadExternal: createFilesystemCandidateLoader({ runtimeDomainId, runtimeCacheDir }),
        source,
      }),
    });

    await registry.start();
    const result = await registry.install(`file:${pluginDir}`, { enabled: true });
    if (!result.accepted) throw new Error('filesystem mutation was rejected');
    expect((await result.operation.wait()).status).toBe('succeeded');
    const contribution = await registry.resolveContribution('filesystem.plugin', 'command', 'filesystem');
    expect(await contribution.invoke({}, hostContext())).toBe('ready');
    expect((await registry.getCatalogEntry('filesystem.plugin'))?.packageName).toStartWith('file/source-');
    await registry.close();
  });

  it('authorizes caller intent and every external supply read before construction or source side effects', async () => {
    class CountingStore extends MemorySupplyStateStore {
      reads = 0;
      override async read() {
        this.reads++;
        return super.read();
      }
    }

    const runtimeDomainId = 'registry-authorization';
    const store = new CountingStore(runtimeDomainId);
    let prepareCalls = 0;
    let inspectCalls = 0;
    let versionCalls = 0;
    const source: PluginSourceAdapter = {
      runtimeDomainId,
      async prepareInstall() {
        prepareCalls++;
        throw new Error('must not prepare');
      },
      async inspect() {
        inspectCalls++;
        return { secret: 'raw-inspection-secret' };
      },
      async checkVersion() {
        versionCalls++;
        return '1.0.0';
      },
    };
    const registry = new PluginRegistry({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId,
        root: leaseRoot(),
        store,
        secretsBackend: new MemoryPluginSecretsBackend('registry-auth-test'),
        source,
      }),
      managerOptions: {
        authorizeMutation: () => false,
        authorizeObservation: (request) => request.context !== 'denied',
      },
    });
    await registry.start();
    await expect(registry.install('npm:denied', { context: 'denied' })).rejects.toBeInstanceOf(
      ManagerAuthorizationError,
    );
    expect(prepareCalls).toBe(0);

    const readsBefore = store.reads;
    await expect(registry.listCatalog('denied')).rejects.toBeInstanceOf(ManagerAuthorizationError);
    await expect(registry.getCatalogEntry('missing', 'denied')).rejects.toBeInstanceOf(ManagerAuthorizationError);
    await expect(registry.inspectSource('npm:denied', 'denied')).rejects.toBeInstanceOf(ManagerAuthorizationError);
    await expect(registry.checkVersion('npm:denied', 'denied')).rejects.toBeInstanceOf(ManagerAuthorizationError);
    await expect(registry.exportLock('denied')).rejects.toBeInstanceOf(ManagerAuthorizationError);
    expect(store.reads).toBe(readsBefore);
    expect(inspectCalls).toBe(0);
    expect(versionCalls).toBe(0);

    expect(await registry.inspectSource('npm:allowed', 'allowed')).toEqual({ secret: '[redacted]' });
    expect(await registry.checkVersion('npm:allowed', 'allowed')).toBe('1.0.0');
    expect(inspectCalls).toBe(1);
    expect(versionCalls).toBe(1);
    await registry.close();
  });
});

function leaseRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'nerax-registry-facade-'));
  roots.push(root);
  return root;
}

function hostContext(): ContributionHostContext {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    async dispose() {},
  };
}

it('rejects a late terminal summary for the desired state before disable', async () => {
  const domain = createMemoryPluginRuntimeDomain({ runtimeDomainId: 'cas', root: leaseRoot(), secretsBackend: new MemoryPluginSecretsBackend('cas') });
  const registry = new PluginRegistry({ domain });
  await registry.start();
  try {
    const result = await registry.register({ manifest: { manifestVersion: 1, id: 'example', name: 'example', version: '1.0.0', runtime: { main: 'index.ts' } }, setup() {} });
    if (!result.accepted) throw new Error('register rejected');
    await result.operation.wait();
    const old = (await domain.store.read()).plugins.example!;
    const disabled = await registry.disable('example');
    if (!disabled.accepted) throw new Error('disable rejected');
    await disabled.operation.wait();
    expect(await domain.store.updateTerminalSummary({ pluginId: 'example', expectedUpdatedAt: old.updatedAt,
      summary: { status: 'failed', code: 'late', at: new Date().toISOString() } })).toBe('superseded');
    const current = (await domain.store.read()).plugins.example!;
    expect(current.updatedAt > old.updatedAt).toBe(true);
    expect(current.lastTerminalSummary?.code).not.toBe('late');
  } finally { await registry.close(); }
});
