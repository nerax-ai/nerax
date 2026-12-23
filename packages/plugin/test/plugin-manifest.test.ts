import { describe, expect, it } from 'bun:test';
import {
  assertValidPluginId,
  normalizeManifestOrThrow,
  normalizeManifest,
  normalizePermissions,
  validateManifest,
} from '../src/index';

describe('Manifest V1', () => {
  it('rejects unsupported activation and assets instead of promising unused behavior', () => {
    for (const [field, value] of [['activation', ['onStartup']], ['assets', { styles: ['style.css'] }]]) {
      const result = normalizeManifest({
        manifestVersion: 1, id: 'unsupported-field', name: 'Unsupported', version: '1.0.0',
        runtime: { main: 'index.js' }, [field as string]: value,
      });
      expect(result.ok).toBe(false);
      expect(result.manifest).toBeUndefined();
      expect(result.issues).toContainEqual(expect.objectContaining({ code: 'unsupported_field', field, severity: 'error' }));
    }
  });

  it('preserves descriptive extension metadata and permits absent unsupported fields', () => {
    const result = normalizeManifest({
      manifestVersion: 1, id: 'metadata', name: 'Metadata', version: '1.0.0', runtime: { main: 'index.js' },
      activation: undefined, assets: undefined, vendorMetadata: { docs: 'README.md' },
    });
    expect(result.ok).toBe(true);
    expect(result.manifest?.vendorMetadata).toEqual({ docs: 'README.md' });
  });

  it('accepts the declarative contract and rejects missing protocol fields', () => {
    const valid = validateManifest({
      manifestVersion: 1,
      id: '@example/search-tools',
      name: 'Search Tools',
      version: '1.0.0',
      runtime: { main: 'dist/index.js', module: 'esm' },
      contributes: { command: [{ id: 'search', executable: true }] },
      services: { required: ['workspace.files'], provided: ['search.commands'] },
      config: { fields: [{ name: 'apiKey', type: 'string', secret: true }] },
    });
    expect(valid.ok).toBe(true);
    expect(valid.manifest?.services?.provided).toEqual(['search.commands']);

    const invalid = normalizeManifest({ id: 'incomplete', name: 'Incomplete', version: '1.0.0' });
    expect(invalid.ok).toBe(false);
    expect(invalid.issues.map((issue) => issue.field)).toEqual(['manifestVersion', 'runtime.main']);
  });

  it('rejects unsafe identities and invalid collection shapes', () => {
    expect(() => assertValidPluginId('safe/../victim')).toThrow();
    expect(() =>
      normalizeManifestOrThrow({
        manifestVersion: 1,
        id: 'storage:test',
        name: 'Unsafe',
        version: '1.0.0',
        runtime: { main: 'index.js' },
      }),
    ).toThrow();
    expect(
      normalizeManifest({
        manifestVersion: 1,
        id: 'invalid-arrays',
        name: 'Invalid Arrays',
        version: '1.0.0',
        runtime: { main: 'index.js' },
        activation: ['onStartup', 123],
        dependencies: { valid: '^1.0.0', invalid: 12 },
      }).ok,
    ).toBe(false);
  });

  it('normalizes permissions and fails package validation before execution', () => {
    expect(normalizePermissions(['network', { name: 'shell', optional: true }])).toEqual([
      { name: 'network' },
      { name: 'shell', optional: true, reason: undefined, details: { name: 'shell', optional: true } },
    ]);
    expect(() => normalizeManifestOrThrow({ id: 'missing-runtime', name: 'Missing', version: '1.0.0' })).toThrow(
      'manifestVersion',
    );
  });
});
