import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStorageDir } from '@nerax-ai/storage';
import {
  createDesiredPluginState,
  FileSupplyStateStore,
  MemorySupplyStateStore,
  type SupplyStateStore,
  type SupplyTerminalSummary,
} from '../src/supply/state-store';

const roots: string[] = [];
const domain = 'store-contract';
const pluginId = 'example';

function directory() {
  const root = mkdtempSync(join(tmpdir(), 'nerax-store-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function desired(id = pluginId) {
  return createDesiredPluginState({
    packageName: id,
    manifest: { manifestVersion: 1, id, name: id, version: '1.0.0', runtime: { main: 'index.ts' } },
  });
}

async function install(store: SupplyStateStore) {
  const { snapshot } = await store.commit({ upsert: [desired()] });
  const summary: SupplyTerminalSummary = { status: 'failed', message: 'token=private-value', at: snapshot.updatedAt };
  return { pluginId, expectedUpdatedAt: snapshot.plugins[pluginId]!.updatedAt, summary };
}

const backends = {
  memory: () => new MemorySupplyStateStore(domain),
  file: () => new FileSupplyStateStore(domain, createStorageDir(directory())),
};

for (const [name, open] of Object.entries(backends)) {
  describe(name + ' supply store', () => {
    test('one writer wins a revision; invalid batches and edits to returned snapshots do not leak', async () => {
      const store = open();
      expect(await store.read()).toMatchObject({ runtimeDomainId: domain, revision: 0, plugins: {} });
      const results = await Promise.all(
        ['one', 'two'].map((id) => store.commit({ expectedRevision: 0, upsert: [desired(id)] })),
      );
      expect(results.filter((r) => r.accepted)).toHaveLength(1);
      expect(results.find((r) => !r.accepted)).toMatchObject({ reason: 'revision_conflict', currentRevision: 1 });
      const before = await store.read();
      expect(Object.keys(before.plugins)).toHaveLength(1);
      for (const result of results) Object.values(result.snapshot.plugins)[0]!.enabled = true;
      expect(await store.read()).toEqual(before);
      const copy = await store.read();
      Object.values(copy.plugins)[0]!.manifest.name = 'mutated';
      await expect(store.commit({ upsert: [desired(), desired()] })).rejects.toThrow('Duplicate');
      expect(await store.read()).toEqual(before);
    });

    test('a summary changes only its plugin diagnostic, not the desired revision or clock', async () => {
      const store = open();
      const update = await install(store);
      await store.commit({ upsert: [desired('other')] });
      const before = await store.read();
      expect(await store.updateTerminalSummary(update)).toBe('updated');
      update.summary.status = 'pending';
      const after = await store.read();
      const summary = after.plugins[pluginId]!.lastTerminalSummary!;
      expect(summary.status).toBe('failed');
      expect(summary.message).toContain('[redacted]');
      expect(summary.message).not.toContain('private-value');
      before.plugins[pluginId]!.lastTerminalSummary = summary;
      expect(after).toEqual(before);
    });

    test('late results cannot overwrite a replacement or a reinstall', async () => {
      const store = open();
      const stale = await install(store);
      const current = await install(store);
      expect(await store.updateTerminalSummary(current)).toBe('updated');
      const before = await store.read();
      stale.summary.status = 'succeeded';
      expect(await store.updateTerminalSummary(stale)).toBe('superseded');
      expect(await store.read()).toEqual(before);
      await store.commit({ remove: [pluginId] });
      expect(await store.updateTerminalSummary(current)).toBe('missing');
      await install(store);
      expect(await store.updateTerminalSummary(current)).toBe('superseded');
      expect((await store.read()).plugins[pluginId]!.lastTerminalSummary).toBeUndefined();
    });

    test('inherited object properties are not installed plugins', async () => {
      const store = open();
      const update = await install(store);
      expect(await store.updateTerminalSummary({ ...update, pluginId: 'constructor' })).toBe('missing');
    });

    test('invalid diagnostics never replace a valid summary or poison the next read', async () => {
      const store = open();
      const update = await install(store);
      await store.updateTerminalSummary(update);
      const before = await store.read();
      for (const invalid of [
        { status: 'unknown' },
        { at: null },
        { code: 1 },
        { message: 1 },
        { retryable: 'false' },
      ]) {
        const summary = { ...update.summary, ...invalid } as SupplyTerminalSummary;
        await expect(store.updateTerminalSummary({ ...update, summary })).rejects.toThrow('Invalid terminal summary');
        expect(await store.read()).toEqual(before);
      }
    });
  });
}

test('independent file stores share the lock, survive reopening and reject a different owner', async () => {
  const root = directory();
  const open = (owner = domain) => new FileSupplyStateStore(owner, createStorageDir(root));
  const a = open();
  const b = open();
  const update = await install(a);
  await b.read();
  const results = await Promise.all([a, b].map((store) => store.commit({ expectedRevision: 1, upsert: [desired()] })));
  expect(results.filter((r) => r.accepted)).toHaveLength(1);
  expect(await a.updateTerminalSummary(update)).toBe('superseded');
  const fresh = await install(b);
  expect(await a.updateTerminalSummary(fresh)).toBe('updated');
  const saved = await open().read();
  expect(saved.plugins[pluginId]!.lastTerminalSummary?.status).toBe('failed');
  const bytes = () => readFileSync(join(root, 'installed.json'), 'utf8');
  const previous = bytes();
  await expect(open('other').read()).rejects.toThrow('runtimeDomainId');
  expect(bytes()).toBe(previous);
  expect(await a.read()).toEqual(saved);
});

test('file lock failure leaves the previous bytes intact and releases the store for retry', async () => {
  const root = directory();
  const dir = createStorageDir(root);
  const store = new FileSupplyStateStore(domain, dir);
  const update = await install(store);
  const before = readFileSync(join(root, 'installed.json'));
  await dir.withLock('installed.json', {}, async () => {
    await expect(store.updateTerminalSummary(update)).rejects.toMatchObject({ code: 'lock_timeout' });
  });
  expect(readFileSync(join(root, 'installed.json'))).toEqual(before);
  expect(await store.updateTerminalSummary(update)).toBe('updated');
});

test('a malformed saved diagnostic is discarded without losing the desired plugin state', async () => {
  const root = directory();
  const dir = createStorageDir(root);
  const store = new FileSupplyStateStore(domain, dir);
  const update = await install(store);
  const saved = await store.read();
  const plugin = saved.plugins[pluginId]!;
  await dir.writeJSON('installed.json', {
    ...saved,
    plugins: { [pluginId]: { ...plugin, lastTerminalSummary: { ...update.summary, message: 42 } } },
  });
  expect(await new FileSupplyStateStore(domain, dir).read()).toEqual(saved);
});
