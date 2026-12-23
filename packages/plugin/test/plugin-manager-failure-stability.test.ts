import { describe, expect, test } from 'bun:test';
import type { PluginManifest } from '../src/contract/manifest';
import { PluginManager } from '../src/manager/reconciler';
import { createDesiredPluginState, MemorySupplyStateStore } from '../src/supply/state-store';
import { testCandidateSource } from './test-candidate-source';

const manifest: PluginManifest = {
  manifestVersion: 1,
  id: 'failing',
  name: 'failing',
  version: '1.0.0',
  runtime: { main: 'index.ts' },
};

describe('plugin manager failure stability', () => {
  test('runs setup once per stable fingerprint and retries after retryNonce changes', async () => {
    const runtimeDomainId = 'failure-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    await store.commit({ upsert: [createDesiredPluginState({ packageName: 'failing', manifest, enabled: true })] });
    let calls = 0;
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(runtimeDomainId, async () => ({
        setup() {
          calls++;
          throw new Error('apiKey=super-secret');
        },
      })),
    });
    await manager.start();
    await manager.reconcileOnce();
    await manager.reconcileOnce();
    expect(calls).toBe(1);
    expect((await manager.snapshot()).plugins.failing).toMatchObject({ state: 'failed' });

    const failedState = await store.read();
    expect(failedState.revision).toBe(1);
    expect(failedState.plugins.failing?.lastTerminalSummary).toMatchObject({
      status: 'failed',
      code: 'setup_failed',
    });

    const current = await store.read();
    await store.commit({
      expectedRevision: current.revision,
      upsert: [
        createDesiredPluginState({
          packageName: 'failing',
          manifest,
          enabled: true,
          retryNonce: 1,
          previous: current.plugins.failing,
        }),
      ],
    });
    await manager.reconcileOnce();
    expect(calls).toBe(2);
    await manager.close();
  });

  test('marks uncooperative work stuck without blocking an unrelated plugin', async () => {
    const healthyManifest: PluginManifest = { ...manifest, id: 'healthy', name: 'healthy' };
    const runtimeDomainId = 'stuck-isolation-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    await store.commit({
      upsert: [
        createDesiredPluginState({ packageName: 'failing', manifest, enabled: true }),
        createDesiredPluginState({ packageName: 'healthy', manifest: healthyManifest, enabled: true }),
      ],
    });
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      operationTimeoutMs: 5,
      cleanupGraceMs: 5,
      candidateSource: testCandidateSource(runtimeDomainId, async (desired) => ({
        setup: () => (desired.id === 'failing' ? new Promise<void>(() => undefined) : undefined),
      })),
    });
    await manager.start();
    await manager.reconcileOnce();
    expect((await manager.snapshot()).plugins).toMatchObject({
      failing: { state: 'stuck' },
      healthy: { state: 'active' },
    });
    await manager.close();
  });
});
