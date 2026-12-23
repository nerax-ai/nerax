import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MemoryPluginSecretsBackend, PluginRegistry, createMemoryPluginRuntimeDomain,
  type ContributionHostContext, type ManagerMutationResult, type DeclarativePlugin,
} from '../src/index';

function plugin(value: string, fail = false): DeclarativePlugin {
  return {
    manifest: {
      manifestVersion: 1, id: 'identity.plugin', name: 'Identity', version: '1.0.0',
      runtime: { main: 'inline' },
      config: { fields: [{ name: 'label', type: 'string' }] },
      contributes: { command: { id: 'run', executable: true } },
    },
    setup(ctx) {
      if (fail) throw new Error('Controlled replacement failure');
      ctx.bind({ type: 'command', id: 'run', factory: () => value });
    },
  };
}

function host(): ContributionHostContext {
  const controller = new AbortController();
  return { signal: controller.signal, abort: reason => controller.abort(reason), dispose() {} };
}

async function settled(mutation: Promise<ManagerMutationResult>) {
  const result = await mutation;
  if (!result.accepted) throw new Error('Fixture mutation rejected');
  return result.operation.wait();
}

test('Lease identity follows the published candidate, not a failed replacement in the catalog', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nerax-lease-identity-'));
  const registry = new PluginRegistry({ domain: createMemoryPluginRuntimeDomain({
    runtimeDomainId: 'lease-identity', root, secretsBackend: new MemoryPluginSecretsBackend('test'),
  }) });
  const lease = () => registry.resolveContribution('identity.plugin', 'command', 'run');
  const catalog = async () => (await registry.getCatalogEntry('identity.plugin'))!.candidateFingerprint;
  try {
    await registry.start();
    expect((await settled(registry.register(plugin('A'), { enabled: true }))).status).toBe('succeeded');
    const a = await lease();
    const fingerprintA = await catalog();
    expect(fingerprintA.length).toBeGreaterThan(0);
    expect(a.candidateFingerprint).toBe(fingerprintA);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Reflect.set(a, 'candidateFingerprint', 'forged')).toBe(false);
    expect(await a.invoke({}, host())).toBe('A');

    expect((await settled(registry.register(plugin('B', true)))).status).not.toBe('succeeded');
    const snapshot = await registry.snapshot();
    expect(snapshot.plugins['identity.plugin'].state).toBe('active');
    expect(snapshot.plugins['identity.plugin'].degraded).toBe(true);
    expect(await catalog()).not.toBe(fingerprintA);
    const retained = await lease();
    expect(retained.candidateFingerprint).toBe(fingerprintA);
    expect(retained.generation).toBe(a.generation);
    expect(a.signal.aborted).toBe(false);
    expect(await retained.invoke({}, host())).toBe('A');

    // The semantic version is unchanged; a different artifact must still get a different identity.
    expect((await settled(registry.register(plugin('C')))).status).toBe('succeeded');
    const c = await lease();
    const fingerprintC = await catalog();
    expect(c.candidateFingerprint).toBe(fingerprintC);
    expect(fingerprintC).not.toBe(fingerprintA);
    expect(c.generation).toBeGreaterThan(a.generation);
    expect(a.candidateFingerprint).toBe(fingerprintA);
    expect(a.signal.aborted).toBe(true);
    await expect(a.invoke({}, host())).rejects.toThrow('revoked');
    expect(await c.invoke({}, host())).toBe('C');

    expect((await settled(registry.configure('identity.plugin', { label: 'changed' }))).status).toBe('succeeded');
    const configured = await lease();
    expect(configured.generation).toBeGreaterThan(c.generation);
    expect(configured.candidateFingerprint).toBe(fingerprintC);
    expect(c.signal.aborted).toBe(true);
    expect((await settled(registry.disable('identity.plugin'))).status).toBe('succeeded');
    expect(configured.signal.aborted).toBe(true);
    await expect(lease()).rejects.toThrow('unavailable');
    expect((await settled(registry.enable('identity.plugin'))).status).toBe('succeeded');
    const reenabled = await lease();
    expect(reenabled.candidateFingerprint).toBe(fingerprintC);
    expect(reenabled.generation).toBeGreaterThan(configured.generation);
  } finally {
    await registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});
