import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { BunInstaller, bunDownloadUrl, bunReleaseAssetName, defaultBunCacheDir } from '../src/bun-installer';

const tmpRoots: string[] = [];

function tmpRoot(): string {
  const root = join(tmpdir(), `nerax-bun-installer-${Date.now()}-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  tmpRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of tmpRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('BunInstaller', () => {
  test('builds GitHub release zip URLs for supported platforms', () => {
    expect(bunReleaseAssetName('darwin', 'arm64')).toBe('bun-darwin-aarch64.zip');
    expect(bunReleaseAssetName('linux', 'x64')).toBe('bun-linux-x64.zip');
    expect(bunReleaseAssetName('windows', 'x64')).toBe('bun-windows-x64.zip');
    expect(bunDownloadUrl('1.3.9', 'darwin', 'arm64')).toBe(
      'https://github.com/oven-sh/bun/releases/download/bun-v1.3.9/bun-darwin-aarch64.zip',
    );
  });

  test('uses the nerax cache namespace by default', () => {
    expect(defaultBunCacheDir()).toBe(join(homedir(), '.cache', 'nerax'));
  });

  test('returns a cached bun path before downloading when system lookup is disabled', async () => {
    const cacheDir = tmpRoot();
    const cached = join(cacheDir, 'bun', '1.3.9', 'darwin', 'arm64', 'bun');
    mkdirSync(join(cacheDir, 'bun', '1.3.9', 'darwin', 'arm64'), { recursive: true });
    writeFileSync(cached, '#!/bin/sh\n', 'utf8');

    let fetched = false;
    const installer = new BunInstaller({
      cacheDir,
      platform: 'darwin',
      arch: 'arm64',
      preferSystem: false,
      fetch: async () => {
        fetched = true;
        return new Response(new Uint8Array());
      },
    });

    await expect(installer.ensureBun()).resolves.toBe(cached);
    expect(fetched).toBe(false);
  });

  test('passes an abort signal, logs through the injected logger, and verifies checksums before extraction', async () => {
    const cacheDir = tmpRoot();
    const messages: string[] = [];
    let capturedUrl = '';
    let capturedSignal: AbortSignal | undefined;
    const installer = new BunInstaller({
      cacheDir,
      platform: 'darwin',
      arch: 'arm64',
      preferSystem: false,
      checksum: 'sha256:0000',
      logger: { info: (message) => messages.push(message) },
      fetch: async (url, init) => {
        capturedUrl = url;
        capturedSignal = init.signal;
        return new Response(new Uint8Array([1, 2, 3]));
      },
    });

    await expect(installer.ensureBun()).rejects.toThrow('Checksum mismatch');
    expect(capturedUrl).toContain('bun-darwin-aarch64.zip');
    expect(capturedSignal).toBeDefined();
    expect(messages[0]).toContain('Downloading bun from');
    expect(existsSync(join(cacheDir, 'bun', '1.3.9', 'darwin', 'arm64', 'bun'))).toBe(false);
  });
});
