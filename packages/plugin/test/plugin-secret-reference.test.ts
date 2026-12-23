import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  ManagerAuthorizationError,
  MemoryPluginSecretsBackend,
  MemorySupplyStateStore,
  PluginRegistry,
  createMemoryPluginRuntimeDomain,
  isSecretRef,
  type SensitiveConfigurationAuthorizationRequest,
} from '../src/index';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('durable plugin secret references', () => {
  test('persists scoped references, survives restart and rotation, and never projects raw values', async () => {
    const root = temporaryRoot();
    const backend = new MemoryPluginSecretsBackend('test-memory');
    const domain = createMemoryPluginRuntimeDomain({
      runtimeDomainId: 'secret-domain',
      root,
      secretsBackend: backend,
      secretRetention: 'retain',
    });
    const registry = new PluginRegistry({ domain });
    await registry.start();
    const installed = await registry.register(secretPlugin(), {
      enabled: false,
      configuration: { endpoint: 'https://example.test', apiKey: 'first-secret' },
    });
    if (!installed.accepted) throw new Error('registration rejected');
    const first = (await domain.store.read()).plugins['secret.plugin']!.configuration!.apiKey;
    expect(isSecretRef(first)).toBe(true);
    expect(JSON.stringify(await domain.store.read())).not.toContain('first-secret');
    await registry.close();

    const restarted = new PluginRegistry({ domain });
    await restarted.start();
    const refreshed = await restarted.register(secretPlugin(), { enabled: false });
    if (!refreshed.accepted) throw new Error('refresh registration rejected');
    await refreshed.operation.wait();
    const preserved = (await domain.store.read()).plugins['secret.plugin']!.configuration!;
    expect(preserved.endpoint).toBe('https://example.test');
    expect(preserved.apiKey).toEqual(first);
    const rotated = await restarted.configure('secret.plugin', {
      endpoint: 'https://example.test',
      apiKey: 'second-secret',
    });
    if (!rotated.accepted) throw new Error('rotation rejected');
    const second = (await domain.store.read()).plugins['secret.plugin']!.configuration!.apiKey;
    expect(isSecretRef(second)).toBe(true);
    expect(second).not.toEqual(first);
    if (!isSecretRef(first) || !isSecretRef(second)) throw new Error('secret reference missing');
    expect(
      await backend.resolve({ runtimeDomainId: 'secret-domain', pluginId: 'secret.plugin', field: 'apiKey' }, first),
    ).toBe('first-secret');
    expect(
      await backend.resolve({ runtimeDomainId: 'secret-domain', pluginId: 'secret.plugin', field: 'apiKey' }, second),
    ).toBe('second-secret');
    expect(JSON.stringify(await restarted.snapshot())).not.toContain('second-secret');
    await restarted.close();
  });

  test('applies the explicit Host deletion policy on uninstall', async () => {
    const root = temporaryRoot();
    const backend = new MemoryPluginSecretsBackend('test-memory');
    const domain = createMemoryPluginRuntimeDomain({
      runtimeDomainId: 'secret-delete-domain',
      root,
      secretsBackend: backend,
      secretRetention: 'delete',
    });
    const registry = new PluginRegistry({ domain });
    await registry.start();
    const installed = await registry.register(secretPlugin(), {
      enabled: false,
      configuration: { endpoint: 'https://example.test', apiKey: 'delete-me' },
    });
    if (!installed.accepted) throw new Error('registration rejected');
    const ref = (await domain.store.read()).plugins['secret.plugin']!.configuration!.apiKey;
    if (!isSecretRef(ref)) throw new Error('secret reference missing');
    const rotated = await registry.configure('secret.plugin', {
      endpoint: 'https://example.test',
      apiKey: 'delete-me-too',
    });
    if (!rotated.accepted) throw new Error('secret rotation rejected');
    const rotatedRef = (await domain.store.read()).plugins['secret.plugin']!.configuration!.apiKey;
    if (!isSecretRef(rotatedRef)) throw new Error('rotated secret reference missing');
    const removed = await registry.uninstall('secret.plugin');
    if (!removed.accepted) throw new Error('uninstall rejected');
    expect(
      await backend.resolve(
        { runtimeDomainId: 'secret-delete-domain', pluginId: 'secret.plugin', field: 'apiKey' },
        ref,
      ),
    ).toBeUndefined();
    expect(
      await backend.resolve(
        { runtimeDomainId: 'secret-delete-domain', pluginId: 'secret.plugin', field: 'apiKey' },
        rotatedRef,
      ),
    ).toBeUndefined();
    await registry.close();
  });

  test('reclaims a rotated revision after a failed CAS without changing the committed reference', async () => {
    const root = temporaryRoot();
    const backend = new MemoryPluginSecretsBackend('test-memory');
    const domain = createMemoryPluginRuntimeDomain({
      runtimeDomainId: 'secret-conflict-domain',
      root,
      secretsBackend: backend,
    });
    const registry = new PluginRegistry({ domain });
    await registry.start();
    const installed = await registry.register(secretPlugin(), {
      enabled: false,
      configuration: { endpoint: 'https://example.test', apiKey: 'first-secret' },
    });
    if (!installed.accepted) throw new Error('registration rejected');
    const first = (await domain.store.read()).plugins['secret.plugin']!.configuration!.apiKey;
    if (!isSecretRef(first)) throw new Error('secret reference missing');

    const conflict = await registry.configure(
      'secret.plugin',
      { endpoint: 'https://example.test', apiKey: 'rejected-secret' },
      { expectedRevision: 0 },
    );
    expect(conflict).toMatchObject({ accepted: false, reason: 'revision_conflict' });
    expect(
      await backend.resolve(
        { runtimeDomainId: 'secret-conflict-domain', pluginId: 'secret.plugin', field: 'apiKey' },
        first,
      ),
    ).toBe('first-secret');
    expect((await domain.store.read()).plugins['secret.plugin']!.configuration!.apiKey).toEqual(first);
    await registry.close();
  });

  test('reclaims a rotated revision when the durable Manager write throws', async () => {
    class FailingCommitStore extends MemorySupplyStateStore {
      failCommit = false;

      override async commit(change: Parameters<MemorySupplyStateStore['commit']>[0]) {
        if (this.failCommit) throw new Error('simulated durable write failure');
        return super.commit(change);
      }
    }

    const root = temporaryRoot();
    const backend = new MemoryPluginSecretsBackend('test-memory');
    const store = new FailingCommitStore('secret-write-failure-domain');
    const domain = createMemoryPluginRuntimeDomain({
      runtimeDomainId: 'secret-write-failure-domain',
      root,
      store,
      secretsBackend: backend,
    });
    const registry = new PluginRegistry({ domain });
    await registry.start();
    const installed = await registry.register(secretPlugin(), {
      enabled: false,
      configuration: { endpoint: 'https://example.test', apiKey: 'first-secret' },
    });
    if (!installed.accepted) throw new Error('registration rejected');

    store.failCommit = true;
    const first = (await store.read()).plugins['secret.plugin']!.configuration!.apiKey;
    if (!isSecretRef(first)) throw new Error('secret reference missing');
    await expect(
      registry.configure('secret.plugin', {
        endpoint: 'https://example.test',
        apiKey: 'rejected-secret',
      }),
    ).rejects.toThrow('simulated durable write failure');
    expect(
      await backend.resolve(
        {
          runtimeDomainId: 'secret-write-failure-domain',
          pluginId: 'secret.plugin',
          field: 'apiKey',
        },
        first,
      ),
    ).toBe('first-secret');
    await registry.close();
  });

  test('authorizes sensitive configuration with SecretRef metadata and reclaims denied revisions', async () => {
    const root = temporaryRoot();
    const backend = new MemoryPluginSecretsBackend('test-memory');
    const domain = createMemoryPluginRuntimeDomain({
      runtimeDomainId: 'secret-authorization-domain',
      root,
      secretsBackend: backend,
    });
    const requests: SensitiveConfigurationAuthorizationRequest[] = [];
    let allowed = true;
    const registry = new PluginRegistry({
      domain,
      authorizeConfiguration(request) {
        requests.push(request);
        return allowed;
      },
    });
    await registry.start();
    const installed = await registry.register(secretPlugin(), {
      enabled: false,
      configuration: { endpoint: 'https://allowed.test', apiKey: 'first-secret' },
      context: 'operator',
    });
    if (!installed.accepted) throw new Error('registration rejected');
    const firstRequest = requests[0]!;
    expect(firstRequest).toMatchObject({
      runtimeDomainId: 'secret-authorization-domain',
      pluginId: 'secret.plugin',
      context: 'operator',
      configuration: { endpoint: 'https://allowed.test' },
    });
    expect(isSecretRef(firstRequest.configuration?.apiKey)).toBe(true);
    expect(JSON.stringify(firstRequest)).not.toContain('first-secret');
    const firstFingerprint = firstRequest.fingerprint;
    const firstConfiguration = (await domain.store.read()).plugins['secret.plugin']!.configuration!;

    allowed = false;
    await expect(
      registry.configure(
        'secret.plugin',
        { endpoint: 'https://denied.test', apiKey: 'rejected-secret' },
        { context: 'operator' },
      ),
    ).rejects.toBeInstanceOf(ManagerAuthorizationError);
    const deniedRequest = requests[1]!;
    expect(deniedRequest.configuration?.endpoint).toBe('https://denied.test');
    expect(isSecretRef(deniedRequest.configuration?.apiKey)).toBe(true);
    expect(deniedRequest.fingerprint).not.toBe(firstFingerprint);
    expect(JSON.stringify(deniedRequest)).not.toContain('rejected-secret');
    expect((await domain.store.read()).plugins['secret.plugin']!.configuration).toEqual(firstConfiguration);
    if (!isSecretRef(firstConfiguration.apiKey)) throw new Error('secret reference missing');
    expect(
      await backend.resolve(
        {
          runtimeDomainId: 'secret-authorization-domain',
          pluginId: 'secret.plugin',
          field: 'apiKey',
        },
        firstConfiguration.apiKey,
      ),
    ).toBe('first-secret');
    await registry.close();
  });

  test('reclaims prepared references when inline candidate validation fails', async () => {
    const root = temporaryRoot();
    const backend = new MemoryPluginSecretsBackend('test-memory');
    const domain = createMemoryPluginRuntimeDomain({
      runtimeDomainId: 'secret-invalid-candidate-domain',
      root,
      secretsBackend: backend,
    });
    const registry = new PluginRegistry({ domain });
    const invalid = secretPlugin();
    invalid.manifest.id = 'Invalid Plugin ID';
    await registry.start();

    await expect(
      registry.register(invalid, {
        enabled: false,
        configuration: { endpoint: 'https://example.test', apiKey: 'must-be-reclaimed' },
      }),
    ).rejects.toThrow();
    expect(
      await backend.current({
        runtimeDomainId: 'secret-invalid-candidate-domain',
        pluginId: 'Invalid Plugin ID',
        field: 'apiKey',
      }),
    ).toBeUndefined();
    await registry.close();
  });
});

function secretPlugin() {
  return {
    manifest: {
      manifestVersion: 1 as const,
      id: 'secret.plugin',
      name: 'Secret plugin',
      version: '1.0.0',
      runtime: { main: 'index.ts' },
      config: {
        fields: [
          { name: 'endpoint', type: 'string' as const },
          { name: 'apiKey', type: 'string' as const, secret: true },
        ],
      },
    },
    setup() {},
  };
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'nerax-secret-reference-'));
  roots.push(root);
  return root;
}
