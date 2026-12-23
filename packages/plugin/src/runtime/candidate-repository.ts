import { noopLogger } from '@nerax-ai/logger';
import { definePlugin, type DeclarativePlugin, type DeclarativePluginContext } from '../contract/plugin';
import type { PluginLogger, PluginSecrets, PluginSettings, PluginStorage } from '../types';
import {
  collectSecretRefs,
  type PluginSecretScope,
  type PluginSecretsBackend,
  type SecretRef,
} from '../contract/secret';
import type { DesiredPluginState } from '../supply/state-store';
import type {
  CandidateLoadContext,
  CandidateLoader,
  CandidateSource,
  ExternalCandidateLoaderWrapper,
  LoadedPluginCandidate,
} from '../manager/candidate';
import type { FiberRuntimeContext } from './fiber';
import { MemoryPluginStorage } from '../registry-storage';

export interface PluginCandidateRepositoryOptions {
  runtimeDomainId: string;
  secretsBackend: PluginSecretsBackend;
  loadExternal?: ExternalPluginLoader;
  wrapExternalCandidateLoader?: ExternalCandidateLoaderWrapper;
  logger?: PluginLogger;
  storageFactory?: (packageName: string) => PluginStorage;
  settingsFactory?: (packageName: string) => PluginSettings;
  cacheFactory?: (packageName: string) => PluginStorage;
}

export type ExternalPluginLoader = (
  desired: DesiredPluginState,
  signal: AbortSignal,
) => DeclarativePlugin | Promise<DeclarativePlugin>;

export interface RegisteredPluginCandidate {
  artifactKey: string;
  plugin: DeclarativePlugin;
}

/** Mutable candidate source shared by an explicitly constructed Registry and Manager. */
export class PluginCandidateRepository implements CandidateSource {
  readonly runtimeDomainId: string;
  readonly #inline = new Map<string, DeclarativePlugin>();
  readonly #options: PluginCandidateRepositoryOptions;
  readonly #loadExternalCandidate?: CandidateLoader;
  readonly #storage = new Map<string, PluginStorage>();
  readonly #settings = new Map<string, PluginSettings>();
  readonly #cache = new Map<string, PluginStorage>();
  #revision = 0;

  constructor(options: PluginCandidateRepositoryOptions) {
    if (!options.runtimeDomainId?.trim()) throw new Error('runtimeDomainId is required');
    if (!options.secretsBackend) throw new Error('A persistent secrets backend is required');
    this.#options = options;
    this.runtimeDomainId = options.runtimeDomainId;
    if (options.loadExternal) {
      const ambient: CandidateLoader = async (desired, signal) =>
        this.#candidate(desired, definePlugin(await options.loadExternal!(desired, signal)));
      this.#loadExternalCandidate = options.wrapExternalCandidateLoader?.(ambient) ?? ambient;
    }
  }

  loadCandidate(
    desired: DesiredPluginState,
    signal: AbortSignal,
    context: CandidateLoadContext,
  ): Promise<LoadedPluginCandidate> {
    return this.load(desired, signal, context);
  }

  register(plugin: DeclarativePlugin): RegisteredPluginCandidate {
    const normalized = definePlugin(plugin);
    const artifactKey = `inline:${this.runtimeDomainId}:${normalized.manifest.id}:${++this.#revision}`;
    this.#inline.set(artifactKey, normalized);
    return { artifactKey, plugin: normalized };
  }

  remove(artifactKey: string): void {
    this.#inline.delete(artifactKey);
  }

  async load(
    desired: DesiredPluginState,
    signal: AbortSignal,
    context: CandidateLoadContext,
  ): Promise<LoadedPluginCandidate> {
    signal.throwIfAborted();
    const inline = desired.artifactKey ? this.#inline.get(desired.artifactKey) : undefined;
    if (inline) return this.#candidate(desired, inline);
    if (!this.#loadExternalCandidate) {
      throw new Error(`No candidate loader is configured for plugin: ${desired.id}`);
    }
    return this.#loadExternalCandidate(desired, signal, context);
  }

  #candidate(desired: DesiredPluginState, plugin: DeclarativePlugin): LoadedPluginCandidate {
    return {
      setup: async (runtime) => {
        const context = this.#context(desired, runtime);
        return plugin.setup(context);
      },
    };
  }

  #context(desired: DesiredPluginState, runtime: FiberRuntimeContext): DeclarativePluginContext {
    const logger = (this.#options.logger ?? noopLogger).scope(desired.id).withContext({
      packageName: desired.packageName,
      pluginId: desired.id,
      generation: runtime.generation,
    });
    return Object.freeze({
      ...runtime,
      packageName: desired.packageName,
      manifest: desired.manifest,
      get configuration() {
        return structuredClone(desired.configuration ?? {});
      },
      logger,
      storage: this.#resource(this.#storage, desired.id, this.#options.storageFactory, () => new MemoryPluginStorage()),
      settings: this.#resource(
        this.#settings,
        desired.id,
        this.#options.settingsFactory,
        () => new MemoryPluginStorage(),
      ),
      secrets: new BackendPluginSecrets(this.#options.secretsBackend, this.runtimeDomainId, desired),
      cache: this.#resource(this.#cache, desired.id, this.#options.cacheFactory, () => new MemoryPluginStorage()),
    });
  }

  #resource<T>(
    resources: Map<string, T>,
    packageName: string,
    factory: ((packageName: string) => T) | undefined,
    fallback: () => T,
  ): T {
    const current = resources.get(packageName);
    if (current) return current;
    const created = factory?.(packageName) ?? fallback();
    resources.set(packageName, created);
    return created;
  }
}

class BackendPluginSecrets implements PluginSecrets {
  readonly #configured: Set<string>;
  readonly #refs: Map<string, SecretRef>;

  constructor(
    private readonly backend: PluginSecretsBackend,
    private readonly runtimeDomainId: string,
    private readonly desired: DesiredPluginState,
  ) {
    this.#configured = new Set(
      (desired.manifest.config?.fields ?? [])
        .filter((field) => field.type === 'string' && field.secret)
        .map((field) => field.name),
    );
    this.#refs = new Map(
      collectSecretRefs(desired.manifest.config, desired.configuration).map(({ field, ref }) => [
        field,
        structuredClone(ref),
      ]),
    );
  }

  get(key: string): Promise<string | undefined> {
    if (this.#configured.has(key)) {
      const ref = this.#refs.get(key);
      return ref ? this.backend.resolve(this.scope(key), ref) : Promise.resolve(undefined);
    }
    return this.backend.current(this.scope(key));
  }

  async set(key: string, value: string): Promise<void> {
    this.#assertOwned(key);
    await this.backend.set(this.scope(key), value);
  }

  async delete(key: string): Promise<void> {
    this.#assertOwned(key);
    const scope = this.scope(key);
    const current = await this.backend.currentRef(scope);
    if (current) await this.backend.delete(scope, current);
  }

  private scope(field: string): PluginSecretScope {
    return { runtimeDomainId: this.runtimeDomainId, pluginId: this.desired.id, field };
  }

  #assertOwned(key: string): void {
    if (this.#configured.has(key)) throw new Error('Use Registry.configure to change configuration secrets');
  }
}
