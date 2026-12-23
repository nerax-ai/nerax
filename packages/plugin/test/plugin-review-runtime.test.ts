import { expect, test } from 'bun:test';
import { ReconcileEngine } from '../src/manager/reconcile-engine';
import { RuntimeRecord } from '../src/manager/runtime-record';
import { EventComposer } from '../src/runtime/event-composer';
import { ServiceGraph } from '../src/runtime/service-graph';
import { createServiceToken } from '../src/contract/service-token';
import { createDesiredPluginState, MemorySupplyStateStore } from '../src/supply/state-store';
import type { CandidateLoader } from '../src/manager/candidate';
import type { PluginManifest } from '../src/contract/manifest';
import type { FiberRuntimeContext } from '../src/runtime/fiber';

function plugin(id: string, version = '1.0.0', services?: PluginManifest['services']) {
  return createDesiredPluginState({
    packageName: id,
    artifactKey: `${id}-${version}`,
    enabled: true,
    manifest: { manifestVersion: 1, id, name: id, version, runtime: { main: 'index.ts' }, services },
  });
}

function harness(loadCandidate: CandidateLoader) {
  const store = new MemorySupplyStateStore('review-runtime');
  const runtimes = new Map<string, RuntimeRecord>();
  const graph = new ServiceGraph({ authorize: () => true });
  const rootScope = graph.createScope({ id: 'root', kind: 'application', owner: { pluginId: '$host', generation: 1 } });
  let revision = 0;
  let allowed = true;
  let checks = 0;
  const engine = new ReconcileEngine({
    events: new EventComposer(),
    graph,
    rootScope,
    runtimes,
    assertWriter() {},
    emit() {},
    manager: {
      leaseRoot: '/unused', // ReconcileEngine does not acquire a manager writer lease.
      runtimeDomainId: store.runtimeDomainId,
      store,
      candidateSource: { runtimeDomainId: store.runtimeDomainId, loadCandidate },
      operationTimeoutMs: 15,
      cleanupGraceMs: 5,
      policyRevision: () => revision,
      authorizeCandidate() {
        checks++;
        return allowed;
      },
    },
  });
  return {
    engine,
    store,
    runtimes,
    graph,
    rootScope,
    checks: () => checks,
    revoke() {
      allowed = false;
      revision++;
    },
  };
}

test('loading is bounded and a late loader never runs setup', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let setups = 0;
  const h = harness(async () => {
    await held;
    return {
      setup() {
        setups++;
      },
    };
  });
  await h.store.commit({ upsert: [plugin('held')] });
  try {
    const result = await Promise.race([
      h.engine.reconcile().then(() => 'settled'),
      Bun.sleep(200).then(() => 'timeout'),
    ]);
    expect(result).toBe('settled');
    expect(h.runtimes.get('held')?.state).toBe('stuck');
    await h.engine.stopAll('shutdown');
  } finally {
    release();
  }
  await Bun.sleep(0);
  expect(setups).toBe(0);
});

test('policy revocation checks the active generation despite failed desired replacement', async () => {
  let disposed = 0;
  const h = harness(async (desired) => ({
    setup(ctx) {
      if (desired.version === '2.0.0') throw new Error('bad update');
      ctx.defer(() => {
        disposed++;
      });
    },
  }));
  await h.store.commit({ upsert: [plugin('grant')] });
  await h.engine.reconcile();
  await h.store.commit({ upsert: [plugin('grant', '2.0.0')] });
  await h.engine.reconcile();
  h.revoke();
  await h.engine.reconcile();
  expect(h.runtimes.get('grant')?.state).not.toBe('active');
  expect(disposed).toBe(1);
  await h.engine.stopAll('done');
});

test('subset replacement preserves scopes still used by the provider and settles policy once', async () => {
  const token = createServiceToken<string>('value');
  const contexts = new Map<string, FiberRuntimeContext>();
  const probe = createServiceToken<string>('probe');
  const h = harness(async (desired) => ({
    setup(ctx) {
      contexts.set(desired.id, ctx);
      if (desired.id === 'provider') ctx.provide(token, desired.version);
      else ctx.resolve(token);
    },
  }));
  await h.store.commit({
    upsert: [
      plugin('provider', '1.0.0', { provided: ['value'], optional: ['probe'] }),
      plugin('consumer', '1.0.0', { required: ['value'] }),
    ],
  });
  await h.engine.reconcile();
  await h.store.commit({ upsert: [plugin('provider', '2.0.0', { provided: ['value'], optional: ['probe'] })] });
  await h.engine.reconcile();
  const checks = h.checks();
  await h.engine.reconcile();
  expect(h.checks()).toBe(checks);
  await h.store.commit({ upsert: [plugin('consumer', '2.0.0', { required: ['value'] })] });
  await h.engine.reconcile();
  expect(() => contexts.get('provider')!.optional(probe)).not.toThrow();
  expect(h.runtimes.get('provider')?.state).toBe('active');
  await h.engine.stopAll('done');
});

