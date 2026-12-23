import { expect, spyOn, test } from 'bun:test';
import { PluginManager } from '../src/manager/reconciler';
import { ServiceGraph, type ServiceScopeContext } from '../src/runtime/service-graph';
import { createServiceToken } from '../src/contract/service-token';
import { createDesiredPluginState, MemorySupplyStateStore } from '../src/supply/state-store';
import { testCandidateSource } from './test-candidate-source';

test('service loss and return reconcile consumers without polling or retrying unrelated failures', async () => {
  const token = createServiceToken<{ version: number }>('notification-service');
  const runtimeDomainId = 'service-notifications';
  const store = new MemorySupplyStateStore(runtimeDomainId);
  const records = ['provider', 'consumer', 'broken'].map((id) =>
    createDesiredPluginState({
      packageName: id,
      enabled: true,
      manifest: {
        manifestVersion: 1,
        id,
        name: id,
        version: '1.0.0',
        runtime: { main: 'inline' },
        services: id === 'provider' ? { provided: [token.id] } : id === 'consumer' ? { required: [token.id] } : {},
      },
    }),
  );
  await store.commit({ upsert: records });
  // Observe the real graph while retaining the production implementation.
  let graph!: ServiceGraph;
  let root!: ServiceScopeContext;
  const createScope = ServiceGraph.prototype.createScope;
  const observation = spyOn(ServiceGraph.prototype, 'createScope').mockImplementation(function (options) {
    const scope = createScope.call(this, options);
    if (options.kind === 'application') {
      graph = this;
      root = scope;
    }
    return scope;
  });
  let setups = 0;
  let cleanups = 0;
  let brokenAttempts = 0;
  const manager = new PluginManager({
    runtimeDomainId,
    store,
    reconcileIntervalMs: 0,
    leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
    authorizeService: () => true,
    candidateSource: testCandidateSource(runtimeDomainId, async (desired) => ({
      setup(ctx) {
        if (desired.id === 'broken') {
          brokenAttempts++;
          throw new Error('broken on purpose');
        }
        if (desired.id === 'provider') {
          ctx.provide(token, { version: 1 });
          return;
        }
        ctx.resolve(token);
        setups++;
        return () => {
          cleanups++;
        };
      },
    })),
  });
  observation.mockRestore();
  try {
    await manager.start();
    await manager.reconcileOnce();
    expect(setups).toBe(1);
    const binding = graph.resolve(root, token);
    await graph.withdraw(binding);
    await waitForState(manager, 'pending');
    expect(cleanups).toBe(1);
    graph.provide(root, token, { version: 2 }, binding.owner);
    await waitForState(manager, 'active');
    expect(setups).toBe(2);
    expect(brokenAttempts).toBe(1);
  } finally {
    observation.mockRestore();
    await manager.close();
  }
  expect(cleanups).toBe(2);
});

async function waitForState(manager: PluginManager, state: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await manager.snapshot()).plugins.consumer?.state === state) return;
    await Bun.sleep(5);
  }
  expect((await manager.snapshot()).plugins.consumer?.state).toBe(state);
}

test.each(['stuck', 'failed'] as const)('service notifications retain a consumer with %s cleanup', async (terminal) => {
  const upstream = createServiceToken('upstream');
  const downstream = createServiceToken('downstream');
  const runtimeDomainId = `service-cleanup-${terminal}`;
  const store = new MemorySupplyStateStore(runtimeDomainId);
  await store.commit({
    upsert: ['provider', 'consumer'].map((id) =>
      createDesiredPluginState({
        packageName: id,
        enabled: true,
        manifest: {
          manifestVersion: 1,
          id,
          name: id,
          version: '1.0.0',
          runtime: { main: 'inline' },
          services:
            id === 'provider' ? { provided: [upstream.id] } : { required: [upstream.id], provided: [downstream.id] },
        },
      }),
    ),
  });
  let graph!: ServiceGraph;
  let root!: ServiceScopeContext;
  const createScope = ServiceGraph.prototype.createScope;
  const observation = spyOn(ServiceGraph.prototype, 'createScope').mockImplementation(function (options) {
    const scope = createScope.call(this, options);
    if (options.kind === 'application') {
      graph = this;
      root = scope;
    }
    return scope;
  });
  let finish!: () => void;
  const cleanup = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let setups = 0;
  const manager = new PluginManager({
    runtimeDomainId,
    store,
    reconcileIntervalMs: 0,
    cleanupGraceMs: 20,
    leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
    authorizeService: () => true,
    candidateSource: testCandidateSource(runtimeDomainId, async (desired) => ({
      setup(ctx) {
        if (desired.id === 'provider') {
          ctx.provide(upstream, {});
          return;
        }
        setups++;
        ctx.provide(downstream, {});
        return async () => {
          if (terminal === 'stuck') await cleanup;
          else {
            await Promise.resolve();
            throw new Error('cleanup failed');
          }
        };
      },
    })),
  });
  observation.mockRestore();
  try {
    await manager.start();
    await manager.reconcileOnce();
    const binding = graph.resolve(root, upstream);
    await graph.withdraw(binding);
    await waitForState(manager, terminal);
    graph.provide(root, upstream, {}, binding.owner);
    await manager.reconcileOnce();
    expect((await manager.snapshot()).plugins.consumer?.state).toBe(terminal);
    const provider = (await store.read()).plugins.provider!;
    const replacement = await manager.mutate({ upsert: [{ ...provider, configuration: { revision: 2 } }] });
    if (!replacement.accepted) throw new Error('replacement rejected');
    expect((await replacement.operation.wait()).status).toBe('failed');
    expect((await manager.snapshot()).plugins.consumer?.state).toBe(terminal);
    expect((await manager.snapshot()).plugins.provider?.generation).toBe(1);
    expect(setups).toBe(1);
  } finally {
    finish();
    observation.mockRestore();
    await manager.close();
  }
});
