import type { JsonObject } from './contract/schema';
import type { DeclarativePlugin } from './contract/plugin';
import { collectSecretRefs, preparePluginConfiguration } from './contract/secret';
import type { PluginSecretsBackend } from './contract/secret';
import type { ContributionLease as ResolvedContributionLease } from './contract/contribution';
import { PluginManager } from './manager/reconciler';
import type { EventSubscription } from './manager/events';
import type { ManagerOperationResult } from './manager/operation';
import {
  type ManagerEvent,
  type ManagerMutationResult,
  type PluginManagerOptions,
} from './manager/types';
import type { ManagerSnapshot } from './manager/snapshot';
import type { PluginRuntimeDomain } from './runtime-domain';
import {
  authorizeSensitivePluginConfiguration,
  prepareAuthorizedPluginConfiguration,
  reclaimPreparedPluginSecrets,
  type SensitiveConfigurationAuthorizationPolicy,
} from './registry-configuration';
export type {
  SensitiveConfigurationAuthorizationPolicy,
  SensitiveConfigurationAuthorizationRequest,
} from './registry-configuration';
import { SupplyCatalog } from './supply/catalog';
import {
  applyPluginLock,
  createPluginLock,
  lockFromSupplyState,
  type PluginLockApplyResult,
  type PluginLockEntry,
  type PluginLockSnapshot,
} from './supply/lock';
import {
  createDesiredPluginState,
  type DesiredPluginState,
  type DesiredStateCommitResult,
  type SupplyStateStore,
} from './supply/state-store';

export interface PreparedPluginInstall {
  desired: DesiredPluginState;
  reclaim?(): void | Promise<void>;
}

export interface PluginSourceAdapter {
  readonly runtimeDomainId: string;
  prepareInstall(
    source: string,
    options: { enabled: boolean; configuration?: JsonObject; previous?: DesiredPluginState; signal?: AbortSignal },
  ): PreparedPluginInstall | Promise<PreparedPluginInstall>;
  prepareRefresh?(
    desired: DesiredPluginState,
    options: { signal?: AbortSignal },
  ): PreparedPluginInstall | Promise<PreparedPluginInstall>;
  prepareLockEntry?(
    entry: PluginLockEntry,
    options: { signal: AbortSignal },
  ): PreparedPluginInstall | Promise<PreparedPluginInstall>;
  validateExistingArtifact?(desired: DesiredPluginState, entry: PluginLockEntry): boolean | Promise<boolean>;
  inspect?(source: string): unknown | Promise<unknown>;
  checkVersion?(source: string): string | undefined | Promise<string | undefined>;
}

type OwnedManagerOptions = Omit<
  PluginManagerOptions,
  'runtimeDomainId' | 'store' | 'leaseRoot' | 'candidateSource'
>;

export interface PluginRegistryConfig {
  domain: PluginRuntimeDomain;
  managerOptions?: OwnedManagerOptions;
  authorizeConfiguration?: SensitiveConfigurationAuthorizationPolicy;
}

export interface RegistryMutationOptions {
  expectedRevision?: number;
  context?: unknown;
}

export interface RegistryInstallOptions extends RegistryMutationOptions {
  enabled?: boolean;
  configuration?: JsonObject;
  signal?: AbortSignal;
}

export type RegistryLockApplyResult = PluginLockApplyResult & { operationId?: string };

/** Host-owned facade over exactly one complete runtime domain and one Manager. */
export class PluginRegistry {
  readonly #manager: PluginManager;
  readonly #domain: PluginRuntimeDomain;
  readonly #store: SupplyStateStore;
  readonly #catalog: SupplyCatalog;
  readonly #source?: PluginSourceAdapter;
  readonly #secrets: PluginSecretsBackend;
  readonly #authorizeConfiguration?: SensitiveConfigurationAuthorizationPolicy;

