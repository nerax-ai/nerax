import { describe, expect, test } from 'bun:test';
import { parsePluginSource } from '../src/source';

describe('parsePluginSource', () => {
  test('parses file sources before remote shorthand and strips decorators', () => {
    expect(parsePluginSource('file:plugins/local?token=secret#fragment')).toEqual({
      type: 'file',
      ref: `${process.cwd()}/plugins/local`,
      installArg: `${process.cwd()}/plugins/local`,
    });
    expect(parsePluginSource('/tmp/owner/repo?token=secret#fragment')).toEqual({
      type: 'file',
      ref: '/tmp/owner/repo',
      installArg: '/tmp/owner/repo',
    });
  });

  test('preserves file protocol drive refs without treating bare drive refs as absolute paths', () => {
    expect(parsePluginSource('file:C:relative')).toEqual({
      type: 'file',
      ref: 'C:relative',
      installArg: 'C:relative',
    });
    expect(parsePluginSource('C:relative')).toEqual({
      type: 'npm',
      ref: 'C:relative',
      installArg: 'C:relative',
    });
    expect(parsePluginSource('C:\\plugins\\demo')).toEqual({
      type: 'file',
      ref: 'C:\\plugins\\demo',
      installArg: 'C:\\plugins\\demo',
    });
  });

  test('parses github prefix and shorthand refs with branch and subdir', () => {
    expect(parsePluginSource('github:owner/repo@release/v1#packages/plugin')).toEqual({
      type: 'github',
      ref: 'owner/repo',
      branch: 'release/v1',
      subdir: 'packages/plugin',
      installArg: 'github:owner/repo@release/v1#packages/plugin',
    });
    expect(parsePluginSource('owner/repo@main#plugins/demo')).toEqual({
      type: 'github',
      ref: 'owner/repo',
      branch: 'main',
      subdir: 'plugins/demo',
      installArg: 'github:owner/repo@main#plugins/demo',
    });
  });

  test('parses npm prefix and default npm refs', () => {
    expect(parsePluginSource('npm:@scope/plugin')).toEqual({
      type: 'npm',
      ref: '@scope/plugin',
      installArg: '@scope/plugin',
    });
    expect(parsePluginSource('@scope/plugin')).toEqual({
      type: 'npm',
      ref: '@scope/plugin',
      installArg: '@scope/plugin',
    });
    expect(parsePluginSource('npm:@scope/plugin@1.2.3')).toEqual({
      type: 'npm',
      ref: '@scope/plugin',
      version: '1.2.3',
      installArg: '@scope/plugin@1.2.3',
    });
    expect(parsePluginSource('plugin@2.0.0-beta.1')).toEqual({
      type: 'npm',
      ref: 'plugin',
      version: '2.0.0-beta.1',
      installArg: 'plugin@2.0.0-beta.1',
    });
  });

  test('rejects unsupported git and http sources before fallback parsing', () => {
    expect(() => parsePluginSource('git:https://example.com/owner/repo.git')).toThrow('Unsupported plugin source');
    expect(() => parsePluginSource('https://example.com/owner/repo.git?token=secret')).toThrow(
      'Unsupported plugin source',
    );
  });
});
