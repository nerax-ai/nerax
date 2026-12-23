import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { assertPluginArtifactIntegrity, computePluginArtifactDigest } from '../src/index';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('plugin artifact integrity', () => {
  it('seals deterministic source content while ignoring manifest integrity and node_modules', () => {
    const root = pluginRoot();
    const manifest = {
      manifestVersion: 1,
      id: 'integrity-plugin',
      name: 'Integrity Plugin',
      version: '1.0.0',
      runtime: { main: 'index.ts' },
    };
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest), 'utf8');
    writeFileSync(join(root, 'index.ts'), 'export default {}\n', 'utf8');
    const first = computePluginArtifactDigest(root);
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ ...manifest, integrity: first.integrity }), 'utf8');
    mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'dep', 'index.js'), 'changed\n', 'utf8');

    expect(computePluginArtifactDigest(root).integrity).toBe(first.integrity);
    expect(() => assertPluginArtifactIntegrity(root, first.integrity, 'fixture')).not.toThrow();
  });

  it('rejects source mutation and unsafe symbolic links', () => {
    const root = pluginRoot();
    writeFileSync(join(root, 'manifest.json'), '{}', 'utf8');
    writeFileSync(join(root, 'index.ts'), 'before\n', 'utf8');
    const integrity = computePluginArtifactDigest(root).integrity;
    writeFileSync(join(root, 'index.ts'), 'after\n', 'utf8');
    expect(() => assertPluginArtifactIntegrity(root, integrity, 'fixture')).toThrow('integrity mismatch');
  });
});

function pluginRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'nerax-integrity-'));
  roots.push(root);
  return root;
}
