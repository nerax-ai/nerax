import { describe, expect, it } from 'bun:test';
import { assertPluginCompatible, satisfiesRange, validateManifest } from '../src/index';

describe('plugin compatibility', () => {
  it('uses maintained semver range behavior', () => {
    expect(satisfiesRange('1.2.3', '^1.0.0')).toBe(true);
    expect(satisfiesRange('2.0.0', '^1.0.0')).toBe(false);
    expect(satisfiesRange('1.2.3', '~1.2.0')).toBe(true);
    expect(satisfiesRange('1.3.0', '~1.2.0')).toBe(false);
    expect(satisfiesRange('1.5.0', '1.x')).toBe(true);
  });

  it('keeps conjunctions, alternatives, wildcards and prerelease matching explicit', () => {
    for (const [version, range, expected] of [
      ['1.5.0', '>=1.0.0 <2.0.0', true],
      ['2.0.0', '>=1.0.0 <2.0.0', false],
      ['3.1.0', '^1.0.0 || ^3.0.0', true],
      ['0.2.5', '^0.2.0', true],
      ['0.3.0', '^0.2.0', false],
      ['1.2.3', '*', true],
      ['1.2.3-beta.2', '^1.2.3-beta.1', true],
      ['1.2.4-beta.1', '^1.2.3-beta.1', false],
      ['1.2.3-beta.1', '^1.2.0', false],
    ] as const) expect(satisfiesRange(version, range)).toBe(expected);
  });

  it('rejects invalid versions and unsupported range syntax without throwing', () => {
    for (const version of ['', 'latest', '1.2', '1.2.3.4', '01.2.3']) {
      expect(satisfiesRange(version, '*')).toBe(false);
    }
    for (const range of ['', ' ', 'latest', '^nope', '1.0.0 - 2.0.0', '^1.0.0 ||']) {
      expect(satisfiesRange('1.2.3', range)).toBe(false);
    }
  });

  it('reports invalid and unavailable engine contracts before runtime setup', () => {
    expect(
      validateManifest({
        manifestVersion: 1,
        id: 'bad-engine',
        name: 'Bad Engine',
        version: '1.0.0',
        runtime: { main: 'index.ts' },
        engines: { plugin: 'nope' },
      }).issues.map((issue) => issue.field),
    ).toContain('engines.plugin');

    expect(() =>
      assertPluginCompatible(
        {
          manifestVersion: 1,
          id: 'incompatible',
          name: 'Incompatible',
          version: '1.0.0',
          runtime: { main: 'index.ts' },
          engines: { plugin: '^2.0.0', host: { demo: '^3.0.0' } },
        },
        { pluginProtocolVersion: '1.0.0', host: { demo: '2.0.0' } },
      ),
    ).toThrow('engines.plugin');
  });
});
