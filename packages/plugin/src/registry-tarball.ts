import { randomUUID } from 'crypto';
import { rmSync } from 'fs';
import { dirname } from 'path';
import { StorageError } from '@nerax-ai/storage';
import { assertContainedPath, normalizePathParts } from './source/path';
import { assertContainedExistingPath, ensureContainedDir, replaceContainedPath } from './registry-path';
import { defaultSupplyResourceLimits, type SupplyResourceLimits } from './supply/limits';

async function extractTarball(
  buffer: ArrayBuffer,
  pluginsDir: string,
  targetDir: string,
  expectedRepo: string,
  limits: SupplyResourceLimits,
): Promise<string> {
  const { writeFileSync } = await import('fs');
  const { join: joinPath } = await import('path');

  if (buffer.byteLength > limits.maxCompressedBytes) throw new Error('Plugin compressed-byte limit exceeded');
  const decompressed = await decompressGzipBounded(buffer, limits.maxExpandedBytes);
  let offset = 0;
  let extractedRoot: string | undefined;
  const view = new Uint8Array(decompressed);
  const seen = new Set<string>();
  let fileCount = 0;
  let stagingBytes = 0;
  const expectedRepoParts = normalizePathParts(expectedRepo, 'plugin tarball repo');
  if (expectedRepoParts.length !== 1) {
    throw new StorageError('unsafe_path', `Unsafe plugin tarball repo: ${expectedRepo}`);
  }
  const parentDir = ensureContainedDir(pluginsDir, dirname(targetDir), 'plugin directory');
  const safeTargetDir = assertContainedExistingPath(pluginsDir, targetDir, 'plugin tarball root');
  const stagingDir = ensureContainedDir(
    pluginsDir,
    joinPath(parentDir, `.${expectedRepoParts[0]}.extract-${Date.now()}-${randomUUID()}`),
    'plugin tarball staging',
  );

  try {
    while (offset + 512 <= view.length) {
      const header = view.slice(offset, offset + 512);
      if (header.every((byte) => byte === 0)) break;
      const namePart = decodeTarText(header.slice(0, 100));
      const prefix = decodeTarText(header.slice(345, 500));
      const name = prefix ? `${prefix}/${namePart}` : namePart;
      if (!name) break;

      const size = parseTarSize(header.slice(124, 136), name);
      const typeFlag = String.fromCharCode(header[156]);
      if (!['\0', '0', '5'].includes(typeFlag)) {
        throw new StorageError('unsafe_path', `Unsupported plugin tarball entry type: ${name}`);
      }
      const entryParts = normalizePathParts(name.replace(/\/+$/, ''), 'plugin tarball entry');
      const entryRoot = entryParts[0];
      if (typeFlag !== '5' && entryParts.length < 2) {
        throw new StorageError('unsafe_path', `Unsafe plugin tarball entry root: ${name}`);
      }
      if (!extractedRoot) extractedRoot = entryRoot;
      if (extractedRoot !== entryRoot) {
        throw new StorageError('unsafe_path', `Unsafe plugin tarball entry root: ${name}`);
      }
      const relativeParts = entryParts.slice(1);
      if (relativeParts.length > limits.maxPathDepth) {
        throw new Error(`Plugin staging path-depth limit exceeded: ${relativeParts.length}`);
      }
      const canonicalEntry = entryParts.join('/');
      if (seen.has(canonicalEntry)) {
        throw new StorageError('unsafe_path', `Duplicate plugin tarball entry: ${name}`);
      }
      seen.add(canonicalEntry);
      if (typeFlag !== '5') {
        fileCount += 1;
        if (fileCount > limits.maxFileCount) {
          throw new Error(`Plugin staging file-count limit exceeded: ${fileCount}`);
        }
        if (size > limits.maxPerFileBytes) {
          throw new Error(`Plugin staging per-file limit exceeded: ${relativeParts.at(-1) ?? name}`);
        }
        stagingBytes += size;
        if (stagingBytes > limits.maxTotalStagingBytes) {
          throw new Error('Plugin total staging-space limit exceeded');
        }
      }

      offset += 512;
      const paddedSize = Math.ceil(size / 512) * 512;
      if (offset + paddedSize > view.length) {
        throw new StorageError('unsafe_path', `Truncated plugin tarball entry: ${name}`);
      }

      const target = assertContainedPath(stagingDir, joinPath(stagingDir, ...entryParts), 'plugin tarball entry');
      if (name.endsWith('/') || typeFlag === '5') {
        ensureContainedDir(stagingDir, target, 'plugin tarball entry');
      } else {
        ensureContainedDir(stagingDir, dirname(target), 'plugin tarball entry');
        writeFileSync(target, view.slice(offset, offset + size));
      }

      offset += paddedSize;
    }

    if (!extractedRoot) {
      throw new StorageError('unsafe_path', `Unsafe plugin tarball root: ${expectedRepo}`);
    }

    const extractedRootPath = assertContainedPath(
      stagingDir,
      joinPath(stagingDir, extractedRoot),
      'plugin tarball root',
    );
    replaceContainedPath(pluginsDir, extractedRootPath, safeTargetDir, 'plugin tarball root');
    return safeTargetDir;
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

export async function extractTarballToStaging(
  buffer: ArrayBuffer,
  pluginsDir: string,
  stagingDir: string,
  expectedRepo: string,
  limits: SupplyResourceLimits = defaultSupplyResourceLimits,
): Promise<void> {
  const extractedDir = await extractTarball(buffer, pluginsDir, stagingDir, expectedRepo, limits);
  if (extractedDir !== stagingDir) {
    throw new StorageError('unsafe_path', `Unsafe plugin tarball staging: ${expectedRepo}`);
  }
}

async function decompressGzipBounded(buffer: ArrayBuffer, maxBytes: number): Promise<ArrayBuffer> {
  const reader = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('Plugin staging expanded-byte limit exceeded');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output.buffer;
}

function decodeTarText(value: Uint8Array): string {
  const nul = value.indexOf(0);
  return new TextDecoder().decode(nul === -1 ? value : value.slice(0, nul)).trim();
}

function parseTarSize(value: Uint8Array, name: string): number {
  if ((value[0] ?? 0) >= 0x80) {
    throw new StorageError('unsafe_path', `Unsupported plugin tarball size encoding: ${name}`);
  }
  const text = decodeTarText(value);
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new StorageError('unsafe_path', `Invalid plugin tarball entry size: ${name}`);
  const size = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new StorageError('unsafe_path', `Invalid plugin tarball entry size: ${name}`);
  }
  return size;
}
