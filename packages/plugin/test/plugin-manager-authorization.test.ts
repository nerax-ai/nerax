import { describe, expect, test } from 'bun:test';
import type { PluginManifest } from '../src/contract/manifest';
import { candidateAuthorizationRequest, type CandidateLoader, type CandidateSource } from '../src/manager/candidate';
import { PluginManager, ManagerAuthorizationError } from '../src/manager/reconciler';
import { createDesiredPluginState, MemorySupplyStateStore } from '../src/supply/state-store';

function manifest(
  services: PluginManifest['services'],
  permissions: PluginManifest['permissions'] = [],
): PluginManifest {
  return {
    manifestVersion: 1,
    id: 'authorized',
    name: 'authorized',
    version: '1.0.0',
    runtime: { main: 'index.ts' },
    services,
    permissions,
  };
}

describe('plugin manager authorization', () => {
  test('invalidates same-version authorization when permissions or service declarations drift before setup', async () => {
    const runtimeDomainId = 'authorization-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    await store.commit({
      upsert: [createDesiredPluginState({ packageName: 'authorized', enabled: true, manifest: manifest({}) })],
    });
    const fingerprints: string[] = [];
    let setups = 0;
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      authorizeCandidate: (request) => {
        fingerprints.push(request.fingerprint);
        return request.manifest.services?.provided?.includes('admin') !== true;
      },
      candidateSource: candidateSource(runtimeDomainId, async () => ({
        setup() {
          setups++;
        },
      })),
    });
    await manager.start();
    await manager.reconcileOnce();
    expect(setups).toBe(1);

    const current = await store.read();
    await store.commit({
      expectedRevision: current.revision,
      upsert: [
        createDesiredPluginState({
          packageName: 'authorized',
          enabled: true,
          manifest: manifest({ provided: ['admin'] }, ['admin']),
          previous: current.plugins.authorized,
        }),
      ],
    });
    await manager.reconcileOnce();
    expect(setups).toBe(1);
    expect(fingerprints[1]).not.toBe(fingerprints[0]);
    expect((await manager.snapshot()).plugins.authorized).toMatchObject({ state: 'active', degraded: true });
    await manager.close();
  });

  test('authorizes observation before construction and projects plugin and field access', async () => {
    const runtimeDomainId = 'observation-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    await store.commit({
      upsert: [createDesiredPluginState({ packageName: 'authorized', enabled: false, manifest: manifest({}) })],
    });
    const actions: string[] = [];
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      readOnly: true,
      authorizeObservation(request) {
        actions.push(request.action);
        if (request.context === 'denied') return false;
        return { pluginIds: ['authorized'], fields: ['id', 'state'] };
      },
      candidateSource: candidateSource(runtimeDomainId, async () => ({ setup() {} })),
    });
    await manager.start();
    await expect(manager.snapshot('denied')).rejects.toBeInstanceOf(ManagerAuthorizationError);
    expect(await manager.snapshot('allowed')).toEqual({
      managerEpoch: manager.managerEpoch,
      desiredRevision: 1,
      watermark: 0,
      plugins: { authorized: { id: 'authorized', state: 'installed' } },
    });
    expect(actions).toEqual(['snapshot', 'snapshot']);
    await manager.close();
  });

  test('rejects same-id contribution descriptor metadata drift before setup', async () => {
    const runtimeDomainId = 'descriptor-drift-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    const declared: PluginManifest = {
      ...manifest({}),
      contributes: {
        tool: {
          id: 'search',
          displayName: 'Declared Search',
          executable: true,
          metadata: { category: 'declared' },
        },
      },
    };
    await store.commit({
      upsert: [createDesiredPluginState({ packageName: 'authorized', enabled: true, manifest: declared })],
    });
    let setups = 0;
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      candidateSource: candidateSource(runtimeDomainId, async () => ({
        contributionDescriptors: [
          {
            type: 'tool',
            id: 'search',
            displayName: 'Drifted Search',
            executable: true,
            metadata: { category: 'drifted' },
          },
        ],
        setup() {
          setups++;
        },
      })),
    });
    await manager.start();
    await manager.reconcileOnce();
    expect(setups).toBe(0);
    expect((await manager.snapshot()).plugins.authorized).toMatchObject({
      state: 'failed',
      diagnostic: {
        code: 'setup_failed',
        details: { cause: { message: 'Candidate contribution declarations drifted' } },
      },
    });
    await manager.close();
  });

  test('fingerprints the complete normalized Manifest and artifact identity', () => {
    const base = createDesiredPluginState({
      packageName: 'fingerprint-slot',
      manifest: {
        ...manifest({ provided: ['search'] }, ['network']),
        contributes: {
          command: {
            id: 'run',
            executable: true,
            schema: { fields: [{ name: 'query', type: 'string', required: true }] },
          },
        },
      },
      source: { type: 'npm', ref: 'authorized@1.0.0', installArg: 'authorized@1.0.0' },
      integrity: 'sha512-authorized',
      artifactIdentity: 'sha256-authorized',
      enabled: true,
    });
    const fingerprint = candidateAuthorizationRequest(base).fingerprint;
    const manifests: PluginManifest[] = [
      { ...base.manifest, runtime: { main: 'other.ts' } },
      { ...base.manifest, dependencies: { provider: '^2.0.0' } },
      { ...base.manifest, services: { provided: ['admin'] } },
      { ...base.manifest, permissions: ['filesystem.read'] },
      {
        ...base.manifest,
        contributes: {
          command: {
            id: 'run',
            executable: true,
            displayName: 'Changed',
            schema: { fields: [{ name: 'query', type: 'string', required: true }] },
          },
        },
      },
      {
        ...base.manifest,
        contributes: {
          command: {
            id: 'run',
            executable: true,
            schema: { fields: [{ name: 'query', type: 'number', minimum: 1 }] },
          },
        },
      },
    ];
    for (const changedManifest of manifests) {
      const changed = createDesiredPluginState({
        ...base,
        manifest: changedManifest,
        previous: base,
      });
      expect(candidateAuthorizationRequest(changed).fingerprint).not.toBe(fingerprint);
    }
    expect(
      candidateAuthorizationRequest(
        createDesiredPluginState({ ...base, artifactIdentity: 'sha256-other', previous: base }),
      ).fingerprint,
    ).not.toBe(fingerprint);
  });

  test('authorizes operation reads and cancel by affected plugins and closes a subscription on authorization loss', async () => {
    const runtimeDomainId = 'operation-authorization-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    let observationAllowed = true;
    let cancellationAllowed = false;
    const requests: unknown[] = [];
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      reconcileIntervalMs: 0,
      candidateSource: candidateSource(runtimeDomainId, async () => ({ setup() {} })),
      authorizeObservation(request) {
        requests.push(request);
        return observationAllowed;
      },
      authorizeMutation(request) {
        if (request.action === 'cancel') return cancellationAllowed;
        return true;
      },
    });
    await manager.start();
    const subscription = await manager.subscribe({ afterCursor: 0, context: 'subscriber' });
    const mutation = await manager.mutate({
      upsert: [createDesiredPluginState({ packageName: 'authorized', manifest: manifest({}), enabled: true })],
    });
    if (!mutation.accepted) throw new Error('mutation rejected');
    await mutation.operation.wait();

    observationAllowed = false;
    await expect(mutation.operation.query('denied')).rejects.toBeInstanceOf(ManagerAuthorizationError);
    await expect(mutation.operation.wait('denied')).rejects.toBeInstanceOf(ManagerAuthorizationError);
    await expect(mutation.operation.cancel('denied')).rejects.toBeInstanceOf(ManagerAuthorizationError);
    await expect(subscription.next()).rejects.toBeInstanceOf(ManagerAuthorizationError);
    expect((await subscription.next()).done).toBe(true);
    expect(JSON.stringify(requests)).toContain(mutation.operation.id);
    expect(JSON.stringify(requests)).toContain('authorized');

    cancellationAllowed = true;
    expect(await mutation.operation.cancel('allowed')).toBe(false);
    await manager.close();
  });

  test('reauthorizes an operation wait after the operation settles', async () => {
    const runtimeDomainId = 'operation-wait-reauthorization-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    let observationAllowed = true;
    let releaseSetup!: () => void;
    const setupBlocked = new Promise<void>((resolve) => {
      releaseSetup = resolve;
    });
    const manager = new PluginManager({
      runtimeDomainId,
      store,
      leaseRoot: `${process.cwd()}/node_modules/.cache/nerax-manager-tests`,
      reconcileIntervalMs: 0,
      authorizeObservation: () => observationAllowed,
      candidateSource: candidateSource(runtimeDomainId, async () => ({
        async setup() {
          await setupBlocked;
        },
      })),
    });
    await manager.start();
    const mutation = await manager.mutate({
      upsert: [createDesiredPluginState({ packageName: 'authorized', manifest: manifest({}), enabled: true })],
    });
    if (!mutation.accepted) throw new Error('mutation rejected');
    const waiting = mutation.operation.wait('observer');
    await Promise.resolve();
    observationAllowed = false;
    releaseSetup();
    await expect(waiting).rejects.toBeInstanceOf(ManagerAuthorizationError);
    await manager.close();
  });
});

function candidateSource(runtimeDomainId: string, loadCandidate: CandidateLoader): CandidateSource {
  return { runtimeDomainId, loadCandidate };
}
