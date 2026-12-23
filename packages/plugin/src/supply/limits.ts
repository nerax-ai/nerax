import { lstatSync, readdirSync } from 'fs';
import { join, relative } from 'path';

const ignoredSupplyEntries = new Set(['.git', '.hg', '.svn', 'node_modules']);

/** Internal per-instance injection for focused resource-limit tests; never a package export. */
export const supplyResourceLimits = Symbol('supplyResourceLimits');

export interface SupplyResourceLimits {
  maxCompressedBytes: number;
  maxExpandedBytes: number;
  maxFileCount: number;
  maxPathDepth: number;
  maxPerFileBytes: number;
  maxTotalStagingBytes: number;
  maxLockEntries: number;
  maxLockBytes: number;
  maxConcurrentPreparation: number;
}

export const defaultSupplyResourceLimits: SupplyResourceLimits = Object.freeze({
  maxCompressedBytes: 64 * 1024 * 1024,
  maxExpandedBytes: 256 * 1024 * 1024,
  maxFileCount: 20_000,
  maxPathDepth: 32,
  maxPerFileBytes: 64 * 1024 * 1024,
  maxTotalStagingBytes: 512 * 1024 * 1024,
  maxLockEntries: 1_024,
  maxLockBytes: 4 * 1024 * 1024,
  maxConcurrentPreparation: 4,
});

export function normalizeSupplyResourceLimits(input: Partial<SupplyResourceLimits> = {}): SupplyResourceLimits {
  const limits = { ...defaultSupplyResourceLimits, ...input };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a non-zero positive integer`);
  }
  return Object.freeze(limits);
}

export function assertSupplyStagingLimits(root: string, limits: SupplyResourceLimits): void {
  let files = 0;
  let expandedBytes = 0;
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (!shouldIncludeSupplyStagingPath(root, path)) continue;
      const depth = relative(root, path).split(/[\\/]/).filter(Boolean).length;
      if (depth > limits.maxPathDepth) throw new Error(`Plugin staging path-depth limit exceeded: ${depth}`);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error(`Plugin staging contains a symbolic link: ${entry.name}`);
      if (stat.isDirectory()) {
        visit(path);
        continue;
      }
      if (!stat.isFile()) throw new Error(`Plugin staging contains an unsupported entry: ${entry.name}`);
      files += 1;
      if (files > limits.maxFileCount) throw new Error(`Plugin staging file-count limit exceeded: ${files}`);
      if (stat.size > limits.maxPerFileBytes) {
        throw new Error(`Plugin staging per-file limit exceeded: ${entry.name}`);
      }
      expandedBytes += stat.size;
      if (expandedBytes > limits.maxExpandedBytes) throw new Error('Plugin staging expanded-byte limit exceeded');
      if (expandedBytes > limits.maxTotalStagingBytes) throw new Error('Plugin total staging-space limit exceeded');
    }
  };
  visit(root);
}

/** Exclude package-manager and VCS state from immutable local plugin artifacts. */
export function shouldIncludeSupplyStagingPath(root: string, source: string): boolean {
  const pathFromRoot = relative(root, source).replace(/\\/g, '/');
  return pathFromRoot
    .split('/')
    .filter(Boolean)
    .every((part) => !ignoredSupplyEntries.has(part));
}

export class PreparationLimiter {
  readonly #waiters: Array<() => void> = [];
  #active = 0;

  constructor(private readonly capacity: number) {}

  async run<T>(task: () => T | Promise<T>): Promise<T> {
    await this.#acquire();
    try {
      return await task();
    } finally {
      this.#active -= 1;
      this.#waiters.shift()?.();
    }
  }

  async #acquire(): Promise<void> {
    if (this.#active < this.capacity) {
      this.#active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.#waiters.push(resolve));
    this.#active += 1;
  }
}
