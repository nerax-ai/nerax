import { afterEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorageDir } from '@nerax-ai/storage';
import { MemoryPluginSecretsBackend } from '../src/registry-storage';
import { FilesystemPluginSource } from '../src/supply/filesystem-source';
import { restoreLegacyArtifacts } from '../src/supply/legacy-artifacts';
import { FileSupplyStateStore } from '../src/supply/state-store';
import { computePluginArtifactDigest } from '../src/supply/integrity';
import type { SecretRef } from '../src/contract/secret';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'nerax-migration-review-'));
  roots.push(root);
  const original = join(root, 'original');
  mkdirSync(original);
  const manifest = {
    manifestVersion: 1,
    id: 'legacy',
    name: 'Legacy',
    version: '1.0.0',
    runtime: { main: 'index.ts' },
    config: { fields: [{ name: 'key', type: 'string', secret: true }] },
  };
  writeFileSync(join(original, 'manifest.json'), JSON.stringify(manifest));
  // Migration must never import runtime code.
  writeFileSync(join(original, 'index.ts'), 'throw new Error("migration executed runtime");');
  const integrity = computePluginArtifactDigest(original).integrity;
  const legacy = createStorageDir(join(root, 'legacy'));
  await legacy.writeJSON('installed.json', {
    old: {
      manifest,
      enabled: true,
      integrity,
      config: { key: 'secret' },
      source: { type: 'file', ref: original, installArg: original },
    },
  });
  const state = createStorageDir(join(root, 'state'));
  const backend = new MemoryPluginSecretsBackend('migration');
  const prepare = spyOn(backend, 'prepare');
  const artifacts = join(root, 'artifacts');
  const source = new FilesystemPluginSource({
    runtimeDomainId: 'migration',
    pluginsDir: artifacts,
    installDependencies: false,
  });
  const store = () =>
    new FileSupplyStateStore('migration', state, {
      secretsBackend: backend,
      legacy: { dir: legacy, migrateResources: (snapshot) => restoreLegacyArtifacts(snapshot, source) },
    });
  const expectCleanFailure = async () => {
    expect(await state.readJSON('installed.json')).toBeUndefined();
    expect(await state.readJSON('legacy-app-state-v1.json')).toBeUndefined();
    expect(
      existsSync(artifacts)
        ? readdirSync(artifacts, { recursive: true }).filter((path) => String(path).endsWith('manifest.json'))
        : [],
    ).toEqual([]);
    for (let i = 0; i < prepare.mock.calls.length; i++) {
      const [scope] = prepare.mock.calls[i]!;
      const ref = await (prepare.mock.results[i]!.value as Promise<SecretRef>);
      expect(await backend.resolve(scope, ref)).toBeUndefined();
    }
    expect(await legacy.readJSON('installed.json')).toBeDefined();
  };
  return { original, manifest, state, store, expectCleanFailure };
}

for (const drift of ['manifest', 'integrity'] as const) {
  test(`legacy ${drift} drift fails before state publication and reclaims staged resources`, async () => {
    const f = await fixture();
    if (drift === 'manifest')
      writeFileSync(join(f.original, 'manifest.json'), JSON.stringify({ ...f.manifest, version: '2.0.0' }));
    else writeFileSync(join(f.original, 'index.ts'), 'throw new Error("changed runtime");');
    await expect(f.store().read()).rejects.toThrow(drift === 'manifest' ? 'source changed' : 'integrity mismatch');
    await f.expectCleanFailure();
  });
}

test('failed migration state write reclaims artifacts and secrets and permits clean restart', async () => {
  const f = await fixture();
  const realUpdate = f.state.updateJSON.bind(f.state);
  const update = spyOn(f.state, 'updateJSON').mockImplementation(async (file, initial, mutate, lock) =>
    realUpdate(
      file,
      initial,
      async (raw) => {
        await mutate(raw);
        throw new Error('state write failed');
      },
      lock,
    ),
  );
  try {
    await expect(f.store().read()).rejects.toThrow('state write failed');
    await f.expectCleanFailure();
  } finally {
    update.mockRestore();
  }
  const snapshot = await f.store().read();
  expect(snapshot.plugins.legacy?.artifactKey).toBeDefined();
  expect(existsSync(snapshot.plugins.legacy!.artifactKey!)).toBe(true);
  expect((await f.store().read()).plugins.legacy?.artifactKey).toBe(snapshot.plugins.legacy?.artifactKey);
});
