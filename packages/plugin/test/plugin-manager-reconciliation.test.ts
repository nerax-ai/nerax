import { describe, expect, test } from 'bun:test';
import { createDesiredPluginState, MemorySupplyStateStore } from '../src/supply/state-store';
import { PluginManager } from '../src/manager/reconciler';
import type { PluginManifest } from '../src/contract/manifest';
import type { ContributionHostContext } from '../src/contract/contribution';
import { testCandidateSource } from './test-candidate-source';

function manifest(id: string): PluginManifest {
  return { manifestVersion: 1, id, name: id, version: '1.0.0', runtime: { main: 'index.ts' } };
}

describe('plugin manager reconciliation', () => {
  test('converges desired records, creates runtime ownership automatically, and reconstructs after restart', async () => {
    const store = new MemorySupplyStateStore('reconcile-test');
    await store.commit({
      upsert: [createDesiredPluginState({ packageName: 'simple', manifest: manifest('simple'), enabled: true })],
    });
    let setups = 0;
    const options = {
      runtimeDomainId: store.runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({
        setup: () => {
          setups++;
        },
      })),
    };
    const first = new PluginManager(options);
    await first.start();
    await first.reconcileOnce();
    expect((await first.snapshot()).plugins.simple).toMatchObject({ state: 'active', generation: 1 });
    expect(setups).toBe(1);
    await first.close();

    const restarted = new PluginManager(options);
    await restarted.start();
    await restarted.reconcileOnce();
    expect((await restarted.snapshot()).plugins.simple).toMatchObject({ state: 'active', generation: 1 });
    expect(await restarted.listOperationIds()).toEqual([]);
    expect(setups).toBe(2);
    await restarted.close();
  });

  test('returns accepted desired revision separately from convergence completion', async () => {
    const store = new MemorySupplyStateStore('operation-test');
    const manager = new PluginManager({
      runtimeDomainId: store.runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({ setup() {} })),
    });
    await manager.start();
    const mutation = await manager.mutate({
      expectedRevision: 0,
      upsert: [createDesiredPluginState({ packageName: 'op', manifest: manifest('op'), enabled: true })],
    });
    expect(mutation.accepted).toBe(true);
    if (!mutation.accepted) throw new Error('expected accepted mutation');
    expect(mutation.desiredRevision).toBe(1);
    expect(mutation.targetGenerations.op).toBe(1);
    expect((await mutation.operation.query()).status).toBe('running');
    expect((await mutation.operation.wait()).status).toBe('succeeded');
    await manager.close();
  });

  test('rejects operation-capacity exhaustion before committing desired state', async () => {
    const store = new MemorySupplyStateStore('operation-capacity-test');
    const manager = new PluginManager({
      runtimeDomainId: store.runtimeDomainId,
      store,
      reconcileIntervalMs: 0,
      operationCapacity: 1,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({ setup() {} })),
    });
    await manager.start();
    const first = await manager.mutate({
      upsert: [createDesiredPluginState({ packageName: 'first', manifest: manifest('first'), enabled: true })],
    });
    if (!first.accepted) throw new Error('expected accepted mutation');

    await expect(
      manager.mutate({
        upsert: [createDesiredPluginState({ packageName: 'second', manifest: manifest('second'), enabled: false })],
      }),
    ).rejects.toThrow('operation capacity is exhausted');
    expect((await store.read()).revision).toBe(1);
    expect((await store.read()).plugins.second).toBeUndefined();
    await manager.close();
  });

  test('publishes correlatable operation start and terminal events recoverable from a snapshot', async () => {
    const store = new MemorySupplyStateStore('operation-event-test');
    const manager = new PluginManager({
      runtimeDomainId: store.runtimeDomainId,
      store,
      reconcileIntervalMs: 0,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({ setup() {} })),
    });
    await manager.start();
    const events = await manager.subscribe({ afterCursor: 0 });
    const mutation = await manager.mutate({
      upsert: [createDesiredPluginState({ packageName: 'evented', manifest: manifest('evented'), enabled: true })],
    });
    if (!mutation.accepted) throw new Error('expected accepted mutation');
    await mutation.operation.wait();
    const operationEvents: Array<{ operationId?: string; outcome?: string }> = [];
    for (let index = 0; index < 8 && operationEvents.length < 2; index++) {
      const delivery = await events.next();
      if (!delivery.done && delivery.value.type === 'event' && delivery.value.value.kind === 'operation') {
        operationEvents.push(delivery.value.value);
      }
    }
    expect(operationEvents).toEqual([
      {
        kind: 'operation',
        desiredRevision: 1,
        managerEpoch: manager.managerEpoch,
        affectedPluginIds: ['evented'],
        operationId: mutation.operation.id,
        outcome: 'running',
      },
      {
        kind: 'operation',
        desiredRevision: 1,
        managerEpoch: manager.managerEpoch,
        affectedPluginIds: ['evented'],
        operationId: mutation.operation.id,
        outcome: 'succeeded',
      },
    ]);
    expect((await manager.snapshot()).operations?.[mutation.operation.id]).toMatchObject({
      status: 'succeeded',
      desiredRevision: 1,
    });
    await events.return();
    await manager.close();
  });

  test('reports failed, pending, and stuck target outcomes instead of false operation success', async () => {
    const cases = [
      {
        id: 'failed-op',
        expected: 'failed',
        manifest: manifest('failed-op'),
        setup: () => {
          throw new Error('setup failed');
        },
      },
      {
        id: 'pending-op',
        expected: 'pending',
        manifest: { ...manifest('pending-op'), dependencies: { missing: '*' } },
        setup: () => undefined,
      },
      {
        id: 'stuck-op',
        expected: 'stuck',
        manifest: manifest('stuck-op'),
        setup: () => new Promise<void>(() => undefined),
      },
    ] as const;

    for (const entry of cases) {
      const store = new MemorySupplyStateStore(`operation-${entry.id}`);
      const manager = new PluginManager({
        runtimeDomainId: store.runtimeDomainId,
        store,
        reconcileIntervalMs: 0,
        operationTimeoutMs: entry.id === 'stuck-op' ? 5 : 1_000,
        cleanupGraceMs: 5,
        leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
        candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({ setup: entry.setup })),
      });
      await manager.start();
      const mutation = await manager.mutate({
        upsert: [createDesiredPluginState({ packageName: entry.id, manifest: entry.manifest, enabled: true })],
      });
      if (!mutation.accepted) throw new Error('expected accepted mutation');
      expect((await mutation.operation.wait()).status).toBe(entry.expected);
      await manager.close();
    }
  });

  test('resolves a validated contribution contract without invoking or sanitizing the host value', async () => {
    const store = new MemorySupplyStateStore('resolve-contract-test');
    const contributionManifest: PluginManifest = {
      ...manifest('contract'),
      contributes: {
        provider: {
          id: 'main',
          executable: true,
          defaultOptions: { region: 'default' },
          schema: {
            fields: [
              { name: 'region', type: 'string', required: true },
              { name: 'apiKey', type: 'string', secret: true },
            ],
          },
        },
      },
    };
    await store.commit({
      upsert: [createDesiredPluginState({ packageName: 'contract', manifest: contributionManifest, enabled: true })],
    });
    let calls = 0;
    const product = {
      apiKey: 'host-secret',
      run() {
        return 'ok';
      },
    };
    const manager = new PluginManager({
      runtimeDomainId: store.runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({
        setup(ctx) {
          ctx.bind({
            type: 'provider',
            id: 'main',
            factory(options) {
              calls++;
              expect(options).toEqual({ region: 'default' });
              return product;
            },
          });
        },
      })),
    });
    await manager.start();
    await manager.reconcileOnce();
    const resolved = await manager.resolveContribution('contract', 'provider', 'main');
    expect(calls).toBe(0);
    expect(await resolved.invoke({}, hostContext())).toBe(product);
    expect(product.apiKey).toBe('host-secret');
    expect(product.run()).toBe('ok');
    await expect(resolved.invoke({ region: 42 }, hostContext())).rejects.toThrow();
    await manager.close();
  });

  test('coalesces interval reconciliation while one pass is blocked', async () => {
    class BlockingStore extends MemorySupplyStateStore {
      reads = 0;
      started!: () => void;
      release!: () => void;
      readonly firstReadStarted = new Promise<void>((resolve) => {
        this.started = resolve;
      });
      readonly firstReadReleased = new Promise<void>((resolve) => {
        this.release = resolve;
      });

      override async read() {
        this.reads++;
        if (this.reads === 1) {
          this.started();
          await this.firstReadReleased;
        }
        return super.read();
      }
    }

    const store = new BlockingStore('interval-coalesce-test');
    const manager = new PluginManager({
      runtimeDomainId: store.runtimeDomainId,
      store,
      reconcileIntervalMs: 2,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({ setup() {} })),
    });
    await manager.start();
    await store.firstReadStarted;
    await Bun.sleep(20);
    const closing = manager.close();
    store.release();
    await closing;
    expect(store.reads).toBe(1);
  });

  test('accepts one expected revision and returns one structured conflict without lost update', async () => {
    const store = new MemorySupplyStateStore('conflict-test');
    const manager = new PluginManager({
      runtimeDomainId: store.runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({ setup() {} })),
    });
    await manager.start();
    const alpha = createDesiredPluginState({ packageName: 'alpha', manifest: manifest('alpha'), enabled: false });
    const beta = createDesiredPluginState({ packageName: 'beta', manifest: manifest('beta'), enabled: false });
    const [accepted, conflict] = await Promise.all([
      manager.mutate({ expectedRevision: 0, upsert: [alpha] }),
      manager.mutate({ expectedRevision: 0, upsert: [beta] }),
    ]);
    expect([accepted.accepted, conflict.accepted].sort()).toEqual([false, true]);
    const rejected = accepted.accepted ? conflict : accepted;
    expect(rejected).toMatchObject({ accepted: false, reason: 'revision_conflict', currentRevision: 1 });
    expect(Object.keys((await store.read()).plugins)).toHaveLength(1);
    if (accepted.accepted) await accepted.operation.wait();
    if (conflict.accepted) await conflict.operation.wait();
    await manager.close();
  });

  test('operation cancellation is in-memory and a read-only manager rejects mutation', async () => {
    const store = new MemorySupplyStateStore('cancel-test');
    const options = {
      runtimeDomainId: store.runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({ setup() {} })),
    };
    const manager = new PluginManager(options);
    await manager.start();
    const accepted = await manager.mutate({
      upsert: [createDesiredPluginState({ packageName: 'cancelled', manifest: manifest('cancelled'), enabled: true })],
    });
    if (!accepted.accepted) throw new Error('expected accepted mutation');
    expect(await accepted.operation.cancel()).toBe(true);
    expect(await accepted.operation.wait()).toMatchObject({ status: 'cancelled', desiredRevision: 1 });
    await manager.close();

    const observer = new PluginManager({ ...options, readOnly: true });
    await observer.start();
    await expect(observer.mutate({ remove: ['cancelled'] })).rejects.toThrow('active reconciliation writer');
    await observer.close();
  });

  test('cancelling a running operation aborts the candidate generation signal', async () => {
    const store = new MemorySupplyStateStore('running-cancel-test');
    let setupStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      setupStarted = resolve;
    });
    let observedAbort = false;
    const manager = new PluginManager({
      runtimeDomainId: store.runtimeDomainId,
      store,
      reconcileIntervalMs: 0,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      operationTimeoutMs: 1_000,
      cleanupGraceMs: 50,
      candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({
        setup(ctx) {
          setupStarted();
          return new Promise<void>((resolve) =>
            ctx.signal.addEventListener(
              'abort',
              () => {
                observedAbort = true;
                resolve();
              },
              { once: true },
            ),
          );
        },
      })),
    });
    await manager.start();
    const accepted = await manager.mutate({
      upsert: [createDesiredPluginState({ packageName: 'slow', manifest: manifest('slow'), enabled: true })],
    });
    if (!accepted.accepted) throw new Error('expected accepted mutation');
    await started;
    expect(await accepted.operation.cancel()).toBe(true);
    expect(await accepted.operation.wait()).toMatchObject({ status: 'cancelled' });
    await Bun.sleep(10);
    expect(observedAbort).toBe(true);
    await manager.close();
  });

  test('manager shutdown aborts active reconciliation and cancels its operation handle', async () => {
    const store = new MemorySupplyStateStore('shutdown-cancel-test');
    let setupStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      setupStarted = resolve;
    });
    let observedAbort = false;
    const manager = new PluginManager({
      runtimeDomainId: store.runtimeDomainId,
      store,
      reconcileIntervalMs: 0,
      operationTimeoutMs: 1_000,
      cleanupGraceMs: 50,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({
        setup(ctx) {
          setupStarted();
          return new Promise<void>((resolve) =>
            ctx.signal.addEventListener(
              'abort',
              () => {
                observedAbort = true;
                resolve();
              },
              { once: true },
            ),
          );
        },
      })),
    });
    await manager.start();
    const mutation = await manager.mutate({
      upsert: [createDesiredPluginState({ packageName: 'shutdown', manifest: manifest('shutdown'), enabled: true })],
    });
    if (!mutation.accepted) throw new Error('expected accepted mutation');
    await started;
    await manager.close();
    expect(observedAbort).toBe(true);
    expect(await mutation.operation.wait()).toMatchObject({ status: 'cancelled' });
  });

  test('snapshot watermark followed by manager subscription has no blind interval', async () => {
    const store = new MemorySupplyStateStore('manager-watermark-test');
    const manager = new PluginManager({
      runtimeDomainId: store.runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({ setup() {} })),
    });
    await manager.start();
    const snapshot = await manager.snapshot();
    await store.commit({
      upsert: [createDesiredPluginState({ packageName: 'later', manifest: manifest('later'), enabled: true })],
    });
    await manager.reconcileOnce();
    const subscription = await manager.subscribe({ afterCursor: snapshot.watermark });
    const event = await subscription.next();
    expect(event.value).toMatchObject({ type: 'event', value: { pluginId: 'later', state: 'activating' } });
    await subscription.return();
    await manager.close();
  });

  test('publishes stopping and absent actual states when an installed plugin is removed', async () => {
    const store = new MemorySupplyStateStore('absent-test');
    await store.commit({
      upsert: [createDesiredPluginState({ packageName: 'removed', manifest: manifest('removed'), enabled: true })],
    });
    const manager = new PluginManager({
      runtimeDomainId: store.runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(store.runtimeDomainId, async () => ({ setup() {} })),
    });
    await manager.start();
    await manager.reconcileOnce();
    const subscription = await manager.subscribe({ afterCursor: (await manager.snapshot()).watermark });
    const current = await store.read();
    await store.commit({ expectedRevision: current.revision, remove: ['removed'] });
    await manager.reconcileOnce();
    const transitions = [await subscription.next(), await subscription.next()];
    expect(JSON.stringify(transitions)).toContain('stopping');
    expect(JSON.stringify(transitions)).toContain('absent');
    expect((await manager.snapshot()).plugins.removed).toBeUndefined();
    await subscription.return();
    await manager.close();
  });
});

function hostContext(): ContributionHostContext {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    async dispose() {},
  };
}