for (const cleanup of ['failed', 'stuck'] as const) {
  test(`rollback retains ${cleanup} candidate ownership and blocks further replacement`, async () => {
    let attempts = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness(async (desired) => ({
      setup(ctx) {
        attempts++;
        if (desired.version === '1.0.0') return;
        ctx.defer(() => {
          if (cleanup === 'failed') throw new Error('cleanup failed');
          return held;
        });
        throw new Error('setup failed');
      },
    }));
    try {
      await h.store.commit({ upsert: [plugin('rollback')] });
      await h.engine.reconcile();
      await h.store.commit({ upsert: [plugin('rollback', '2.0.0')] });
      await h.engine.reconcile();
      const record = h.runtimes.get('rollback')!;
      expect(record.state).toBe('active');
      expect(record.cleanupBlocked).toBe(true);
      expect([...record.pinnedArtifacts]).toContain('rollback-2.0.0');
      await h.store.commit({ upsert: [{ ...plugin('rollback', '2.0.0'), retryNonce: 1 }] });
      await h.engine.reconcile();
      expect(attempts).toBe(2);
      await h.store.commit({ remove: ['rollback'] });
      await h.engine.reconcile();
      expect(h.runtimes.has('rollback')).toBe(true);
    } finally {
      release();
      await h.engine.stopAll('done');
    }
  });
}

test('failed clean replacement does not reuse candidate generation', async () => {
  const seen: number[] = [];
  const h = harness(async (desired) => ({
    setup(ctx) {
      seen.push(ctx.generation);
      if (desired.version === '2.0.0') throw new Error('bad');
    },
  }));
  for (const version of ['1.0.0', '2.0.0', '3.0.0']) {
    await h.store.commit({ upsert: [plugin('generation', version)] });
    await h.engine.reconcile();
  }
  expect(seen).toEqual([1, 2, 3]);
  await h.engine.stopAll('done');
});

test('late failing disposer remains owned after candidate setup times out', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let attempts = 0;
  const h = harness(async (desired) => ({
    async setup() {
      attempts++;
      if (desired.version === '1.0.0') return;
      await held;
      return () => {
        throw new Error('late cleanup failed');
      };
    },
  }));
  try {
    await h.store.commit({ upsert: [plugin('late')] });
    await h.engine.reconcile();
    await h.store.commit({ upsert: [plugin('late', '2.0.0')] });
    await h.engine.reconcile();
    release();
    await Bun.sleep(0);
    await h.store.commit({ upsert: [{ ...plugin('late', '2.0.0'), retryNonce: 1 }] });
    await h.engine.reconcile();
    const record = h.runtimes.get('late')!;
    expect(record.cleanupBlocked).toBe(true);
    expect(record.cleanupOwners.size).toBe(1);
    expect([...record.pinnedArtifacts]).toContain('late-2.0.0');
    expect(attempts).toBe(2);
  } finally {
    release();
    await h.engine.stopAll('done');
  }
});

for (const replacement of [false, true]) {
  test(`policy changes during ${replacement ? 'replacement' : 'activation'} cannot be recorded as approved`, async () => {
    const h = harness(async (desired) => ({
      setup() {
        if (!replacement || desired.version === '2.0.0') h.revoke();
      },
    }));
    try {
      await h.store.commit({ upsert: [plugin('policy-race')] });
      await h.engine.reconcile();
      if (replacement) {
        await h.store.commit({ upsert: [plugin('policy-race', '2.0.0')] });
        await h.engine.reconcile();
        expect(h.runtimes.get('policy-race')?.generation).toBe(1);
      }
      await h.engine.reconcile();
      expect(h.runtimes.get('policy-race')?.state).not.toBe('active');
    } finally {
      await h.engine.stopAll('done');
    }
  });
}
