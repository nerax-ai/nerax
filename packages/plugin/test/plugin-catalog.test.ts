import { describe, expect, it } from 'bun:test';
import { MemorySupplyStateStore, createDesiredPluginState } from '../src/index';
import { SupplyCatalog } from '../src/supply/catalog';

describe('SupplyCatalog', () => {
  it('lists immutable distribution metadata by canonical Manifest id', async () => {
    const store = new MemorySupplyStateStore('catalog-test');
    await store.commit({
      expectedRevision: 0,
      upsert: [
        createDesiredPluginState({
          packageName: 'source-slot',
          manifest: {
            manifestVersion: 1,
            id: '@example/catalog',
            name: 'Catalog',
            version: '1.0.0',
            runtime: { main: 'index.ts' },
          },
          source: { type: 'npm', ref: '@example/catalog', installArg: '@example/catalog' },
          integrity: 'sha256-safe',
          enabled: true,
        }),
        createDesiredPluginState({
          packageName: 'portable-slot',
          manifest: {
            manifestVersion: 1,
            id: '@example/portable-catalog',
            name: 'Portable Catalog',
            version: '2.0.0',
            runtime: { main: 'portable.ts' },
          },
          source: {
            type: 'npm',
            ref: '@example/portable-catalog@2.0.0',
            installArg: '@example/portable-catalog@2.0.0',
          },
          integrity: 'sha512-portable',
          restoreLocator: {
            kind: 'npm',
            package: '@example/portable-catalog',
            version: '2.0.0',
            integrity: 'sha512-portable',
          },
          enabled: true,
        }),
      ],
    });

    const catalog = new SupplyCatalog(store);
    const persisted = (await store.read()).plugins;
    const persistedCatalogEntry = persisted['@example/catalog'];
    const persistedPortableEntry = persisted['@example/portable-catalog'];
    const expectedCatalogEntry = {
      id: persistedCatalogEntry.id,
      packageName: persistedCatalogEntry.packageName,
      version: persistedCatalogEntry.version,
      manifest: persistedCatalogEntry.manifest,
      source: persistedCatalogEntry.source,
      integrity: persistedCatalogEntry.integrity,
      candidateFingerprint: persistedCatalogEntry.candidateFingerprint,
      portable: false,
    };
    const expectedPortableEntry = {
      id: persistedPortableEntry.id,
      packageName: persistedPortableEntry.packageName,
      version: persistedPortableEntry.version,
      manifest: persistedPortableEntry.manifest,
      source: persistedPortableEntry.source,
      integrity: persistedPortableEntry.integrity,
      candidateFingerprint: persistedPortableEntry.candidateFingerprint,
      portable: true,
    };

    expect(await catalog.revision()).toBe(1);
    const catalogEntry = await catalog.get('@example/catalog');
    const portableEntry = await catalog.get('@example/portable-catalog');
    expect(catalogEntry).toEqual(expectedCatalogEntry);
    expect(portableEntry).toEqual(expectedPortableEntry);
    const entries = await catalog.list();
    expect(entries).toEqual([expectedCatalogEntry, expectedPortableEntry]);
    for (const entry of [...entries, catalogEntry, portableEntry]) {
      expect(entry).not.toHaveProperty('locator');
      expect(entry).not.toHaveProperty('restoreLocator');
    }
    expect(await catalog.get('source-slot')).toBeUndefined();
  });
});
