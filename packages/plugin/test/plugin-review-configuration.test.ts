import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createStorageDir } from '@nerax-ai/storage';
import { PluginRegistry } from '../src/registry';
import { createMemoryPluginRuntimeDomain } from '../src/runtime-domain';
import { FilePluginSecretsBackend, MemoryPluginSecretsBackend } from '../src/registry-storage';
import { isSecretRef, preparePluginConfiguration, validateDurablePluginConfiguration } from '../src/contract/secret';
import type { DeclarativePluginContext } from '../src/contract/plugin';
import type { StringField } from '../src/contract/schema';

for (const kind of ['memory', 'file'] as const) {
  test(`${kind}: secret preparation is invisible and concurrent rejection cannot overwrite committed generation`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'nerax-config-review-'));
    const backend =
      kind === 'memory'
        ? new MemoryPluginSecretsBackend('review')
        : new FilePluginSecretsBackend('review', 'review', createStorageDir(join(root, 'secrets')));
    const domain = createMemoryPluginRuntimeDomain({ root, runtimeDomainId: 'review', secretsBackend: backend });
    const contexts: DeclarativePluginContext[] = [];
    let decide: ((allowed: boolean) => void) | undefined;
    let entered!: () => void;
    let block = false;
    const pending = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const registry = new PluginRegistry({
      domain,
      authorizeConfiguration() {
        if (!block) return true;
        entered();
        return new Promise<boolean>((resolve) => {
          decide = resolve;
        });
      },
    });
    try {
      await registry.start();
      const installed = await registry.register(
        {
          manifest: {
            manifestVersion: 1,
            id: 'configured',
            name: 'configured',
            version: '1.0.0',
            runtime: { main: 'index.ts' },
            config: {
              fields: [
                { name: 'endpoint', type: 'string' },
                { name: 'apiKey', type: 'string', secret: true },
              ],
            },
          },
          setup(ctx) {
            contexts.push(ctx);
          },
        },
        { configuration: { endpoint: 'old', apiKey: 'old-key' } },
      );
      if (!installed.accepted) throw new Error('install rejected');
      await installed.operation.wait();
      const old = contexts[0]!;
      expect(old.configuration?.endpoint).toBe('old');
      await old.settings.set!('endpoint', 'mutable-setting');
      expect(old.configuration.endpoint).toBe('old');
      expect(await old.secrets.get('apiKey')).toBe('old-key');
      block = true;
      const denied = registry
        .configure('configured', { endpoint: 'denied', apiKey: 'unapproved-key' })
        .catch((error) => error);
      await pending;
      expect(await old.secrets.get('apiKey')).toBe('old-key');
      expect(
        await backend.current({ runtimeDomainId: 'review', pluginId: 'configured', field: 'apiKey' }),
      ).toBeUndefined();
      decide!(false);
      expect(await denied).toBeInstanceOf(Error);
      block = false;
      const results = await Promise.all([
        registry.configure('configured', { endpoint: 'A', apiKey: 'key-A' }),
        registry.configure('configured', { endpoint: 'B', apiKey: 'key-B' }),
      ]);
      expect(results.filter((result) => result.accepted)).toHaveLength(1);
      for (const result of results) if (result.accepted) await result.operation.wait();
      const stored = (await domain.store.read()).plugins.configured!.configuration!;
      const current = contexts.at(-1)!;
      expect(current.configuration.endpoint).toBe(stored.endpoint);
      expect(await current.secrets.get('apiKey')).toBe(`key-${stored.endpoint}`);
      expect(await old.secrets.get('apiKey')).toBe('old-key');
      expect(old.configuration.endpoint).toBe('old');
      await expect(current.secrets.set!('apiKey', 'bypass')).rejects.toThrow('configuration');
      await current.secrets.set!('session-token', 'owned');
      expect(await current.secrets.get('session-token')).toBe('owned');
      const ownedScope = { runtimeDomainId: 'review', pluginId: 'configured', field: 'session-token' };
      const staged = await backend.prepare(ownedScope, 'not-current');
      await backend.delete(ownedScope, staged);
      expect(await current.secrets.get('session-token')).toBe('owned');
      await current.secrets.delete!('session-token');
      expect(await current.secrets.get('session-token')).toBeUndefined();
    } finally {
      decide?.(false);
      await registry.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const constraints of [{ minLength: 20 }, { maxLength: 3 }, { enum: ['yes'] }] satisfies Partial<StringField>[]) {
  test(`durable secret validation uses reference shape: ${JSON.stringify(constraints)}`, async () => {
    const backend = new MemoryPluginSecretsBackend('review');
    const schema = { fields: [{ name: 'key', type: 'string' as const, secret: true, required: true, ...constraints }] };
    const value = 'minLength' in constraints ? 'a'.repeat(25) : 'yes';
    const input = { backend, runtimeDomainId: 'review', pluginId: 'configured', schema };
    const prepared = await preparePluginConfiguration({ ...input, configuration: { key: value } });
    expect(isSecretRef(prepared.configuration!.key)).toBe(true);
    expect(validateDurablePluginConfiguration(schema, prepared.configuration)).toEqual(prepared.configuration);
    expect(
      (await preparePluginConfiguration({ ...input, configuration: prepared.configuration })).preparedRefs,
    ).toEqual([]);
    expect(() => validateDurablePluginConfiguration(schema, { key: value })).toThrow('Raw secret');
    expect(() => validateDurablePluginConfiguration(schema, {})).toThrow('Required');
  });
}
