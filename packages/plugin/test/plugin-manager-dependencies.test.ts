import { describe, expect, test } from 'bun:test';
import { createServiceToken } from '../src/contract/service-token';
import type { PluginManifest } from '../src/contract/manifest';
import { buildDependencyGraph } from '../src/manager/dependency-graph';
import { PluginManager } from '../src/manager/reconciler';
import { createDesiredPluginState, MemorySupplyStateStore } from '../src/supply/state-store';
import { testCandidateSource } from './test-candidate-source';

function manifest(id: string, extra: Partial<PluginManifest> = {}): PluginManifest {
  return { manifestVersion: 1, id, name: id, version: '1.0.0', runtime: { main: 'index.ts' }, ...extra };
}

describe('plugin manager dependency projection', () => {
  test('keeps required package and service dependencies pending before setup, while optional edges do not block', async () => {
    const search = createServiceToken<{ ok: boolean }>('search');
    const runtimeDomainId = 'dependency-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    const consumer = createDesiredPluginState({
      packageName: 'consumer',
      enabled: true,
      manifest: manifest('consumer', {
        dependencies: { provider: '^1.0.0' },
        optionalDependencies: { optional: '*' },
        services: { required: [search.id], optional: ['telemetry'] },
      }),
    });
    await store.commit({ upsert: [consumer] });
    let consumerSetups = 0;
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      authorizeService: () => true,
      candidateSource: testCandidateSource(runtimeDomainId, async (desired) => ({
        setup: (ctx) => {
          if (desired.id === 'consumer') {
            consumerSetups++;
            expect(ctx.resolve(search)).toEqual({ ok: true });
          } else ctx.provide(search, { ok: true });
        },
      })),
    });
    await manager.start();
    await manager.reconcileOnce();
    expect((await manager.snapshot()).plugins.consumer).toMatchObject({ state: 'pending' });
    expect(consumerSetups).toBe(0);

    await store.commit({
      expectedRevision: 1,
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          enabled: true,
          manifest: manifest('provider', { services: { provided: [search.id] } }),
        }),
      ],
    });
    await manager.reconcileOnce();
    expect((await manager.snapshot()).plugins.consumer).toMatchObject({ state: 'active' });
    expect(consumerSetups).toBe(1);
    await manager.close();
  });

  test('reports the complete edge-typed chain for a mixed manifest/service cycle', () => {
    const graph = buildDependencyGraph({
      provider: createDesiredPluginState({
        packageName: 'provider',
        enabled: true,
        manifest: manifest('provider', { dependencies: { consumer: '*' }, services: { provided: ['search'] } }),
      }),
      consumer: createDesiredPluginState({
        packageName: 'consumer',
        enabled: true,
        manifest: manifest('consumer', { services: { required: ['search'] } }),
      }),
    });
    expect(graph.cycles).toEqual([
      {
        nodes: ['consumer', 'provider', 'consumer'],
        edges: [
          { from: 'consumer', to: 'provider', kind: 'service', serviceId: 'search' },
          { from: 'provider', to: 'consumer', kind: 'manifest', range: '*' },
        ],
      },
    ]);
  });

  test('stops consumers before provider cleanup on planned provider loss', async () => {
    const search = createServiceToken('ordered-search');
    const runtimeDomainId = 'provider-loss-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    await store.commit({
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          enabled: true,
          manifest: manifest('provider', { services: { provided: [search.id] } }),
        }),
        createDesiredPluginState({
          packageName: 'consumer',
          enabled: true,
          manifest: manifest('consumer', { services: { required: [search.id] } }),
        }),
      ],
    });
    const order: string[] = [];
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      authorizeService: () => true,
      candidateSource: testCandidateSource(runtimeDomainId, async (desired) => ({
        setup(ctx) {
          if (desired.id === 'provider') ctx.provide(search, { ok: true });
          else ctx.resolve(search);
          ctx.defer(() => order.push(desired.id));
        },
      })),
    });
    await manager.start();
    await manager.reconcileOnce();
    const events = await manager.subscribe({ afterCursor: (await manager.snapshot()).watermark });
    const current = await store.read();
    await store.commit({
      expectedRevision: current.revision,
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          enabled: false,
          manifest: current.plugins.provider!.manifest,
          previous: current.plugins.provider,
        }),
      ],
    });
    await manager.reconcileOnce();
    expect(order).toEqual(['consumer', 'provider']);
    expect((await manager.snapshot()).plugins).toMatchObject({
      provider: { state: 'installed' },
      consumer: { state: 'pending' },
    });
    const transitions = [await events.next(), await events.next(), await events.next(), await events.next()];
    expect(JSON.stringify(transitions)).toContain('stopping');
    await events.return();
    await manager.close();
  });

  test('policy revision re-evaluates grants and demotes affected consumers without rerunning setup', async () => {
    const search = createServiceToken('grant-search');
    const runtimeDomainId = 'policy-revision-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    await store.commit({
      upsert: [
        createDesiredPluginState({
          packageName: 'provider',
          enabled: true,
          manifest: manifest('provider', { services: { provided: [search.id] } }),
        }),
        createDesiredPluginState({
          packageName: 'consumer',
          enabled: true,
          manifest: manifest('consumer', { services: { required: [search.id] } }),
        }),
      ],
    });
    let revision = 1;
    let consumeAllowed = true;
    let consumerSetups = 0;
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      policyRevision: () => revision,
      authorizeService: (request) => request.action !== 'consume' || consumeAllowed,
      candidateSource: testCandidateSource(runtimeDomainId, async (desired) => ({
        setup(ctx) {
          if (desired.id === 'provider') ctx.provide(search, { ok: true });
          else {
            consumerSetups++;
            ctx.resolve(search);
          }
        },
      })),
    });
    await manager.start();
    await manager.reconcileOnce();
    consumeAllowed = false;
    revision++;
    await manager.reconcileOnce();
    expect(consumerSetups).toBe(1);
    expect((await manager.snapshot()).plugins).toMatchObject({
      provider: { state: 'active' },
      consumer: { state: 'pending', diagnostic: { code: 'authorization_denied' } },
    });
    await manager.close();
  });
});
