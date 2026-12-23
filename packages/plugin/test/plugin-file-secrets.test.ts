import { afterEach, describe, expect, test } from 'bun:test';
import { createStorageDir } from '@nerax-ai/storage';
import { mkdtempSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FilePluginSecretsBackend } from '../src/registry-storage';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('FilePluginSecretsBackend', () => {
  test('persists scoped revisions across instances with restrictive file permissions', async () => {
    const root = temporaryRoot();
    const dir = createStorageDir(root);
    const scope = { runtimeDomainId: 'domain-a', pluginId: '@test/provider', field: 'apiKey' };
    const firstBackend = new FilePluginSecretsBackend('file:test', 'domain-a', dir);
    const first = await firstBackend.prepare(scope, 'first-secret');

    const restarted = new FilePluginSecretsBackend('file:test', 'domain-a', createStorageDir(root));
    expect(await restarted.resolve(scope, first)).toBe('first-secret');
    expect(await restarted.current(scope)).toBeUndefined();
    expect(await restarted.currentRef(scope)).toBeUndefined();
    await restarted.set(scope, 'plugin-owned');
    expect(await firstBackend.current(scope)).toBe('plugin-owned');
    expect(statSync(join(root, 'secrets.json')).mode & 0o777).toBe(0o600);
  });

  test('reclaims uncommitted revisions without modifying the plugin-owned current value', async () => {
    const backend = new FilePluginSecretsBackend('file:test', 'domain-a', createStorageDir(temporaryRoot()));
    const scope = { runtimeDomainId: 'domain-a', pluginId: '@test/provider', field: 'apiKey' };
    const first = await backend.prepare(scope, 'first-secret');
    await backend.set(scope, 'owned-secret');
    const owned = await backend.currentRef(scope);
    const second = await backend.prepare(scope, 'second-secret');

    expect(await backend.current(scope)).toBe('owned-secret');
    await backend.delete(scope, second);
    expect(await backend.current(scope)).toBe('owned-secret');
    expect(await backend.currentRef(scope)).toEqual(owned);
    expect(await backend.resolve(scope, second)).toBeUndefined();

    await backend.deleteAll(scope);
    expect(await backend.current(scope)).toBeUndefined();
    expect(await backend.resolve(scope, first)).toBeUndefined();
  });

  test('rejects cross-domain and cross-field references', async () => {
    const backend = new FilePluginSecretsBackend('file:test', 'domain-a', createStorageDir(temporaryRoot()));
    const scope = { runtimeDomainId: 'domain-a', pluginId: '@test/provider', field: 'apiKey' };
    const ref = await backend.prepare(scope, 'secret');

    await expect(backend.resolve({ ...scope, runtimeDomainId: 'domain-b' }, ref)).rejects.toThrow('runtime domain');
    await expect(backend.resolve({ ...scope, field: 'proxyPassword' }, ref)).rejects.toThrow('scoped backend');
  });

  test('fails closed instead of replacing corrupt durable secret state', async () => {
    const dir = createStorageDir(temporaryRoot());
    await dir.writeJSON('secrets.json', { schemaVersion: 1, scopes: { broken: { revisions: null } } });
    const backend = new FilePluginSecretsBackend('file:test', 'domain-a', dir);

    await expect(
      backend.current({ runtimeDomainId: 'domain-a', pluginId: '@test/provider', field: 'apiKey' }),
    ).rejects.toThrow('Corrupt plugin secrets state');
  });
});

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'nerax-file-secrets-'));
  roots.push(root);
  return root;
}
