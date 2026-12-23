import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FilesystemPluginSource } from '../src/supply/filesystem-source';
import {
  PreparationLimiter,
  defaultSupplyResourceLimits,
  normalizeSupplyResourceLimits,
  supplyResourceLimits,
} from '../src/supply/limits';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('plugin supply resource limits', () => {
  test('enforces the production default path depth without a public override', async () => {
    const root = temporaryRoot();
    const sourceRoot = join(root, 'source');
    const deep = join(sourceRoot, ...Array(defaultSupplyResourceLimits.maxPathDepth + 1).fill('nested'));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(sourceRoot, 'manifest.json'), JSON.stringify({
      manifestVersion: 1, id: 'default-limits', name: 'Defaults', version: '1.0.0', runtime: { main: 'index.js' },
    }));
    writeFileSync(join(sourceRoot, 'index.js'), 'export default { setup() {} };');
    writeFileSync(join(deep, 'asset.txt'), 'too deep');
    const source = new FilesystemPluginSource({
      runtimeDomainId: 'default-limits', pluginsDir: join(root, 'plugins'), installDependencies: false,
    });
    await expect(source.prepareInstall(`file:${sourceRoot}`, { enabled: false })).rejects.toThrow('path-depth');
  });

  test('rejects oversized staging and reclaims the complete attempt', async () => {
    const root = temporaryRoot();
    const sourceRoot = join(root, 'source');
    const pluginsDir = join(root, 'plugins');
    mkdirSync(sourceRoot, { recursive: true });
    writeFileSync(
      join(sourceRoot, 'manifest.json'),
      JSON.stringify({
        manifestVersion: 1,
        id: 'limited.plugin',
        name: 'Limited plugin',
        version: '1.0.0',
        runtime: { main: 'index.js' },
      }),
    );
    writeFileSync(join(sourceRoot, 'index.js'), 'x'.repeat(64));
    const options = {
      runtimeDomainId: 'limits-domain',
      pluginsDir,
      installDependencies: false,
      [supplyResourceLimits]: {
        maxCompressedBytes: 128,
        maxExpandedBytes: 128,
        maxFileCount: 8,
        maxPathDepth: 4,
        maxPerFileBytes: 16,
        maxTotalStagingBytes: 128,
        maxConcurrentPreparation: 1,
      },
    };
    const source = new FilesystemPluginSource(options);

    await expect(source.prepareInstall(`file:${sourceRoot}`, { enabled: false })).rejects.toThrow('per-file');
    const entries = existsSync(pluginsDir) ? readdirSync(pluginsDir, { recursive: true }) : [];
    expect(entries.filter((entry) => String(entry).includes('.stage'))).toEqual([]);
  });

  test('keeps every default non-zero and bounds concurrent preparation', async () => {
    expect(Object.values(defaultSupplyResourceLimits).every((value) => Number.isSafeInteger(value) && value > 0)).toBe(
      true,
    );
    expect(() => normalizeSupplyResourceLimits({ maxFileCount: 0 })).toThrow('non-zero positive integer');

    const limiter = new PreparationLimiter(2);
    let active = 0;
    let maximum = 0;
    const completed = await Promise.all(
      [1, 2, 3, 4].map((value) =>
        limiter.run(async () => {
          active++;
          maximum = Math.max(maximum, active);
          await Bun.sleep(2);
          active--;
          return value;
        }),
      ),
    );
    expect(completed).toEqual([1, 2, 3, 4]);
    expect(maximum).toBe(2);
  });

  test('excludes workspace dependency links while preserving the source symlink boundary', async () => {
    const root = temporaryRoot();
    const sourceRoot = join(root, 'source');
    const pluginsDir = join(root, 'plugins');
    const dependencyRoot = join(root, 'dependency');
    mkdirSync(join(sourceRoot, 'node_modules'), { recursive: true });
    mkdirSync(dependencyRoot, { recursive: true });
    writeFileSync(join(dependencyRoot, 'index.js'), 'export default true;\n');
    writeFileSync(join(sourceRoot, 'manifest.json'), JSON.stringify({
      manifestVersion: 1,
      id: 'workspace.plugin',
      name: 'Workspace plugin',
      version: '1.0.0',
      runtime: { main: 'index.js' },
    }));
    writeFileSync(join(sourceRoot, 'index.js'), 'export default { setup() {} };\n');
    symlinkSync(dependencyRoot, join(sourceRoot, 'node_modules', 'dependency'));

    const source = new FilesystemPluginSource({
      runtimeDomainId: 'workspace-source-domain',
      pluginsDir,
      installDependencies: false,
    });
    const prepared = await source.prepareInstall(`file:${sourceRoot}`, { enabled: false });
    expect(existsSync(join(prepared.desired.artifactKey!, 'node_modules'))).toBe(false);
    await prepared.reclaim?.();

    symlinkSync(dependencyRoot, join(sourceRoot, 'unsafe-link'));
    await expect(source.prepareInstall(`file:${sourceRoot}`, { enabled: false })).rejects.toThrow('symbolic link');
  });
});

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'nerax-supply-limits-'));
  roots.push(root);
  return root;
}
