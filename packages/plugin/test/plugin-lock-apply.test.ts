import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  MemoryPluginSecretsBackend,
  PluginRegistry,
  createMemoryPluginRuntimeDomain,
  type ContributionHostContext,
  type PluginSourceAdapter,
  type PreparedPluginInstall,
} from '../src/index';
import {
  applyPluginLock,
  createPluginLock,
  lockFromSupplyState,
  resolveDependencySource,
  type PluginLockEntry,
} from '../src/supply/lock';
import {
  MemorySupplyStateStore,
  createDesiredPluginState,
  type DesiredPluginState,
} from '../src/supply/state-store';
import type { PluginManifest } from '../src/types';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function manifest(id: string, version = '1.0.0'): PluginManifest {
  return { manifestVersion: 1, id, name: id, version, runtime: { main: 'index.ts' } };
}

describe('plugin supply lock application', () => {
  test('applies install, update, enable, disable, and removal differences in one revision', async () => {
    const store = new MemorySupplyStateStore('lock-diff');
    const keepV1 = desired('keep', '1.0.0', false);
    const disable = desired('disable', '1.0.0', true);
    const remove = desired('remove', '1.0.0', true);
    await store.commit({ expectedRevision: 0, upsert: [keepV1, disable, remove] });

    const keepV2 = desired('keep', '2.0.0', true);
    const install = desired('install', '1.0.0', true);
    const lock = createPluginLock({
      revision: 1,
      plugins: [lockEntry(keepV2), lockEntry({ ...disable, enabled: false }), lockEntry(install)],
    });

    const prepared = new Map([
      ['keep', keepV2],
      ['install', install],
    ]);
    const result = await applyPluginLock(store, lock, {
      expectedRevision: 1,
      validateExisting: () => true,
      prepare: async (entry) => ({ desired: prepared.get(entry.id)! }),
    });

    expect(result).toMatchObject({ accepted: true, revision: 2 });
    expect(result.intents).toEqual([
      expect.objectContaining({ pluginId: 'disable', actions: ['disable'] }),
      expect.objectContaining({ pluginId: 'install', actions: ['install', 'enable'] }),
      expect.objectContaining({ pluginId: 'keep', actions: ['update', 'enable'] }),
      expect.objectContaining({ pluginId: 'remove', actions: ['remove'] }),
    ]);
    expect(Object.keys(result.snapshot.plugins)).toEqual(['disable', 'install', 'keep']);
  });

  test('keeps a missing dependency pending without explicit lock or catalog source and never discovers the network', () => {
    let networkCalls = 0;
    const resolved = resolveDependencySource('missing-provider', {
      lock: createPluginLock({ revision: 0, plugins: [] }),
      catalog: [],
      discover: () => {
        networkCalls += 1;
        throw new Error('must not run');
      },
    });

    expect(resolved).toEqual({ status: 'pending', pluginId: 'missing-provider', reason: 'explicit_source_required' });
    expect(networkCalls).toBe(0);
  });

  test('optional dependencies remain non-blocking when no explicit source exists', () => {
    expect(
      resolveDependencySource('optional-provider', {
        lock: createPluginLock({ revision: 0, plugins: [] }),
        catalog: [],
        optional: true,
      }),
    ).toEqual({ status: 'optional-missing', pluginId: 'optional-provider' });
  });

  test('prepares a portable lock on a fresh root and does not reuse the source revision as target CAS', async () => {
    const source = new MemorySupplyStateStore('source-domain');
    const sourceDesired = desired('fresh-plugin', '1.0.0', true);
    const committed = await source.commit({ expectedRevision: 0, upsert: [sourceDesired] });
    if (!committed.accepted) throw new Error('source lock setup failed');
    const lock = lockFromSupplyState(committed.snapshot);

    const target = new MemorySupplyStateStore('target-domain');
    const result = await applyPluginLock(target, lock, {
      prepare: async () => ({ desired: { ...sourceDesired, artifactKey: '/target/artifact/fresh-plugin' } }),
    });

    expect(result).toMatchObject({ accepted: true, previousRevision: 0, revision: 1 });
    expect(result.snapshot.plugins['fresh-plugin']).toMatchObject({ enabled: true, version: '1.0.0' });
  });

  test('reprepares a matching lock entry when its artifact is unavailable', async () => {
    const store = new MemorySupplyStateStore('stale-lock-artifact');
    const existing = desired('stale-plugin', '1.0.0', true);
    await store.commit({ expectedRevision: 0, upsert: [existing] });
    let preparations = 0;
    const result = await applyPluginLock(store, createPluginLock({ revision: 1, plugins: [lockEntry(existing)] }), {
      validateExisting: () => false,
      prepare: async () => {
        preparations++;
        return { desired: { ...existing, artifactKey: '/artifacts/stale-plugin/reprepared' } };
      },
    });
    expect(result.accepted).toBe(true);
    expect(preparations).toBe(1);
    expect(result.snapshot.plugins['stale-plugin']?.artifactKey).toBe('/artifacts/stale-plugin/reprepared');
  });

  test('preserves a credential-free npm registry in portable locators', () => {
    const state = createDesiredPluginState({
      ...desired('registry-origin', '1.0.0', true),
      restoreLocator: {
        kind: 'npm',
        package: '@example/registry-origin',
        version: '1.0.0',
        integrity: 'sha512-c2FmZQ==',
        registry: 'https://packages.example.test/custom/',
      },
    });
    const lock = lockFromSupplyState({
      schemaVersion: 2,
      runtimeDomainId: 'registry-origin',
      revision: 1,
      updatedAt: new Date().toISOString(),
      plugins: { 'registry-origin': state },
    });
    expect(lock.plugins[0]?.locator).toEqual({
      kind: 'npm',
      package: '@example/registry-origin',
      version: '1.0.0',
      integrity: 'sha512-c2FmZQ==',
      registry: 'https://packages.example.test/custom',
    });
    expect(resolveDependencySource('registry-origin', { lock })).toMatchObject({
      status: 'available',
      source: { registry: 'https://packages.example.test/custom' },
    });
  });

  test('rejects mutable locators and reclaims prepared artifacts on preparation failure, limits, and CAS conflict', async () => {
    const first = desired('first', '1.0.0', true);
    const second = desired('second', '1.0.0', true);
    expect(() =>
      createPluginLock({
        revision: 0,
        plugins: [
          {
            ...lockEntry(first),
            locator: { kind: 'artifact', uri: 'file:/tmp/first.tgz', digest: 'sha256:first' },
          },
        ],
      }),
    ).toThrow('not portable');
    expect(() => createPluginLock({ revision: 0, plugins: [lockEntry(first), lockEntry(second)], maxEntries: 1 })).toThrow(
      'entry limit',
    );

    const failedStore = new MemorySupplyStateStore('failed-prepare');
    let reclaimedAfterFailure = 0;
    await expect(
      applyPluginLock(
        failedStore,
        createPluginLock({ revision: 0, plugins: [lockEntry(first), lockEntry(second)] }),
        {
          maxConcurrentPreparation: 1,
          prepare: async (entry) => {
            if (entry.id === 'second') throw new Error('preparation failed');
            return { desired: first, reclaim: () => void reclaimedAfterFailure++ };
          },
        },
      ),
    ).rejects.toThrow('preparation failed');
    expect((await failedStore.read()).plugins).toEqual({});
    expect(reclaimedAfterFailure).toBe(1);

    const mismatchedStore = new MemorySupplyStateStore('mismatched-prepare');
    let reclaimedAfterMismatch = 0;
    await expect(
      applyPluginLock(
        mismatchedStore,
        createPluginLock({ revision: 0, plugins: [lockEntry(first)] }),
        {
          prepare: async () => ({
            desired: second,
            reclaim: () => void reclaimedAfterMismatch++,
          }),
        },
      ),
    ).rejects.toThrow('Prepared lock identity mismatch: first');
    expect((await mismatchedStore.read()).plugins).toEqual({});
    expect(reclaimedAfterMismatch).toBe(1);

    const conflictStore = new MemorySupplyStateStore('conflict-prepare');
    let reclaimedAfterConflict = 0;
    const conflict = await applyPluginLock(
      conflictStore,
      createPluginLock({ revision: 0, plugins: [lockEntry(first)] }),
      {
        prepare: async () => {
          await conflictStore.commit({ expectedRevision: 0, upsert: [desired('concurrent', '1.0.0', false)] });
          return { desired: first, reclaim: () => void reclaimedAfterConflict++ };
        },
      },
    );
    expect(conflict).toMatchObject({ accepted: false, reason: 'revision_conflict' });
    expect((await conflictStore.read()).plugins.first).toBeUndefined();
    expect(reclaimedAfterConflict).toBe(1);
  });

  test('waits for concurrent preparation to settle before reclaiming late successful artifacts', async () => {
    const failFast = desired('fail-fast', '1.0.0', true);
    const lateSuccess = desired('late-success', '1.0.0', true);
    const store = new MemorySupplyStateStore('concurrent-failure-cleanup');
    let markLatePreparationStarted!: () => void;
    let markLatePreparationReturned!: () => void;
    const latePreparationStarted = new Promise<void>((resolve) => {
      markLatePreparationStarted = resolve;
    });
    const latePreparationReturned = new Promise<void>((resolve) => {
      markLatePreparationReturned = resolve;
    });
    let reclaimed = 0;

    const applying = applyPluginLock(
      store,
      createPluginLock({ revision: 0, plugins: [lockEntry(failFast), lockEntry(lateSuccess)] }),
      {
        maxConcurrentPreparation: 2,
        prepare: async (entry, signal) => {
          if (entry.id === 'fail-fast') {
            await latePreparationStarted;
            throw new Error('concurrent preparation failed');
          }
          markLatePreparationStarted();
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
          });
          markLatePreparationReturned();
          return { desired: lateSuccess, reclaim: () => void reclaimed++ };
        },
      },
    );

    await expect(applying).rejects.toThrow('concurrent preparation failed');
    await latePreparationReturned;

    expect((await store.read()).plugins).toEqual({});
    expect(reclaimed).toBe(1);
  });

  test('rejects raw secret values in portable locks', () => {
    const state = createDesiredPluginState({
      ...desired('secret-lock', '1.0.0', true),
      manifest: {
        ...manifest('secret-lock'),
        config: { fields: [{ name: 'apiKey', type: 'string', secret: true }] },
      },
    });

    expect(() =>
      createPluginLock({
        revision: 0,
        plugins: [{ ...lockEntry(state), configuration: { apiKey: 'must-not-be-durable' } }],
      }),
    ).toThrow('Raw secret configuration is not durable: apiKey');
  });

  test('Registry applyLock prepares a fresh artifact, activates it, and exposes no Manager escape hatch', async () => {
    const runtimeDomainId = 'lock-registry';
    const root = temporaryRoot();
    const restored = desired('registry-lock', '1.0.0', true);
    const executable = createDesiredPluginState({
      ...restored,
      manifest: {
        ...restored.manifest,
        contributes: { command: [{ id: 'ready', executable: true }] },
      },
    });
    const source: PluginSourceAdapter = {
      runtimeDomainId,
      prepareInstall: async () => {
        throw new Error('not used');
      },
      prepareLockEntry: async (): Promise<PreparedPluginInstall> => ({ desired: executable }),
    };
    const registry = new PluginRegistry({
      domain: createMemoryPluginRuntimeDomain({
        runtimeDomainId,
        root,
        secretsBackend: new MemoryPluginSecretsBackend('lock-test'),
        source,
        loadExternal: async () => ({
          manifest: executable.manifest,
          setup(ctx) {
            ctx.bind({ type: 'command', id: 'ready', factory: () => 'ready' });
          },
        }),
      }),
    });
    await registry.start();
    const result = await registry.applyLock(
      createPluginLock({ revision: 19, plugins: [lockEntry(executable)] }),
    );
    expect(result).toMatchObject({ accepted: true, revision: 1 });
    expect(result.operationId).toBeString();
    expect((await registry.waitOperation(result.operationId!)).status).toBe('succeeded');
    const contribution = await registry.resolveContribution('registry-lock', 'command', 'ready');
    expect(await contribution.invoke({}, hostContext())).toBe('ready');
    expect('manager' in (registry as unknown as Record<string, unknown>)).toBe(false);
    await registry.close();
  });
});

function desired(id: string, version: string, enabled: boolean): DesiredPluginState {
  const artifactIdentity = `sha256:${id}:${version}`;
  return createDesiredPluginState({
    packageName: `${id}-slot`,
    manifest: manifest(id, version),
    source: { type: 'npm', ref: `${id}-package@${version}`, installArg: `${id}-package@${version}` },
    integrity: `sha512-${id}-${version}`,
    artifactKey: `/artifacts/${id}/${version}`,
    artifactIdentity,
    restoreLocator: {
      kind: 'npm',
      package: `${id}-package`,
      version,
      integrity: `sha512-${id}-${version}`,
    },
    enabled,
  });
}

function lockEntry(state: DesiredPluginState): PluginLockEntry {
  if (!state.restoreLocator) throw new Error('restore locator missing');
  return {
    id: state.id,
    packageName: state.packageName,
    version: state.version,
    manifest: state.manifest,
    locator: state.restoreLocator,
    integrity: state.integrity,
    candidateFingerprint: state.candidateFingerprint,
    enabled: state.enabled,
    configuration: state.configuration,
  };
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'nerax-lock-registry-'));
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
