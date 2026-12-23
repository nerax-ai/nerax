import { describe, expect, test } from 'bun:test';
import {
  assertContainedPath,
  packageNameForSource,
  sanitizePluginSourceDescriptor,
  scrubSourceForLog,
  sourceRefPartsForCache,
  stripSensitiveQueryParams,
} from '../src/source';

describe('plugin source redaction and identity', () => {
  test('scrubs URL credentials and sensitive query parameters for logs', () => {
    const source = 'https://user:pass@example.com/owner/repo.git?token=secret&keep=public';

    expect(scrubSourceForLog(source)).toContain('https://[redacted]@example.com');
    expect(scrubSourceForLog(source)).toContain('token=[redacted]');
    expect(scrubSourceForLog(source)).toContain('keep=public');
    expect(stripSensitiveQueryParams(source)).toBe('https://user:pass@example.com/owner/repo.git?keep=public');
  });

  test('sanitizes descriptors without changing stable package identity', () => {
    const source = sanitizePluginSourceDescriptor({
      type: 'github',
      ref: 'https://user:pass@github.com/owner/repo.git?token=secret',
      installArg: 'github:https://user:pass@github.com/owner/repo.git?token=secret@main#packages/plugin',
      branch: 'main',
      subdir: 'packages/plugin?token=secret&keep=public',
    });

    expect(source.ref).toBe('https://github.com/owner/repo');
    expect(source.subdir).toBe('packages/plugin?keep=public');
    expect(source.installArg).toBe('github:https://github.com/owner/repo@main#packages/plugin?keep=public');
    expect(packageNameForSource(source)).toContain('github.com/owner/repo@');
    expect(packageNameForSource(source)).toContain('packages/plugin?keep=public');
  });

  test('derives cache path parts from credential-free remote refs', () => {
    expect(sourceRefPartsForCache('https://github.com/owner/repo.git')).toEqual(['github.com', 'owner', 'repo']);
  });

  test('rejects paths escaping an expected root', () => {
    const root = '/tmp/nerax-plugin-root';

    expect(assertContainedPath(root, '/tmp/nerax-plugin-root/dist/index.js', 'plugin runtime')).toBe(
      '/tmp/nerax-plugin-root/dist/index.js',
    );
    expect(() => assertContainedPath(root, '/tmp/nerax-plugin-root/../outside.js', 'plugin runtime')).toThrow(
      'Unsafe plugin runtime',
    );
  });
});
