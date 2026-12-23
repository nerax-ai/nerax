import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  FilesystemPluginSource,
  MemoryPluginSecretsBackend,
  PluginRegistry,
  createMemoryPluginRuntimeDomain,
  type ContributionHostContext,
} from '../src/index';
import type { PluginLockEntry } from '../src/supply/lock';
import { supplyResourceLimits } from '../src/supply/limits';
import { createFilesystemCandidateLoader } from '../src/runtime/filesystem-candidate';

const roots: string[] = [];
const servers: Bun.Server<unknown>[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('npm-compatible registry restore', () => {
  test('exports and restores an exact authenticated registry artifact on a fresh root without running scripts', async () => {
    if (!requireLoopbackRegistry()) return;
    const root = temporaryRoot();
    const lifecycleMarker = join(root, 'lifecycle-script-ran');
    const tarball = packageTarball({ lifecycleMarker });
    const integrity = sri(tarball);
    const token = 'Bearer local-registry-test-token';
    const registryServer = startRegistry({ tarball, integrity, authorization: token });

    const sourceDomain = registryDomain({
      root: join(root, 'source'),
      runtimeDomainId: 'npm-registry-source',
      registryUrl: registryServer.url,
      authorization: token,
    });
    const sourceRegistry = new PluginRegistry({ domain: sourceDomain.domain });
    await sourceRegistry.start();
    const installed = await sourceRegistry.install('npm:@fixture/portable-plugin@1.0.0', { enabled: true });
    if (!installed.accepted) throw new Error('registry install rejected');
    expect((await installed.operation.wait()).status).toBe('succeeded');
    expect(
      await (
        await sourceRegistry.resolveContribution('portable.registry.plugin', 'command', 'ready')
      ).invoke({}, hostContext()),
    ).toBe('registry-ready');

    const lock = await sourceRegistry.exportLock();
    expect(lock.plugins[0]?.locator).toEqual({
      kind: 'npm',
      package: '@fixture/portable-plugin',
      version: '1.0.0',
      integrity,
      registry: registryServer.url,
    });
    await sourceRegistry.close();

    const targetDomain = registryDomain({
      root: join(root, 'target'),
      runtimeDomainId: 'npm-registry-target',
      registryUrl: registryServer.url,
      authorization: token,
    });
    const targetRegistry = new PluginRegistry({ domain: targetDomain.domain });
    await targetRegistry.start();
    const applied = await targetRegistry.applyLock(lock);
    expect(applied).toMatchObject({ accepted: true, revision: 1 });
    expect((await targetRegistry.waitOperation(applied.operationId!)).status).toBe('succeeded');
    expect(
      await (
        await targetRegistry.resolveContribution('portable.registry.plugin', 'command', 'ready')
      ).invoke({}, hostContext()),
    ).toBe('registry-ready');

    const durableText = JSON.stringify({
      lock,
      source: await sourceDomain.domain.store.read(),
      target: await targetDomain.domain.store.read(),
    });
    expect(durableText).not.toContain(token);
    expect(existsSync(lifecycleMarker)).toBe(false);
    expect(registryServer.requests).toHaveLength(4);
    expect(registryServer.requests.every((request) => request.authorization === token)).toBe(true);
    expect(acquisitionResidue(sourceDomain.pluginsDir)).toEqual([]);
    expect(acquisitionResidue(targetDomain.pluginsDir)).toEqual([]);
    await targetRegistry.close();
  });

  test('rejects a locator integrity mismatch without leaking credentials or staging', async () => {
    if (!requireLoopbackRegistry()) return;
    const root = temporaryRoot();
    const tarball = packageTarball({ lifecycleMarker: join(root, 'never') });
    const registryServer = startRegistry({
      tarball,
      integrity: sri(tarball),
      authorization: 'Bearer mismatch-test-token',
    });
    const configured = registryDomain({
      root,
      runtimeDomainId: 'npm-integrity-mismatch',
      registryUrl: registryServer.url,
      authorization: 'Bearer mismatch-test-token',
    });
    const entry = lockEntry({ integrity: `sha512-${Buffer.alloc(64, 7).toString('base64')}` });
    let error: unknown;
    try {
      await configured.source.prepareLockEntry(entry, { signal: new AbortController().signal });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('integrity mismatch');
    expect((error as Error).message).not.toContain('mismatch-test-token');
    expect(acquisitionResidue(configured.pluginsDir)).toEqual([]);
  });

  test('rejects unsafe tar entries and extraction limit breaches with complete cleanup', async () => {
    if (!requireLoopbackRegistry()) return;
    const root = temporaryRoot();
    const unsafeTarball = gzipTar([{ name: 'package/link', type: '2', body: '' }]);
    const unsafeRegistry = startRegistry({ tarball: unsafeTarball, integrity: sri(unsafeTarball) });
    const unsafe = registryDomain({
      root: join(root, 'unsafe'),
      runtimeDomainId: 'npm-unsafe-tar',
      registryUrl: unsafeRegistry.url,
    });
    await expect(
      unsafe.source.prepareLockEntry(lockEntry({ integrity: sri(unsafeTarball) }), {
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('Unsupported plugin tarball entry type');
    expect(acquisitionResidue(unsafe.pluginsDir)).toEqual([]);

    const limitedTarball = packageTarball({ lifecycleMarker: join(root, 'limited') });
    const limitedRegistry = startRegistry({ tarball: limitedTarball, integrity: sri(limitedTarball) });
    const limited = registryDomain({
      root: join(root, 'limited'),
      runtimeDomainId: 'npm-limited-tar',
      registryUrl: limitedRegistry.url,
      limits: { maxPerFileBytes: 32 },
    });
    await expect(
      limited.source.prepareLockEntry(lockEntry({ integrity: sri(limitedTarball) }), {
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('per-file limit');
    expect(acquisitionResidue(limited.pluginsDir)).toEqual([]);
  });

  test('authorizes the sanitized registry before I/O and never forwards credentials across origins', async () => {
    if (!requireLoopbackRegistry()) return;
    const root = temporaryRoot();
    const tarball = packageTarball({ lifecycleMarker: join(root, 'never') });
    const token = 'Bearer origin-scoped-token';
    const deniedRegistry = startRegistry({ tarball, integrity: sri(tarball), authorization: token });
    let authorizedSource: unknown;
    const denied = new FilesystemPluginSource({
      runtimeDomainId: 'npm-source-denial',
      pluginsDir: join(root, 'denied'),
      npmRegistryUrl: deniedRegistry.url,
      npmRegistryAuthorization: token,
      authorizeSource(request) {
        authorizedSource = request.source;
        return false;
      },
    });
    await expect(denied.prepareInstall('npm:@fixture/portable-plugin@1.0.0', { enabled: false })).rejects.toThrow(
      'authorization denied',
    );
    expect(deniedRegistry.requests).toEqual([]);
    expect(authorizedSource).toMatchObject({ registry: deniedRegistry.url });
    expect(JSON.stringify(authorizedSource)).not.toContain(token);

    const tarballRequests: Array<string | null> = [];
    const tarballServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        tarballRequests.push(request.headers.get('authorization'));
        return new Response(tarball, {
          headers: { 'content-length': String(tarball.byteLength) },
        });
      },
    });
    servers.push(tarballServer);
    const registry = startRegistry({
      tarball,
      integrity: sri(tarball),
      authorization: token,
      tarballUrl: `http://127.0.0.1:${tarballServer.port}/portable-plugin-1.0.0.tgz`,
    });
    const configured = registryDomain({
      root: join(root, 'cross-origin'),
      runtimeDomainId: 'npm-cross-origin',
      registryUrl: registry.url,
      authorization: token,
    });
    const prepared = await configured.source.prepareInstall('npm:@fixture/portable-plugin@1.0.0', {
      enabled: false,
    });
    prepared.reclaim?.();
    expect(registry.requests).toEqual([
      { path: '/%40fixture%2Fportable-plugin/1.0.0', authorization: token },
    ]);
    expect(tarballRequests).toEqual([null]);
    expect(acquisitionResidue(configured.pluginsDir)).toEqual([]);
  });
});

let loopbackRegistryAvailable: boolean | undefined;

function requireLoopbackRegistry(): boolean {
  if (loopbackRegistryAvailable === undefined) {
    try {
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => new Response('probe'),
      });
      server.stop(true);
      loopbackRegistryAvailable = true;
    } catch {
      loopbackRegistryAvailable = false;
    }
  }
  if (!loopbackRegistryAvailable) expect(loopbackRegistryAvailable).toBe(false);
  return loopbackRegistryAvailable;
}

function registryDomain(input: {
  root: string;
  runtimeDomainId: string;
  registryUrl: string;
  authorization?: string;
  limits?: { maxPerFileBytes: number };
}) {
  const pluginsDir = join(input.root, 'packages');
  const options = {
    runtimeDomainId: input.runtimeDomainId,
    pluginsDir,
    npmRegistryUrl: input.registryUrl,
    npmRegistryAuthorization: input.authorization,
    [supplyResourceLimits]: input.limits,
  };
  const source = new FilesystemPluginSource(options);
  const domain = createMemoryPluginRuntimeDomain({
    runtimeDomainId: input.runtimeDomainId,
    root: join(input.root, 'domain'),
    secretsBackend: new MemoryPluginSecretsBackend('npm-registry-test'),
    source,
    loadExternal: createFilesystemCandidateLoader({
      runtimeDomainId: input.runtimeDomainId,
      runtimeCacheDir: join(input.root, 'runtime-cache'),
    }),
  });
  return { domain, source, pluginsDir };
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'nerax-npm-registry-'));
  roots.push(root);
  return root;
}

function startRegistry(input: {
  tarball: Uint8Array;
  integrity: string;
  authorization?: string;
  tarballUrl?: string;
}) {
  const requests: Array<{ path: string; authorization: string | null }> = [];
  let server!: Bun.Server<unknown>;
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const authorization = request.headers.get('authorization');
      requests.push({ path: url.pathname, authorization });
      if (input.authorization && authorization !== input.authorization) return new Response('unauthorized', { status: 401 });
      if (url.pathname.endsWith('.tgz')) {
        return new Response(input.tarball, {
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(input.tarball.byteLength) },
        });
      }
      if (url.pathname.endsWith('/1.0.0')) {
        return Response.json({
          name: '@fixture/portable-plugin',
          version: '1.0.0',
          dist: {
            integrity: input.integrity,
            tarball: input.tarballUrl ?? `http://127.0.0.1:${server.port}/tarballs/portable-plugin-1.0.0.tgz`,
          },
        });
      }
      return new Response('missing', { status: 404 });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

function packageTarball(input: { lifecycleMarker: string }): Uint8Array {
  return gzipTar([
    {
      name: 'package/manifest.json',
      body: JSON.stringify({
        manifestVersion: 1,
        id: 'portable.registry.plugin',
        name: 'Portable registry plugin',
        version: '1.0.0',
        runtime: { main: 'index.js' },
        contributes: { command: [{ id: 'ready', executable: true }] },
      }),
    },
    {
      name: 'package/index.js',
      body: "export default { setup(ctx) { ctx.bind({ type: 'command', id: 'ready', factory: () => 'registry-ready' }); } };\n",
    },
    {
      name: 'package/package.json',
      body: JSON.stringify({
        name: '@fixture/portable-plugin',
        version: '1.0.0',
        scripts: {
          preinstall: `node -e \"require('fs').writeFileSync(${JSON.stringify(input.lifecycleMarker)}, 'ran')\"`,
        },
      }),
    },
  ]);
}

function lockEntry(input: { integrity: string }): PluginLockEntry {
  const manifest = {
    manifestVersion: 1 as const,
    id: 'portable.registry.plugin',
    name: 'Portable registry plugin',
    version: '1.0.0',
    runtime: { main: 'index.js' },
    contributes: { command: [{ id: 'ready', executable: true }] },
  };
  return {
    id: manifest.id,
    packageName: '@fixture/portable-plugin',
    version: manifest.version,
    manifest,
    locator: {
      kind: 'npm',
      package: '@fixture/portable-plugin',
      version: '1.0.0',
      integrity: input.integrity,
    },
    candidateFingerprint: 'prepared-entry-verification-is-not-reached',
    enabled: true,
  };
}

function sri(value: Uint8Array): string {
  return `sha512-${createHash('sha512').update(value).digest('base64')}`;
}

function gzipTar(entries: Array<{ name: string; body: string | Uint8Array; type?: string }>): Uint8Array {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const body = typeof entry.body === 'string' ? Buffer.from(entry.body) : Buffer.from(entry.body);
    const header = Buffer.alloc(512);
    writeTarText(header, 0, 100, entry.name);
    writeTarOctal(header, 100, 8, 0o644);
    writeTarOctal(header, 108, 8, 0);
    writeTarOctal(header, 116, 8, 0);
    writeTarOctal(header, 124, 12, body.byteLength);
    writeTarOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = (entry.type ?? '0').charCodeAt(0);
    writeTarText(header, 257, 6, 'ustar');
    writeTarText(header, 263, 2, '00');
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    const checksumText = checksum.toString(8).padStart(6, '0');
    header.write(checksumText, 148, 6, 'ascii');
    header[154] = 0;
    header[155] = 0x20;
    chunks.push(header, body);
    const padding = (512 - (body.byteLength % 512)) % 512;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1_024));
  return Bun.gzipSync(Buffer.concat(chunks));
}

function writeTarText(buffer: Buffer, offset: number, length: number, value: string): void {
  buffer.write(value, offset, Math.min(length, Buffer.byteLength(value)), 'utf8');
}

function writeTarOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, '0');
  buffer.write(text, offset, length - 1, 'ascii');
  buffer[offset + length - 1] = 0;
}

function acquisitionResidue(root: string): string[] {
  if (!existsSync(root)) return [];
  const residue: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (/\.(?:download|extract)-|\.stage$|npm-acquisition/i.test(entry.name)) residue.push(absolute);
      if (entry.isDirectory()) visit(absolute);
    }
  };
  visit(root);
  return residue.sort();
}

function hostContext(): ContributionHostContext {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    async dispose() {},
  };
}
