import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync } from 'fs';
import { createHash, randomUUID } from 'crypto';
import { homedir } from 'os';
import { join } from 'path';

export interface BunInstallerOptions {
  cacheDir?: string;
  version?: string;
  timeoutMs?: number;
  checksum?: string | Record<string, string>;
  logger?: { info(message: string): void };
  fetch?: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
  preferSystem?: boolean;
  platform?: string;
  arch?: string;
}

const defaultBunVersion = '1.3.9';
const defaultTimeoutMs = 30_000;

export function defaultBunCacheDir(): string {
  return join(homedir(), '.cache', 'nerax');
}

export function bunReleaseAssetName(platform: string, arch: string): string {
  const platformMap: Record<string, string> = {
    darwin: 'darwin',
    linux: 'linux',
    win32: 'windows',
    windows: 'windows',
  };

  const archMap: Record<string, string> = {
    x64: 'x64',
    arm64: 'aarch64',
  };

  const p = platformMap[platform] || platform;
  const a = archMap[arch] || arch;
  return `bun-${p}-${a}.zip`;
}

export function bunDownloadUrl(version: string, platform: string, arch: string): string {
  return `https://github.com/oven-sh/bun/releases/download/bun-v${version}/${bunReleaseAssetName(platform, arch)}`;
}

function normalizeChecksum(value: string): string {
  if (value.startsWith('sha256:')) return value.slice('sha256:'.length);
  if (value.startsWith('sha256-')) return value.slice('sha256-'.length);
  return value;
}

function findBunBinary(dir: string, executableName: string): string | undefined {
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      const found = findBunBinary(fullPath, executableName);
      if (found) return found;
    } else if (entry === executableName) {
      return fullPath;
    }
  }
  return undefined;
}

/**
 * Bun installer - automatically downloads bun to local cache
 * Reference: https://github.com/oven-sh/setup-bun
 */
export class BunInstaller {
  private readonly cacheDir: string;
  private readonly version: string;
  private readonly timeoutMs: number;
  private readonly checksum?: string | Record<string, string>;
  private readonly logger?: { info(message: string): void };
  private readonly fetchImpl: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
  private readonly preferSystem: boolean;
  private readonly platform?: string;
  private readonly arch?: string;

  constructor(options: BunInstallerOptions = {}) {
    this.cacheDir = options.cacheDir || defaultBunCacheDir();
    this.version = options.version || defaultBunVersion;
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    this.checksum = options.checksum;
    this.logger = options.logger;
    this.fetchImpl = options.fetch ?? fetch;
    this.preferSystem = options.preferSystem ?? true;
    this.platform = options.platform;
    this.arch = options.arch;
  }

  /**
   * Ensure bun is available, returns bun path
   */
  async ensureBun(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    // 1. Check system bun
    if (this.preferSystem) {
      const systemBun = Bun.which('bun');
      if (systemBun) {
        return systemBun;
      }
    }

    // 2. Check cached bun
    const cachedBun = this.getCachedBunPath();
    if (existsSync(cachedBun)) {
      return cachedBun;
    }

    // 3. Download bun
    return this.downloadBun(signal);
  }

  /**
   * Get cached bun path
   */
  private getCachedBunPath(): string {
    const { platform, arch } = this.getPlatformArch();
    const ext = platform === 'windows' ? 'bun.exe' : 'bun';
    return join(this.cacheDir, 'bun', this.version, platform, arch, ext);
  }

  /**
   * Download bun
   */
  private async downloadBun(signal?: AbortSignal): Promise<string> {
    const { platform, arch } = this.getPlatformArch();
    const targetDir = join(this.cacheDir, 'bun', this.version, platform, arch);
    const executableName = platform === 'windows' ? 'bun.exe' : 'bun';
    const bunPath = join(targetDir, executableName);
    const assetName = bunReleaseAssetName(platform, arch);
    const archivePath = join(targetDir, assetName);
    const stagingDir = join(targetDir, `.extract-${Date.now()}-${randomUUID()}`);

    // Create directory
    mkdirSync(targetDir, { recursive: true });

    // Build download URL
    const url = this.getDownloadUrl(platform, arch);
    this.logger?.info(`Downloading bun from ${url}`);

    // Download
    const buffer = await this.fetchArchive(url, signal);
    signal?.throwIfAborted();
    this.verifyChecksum(assetName, buffer);

    mkdirSync(stagingDir, { recursive: true });
    try {
      writeFileSync(archivePath, new Uint8Array(buffer));
      await this.extractZip(archivePath, stagingDir, signal);
      signal?.throwIfAborted();
      const extractedBun = findBunBinary(stagingDir, executableName);
      if (!extractedBun) throw new Error(`Downloaded bun archive did not contain ${executableName}`);
      copyFileSync(extractedBun, bunPath);
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
      rmSync(archivePath, { force: true });
    }

    // Set executable permission
    if (platform !== 'windows') {
      chmodSync(bunPath, 0o755);
    }

    return bunPath;
  }

  /**
   * Get download URL
   */
  private getDownloadUrl(platform: string, arch: string): string {
    return bunDownloadUrl(this.version, platform, arch);
  }

  /**
   * Get platform and architecture
   */
  private getPlatformArch(): { platform: string; arch: string } {
    const platform = this.platform ?? (process.platform === 'win32' ? 'windows' : process.platform);
    const arch = this.arch ?? (process.arch === 'arm64' ? 'arm64' : 'x64');
    return { platform, arch };
  }

  private async fetchArchive(url: string, externalSignal?: AbortSignal): Promise<ArrayBuffer> {
    const controller = new AbortController();
    const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    timeout.unref?.();
    try {
      const response = await this.fetchImpl(url, { signal });
      if (!response.ok) {
        throw new Error(`Failed to download bun: ${response.status} ${response.statusText}`);
      }
      return await response.arrayBuffer();
    } catch (error) {
      externalSignal?.throwIfAborted();
      if (controller.signal.aborted) throw new Error(`Timed out downloading bun from ${url}`);
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  private verifyChecksum(assetName: string, buffer: ArrayBuffer): void {
    const expected =
      typeof this.checksum === 'string'
        ? this.checksum
        : (this.checksum?.[assetName] ?? this.checksum?.[`${this.version}/${assetName}`]);
    if (!expected) return;

    const actual = createHash('sha256').update(new Uint8Array(buffer)).digest('hex');
    if (actual !== normalizeChecksum(expected).toLowerCase()) {
      throw new Error(`Checksum mismatch for ${assetName}`);
    }
  }

  /**
   * Extract zip archive into a staging directory.
   */
  private async extractZip(archivePath: string, targetDir: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const proc = Bun.spawn(['unzip', '-q', '-o', archivePath, '-d', targetDir], {
      cwd: targetDir,
      stderr: 'pipe',
    });
    const abort = () => proc.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const stderr = new Response(proc.stderr).text();
    const exitCode = await proc.exited.finally(() => signal?.removeEventListener('abort', abort));
    const output = await stderr;
    signal?.throwIfAborted();
    if (exitCode !== 0) {
      throw new Error(`Failed to extract bun archive: ${output.trim()}`);
    }
  }
}
