import { describe, expect, test } from 'bun:test';
import {
  canonicalContributionId,
  createServiceToken,
  definePlugin,
  runPluginFixtureHost,
  normalizeContributionDescriptors,
  normalizeManifest,
  validateContributionBindings,
  type ServiceToken,
} from '../src/index';

describe('declarative service and contribution contract', () => {
  test('creates explicit typed service tokens without implicit property injection', () => {
    interface SearchService {
      search(query: string): Promise<string[]>;
    }

    const token: ServiceToken<SearchService> = createServiceToken<SearchService>('  @example/search  ');

    expect(token.id).toBe('@example/search');
    expect(Object.keys(token)).toEqual(['id']);
    expect(Object.isFrozen(token)).toBe(true);
  });

  test('normalizes service declarations deterministically', () => {
    const result = normalizeManifest({
      manifestVersion: 1,
      id: 'service-consumer',
      name: 'Service Consumer',
      version: '1.0.0',
      runtime: { main: 'index.js' },
      services: {
        required: ['workspace.files', '@example/search'],
        optional: ['telemetry'],
        provided: ['search.commands'],
      },
    });

    expect(result.ok).toBe(true);
    expect(result.manifest?.services).toEqual({
      required: ['@example/search', 'workspace.files'],
      optional: ['telemetry'],
      provided: ['search.commands'],
    });
  });

  test('rejects invalid and duplicate service IDs with structured issues', () => {
    const result = normalizeManifest({
      manifestVersion: 1,
      id: 'invalid-services',
      name: 'Invalid Services',
      version: '1.0.0',
      runtime: { main: 'index.js' },
      services: {
        required: ['workspace.files', ' workspace.files '],
        optional: ['bad:service'],
      },
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'duplicate_service', field: 'services.required[1]' }),
        expect.objectContaining({ code: 'invalid_service_id', field: 'services.optional[0]' }),
      ]),
    );
  });

  test('uses manifest.id for canonical contribution identity independent of source', () => {
    const manifest = normalizeManifest({
      manifestVersion: 1,
      id: '@example/search-tools',
      name: 'Search Tools',
      version: '1.0.0',
      runtime: { main: 'index.js' },
      contributes: { command: [{ id: 'search', displayName: 'Search' }] },
    }).manifest!;
    expect(canonicalContributionId(manifest.id, 'search')).toBe('@example/search-tools/search');
    const descriptors = normalizeContributionDescriptors(manifest.contributes).descriptors!;
    expect(canonicalContributionId(manifest.id, descriptors[0]!.id)).toBe('@example/search-tools/search');
  });

  test('rejects undeclared, duplicate, type-mismatched, and metadata-redeclaring bindings', () => {
    const descriptors = normalizeContributionDescriptors({
      widget: [{ id: 'search', executable: true, displayName: 'Search' }],
    }).descriptors!;
    const factory = () => ({ ok: true });

    const result = validateContributionBindings(descriptors, [
      { type: 'widget', id: 'missing', factory },
      { type: 'command', id: 'search', factory },
      { type: 'widget', id: 'search', factory },
      { type: 'widget', id: 'search', factory },
      { type: 'widget', id: 'search', factory, displayName: 'Runtime Search' } as never,
    ]);

    expect(result.ok).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        'undeclared_binding',
        'binding_type_mismatch',
        'duplicate_binding',
        'metadata_redeclaration',
      ]),
    );
  });

  test('allows metadata-only contributions and a setup-only plugin without bindings', async () => {
    let setupRan = false;
    const plugin = definePlugin({
      manifest: {
        manifestVersion: 1,
        id: 'setup-only',
        name: 'Setup Only',
        version: '1.0.0',
        runtime: { main: 'inline' },
        contributes: { docs: [{ id: 'overview', displayName: 'Overview' }] },
      },
      setup() {
        setupRan = true;
      },
    });

    expect(setupRan).toBe(false);
    const fixture = await runPluginFixtureHost({ plugin });
    try {
      expect(setupRan).toBe(true);
      expect(fixture.contributions[0]).toMatchObject({ id: 'overview', executable: false });
    } finally {
      await fixture.close();
    }
  });
});
