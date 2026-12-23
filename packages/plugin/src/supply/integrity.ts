import { createHash } from 'crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'fs';
import { join, relative } from 'path';
import { StorageError } from '@nerax-ai/storage';
import { stableSerialize } from '../contract/candidate-fingerprint';
import { manifestFileName } from '../manifest';
import { isOutsideRoot } from '../registry-path';
import { shouldIncludeRuntimeSnapshotPath } from '../runtime/snapshot';

export interface PluginArtifactDigest {
  algorithm: 'sha256';
  integrity: string;
  hex: string;
  files: string[];
}

export type PluginArtifactIntegrity = string | Record<string, unknown>;

export interface ComputePluginArtifactDigestOptions {
  ignorePaths?: string[];
}

export function computePluginArtifactDigest(
  root: string,
  options: ComputePluginArtifactDigestOptions = {},
): PluginArtifactDigest {
  const hash = createHash('sha256');
  const files: string[] = [];
  const realRoot = realpathSync(root);
  const ignored = new Set((options.ignorePaths ?? []).map((entry) => entry.replace(/\\/g, '/')));

  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      const absolute = join(dir, entry.name);
      if (!shouldIncludeArtifactIntegrityPath(root, absolute)) continue;

      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new StorageError('unsafe_path', `Unsafe plugin artifact entry: ${absolute}`);
      if (stat.isDirectory()) {
        const realDir = realpathSync(absolute);
        if (isOutsideRoot(realRoot, realDir)) {
          throw new StorageError('unsafe_path', `Unsafe plugin artifact entry: ${absolute}`);
        }
        visit(absolute);
        continue;
      }
      if (!stat.isFile()) continue;

      const relativePath = relative(root, absolute).replace(/\\/g, '/');
      if (ignored.has(relativePath)) continue;
      const content = runtimeIntegrityContent(relativePath, readFileSync(absolute));
      files.push(relativePath);
      hash.update(relativePath);
      hash.update('\0');
      hash.update(String(content.byteLength));
      hash.update('\0');
      hash.update(content);
      hash.update('\0');
    }
  };

  visit(root);
  const digest = hash.digest();
  return {
    algorithm: 'sha256',
    integrity: `sha256-${digest.toString('base64')}`,
    hex: digest.toString('hex'),
    files,
  };
}

export function assertPluginArtifactIntegrity(
  root: string,
  integrity: PluginArtifactIntegrity | undefined,
  label: string,
): PluginArtifactDigest | undefined {
  if (integrity === undefined) return undefined;
  const candidates = integrityCandidates(integrity);
  if (candidates.length === 0) throw new Error(`Unsupported plugin artifact integrity metadata for ${label}`);
  const digest = computePluginArtifactDigest(root);
  if (!candidates.some((candidate) => matchesDigest(candidate, digest))) {
    throw new Error(
      `Plugin artifact integrity mismatch for ${label}: expected ${candidates.join(' or ')}, got ${digest.integrity}`,
    );
  }
  return digest;
}

function shouldIncludeArtifactIntegrityPath(root: string, source: string): boolean {
  const relativePath = relative(root, source).replace(/\\/g, '/');
  return (
    shouldIncludeRuntimeSnapshotPath(root, source) &&
    relativePath
      .split('/')
      .filter(Boolean)
      .every((part, index, parts) => parts.slice(0, index + 1).join('/') !== 'node_modules' && part !== 'node_modules')
  );
}

function runtimeIntegrityContent(relativePath: string, content: Buffer): Buffer {
  if (relativePath !== manifestFileName) return content;
  try {
    const manifest = JSON.parse(content.toString('utf8'));
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return content;
    const normalized = { ...(manifest as Record<string, unknown>) };
    delete normalized.integrity;
    return Buffer.from(`${stableSerialize(normalized)}\n`, 'utf8');
  } catch (error) {
    void error;
    return content;
  }
}

function integrityCandidates(integrity: PluginArtifactIntegrity): string[] {
  if (typeof integrity === 'string') return splitIntegrityTokens(integrity);
  return ['integrity', 'sha256', 'digest', 'hash']
    .flatMap((key) => {
      const value = integrity[key];
      return typeof value === 'string' ? splitIntegrityTokens(value) : [];
    })
    .filter(Boolean);
}

function splitIntegrityTokens(value: string): string[] {
  return value
    .split(/\s+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function matchesDigest(expected: string, digest: PluginArtifactDigest): boolean {
  if (expected === digest.integrity || expected === digest.hex) return true;
  if (expected.startsWith('sha256-')) return expected === digest.integrity;
  return false;
}