  constructor(config: PluginRegistryConfig) {
    assertNoRuntimeDomainManagerOverrides(config.managerOptions);
    this.#domain = config.domain;
    this.#store = config.domain.store;
    this.#source = config.domain.source;
    this.#secrets = config.domain.secretsBackend;
    this.#authorizeConfiguration = config.authorizeConfiguration;
    this.#catalog = new SupplyCatalog(config.domain.store);
    this.#manager = new PluginManager({
      ...config.managerOptions,
      runtimeDomainId: config.domain.runtimeDomainId,
      store: config.domain.store,
      leaseRoot: config.domain.paths.writerLease,
      candidateSource: config.domain.candidates,
    });
  }

  get runtimeDomainId(): string {
    return this.#domain.runtimeDomainId;
  }

  #startup?: Promise<void>;

  start(): Promise<void> {
    return this.#startup ??= this.#start().catch((error) => {
      this.#startup = undefined;
      throw error;
    });
  }

  async #start(): Promise<void> {
    await this.#manager.start();
    // A restored domain may never receive a mutation. Hosts resolve contributions
    // immediately after start, even with periodic reconciliation disabled.
    if (this.#manager.isReconciling) await this.#manager.reconcileOnce();
  }

  close(): Promise<void> {
    return this.#manager.close();
  }

  snapshot(context?: unknown): Promise<ManagerSnapshot> {
    return this.#manager.snapshot(context);
  }

  subscribe(options?: Parameters<PluginManager['subscribe']>[0]): Promise<EventSubscription<ManagerEvent>> {
    return this.#manager.subscribe(options);
  }

  resolveContribution(
    pluginId: string,
    type: string,
    contributionId: string,
    context?: unknown,
  ): Promise<ResolvedContributionLease> {
    return this.#manager.resolveContribution(pluginId, type, contributionId, context);
  }

  queryOperation(id: string, context?: unknown): Promise<ManagerOperationResult> {
    return this.#manager.queryOperation(id, context);
  }

  waitOperation(id: string, context?: unknown): Promise<ManagerOperationResult> {
    return this.#manager.waitOperation(id, context);
  }

  cancelOperation(id: string, context?: unknown): Promise<boolean> {
    return this.#manager.cancelOperation(id, context);
  }

  async register(plugin: DeclarativePlugin, options: RegistryInstallOptions = {}): Promise<ManagerMutationResult> {
    await this.#manager.authorizeMutationIntent(options.context);
    const current = await this.#store.read();
    const previous = current.plugins[plugin.manifest.id];
    const configuration = await this.#prepareConfiguration(
      plugin.manifest.id,
      plugin.manifest.config,
      options.configuration,
      previous?.configuration,
      options.context,
    );
    let registered: ReturnType<PluginRuntimeDomain['candidates']['register']> | undefined;
    try {
      registered = this.#domain.candidates.register(plugin);
      const desired = createDesiredPluginState({
        packageName: registered.plugin.manifest.id,
        manifest: registered.plugin.manifest,
        artifactKey: registered.artifactKey,
        artifactIdentity: registered.artifactKey,
        enabled: options.enabled ?? true,
        configuration: configuration.configuration,
        previous,
      });
      const result = await this.#manager.mutate(
        { expectedRevision: options.expectedRevision ?? current.revision, upsert: [desired] },
        options.context,
      );
      if (!result.accepted) {
        this.#domain.candidates.remove(registered.artifactKey);
        await this.#reclaimPreparedSecrets(configuration.preparedRefs);
      } else if (previous?.artifactKey?.startsWith('inline:')) {
        this.#domain.candidates.remove(previous.artifactKey);
      }
      return result;
    } catch (error) {
      if (registered) this.#domain.candidates.remove(registered.artifactKey);
      await this.#reclaimPreparedSecrets(configuration.preparedRefs);
      throw error;
    }
  }

  async install(source: string, options: RegistryInstallOptions = {}): Promise<ManagerMutationResult> {
    if (!this.#source) throw new Error('No plugin source adapter is configured');
    await this.#manager.authorizeMutationIntent(options.context);
    const current = await this.#store.read();
    const prepared = await this.#source.prepareInstall(source, {
      enabled: options.enabled ?? false,
      signal: options.signal,
    });
    const previous = current.plugins[prepared.desired.id];
    let configuration: Awaited<ReturnType<typeof preparePluginConfiguration>>;
    try {
      configuration = await this.#prepareConfiguration(
        prepared.desired.id,
        prepared.desired.manifest.config,
        options.configuration,
        previous?.configuration,
        options.context,
      );
    } catch (error) {
      await Promise.allSettled([prepared.reclaim?.()]);
      throw error;
    }
    try {
      const desired = createDesiredPluginState({
        ...prepared.desired,
        configuration: configuration.configuration,
        previous,
      });
      const result = await this.#manager.mutate(
        { expectedRevision: options.expectedRevision ?? current.revision, upsert: [desired] },
        options.context,
      );
      if (!result.accepted) {
        await Promise.allSettled([prepared.reclaim?.(), this.#reclaimPreparedSecrets(configuration.preparedRefs)]);
      }
      return result;
    } catch (error) {
      await Promise.allSettled([prepared.reclaim?.(), this.#reclaimPreparedSecrets(configuration.preparedRefs)]);
      throw error;
    }
  }

  enable(pluginId: string, options: RegistryMutationOptions = {}): Promise<ManagerMutationResult> {
    return this.#update(pluginId, (current) => createDesiredPluginState({ ...current, enabled: true, previous: current }), options);
  }

  disable(pluginId: string, options: RegistryMutationOptions = {}): Promise<ManagerMutationResult> {
    return this.#update(pluginId, (current) => createDesiredPluginState({ ...current, enabled: false, previous: current }), options);
  }

  async configure(
    pluginId: string,
    configuration: JsonObject,
    options: RegistryMutationOptions = {},
  ): Promise<ManagerMutationResult> {
    await this.#manager.authorizeMutationIntent(options.context);
    const snapshot = await this.#store.read();
    const current = requireDesired(snapshot.plugins[pluginId], pluginId);
    const prepared = await this.#prepareConfiguration(
      pluginId,
      current.manifest.config,
      configuration,
      current.configuration,
      options.context,
    );
    try {
      const result = await this.#manager.mutate(
        {
          expectedRevision: options.expectedRevision ?? snapshot.revision,
          upsert: [createDesiredPluginState({ ...current, configuration: prepared.configuration, previous: current })],
        },
        options.context,
      );
      if (!result.accepted) await this.#reclaimPreparedSecrets(prepared.preparedRefs);
      return result;
    } catch (error) {
      await this.#reclaimPreparedSecrets(prepared.preparedRefs);
      throw error;
    }
  }

  async refresh(pluginId: string, options: RegistryMutationOptions & { signal?: AbortSignal } = {}) {
    if (!this.#source?.prepareRefresh) return this.retry(pluginId, options);
    await this.#manager.authorizeMutationIntent(options.context);
    const current = await this.#store.read();
    const desired = requireDesired(current.plugins[pluginId], pluginId);
    const prepared = await this.#source.prepareRefresh(desired, { signal: options.signal });
    try {
      const result = await this.#manager.mutate(
        {
          expectedRevision: options.expectedRevision ?? current.revision,
          upsert: [createDesiredPluginState({ ...prepared.desired, previous: desired })],
        },
        options.context,
      );
      if (!result.accepted) await Promise.allSettled([prepared.reclaim?.()]);
      return result;
    } catch (error) {
      await Promise.allSettled([prepared.reclaim?.()]);
      throw error;
    }
  }

  retry(pluginId: string, options: RegistryMutationOptions = {}): Promise<ManagerMutationResult> {
    return this.#update(
      pluginId,
      (current) => createDesiredPluginState({ ...current, retryNonce: current.retryNonce + 1, previous: current }),
      options,
    );
  }

  async uninstall(pluginId: string, options: RegistryMutationOptions = {}): Promise<ManagerMutationResult> {
    await this.#manager.authorizeMutationIntent(options.context);
    const current = await this.#store.read();
    const desired = current.plugins[pluginId];
    const result = await this.#manager.mutate(
      { expectedRevision: options.expectedRevision ?? current.revision, remove: [pluginId] },
      options.context,
    );
    if (result.accepted) {
      if (desired?.artifactKey?.startsWith('inline:')) this.#domain.candidates.remove(desired.artifactKey);
      if (desired && this.#domain.secretRetention === 'delete') {
        await Promise.allSettled(
          collectSecretRefs(desired.manifest.config, desired.configuration).map(({ field }) =>
            this.#secrets.deleteAll({ runtimeDomainId: this.#domain.runtimeDomainId, pluginId, field }),
          ),
        );
      }
    }
    return result;
  }

  async exportLock(context?: unknown): Promise<PluginLockSnapshot> {
    const lock = await this.#manager.authorizedRead(
      { action: 'lock', context },
      async () => lockFromSupplyState(await this.#store.read()),
    );
    return createPluginLock(lock);
  }

  async applyLock(
    lock: PluginLockSnapshot,
    options: RegistryMutationOptions & { signal?: AbortSignal } = {},
  ): Promise<RegistryLockApplyResult> {
    if (!this.#source?.prepareLockEntry) throw new Error('Configured source cannot restore portable locks');
    await this.#manager.authorizeMutationIntent(options.context);
    for (const entry of lock.plugins) {
      await authorizeSensitivePluginConfiguration(
        this.#domain.runtimeDomainId,
        entry.id,
        entry.manifest.config,
        entry.configuration,
        this.#authorizeConfiguration,
        options.context,
      );
    }
    let mutation: ManagerMutationResult | undefined;
    const store = this.#managerBackedStore((result) => {
      mutation = result;
    }, options.context);
    const result = await applyPluginLock(store, lock, {
      expectedRevision: options.expectedRevision,
      signal: options.signal,
      validateExisting: (desired, entry) => this.#source!.validateExistingArtifact?.(desired, entry) ?? false,
      prepare: (entry, signal) => this.#source!.prepareLockEntry!(entry, { signal }),
    });
    return { ...result, ...(mutation?.accepted ? { operationId: mutation.operation.id } : {}) };
  }

  listCatalog(context?: unknown) {
    return this.#manager.authorizedRead({ action: 'catalog', context }, async (projection) => {
      const entries = await this.#catalog.list();
      return projection.pluginIds ? entries.filter((entry) => projection.pluginIds!.includes(entry.id)) : entries;
    });
  }

  getCatalogEntry(pluginId: string, context?: unknown) {
    return this.#manager.authorizedRead({ action: 'catalog', context, pluginId }, async (projection) => {
      if (projection.pluginIds && !projection.pluginIds.includes(pluginId)) return undefined;
      return this.#catalog.get(pluginId);
    });
  }

  inspectSource(source: string, context?: unknown) {
    if (!this.#source?.inspect) throw new Error('Configured plugin source adapter does not support inspection');
    return this.#manager.authorizedRead({ action: 'inspect', context }, () => this.#source!.inspect!(source));
  }

  checkVersion(source: string, context?: unknown) {
    if (!this.#source?.checkVersion) throw new Error('Configured plugin source adapter does not support version checks');
    return this.#manager.authorizedRead({ action: 'version', context }, () => this.#source!.checkVersion!(source));
  }

  async #update(
    pluginId: string,
    update: (current: DesiredPluginState) => DesiredPluginState,
    options: RegistryMutationOptions,
  ): Promise<ManagerMutationResult> {
    await this.#manager.authorizeMutationIntent(options.context);
    const snapshot = await this.#store.read();
    const current = requireDesired(snapshot.plugins[pluginId], pluginId);
    return this.#manager.mutate(
      { expectedRevision: options.expectedRevision ?? snapshot.revision, upsert: [update(current)] },
      options.context,
    );
  }

  #managerBackedStore(observe: (result: ManagerMutationResult) => void, context: unknown): SupplyStateStore {
    return {
      runtimeDomainId: this.#store.runtimeDomainId,
      read: () => this.#store.read(),
      updateTerminalSummary: (update) => this.#store.updateTerminalSummary(update),
      commit: async (change): Promise<DesiredStateCommitResult> => {
        const result = await this.#manager.mutate(change, context);
        observe(result);
        if (!result.accepted) {
          return {
            accepted: false,
            reason: result.reason,
            expectedRevision: change.expectedRevision ?? result.currentRevision,
            currentRevision: result.currentRevision,
            snapshot: await this.#store.read(),
          };
        }
        return {
          accepted: true,
          previousRevision: result.desiredRevision - 1,
          revision: result.desiredRevision,
          snapshot: await this.#store.read(),
        };
      },
    };
  }

  #prepareConfiguration(
    pluginId: string,
    schema: Parameters<typeof preparePluginConfiguration>[0]['schema'],
    configuration: JsonObject | undefined,
    previous: JsonObject | undefined,
    context: unknown,
  ) {
    return prepareAuthorizedPluginConfiguration(
      {
        runtimeDomainId: this.#domain.runtimeDomainId,
        pluginId,
        schema,
        configuration,
        previous,
        backend: this.#secrets,
      },
      this.#authorizeConfiguration,
      context,
    );
  }

  async #reclaimPreparedSecrets(
    prepared: Awaited<ReturnType<typeof preparePluginConfiguration>>['preparedRefs'],
  ): Promise<void> {
    await reclaimPreparedPluginSecrets(this.#secrets, prepared);
  }
}

function requireDesired(desired: DesiredPluginState | undefined, pluginId: string): DesiredPluginState {
  if (!desired) throw new Error(`Plugin is not installed: ${pluginId}`);
  return desired;
}

function assertNoRuntimeDomainManagerOverrides(options: OwnedManagerOptions | undefined): void {
  if (!options) return;
  for (const key of ['runtimeDomainId', 'store', 'leaseRoot', 'candidateSource'] as const) {
    if (Object.hasOwn(options, key)) {
      throw new Error(`managerOptions cannot override runtime domain composition: ${key}`);
    }
  }
}
