import { describe, expect, test } from 'bun:test';
import { PluginManager } from '../src/manager/reconciler';
import { createDesiredPluginState, MemorySupplyStateStore } from '../src/supply/state-store';
import { testCandidateSource } from './test-candidate-source';
import { RuntimeRecord, cloneRuntimeRecord } from '../src/manager/runtime-record';
import { Fiber } from '../src/runtime/fiber';
import { ServiceGraph } from '../src/runtime/service-graph';

function desired(id: string, enabled = true) {
  return createDesiredPluginState({
    packageName: id,
    enabled,
    manifest: { manifestVersion: 1, id, name: id, version: '1.0.0', runtime: { main: 'index.ts' } },
  });
}

describe('manager state ownership', () => {
  for (const outcome of ['failed', 'stuck'] as const) {
    test(`disable preserves ${outcome} cleanup across reconciliation and re-enable`, async () => {
      const plugin = desired(`cleanup-${outcome}`);
      const store = new MemorySupplyStateStore(`projection-${plugin.id}`);
      let setups = 0;
      let release!: () => void;
      const cleanup = new Promise<void>((resolve) => {
        release = resolve;
      });
      const manager = new PluginManager({
        runtimeDomainId: store.runtimeDomainId,
        store,
        reconcileIntervalMs: 0,
        cleanupGraceMs: 5,
        leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
        candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({
          setup(ctx) {
            setups++;
            ctx.defer(() => {
              if (outcome === 'failed') throw new Error('cannot release resource');
              return cleanup;
            });
          },
        })),
      });
      await manager.start();
      try {
        const installed = await manager.mutate({ upsert: [plugin] });
        if (!installed.accepted) throw new Error('mutation rejected');
        expect((await installed.operation.wait()).status).toBe('succeeded');
        const disabled = await manager.mutate({ upsert: [{ ...plugin, enabled: false }] });
        if (!disabled.accepted) throw new Error('mutation rejected');
        expect((await disabled.operation.wait()).status).toBe(outcome);
        expect((await store.read()).plugins[plugin.id]!.enabled).toBe(false);
        const snapshot = (await manager.snapshot()).plugins[plugin.id]!;
        expect(snapshot.state).toBe(outcome);
        expect(snapshot.diagnostic?.code).toBe(outcome === 'stuck' ? 'operation_stuck' : 'cleanup_degraded');
        await manager.reconcileOnce();
        expect((await manager.snapshot()).plugins[plugin.id]!.state).toBe(outcome);

        // Neither a new attempt nor dependency blockers may hide retained cleanup.
        const enabled = await manager.mutate({
          upsert: [
            {
              ...plugin,
              retryNonce: plugin.retryNonce + 1,
              manifest: { ...plugin.manifest, dependencies: { unavailable: '*' } },
            },
          ],
        });
        if (!enabled.accepted) throw new Error('mutation rejected');
        expect((await enabled.operation.wait()).status).toBe(outcome);
        expect((await manager.snapshot()).plugins[plugin.id]!.state).toBe(outcome);
        const retried = await manager.mutate({ upsert: [{ ...plugin, retryNonce: plugin.retryNonce + 2 }] });
        if (!retried.accepted) throw new Error('mutation rejected');
        expect((await retried.operation.wait()).status).toBe(outcome);
        expect(setups).toBe(1);
        const removed = await manager.mutate({ remove: [plugin.id] });
        if (!removed.accepted) throw new Error('mutation rejected');
        expect((await removed.operation.wait()).status).toBe(outcome);
        expect((await store.read()).plugins[plugin.id]).toBeUndefined();
        expect((await manager.snapshot()).plugins[plugin.id]!.state).toBe(outcome);
      } finally {
        release();
        await manager.close();
      }
    });
  }

  for (const initial of ['installed', 'pending', 'failed'] as const) {
    test(`removes a ${initial} plugin without requiring an active Fiber`, async () => {
      const plugin = desired(`remove-${initial}`, initial !== 'installed');
      if (initial === 'pending') plugin.manifest.dependencies = { missing: '*' };
      const store = new MemorySupplyStateStore(`projection-${plugin.id}`);
      await store.commit({ upsert: [plugin] });
      const manager = new PluginManager({
        runtimeDomainId: store.runtimeDomainId,
        store,
        reconcileIntervalMs: 0,
        leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
        candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({
          setup() {
            if (initial === 'failed') throw new Error('setup failed');
          },
        })),
      });
      await manager.start();
      try {
        await manager.reconcileOnce();
        expect((await manager.snapshot()).plugins[plugin.id]!.state).toBe(initial);
        const removed = await manager.mutate({ remove: [plugin.id] });
        if (!removed.accepted) throw new Error('mutation rejected');
        expect((await removed.operation.wait()).status).toBe('succeeded');
        expect((await manager.snapshot()).plugins[plugin.id]).toBeUndefined();
      } finally {
        await manager.close();
      }
    });
  }

  test('derives lifecycle and contributions from the Fiber without a synchronization pass', async () => {
    const runtime = new RuntimeRecord(desired('projection'));
    const fiber = new Fiber({
      pluginId: runtime.desired.id,
      generation: 1,
      desiredRevision: 1,
      graph: new ServiceGraph(),
      contributionDescriptors: [{ type: 'tool', id: 'main', executable: true }],
    });
    runtime.fiber = fiber;
    expect(runtime.state).toBe('pending');
    try {
      await fiber.start((ctx) => ctx.bind({ type: 'tool', id: 'main', factory: () => 'ok' }));
      expect(runtime.state).toBe('activating');
      expect(runtime.bindings).toEqual([]);
      await fiber.publish();
      expect(runtime.state).toBe('active');
      expect(runtime.bindings).toHaveLength(1);
      const previous = cloneRuntimeRecord(runtime);
      runtime.phase = 'replacing';
      expect(runtime.state).toBe('replacing');
      expect(previous.state).toBe('active');
      runtime.phase = undefined;
      const stopping = fiber.stop();
      expect(runtime.state).toBe('stopping');
      expect(runtime.bindings).toEqual([]);
      await stopping;
      expect(runtime.state).toBe('pending');
      expect(previous.state).toBe('pending');
      runtime.desired = { ...runtime.desired, enabled: false };
      expect(runtime.state).toBe('installed');
      expect(Object.hasOwn(runtime, 'state')).toBe(false);
      expect(Object.hasOwn(runtime, 'bindings')).toBe(false);
    } finally {
      await fiber.stop();
    }
  });

  test('cancelled setup with failed cleanup remains failed instead of pending', async () => {
    const plugin = desired('cancel-cleanup');
    const store = new MemorySupplyStateStore('projection-cancel-cleanup');
    const manager = new PluginManager({
      runtimeDomainId: store.runtimeDomainId,
      store,
      reconcileIntervalMs: 0,
      operationTimeoutMs: 5,
      cleanupGraceMs: 50,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({
        async setup(ctx) {
          ctx.defer(() => {
            throw new Error('cleanup failed');
          });
          await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
        },
      })),
    });
    await manager.start();
    try {
      const accepted = await manager.mutate({ upsert: [plugin] });
      if (!accepted.accepted) throw new Error('mutation rejected');
      expect((await accepted.operation.wait()).status).toBe('failed');
      expect((await manager.snapshot()).plugins[plugin.id]).toMatchObject({
        state: 'failed',
        diagnostic: { code: 'cleanup_degraded' },
      });
      const disabled = await manager.mutate({ upsert: [{ ...plugin, enabled: false }] });
      if (!disabled.accepted) throw new Error('mutation rejected');
      expect((await disabled.operation.wait()).status).toBe('failed');
    } finally {
      await manager.close();
    }
  });
});
