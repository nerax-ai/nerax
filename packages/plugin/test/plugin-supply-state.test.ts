import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createStorageDir } from '@nerax-ai/storage';
import { isSecretRef } from '../src/contract/secret';
import { MemoryPluginSecretsBackend } from '../src/registry-storage';
import {
  FileSupplyStateStore,
  MemorySupplyStateStore,
  SUPPLY_STATE_SCHEMA_VERSION,
  createDesiredPluginState,
} from '../src/supply/state-store';
import type { PluginManifest } from '../src/types';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function manifest(id: string, version = '1.0.0'): PluginManifest {
  return {
    manifestVersion: 1,
    id,
    name: id,
    version,
    runtime: { main: 'index.ts' },
    config: {
      fields: [
        { name: 'endpoint', type: 'string' },
        { name: 'apiKey', type: 'string', secret: true },
      ],
    },
  };
}

describe('revisioned plugin supply state', () => {
  test('commits Manifest-ID desired records and rejects a stale expected revision', async () => {
    const runtimeDomainId = 'supply-state-test';
    const store = new MemorySupplyStateStore(runtimeDomainId);
    const backend = new MemoryPluginSecretsBackend('supply-state-memory');
    const secretRef = await backend.prepare(
      { runtimeDomainId, pluginId: 'state-plugin', field: 'apiKey' },
      'raw-secret',
    );
    const desired = createDesiredPluginState({
      packageName: 'source-slot',
      manifest: manifest('state-plugin'),
      source: { type: 'npm', ref: 'state-package', installArg: 'state-package' },
      enabled: true,
      configuration: { endpoint: 'https://example.test', apiKey: secretRef },
    });

    const first = await store.commit({ expectedRevision: 0, upsert: [desired] });
    expect(first).toMatchObject({ accepted: true, previousRevision: 0, revision: 1 });
    if (!first.accepted) throw new Error('expected accepted commit');
    expect(first.snapshot.plugins['state-plugin']).toMatchObject({
      id: 'state-plugin',
      packageName: 'source-slot',
      enabled: true,
      retryNonce: 0,
      configuration: { endpoint: 'https://example.test', apiKey: secretRef },
    });

    const conflict = await store.commit({ expectedRevision: 0, remove: ['state-plugin'] });
    expect(conflict).toMatchObject({
      accepted: false,
      reason: 'revision_conflict',
      expectedRevision: 0,
      currentRevision: 1,
    });
    expect(conflict.snapshot.plugins['state-plugin']).toBeDefined();
  });

  test('atomically migrates package-name legacy state and drops transient lifecycle fields', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nerax-supply-state-'));
    roots.push(root);
    const legacy = {
      'legacy-package': {
        id: 'legacy-plugin',
        packageName: 'legacy-package',
        version: '1.0.0',
        manifest: manifest('legacy-plugin'),
        source: { type: 'npm', ref: 'legacy-package', installArg: 'legacy-package?token=secret' },
        integrity: 'sha256-safe',
        configuration: { endpoint: 'https://legacy.test', apiKey: 'legacy-secret' },
        enabled: true,
        loaded: true,
        activated: true,
        status: 'activated',
        rollbackVersion: '0.9.0',
        installedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    };
    writeFileSync(join(root, 'installed.json'), JSON.stringify(legacy), 'utf8');

    const runtimeDomainId = 'legacy-supply-state';
    const backend = new MemoryPluginSecretsBackend('legacy-memory');
    const snapshot = await new FileSupplyStateStore(runtimeDomainId, createStorageDir(root), {
      secretsBackend: backend,
    }).read();
    expect(snapshot).toMatchObject({ schemaVersion: SUPPLY_STATE_SCHEMA_VERSION, revision: 0 });
    expect(snapshot.plugins['legacy-plugin']).toMatchObject({
      id: 'legacy-plugin',
      packageName: 'legacy-package',
      enabled: true,
      installedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      configuration: { endpoint: 'https://legacy.test' },
    });
    const migratedSecret = snapshot.plugins['legacy-plugin']!.configuration!.apiKey;
    expect(isSecretRef(migratedSecret)).toBe(true);
    if (!isSecretRef(migratedSecret)) throw new Error('legacy secret was not migrated');
    expect(
      await backend.resolve(
        { runtimeDomainId, pluginId: 'legacy-plugin', field: 'apiKey' },
        migratedSecret,
      ),
    ).toBe('legacy-secret');

    const persisted = readFileSync(join(root, 'installed.json'), 'utf8');
    expect(persisted).not.toContain('loaded');
    expect(persisted).not.toContain('activated');
    expect(persisted).not.toContain('rollbackVersion');
    expect(persisted).not.toContain('legacy-secret');
    expect(persisted).not.toContain('token=secret');
  });

  test('duplicate Manifest IDs abort migration without partially rewriting the legacy file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nerax-supply-duplicate-'));
    roots.push(root);
    const legacy = {
      alpha: {
        id: 'duplicate-plugin',
        packageName: 'alpha',
        version: '1.0.0',
        manifest: manifest('duplicate-plugin'),
        enabled: true,
        installedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      beta: {
        id: 'duplicate-plugin',
        packageName: 'beta',
        version: '1.0.0',
        manifest: manifest('duplicate-plugin'),
        enabled: false,
        installedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    };
    const original = JSON.stringify(legacy);
    writeFileSync(join(root, 'installed.json'), original, 'utf8');

    const store = new FileSupplyStateStore('duplicate-supply-state', createStorageDir(root), {
      secretsBackend: new MemoryPluginSecretsBackend('duplicate-memory'),
    });
    await expect(store.read()).rejects.toThrow('Duplicate plugin Manifest id: duplicate-plugin');
    expect(existsSync(join(root, 'installed.json'))).toBe(true);
    expect(readFileSync(join(root, 'installed.json'), 'utf8')).toBe(original);
  });
});
