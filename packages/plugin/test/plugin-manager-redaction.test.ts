import { describe, expect, test } from 'bun:test';
import type { PluginManifest } from '../src/contract/manifest';
import { PluginManager } from '../src/manager/reconciler';
import { createDesiredPluginState, MemorySupplyStateStore } from '../src/supply/state-store';
import { testCandidateSource } from './test-candidate-source';

describe('plugin manager sanitization', () => {
  test('redacts plugin errors before events, snapshots, and persisted terminal diagnostics', async () => {
    const manifest: PluginManifest = {
      manifestVersion: 1,
      id: 'secretive',
      name: 'secretive',
      version: '1.0.0',
      runtime: { main: 'index.ts' },
    };
    const runtimeDomainId = 'redaction-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    await store.commit({
      upsert: [
        createDesiredPluginState({
          packageName: 'secretive',
          manifest,
          enabled: true,
          sourceLabel: 'https://user:pass@example.test/pkg?token=raw-token',
        }),
      ],
    });
    let observationRequest = '';
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: testCandidateSource(runtimeDomainId, async () => ({
        setup() {
          throw new Error('password=hunter2 source=https://u:p@example.test/x?token=raw-token');
        },
      })),
      authorizeObservation(request) {
        observationRequest = JSON.stringify(request);
        return true;
      },
    });
    await manager.start();
    await manager.snapshot({ password: 'observation-secret' });
    expect(observationRequest).not.toContain('observation-secret');
    expect(observationRequest).toContain('[redacted]');
    const subscription = await manager.subscribe({ afterCursor: 0 });
    await manager.reconcileOnce();
    const snapshotText = JSON.stringify(await manager.snapshot());
    const desiredText = JSON.stringify(await store.read());
    const events: unknown[] = [];
    for (let index = 0; index < 3; index++) events.push((await subscription.next()).value);
    const eventText = JSON.stringify(events);
    for (const text of [snapshotText, desiredText, eventText]) {
      expect(text).not.toContain('hunter2');
      expect(text).not.toContain('raw-token');
      expect(text).not.toContain('user:pass');
      expect(text).toContain('[redacted]');
    }
    await subscription.return();
    await manager.close();
  });
});
