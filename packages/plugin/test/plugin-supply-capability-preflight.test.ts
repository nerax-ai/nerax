import { describe, expect, test } from 'bun:test';
import { installSupplyCandidate } from '../src/supply/installer';
import { MemorySupplyStateStore } from '../src/supply/state-store';
import type { PluginManifest } from '../src/types';

function manifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    manifestVersion: 1,
    id: 'preflight-plugin',
    name: 'Preflight Plugin',
    version: '1.0.0',
    runtime: { main: 'index.ts' },
    permissions: ['network'],
    services: { required: ['search'], provided: ['preflight-provider'] },
    ...overrides,
  };
}

describe('plugin supply capability preflight', () => {
  test('authorizes source before I/O and candidate fingerprint before publication or desired commit', async () => {
    const calls: string[] = [];
    const store = new MemorySupplyStateStore('preflight-order');
    const candidate = { pluginDir: '/staging/preflight', artifactSlot: 'preflight-slot' };
    const result = await installSupplyCandidate({
      source: { type: 'npm', ref: 'preflight-package', installArg: 'preflight-package' },
      sourceLabel: 'preflight-package',
      enabled: true,
      expectedRevision: 0,
      store,
      authorizeSource: async () => calls.push('authorize-source'),
      acquire: async () => {
        calls.push('acquire');
        return candidate;
      },
      inspect: async () => {
        calls.push('inspect');
        return { manifest: manifest(), integrity: 'sha256-candidate' };
      },
      authorizeCandidate: async (request) => {
        calls.push(`authorize-candidate:${request.fingerprint}`);
        return { allowed: true };
      },
      publish: async () => {
        calls.push('publish');
        return { artifactKey: 'immutable-preflight-v1' };
      },
      reclaim: async () => calls.push('reclaim'),
    });

    expect(result).toMatchObject({ accepted: true, pluginId: 'preflight-plugin', revision: 1 });
    expect(calls.map((entry) => entry.split(':', 1)[0])).toEqual([
      'authorize-source',
      'acquire',
      'inspect',
      'authorize-candidate',
      'publish',
    ]);
    expect(calls).not.toContain('reclaim');
  });

  test('source denial prevents acquisition I/O', async () => {
    let acquired = false;
    await expect(
      installSupplyCandidate({
        source: { type: 'npm', ref: 'denied-package', installArg: 'denied-package' },
        sourceLabel: 'denied-package',
        enabled: true,
        store: new MemorySupplyStateStore('preflight-source-denial'),
        authorizeSource: async () => ({ allowed: false, reason: 'source denied' }),
        acquire: async () => {
          acquired = true;
          return { pluginDir: '/never', artifactSlot: 'never' };
        },
        inspect: async () => ({ manifest: manifest() }),
        authorizeCandidate: async () => ({ allowed: true }),
        publish: async () => ({ artifactKey: 'never' }),
        reclaim: async () => undefined,
      }),
    ).rejects.toThrow('source denied');
    expect(acquired).toBe(false);
  });

  test('rejects executable custom preparation unless candidate authorization and tooling trust both allow it', async () => {
    const calls: string[] = [];
    await expect(
      installSupplyCandidate({
        source: { type: 'file', ref: '/candidate', installArg: '/candidate' },
        sourceLabel: '/candidate',
        enabled: false,
        expectedRevision: 0,
        store: new MemorySupplyStateStore('preflight-custom-preparation'),
        authorizeSource: async () => undefined,
        acquire: async () => ({ pluginDir: '/candidate', artifactSlot: 'candidate-slot' }),
        inspect: async () => ({ manifest: manifest() }),
        authorizeCandidate: async () => ({ allowed: true, allowExecutablePreparation: false }),
        preparation: {
          kind: 'custom',
          tooling: { trusted: true },
          run: async () => calls.push('custom-preparation'),
        },
        publish: async () => ({ artifactKey: 'never' }),
        reclaim: async () => undefined,
      }),
    ).rejects.toThrow('Executable custom preparation was not authorized for candidate');
    expect(calls).toEqual([]);
  });

  test('runs integrity and declaration checks before and after preparation and rejects declaration drift', async () => {
    let inspections = 0;
    let published = false;
    const integrityPhases: string[] = [];
    const store = new MemorySupplyStateStore('preflight-drift');
    await expect(
      installSupplyCandidate({
        source: { type: 'file', ref: '/candidate', installArg: '/candidate' },
        sourceLabel: '/candidate',
        enabled: true,
        expectedRevision: 0,
        store,
        authorizeSource: async () => undefined,
        acquire: async () => ({ pluginDir: '/candidate', artifactSlot: 'candidate-slot' }),
        inspect: async () => {
          inspections += 1;
          return {
            manifest: manifest(inspections === 1 ? {} : { services: { provided: ['drifted-provider'] } }),
            integrity: 'sha256-stable',
          };
        },
        verifyIntegrity: async (_artifact, _inspection, phase) => integrityPhases.push(phase),
        authorizeCandidate: async () => ({ allowed: true, allowExecutablePreparation: true }),
        preparation: {
          kind: 'custom',
          tooling: { integrity: 'sha256-trusted-tool' },
          run: async () => undefined,
        },
        publish: async () => {
          published = true;
          return { artifactKey: 'never' };
        },
        reclaim: async () => undefined,
      }),
    ).rejects.toThrow('Candidate declarations changed after preparation');
    expect(inspections).toBe(2);
    expect(integrityPhases).toEqual(['before-preparation', 'after-preparation']);
    expect(published).toBe(false);
    expect((await store.read()).revision).toBe(0);
  });

  test('reclaims a published artifact when the expected-revision commit loses a race', async () => {
    const store = new MemorySupplyStateStore('preflight-race');
    await store.commit({ expectedRevision: 0, remove: [] });
    const reclaimed: string[] = [];
    const result = await installSupplyCandidate({
      source: { type: 'npm', ref: 'race-package', installArg: 'race-package' },
      sourceLabel: 'race-package',
      enabled: true,
      expectedRevision: 0,
      store,
      authorizeSource: async () => undefined,
      acquire: async () => ({ pluginDir: '/staging/race', artifactSlot: 'race-slot' }),
      inspect: async () => ({ manifest: manifest({ id: 'race-plugin' }) }),
      authorizeCandidate: async () => ({ allowed: true }),
      publish: async () => ({ artifactKey: 'immutable-race-v1' }),
      reclaim: async (artifact) => reclaimed.push(artifact.artifactKey),
    });

    expect(result).toMatchObject({ accepted: false, reason: 'revision_conflict', currentRevision: 1 });
    expect(reclaimed).toEqual(['immutable-race-v1']);
    expect((await store.read()).plugins['race-plugin']).toBeUndefined();
  });
});
