import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  definePlugin,
  normalizeManifestOrThrow,
  runPluginFixtureHost,
} from '../src/index';

describe('plugin devkit', () => {
  it('rejects noncanonical contribution identifiers at the single author boundary', () => {
    expect(() => definePlugin({
      manifest: {
        manifestVersion: 1, id: 'quoted', name: 'Quoted', version: '1.0.0', runtime: { main: 'inline' },
        contributes: { command: [{ id: "author's-command", executable: true }] },
      },
      setup() {},
    })).toThrow('invalid_contribution_id');
  });

  it('releases the fixture writer lease when setup fails', async () => {
    const leaseRoot = mkdtempSync(join(tmpdir(), 'nerax-fixture-failure-'));
    const manifest = {
      manifestVersion: 1 as const,
      id: 'fixture-failure',
      name: 'Fixture failure',
      version: '1.0.0',
      runtime: { main: 'inline' },
    };
    try {
      await expect(
        runPluginFixtureHost({
          leaseRoot,
          plugin: definePlugin(manifest, () => {
            throw new Error('fixture setup failed');
          }),
        }),
      ).rejects.toThrow();
      const fixture = await runPluginFixtureHost({ leaseRoot, plugin: definePlugin(manifest, () => {}) });
      await fixture.close();
    } finally {
      rmSync(leaseRoot, { recursive: true, force: true });
    }
  });

  it('defines the Manifest plus binding authoring path without a scaffold wrapper', () => {
    const manifest = normalizeManifestOrThrow({
      manifestVersion: 1,
      id: 'devkit-plugin',
      name: 'Devkit Plugin',
      version: '1.0.0',
      runtime: { main: 'index.ts' },
      contributes: { command: [{ id: 'hello', executable: true }] },
    });
    const plugin = definePlugin({
      manifest,
      setup(ctx) {
        ctx.bind({ type: 'command', id: 'hello', factory: () => ({ ok: true }) });
      },
    });
    expect(plugin.manifest.id).toBe('devkit-plugin');
  });

  it('runs an inline fixture through real desired-state reconciliation', async () => {
    const fixture = await runPluginFixtureHost({
      plugin: definePlugin({
        manifest: {
          manifestVersion: 1,
          id: 'fixture-plugin',
          name: 'Fixture Plugin',
          version: '1.0.0',
          runtime: { main: 'inline' },
          contributes: { widget: [{ id: 'fixture-widget', executable: true }] },
        },
        setup(ctx) {
          ctx.bind({ type: 'widget', id: 'fixture-widget', factory: () => ({ id: 'fixture-widget' }) });
        },
      }),
    });
    try {
      expect(fixture.snapshot.plugins['fixture-plugin']?.state).toBe('active');
      expect(fixture.contributions.map((entry) => entry.id)).toEqual(['fixture-widget']);
    } finally {
      await fixture.close();
    }
  });

});
