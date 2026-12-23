import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createStorageDir } from '@nerax-ai/storage';
import {
  FileSupplyStateStore, MemoryPluginSecretsBackend, PluginRegistry,
  createMemoryPluginRuntimeDomain, definePlugin, isSecretRef,
} from '../src/index';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot() {
  const root = mkdtempSync(join(tmpdir(), 'nerax-manifest-recovery-'));
  roots.push(root);
  return root;
}

function manifest(id: string) {
  return {
    manifestVersion: 1 as const, id, name: id, version: '1.0.0', runtime: { main: 'inline' },
    config: { fields: [{ name: 'key', type: 'string' as const, secret: true }, { name: 'label', type: 'string' as const }] },
  };
}

for (const field of ['activation', 'assets']) {
  for (const format of ['legacy', 'current']) {
    test(`${format} ${field} diagnostics preserve the whole inventory and permit corrected restart`, async () => {
      const root = temporaryRoot();
      const backend = new MemoryPluginSecretsBackend('manifest-recovery');
      const rawRecords = {
        healthy: { packageName: 'healthy', manifest: manifest('healthy'), enabled: false, config: { key: 'healthy-secret', label: 'keep' } },
        unsupported: {
          packageName: 'unsupported',
          manifest: { ...manifest('unsupported'), [field]: field === 'activation' ? ['onStartup'] : { styles: ['style.css'] } },
          enabled: false, config: { key: 'recover-secret', label: 'recover' },
        },
      };
      const records = format === 'current'
        ? { schemaVersion: 2, runtimeDomainId: 'recovery', revision: 7, plugins: rawRecords }
        : rawRecords;
      const original = JSON.stringify(records, null, 2);
      const stateFile = join(root, 'installed.json');
      writeFileSync(stateFile, original);
      writeFileSync(join(root, 'user-data.txt'), 'preserved user data');
      const store = () => new FileSupplyStateStore('recovery', createStorageDir(root), { secretsBackend: backend });

      await expect(store().read()).rejects.toThrow(`${field} is not supported`);
      expect(readFileSync(stateFile, 'utf8')).toBe(original);
      expect(readFileSync(join(root, 'user-data.txt'), 'utf8')).toBe('preserved user data');

      delete rawRecords.unsupported.manifest[field];
      writeFileSync(stateFile, JSON.stringify(records));
      const recovered = await store().read();
      expect(Object.keys(recovered.plugins).sort()).toEqual(['healthy', 'unsupported']);
      expect(recovered.plugins.healthy?.configuration?.label).toBe('keep');
      expect(recovered.plugins.unsupported?.configuration?.label).toBe('recover');
      for (const [id, value] of [['healthy', 'healthy-secret'], ['unsupported', 'recover-secret']]) {
        const ref = recovered.plugins[id!]!.configuration!.key;
        expect(isSecretRef(ref)).toBe(true);
        if (!isSecretRef(ref)) throw new Error('expected durable secret reference');
        expect(await backend.resolve({ runtimeDomainId: 'recovery', pluginId: id!, field: 'key' }, ref)).toBe(value);
      }
      expect(await store().read()).toEqual(recovered);
      expect(readFileSync(stateFile, 'utf8')).not.toContain('recover-secret');
      expect(readFileSync(join(root, 'user-data.txt'), 'utf8')).toBe('preserved user data');
    });
  }
}

test('rejecting a new unsupported plugin does not disturb an active valid plugin', async () => {
  const registry = new PluginRegistry({ domain: createMemoryPluginRuntimeDomain({
    root: temporaryRoot(), runtimeDomainId: 'live-manifest', secretsBackend: new MemoryPluginSecretsBackend('live'),
  }) });
  let disposed = false;
  try {
    await registry.start();
    const accepted = await registry.register(definePlugin(manifest('healthy'), () => () => { disposed = true; }), { enabled: true });
    if (!accepted.accepted) throw new Error('expected accepted plugin');
    expect((await accepted.operation.wait()).status).toBe('succeeded');
    const before = await registry.snapshot();
    await expect(registry.register({
      manifest: { ...manifest('unsupported'), activation: ['onStartup'] } as never, setup() {},
    }, { enabled: true })).rejects.toThrow('activation is not supported');
    expect((await registry.snapshot()).plugins.healthy?.state).toBe('active');
    expect(Object.keys((await registry.snapshot()).plugins)).toEqual(Object.keys(before.plugins));
    expect(disposed).toBe(false);
  } finally {
    await registry.close();
  }
  expect(disposed).toBe(true);
});
