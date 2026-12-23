import { createHash, randomUUID } from 'crypto';
import { mkdirSync } from 'fs';
import { join, resolve } from 'path';
import type { PluginLogger } from './types';
import type { PluginSecretsBackend } from './contract/secret';
import type { ExternalPluginLoader } from './runtime/candidate-repository';
import { PluginCandidateRepository } from './runtime/candidate-repository';
import type { ExternalCandidateLoaderWrapper } from './manager/candidate';
import type { PluginSourceAdapter } from './registry';
import { MemorySupplyStateStore, type SupplyStateStore } from './supply/state-store';

export type SecretRetentionPolicy = 'retain' | 'delete';

export interface PluginRuntimeDomainPaths {
  runtimeDomainId: string;
  root: string;
  desiredState: string;
  writerLease: string;
  artifacts: string;
  runtimeCache: string;
  pluginStorage: string;
  settings: string;
  secrets: string;
  cache: string;
}

export interface PluginRuntimeDomainOptions {
  runtimeDomainId: string;
  paths: PluginRuntimeDomainPaths;
  store: SupplyStateStore;
  candidates: PluginCandidateRepository;
  secretsBackend: PluginSecretsBackend;
  source?: PluginSourceAdapter;
  secretRetention?: SecretRetentionPolicy;
}

export class PluginRuntimeDomain {
  readonly runtimeDomainId: string;
  readonly paths: PluginRuntimeDomainPaths;
  readonly store: SupplyStateStore;
  readonly candidates: PluginCandidateRepository;
  readonly secretsBackend: PluginSecretsBackend;
  readonly source?: PluginSourceAdapter;
  readonly secretRetention: SecretRetentionPolicy;

  constructor(options: PluginRuntimeDomainOptions) {
    this.runtimeDomainId = assertRuntimeDomainId(options.runtimeDomainId);
    assertDomainMember('paths', options.paths.runtimeDomainId, this.runtimeDomainId);
    assertDomainMember('store', options.store.runtimeDomainId, this.runtimeDomainId);
    assertDomainMember('candidate resources', options.candidates.runtimeDomainId, this.runtimeDomainId);
    if (options.source) assertDomainMember('source', options.source.runtimeDomainId, this.runtimeDomainId);
    this.paths = Object.freeze({ ...options.paths });
    this.store = options.store;
    this.candidates = options.candidates;
    this.secretsBackend = options.secretsBackend;
    this.source = options.source;
    this.secretRetention = options.secretRetention ?? 'retain';
  }
}

export function createMemoryPluginRuntimeDomain(options: {
  runtimeDomainId: string;
  root: string;
  secretsBackend: PluginSecretsBackend;
  store?: SupplyStateStore;
  loadExternal?: ExternalPluginLoader;
  wrapExternalCandidateLoader?: ExternalCandidateLoaderWrapper;
  source?: PluginSourceAdapter;
  logger?: PluginLogger;
  secretRetention?: SecretRetentionPolicy;
}): PluginRuntimeDomain {
  const runtimeDomainId = assertRuntimeDomainId(options.runtimeDomainId);
  const paths = deriveRuntimeDomainPaths(options.root, runtimeDomainId);
  for (const directory of [
    paths.root,
    paths.desiredState,
    paths.writerLease,
    paths.artifacts,
    paths.runtimeCache,
    paths.pluginStorage,
    paths.settings,
    paths.secrets,
    paths.cache,
  ]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  const store = options.store ?? new MemorySupplyStateStore(runtimeDomainId);
  const candidates = new PluginCandidateRepository({
    runtimeDomainId,
    secretsBackend: options.secretsBackend,
    loadExternal: options.loadExternal,
    wrapExternalCandidateLoader: options.wrapExternalCandidateLoader,
    logger: options.logger,
  });
  return new PluginRuntimeDomain({
    runtimeDomainId,
    paths,
    store,
    candidates,
    secretsBackend: options.secretsBackend,
    source: options.source,
    secretRetention: options.secretRetention,
  });
}

export function deriveRuntimeDomainPaths(root: string, runtimeDomainId: string): PluginRuntimeDomainPaths {
  const id = assertRuntimeDomainId(runtimeDomainId);
  const domainRoot = join(resolve(root), createHash('sha256').update(id).digest('hex'));
  return Object.freeze({
    runtimeDomainId: id,
    root: domainRoot,
    desiredState: join(domainRoot, 'desired-state'),
    writerLease: join(domainRoot, 'writer-lease'),
    artifacts: join(domainRoot, 'artifacts'),
    runtimeCache: join(domainRoot, 'runtime-cache'),
    pluginStorage: join(domainRoot, 'plugin-storage'),
    settings: join(domainRoot, 'settings'),
    secrets: join(domainRoot, 'secrets'),
    cache: join(domainRoot, 'cache'),
  });
}

export type RuntimeDomainIdentityMode = 'create' | 'retain' | 'clone' | 'import';

export function resolveRuntimeDomainIdentity(input: {
  mode: RuntimeDomainIdentityMode;
  storedRuntimeDomainId?: string;
  importedRuntimeDomainId?: string;
  claimedRuntimeDomainIds?: readonly string[];
  generate?: () => string;
}): { runtimeDomainId: string } {
  const generate = input.generate ?? randomUUID;
  const claimed = new Set(input.claimedRuntimeDomainIds ?? []);
  let runtimeDomainId: string;
  if (input.mode === 'retain') {
    if (!input.storedRuntimeDomainId) throw new Error('Stored runtimeDomainId is required for retain');
    runtimeDomainId = assertRuntimeDomainId(input.storedRuntimeDomainId);
  } else if (input.mode === 'import') {
    if (!input.importedRuntimeDomainId) throw new Error('Imported runtimeDomainId is required');
    runtimeDomainId = assertRuntimeDomainId(input.importedRuntimeDomainId);
    if (claimed.has(runtimeDomainId)) throw new Error(`runtimeDomainId collision: ${runtimeDomainId}`);
  } else {
    do runtimeDomainId = assertRuntimeDomainId(generate());
    while (claimed.has(runtimeDomainId) || (input.mode === 'clone' && runtimeDomainId === input.storedRuntimeDomainId));
  }
  return { runtimeDomainId };
}

export function resolveRuntimeDomainOrphanCleanup(input: {
  root: string;
  runtimeDomainId: string;
  claimedRuntimeDomainIds: readonly string[];
}): { runtimeDomainId: string; path: string } {
  const runtimeDomainId = assertRuntimeDomainId(input.runtimeDomainId);
  if (input.claimedRuntimeDomainIds.includes(runtimeDomainId)) {
    throw new Error(`runtimeDomainId is still claimed: ${runtimeDomainId}`);
  }
  return { runtimeDomainId, path: deriveRuntimeDomainPaths(input.root, runtimeDomainId).root };
}

function assertRuntimeDomainId(value: string): string {
  if (!value || value !== value.trim() || value.length > 256) throw new Error('runtimeDomainId is required');
  return value;
}

function assertDomainMember(label: string, actual: string, expected: string): void {
  if (actual !== expected) throw new Error(`${label} runtimeDomainId mismatch: expected ${expected}, received ${actual}`);
}
