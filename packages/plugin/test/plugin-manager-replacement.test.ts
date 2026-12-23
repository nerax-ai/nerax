import { describe, expect, test } from 'bun:test';
import { createServiceToken } from '../src/contract/service-token';
import type { PluginManifest } from '../src/contract/manifest';
import { PluginManager } from '../src/manager/reconciler';
import {
  createDesiredPluginState,
  MemorySupplyStateStore,
  type DesiredStateCommit,
  type SupplyStateStore,
  type SupplyTerminalSummaryUpdate,
} from '../src/supply/state-store';
import { Fiber } from '../src/runtime/fiber';
import { ServiceGraph } from '../src/runtime/service-graph';
import type { ContributionHostContext } from '../src/contract/contribution';
import { testCandidateSource } from './test-candidate-source';

const valueToken = createServiceToken<{ version: string }>('value');
function manifest(id: string, version: string, services: PluginManifest['services']): PluginManifest {
  const contributionId = id === 'provider' ? 'current' : 'seen';
  return {
    manifestVersion: 1,
    id,
    name: id,
    version,
    runtime: { main: 'index.ts' },
    services,
    contributes: { value: { id: contributionId, executable: true } },
  };
}

describe('plugin manager closure replacement', () => {
  test('keeps the old provider-consumer closure active when a hidden consumer candidate fails', async () => {
    const runtimeDomainId = 'replacement-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    await store.commit({
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          enabled: true,
          manifest: manifest('provider', '1.0.0', { provided: ['value'] }),
        }),
        createDesiredPluginState({
          packageName: 'consumer',
          enabled: true,
          manifest: manifest('consumer', '1.0.0', { required: ['value'] }),
          configuration: { fail: false },
        }),
      ],
    });
    const disposed: string[] = [];
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      authorizeService: () => true,
      candidateSource: testCandidateSource(runtimeDomainId, async (desired) => ({
        setup(ctx) {
          if (desired.id === 'provider') {
            ctx.provide(valueToken, { version: desired.version });
            ctx.defer(() => disposed.push(`provider-${desired.version}`));
            ctx.bind({ type: 'value', id: 'current', factory: () => desired.version });
          } else {
            const value = ctx.resolve(valueToken);
            ctx.defer(() => disposed.push(`consumer-${value.version}`));
            if (desired.configuration?.fail === true) throw new Error('consumer candidate failed');
            ctx.bind({ type: 'value', id: 'seen', factory: () => value.version });
          }
        },
      })),
    });
    await manager.start();
    await manager.reconcileOnce();
    const initialConsumer = await manager.resolveContribution('consumer', 'value', 'seen');
    expect(await initialConsumer.invoke({}, hostContext())).toBe('1.0.0');
    const watermark = (await manager.snapshot()).watermark;
    const events = await manager.subscribe({ afterCursor: watermark });

    const current = await store.read();
    await store.commit({
      expectedRevision: current.revision,
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          enabled: true,
          manifest: manifest('provider', '2.0.0', { provided: ['value'] }),
          previous: current.plugins.provider,
        }),
        createDesiredPluginState({
          packageName: 'consumer',
          enabled: true,
          manifest: manifest('consumer', '1.0.0', { required: ['value'] }),
          configuration: { fail: true },
          previous: current.plugins.consumer,
        }),
      ],
    });
    await manager.reconcileOnce();
    const provider = await manager.resolveContribution('provider', 'value', 'current');
    const consumer = await manager.resolveContribution('consumer', 'value', 'seen');
    expect(await provider.invoke({}, hostContext())).toBe('1.0.0');
    expect(await consumer.invoke({}, hostContext())).toBe('1.0.0');
    expect(disposed).toEqual(['consumer-2.0.0', 'provider-2.0.0']);
    const replacementEvents = [await events.next(), await events.next()];
    expect(JSON.stringify(replacementEvents)).toContain('replacing');
    await events.return();
    await manager.close();
  });

  test('keeps the new closure active and pins the old artifact when post-cutover cleanup degrades', async () => {
    const runtimeDomainId = 'replacement-cleanup-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    await store.commit({
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          artifactKey: 'old-artifact',
          enabled: true,
          manifest: manifest('provider', '1.0.0', { provided: ['value'] }),
        }),
      ],
    });
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      authorizeService: () => true,
      candidateSource: testCandidateSource(runtimeDomainId, async (desired) => ({
        setup(ctx) {
          ctx.provide(valueToken, { version: desired.version });
          ctx.bind({ type: 'value', id: 'current', factory: () => desired.version });
          if (desired.version === '1.0.0')
            ctx.defer(() => {
              throw new Error('old cleanup broke');
            });
        },
      })),
    });
    await manager.start();
    await manager.reconcileOnce();
    expect((await manager.snapshot()).plugins.provider).toMatchObject({ state: 'active', version: '1.0.0' });
    const current = await store.read();
    await store.commit({
      expectedRevision: current.revision,
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          artifactKey: 'new-artifact',
          enabled: true,
          manifest: manifest('provider', '2.0.0', { provided: ['value'] }),
          previous: current.plugins.provider,
        }),
      ],
    });
    await manager.reconcileOnce();
    const provider = await manager.resolveContribution('provider', 'value', 'current');
    expect(await provider.invoke({}, hostContext())).toBe('2.0.0');
    expect((await manager.snapshot()).plugins.provider).toMatchObject({
      state: 'active',
      degraded: true,
      pinnedArtifacts: ['old-artifact'],
    });
    await manager.close();
  });

  test('rolls back every candidate when the public service cutover is rejected', async () => {
    const runtimeDomainId = 'replacement-cutover-conflict-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    await store.commit({
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          enabled: true,
          manifest: manifest('provider', '1.0.0', { provided: ['value'] }),
        }),
      ],
    });
    const disposed: string[] = [];
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      authorizeService(request) {
        return !(
          request.action === 'provide' &&
          request.scope.kind === 'application' &&
          request.requester.generation > 1
        );
      },
      candidateSource: testCandidateSource(runtimeDomainId, async (desired) => ({
        setup(ctx) {
          ctx.provide(valueToken, { version: desired.version });
          ctx.defer(() => disposed.push(desired.version));
          ctx.bind({ type: 'value', id: 'current', factory: () => desired.version });
        },
      })),
    });
    await manager.start();
    await manager.reconcileOnce();
    expect((await manager.snapshot()).plugins.provider).toMatchObject({ state: 'active', version: '1.0.0' });
    const current = await store.read();
    await store.commit({
      expectedRevision: current.revision,
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          enabled: true,
          manifest: manifest('provider', '2.0.0', { provided: ['value'] }),
          previous: current.plugins.provider,
        }),
      ],
    });
    await manager.reconcileOnce();
    const provider = await manager.resolveContribution('provider', 'value', 'current');
    expect(await provider.invoke({}, hostContext())).toBe('1.0.0');
    expect(disposed).toContain('2.0.0');
    expect((await manager.snapshot()).plugins.provider).toMatchObject({ state: 'active', version: '1.0.0' });
    await manager.close();
  });

  test('keeps all new generations active when terminal-summary persistence fails after cutover', async () => {
    const runtimeDomainId = 'replacement-terminal-summary-test';
    const store = new TerminalSummaryFailingStore(runtimeDomainId);
    await store.commit({
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          enabled: true,
          manifest: manifest('provider', '1.0.0', { provided: ['value'] }),
        }),
      ],
    });
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      authorizeService: () => true,
      candidateSource: testCandidateSource(runtimeDomainId, async (desired) => ({
        setup(ctx) {
          ctx.provide(valueToken, { version: desired.version });
          ctx.bind({ type: 'value', id: 'current', factory: () => desired.version });
        },
      })),
    });
    await manager.start();
    await manager.reconcileOnce();
    expect((await manager.snapshot()).plugins.provider).toMatchObject({ state: 'active', version: '1.0.0' });
    const current = await store.read();
    await store.commit({
      expectedRevision: current.revision,
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          enabled: true,
          manifest: manifest('provider', '2.0.0', { provided: ['value'] }),
          previous: current.plugins.provider,
        }),
      ],
    });
    store.failNextTerminalSummary();
    await manager.reconcileOnce();
    const provider = await manager.resolveContribution('provider', 'value', 'current');
    expect(await provider.invoke({}, hostContext())).toBe('2.0.0');
    expect((await manager.snapshot()).plugins.provider).toMatchObject({ state: 'active', degraded: true });
    await manager.close();
  });

  test('includes a newly enabled pending consumer in the provider cutover closure', async () => {
    const runtimeDomainId = 'replacement-new-consumer-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    await store.commit({
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          enabled: true,
          manifest: manifest('provider', '1.0.0', { provided: ['value'] }),
        }),
      ],
    });
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      authorizeService: () => true,
      candidateSource: testCandidateSource(runtimeDomainId, async (desired) => ({
        setup(ctx) {
          if (desired.id === 'provider') {
            ctx.provide(valueToken, { version: desired.version });
            ctx.bind({ type: 'value', id: 'current', factory: () => desired.version });
          } else {
            const value = ctx.resolve(valueToken);
            ctx.bind({ type: 'value', id: 'seen', factory: () => value.version });
          }
        },
      })),
    });
    await manager.start();
    await manager.reconcileOnce();
    const current = await store.read();
    await store.commit({
      expectedRevision: current.revision,
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          enabled: true,
          manifest: manifest('provider', '2.0.0', { provided: ['value'] }),
          previous: current.plugins.provider,
        }),
        createDesiredPluginState({
          packageName: 'consumer',
          enabled: true,
          manifest: manifest('consumer', '1.0.0', { required: ['value'] }),
        }),
      ],
    });
    await manager.reconcileOnce();
    expect((await manager.snapshot()).plugins).toMatchObject({
      provider: { state: 'active', generation: 2 },
      consumer: { state: 'active', generation: 1 },
    });
    const consumer = await manager.resolveContribution('consumer', 'value', 'seen');
    expect(await consumer.invoke({}, hostContext())).toBe('2.0.0');
    await manager.close();
  });

  test('adopts root cutover bindings into Fiber cleanup ownership', async () => {
    const graph = new ServiceGraph({ authorize: () => true });
    const root = graph.createScope({
      id: 'root',
      kind: 'application',
      owner: { pluginId: '$host', generation: 1 },
    });
    const hidden = graph.createScope({
      id: 'hidden',
      kind: 'candidate',
      owner: { pluginId: '$host', generation: 2 },
      parent: root,
    });
    const fiber = new Fiber({
      pluginId: 'provider',
      desiredRevision: 1,
      generation: 1,
      graph,
      parentScope: hidden,
      publishScope: hidden,
      services: { provided: [valueToken.id] },
    });
    expect(await fiber.start((ctx) => ctx.provide(valueToken, { version: '1.0.0' }))).toEqual({ status: 'ready' });
    await fiber.publish();
    const rootBindings = graph.replaceMany(
      root,
      [],
      fiber.publishedServices.map((binding) => ({
        token: binding.tokenId,
        value: binding.value,
        owner: binding.owner,
      })),
    );
    fiber.adoptPublishedServices(rootBindings);
    expect(graph.resolve(root, valueToken, { pluginId: 'consumer', generation: 1 }).value).toEqual({
      version: '1.0.0',
    });
    await fiber.stop('test');
    expect(() => graph.resolve(root, valueToken, { pluginId: 'consumer', generation: 1 })).toThrow(
      'Service is unavailable',
    );
  });
});

class TerminalSummaryFailingStore implements SupplyStateStore {
  readonly #inner: MemorySupplyStateStore;
  #failNext = false;

  constructor(readonly runtimeDomainId: string) {
    this.#inner = new MemorySupplyStateStore(runtimeDomainId);
  }

  read() {
    return this.#inner.read();
  }

  commit(change: DesiredStateCommit) {
    return this.#inner.commit(change);
  }

  failNextTerminalSummary(): void {
    this.#failNext = true;
  }

  async updateTerminalSummary(update: SupplyTerminalSummaryUpdate) {
    if (this.#failNext) {
      this.#failNext = false;
      throw new Error('terminal summary unavailable');
    }
    return this.#inner.updateTerminalSummary(update);
  }
}

function hostContext(): ContributionHostContext {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    async dispose() {},
  };
}
