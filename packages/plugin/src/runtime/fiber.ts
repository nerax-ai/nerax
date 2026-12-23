import {
  validateContributionBindings,
  type AnyContributionBinding,
  type ContributionDescriptor,
} from '../contract/contribution';
import { assertValidPluginId } from '../contract/manifest';
import type { ServiceDeclarations, ServiceToken } from '../contract/service-token';
import { EffectScope, EffectScopeCleanupError, type EffectCleanupFailure, type EffectDisposer } from './effect-scope';
import { startRuntimeOperation, type RuntimeOperationAbortKind } from './operation';
import { createFiberContext } from './fiber-context';
import { EventComposer } from './event-composer';
import type { EventHandler, EventListenerOptions, EventToken } from '../contract/event';
import {
  ServiceGraph,
  type RuntimeOwner,
  type ServiceBinding,
  type ServiceDependencyObservation,
  type ServiceGateDenial,
  type ServiceScopeContext,
  type StagedService,
} from './service-graph';

export type FiberState = 'pending' | 'activating' | 'active' | 'stopping' | 'failed' | 'stuck' | 'stopped';

export type FiberDiagnosticKind =
  | 'dependency-denied'
  | 'setup-failed'
  | 'setup-cancelled'
  | 'operation-stuck'
  | 'cleanup-failed'
  | 'provider-loss';

export interface FiberErrorSummary {
  name: string;
  message: string;
}

export interface FiberTerminalDiagnostic {
  kind: FiberDiagnosticKind;
  message: string;
  cause?: FiberErrorSummary;
  cleanupFailures?: EffectCleanupFailure[];
  denied?: ServiceGateDenial[];
  timedOut?: boolean;
}

export interface FiberOptions {
  pluginId: string;
  desiredRevision: number;
  generation: number;
  graph: ServiceGraph;
  events?: EventComposer;
  isCurrent?: (owner: RuntimeOwner) => boolean;
  parentScope?: ServiceScopeContext;
  publishScope?: ServiceScopeContext;
  services?: ServiceDeclarations;
  contributionDescriptors?: readonly ContributionDescriptor[];
  operationTimeoutMs?: number;
  cleanupGraceMs?: number;
}

export interface FiberRuntimeContext {
  readonly signal: AbortSignal;
  readonly pluginId: string;
  readonly generation: number;
  effect: EffectScope['effect'];
  on<I, O>(token: EventToken<I, O>, handler: EventHandler<I, O>, options: EventListenerOptions): () => void;
  dispatch<I, O>(token: EventToken<I, O>, value: I): Promise<O>;
  defer(disposer: EffectDisposer, label?: string): void;
  acquire<T>(
    acquire: (signal: AbortSignal) => T | Promise<T>,
    dispose: (resource: T) => void | Promise<void>,
    label?: string,
  ): Promise<T>;
  createChildScope(name: string, kind?: string): FiberChildScope;
  resolve<T>(token: ServiceToken<T>): T;
  optional<T>(token: ServiceToken<T>): T | undefined;
  provide<T>(token: ServiceToken<T>, value: T): void;
  bind(binding: AnyContributionBinding): void;
}

export interface FiberChildScope {
  readonly effects: EffectScope;
  readonly services: ServiceScopeContext;
  close(reason?: unknown): Promise<void>;
}

export type FiberSetup = (context: FiberRuntimeContext) => void | EffectDisposer | Promise<void | EffectDisposer>;

export type FiberStartResult =
  | { status: 'pending'; missingRequired: string[]; denied: ServiceGateDenial[] }
  | { status: 'ready' }
  | { status: 'failed'; diagnostic: FiberTerminalDiagnostic }
  | { status: 'cancelled'; diagnostic: FiberTerminalDiagnostic }
  | { status: 'stuck'; diagnostic: FiberTerminalDiagnostic };

export class RuntimeContextRevokedError extends Error {
  constructor(
    readonly pluginId: string,
    readonly generation: number,
  ) {
    super(`Runtime context generation is revoked: ${pluginId}@${generation}`);
    this.name = 'RuntimeContextRevokedError';
  }
}

/** Owns one plugin runtime generation and its publication rights. */
export class Fiber {
  readonly pluginId: string;
  readonly desiredRevision: number;
  readonly generation: number;
  readonly owner: RuntimeOwner;
  readonly effects: EffectScope;
  readonly serviceScope: ServiceScopeContext;

  readonly #graph: ServiceGraph;
  readonly #events: EventComposer;
  readonly #isCurrent: (owner: RuntimeOwner) => boolean;
  readonly #publishScope: ServiceScopeContext;
  readonly #services: ServiceDeclarations;
  readonly #descriptors: readonly ContributionDescriptor[];
  readonly #controller = new AbortController();
  readonly #operationTimeoutMs: number;
  readonly #cleanupGraceMs: number;
  readonly #stagedServices: StagedService[] = [];
  readonly #stagedBindings: AnyContributionBinding[] = [];
  #publishedServices: ServiceBinding[] = [];
  #publishedBindings: AnyContributionBinding[] = [];
  #state: FiberState = 'pending';
  #contextMutable = true;
  #started = false;
  #ready = false;
  #uncooperative = false;
  #cleanupPromise?: Promise<void>;
  #dependencyObservation?: ServiceDependencyObservation;
  #terminalDiagnostic?: FiberTerminalDiagnostic;

  constructor(options: FiberOptions) {
    this.pluginId = assertValidPluginId(options.pluginId);
    this.desiredRevision = options.desiredRevision;
    this.generation = options.generation;
    this.owner = Object.freeze({ pluginId: this.pluginId, generation: this.generation });
    this.#graph = options.graph;
    this.#events = options.events ?? new EventComposer();
    this.#isCurrent = options.isCurrent ?? (() => true);
    this.#services = copyDeclarations(options.services);
    this.#descriptors = options.contributionDescriptors ?? [];
    this.#operationTimeoutMs = options.operationTimeoutMs ?? 30_000;
    this.#cleanupGraceMs = options.cleanupGraceMs ?? 5_000;
    this.effects = new EffectScope({
      name: `${this.pluginId}@${this.generation}`,
      controller: this.#controller,
    });
    this.serviceScope = this.#graph.createScope({
      id: `${this.pluginId}@${this.generation}`,
      kind: 'plugin',
      owner: this.owner,
      ...(options.parentScope === undefined ? {} : { parent: options.parentScope }),
      signal: this.#controller.signal,
    });
    this.#publishScope = options.publishScope ?? this.serviceScope;
  }

  get state(): FiberState {
    return this.#state;
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get stagedBindings(): readonly AnyContributionBinding[] {
    return [...this.#stagedBindings];
  }

  get publishedBindings(): readonly AnyContributionBinding[] {
    return [...this.#publishedBindings];
  }

  get publishedServices(): readonly ServiceBinding[] {
    return [...this.#publishedServices];
  }

  /** Adds manager-cutover bindings that carry this Fiber's owner into a public scope. */
  adoptPublishedServices(bindings: readonly ServiceBinding[]): void {
    if (this.#state !== 'active') {
      throw new Error(`Fiber is not active for service adoption: ${this.pluginId}@${this.generation}`);
    }
    for (const binding of bindings) {
      if (binding.owner.pluginId !== this.owner.pluginId || binding.owner.generation !== this.owner.generation) {
        throw new Error(`Cannot adopt a service owned by another Fiber: ${binding.tokenId}`);
      }
      if (!this.#publishedServices.includes(binding)) this.#publishedServices.push(binding);
    }
  }

  get terminalDiagnostic(): FiberTerminalDiagnostic | undefined {
    return this.#terminalDiagnostic;
  }

  async start(setup: FiberSetup): Promise<FiberStartResult> {
    if (this.#started) throw new Error(`Fiber setup already started: ${this.pluginId}@${this.generation}`);
    this.#dependencyObservation = this.#graph.observeRequired(
      this.serviceScope,
      this.owner,
      this.#services,
      async (event) => {
        this.#terminalDiagnostic = {
          kind: 'provider-loss',
          message: `Required service was revoked: ${event.tokenId} (${event.reason})`,
        };
        await this.stop('provider-loss');
      },
    );
    const gate = this.#dependencyObservation.gate;
    if (!gate.ready) {
      this.#state = 'pending';
      if (gate.denied.some((entry) => entry.required)) {
        this.#terminalDiagnostic = {
          kind: 'dependency-denied',
          message: 'One or more required services were denied',
          denied: gate.denied.filter((entry) => entry.required),
        };
      }
      return {
        status: 'pending',
        missingRequired: gate.missingRequired,
        denied: gate.denied,
      };
    }

    this.#started = true;
    this.effects.defer(() => this.#dependencyObservation?.dispose(), 'required-service-observation');
    this.#state = 'activating';
    const context = this.#createContext();
    const operation = startRuntimeOperation({
      label: `Plugin setup for ${this.pluginId}@${this.generation}`,
      timeoutMs: this.#operationTimeoutMs,
      cleanupGraceMs: this.#cleanupGraceMs,
      controller: this.#controller,
      execute: async () => {
        await this.effects.effect(() => setup(context), 'plugin-setup');
        this.#validateBindings();
      },
      cleanup: (reason) => this.#cleanup(reason, 'generation-revoked'),
    });
    const result = await operation.result;
    if (result.status === 'succeeded') {
      this.#ready = true;
      return { status: 'ready' };
    }

    const cleanupFailures = [
      ...collectCleanupFailures(result.cleanupFailure),
      ...(result.cause instanceof EffectScopeCleanupError ? result.cause.failures : []),
    ];
    if (result.status === 'stuck') {
      this.#uncooperative = true;
      void operation.lateSettlement.then(({ execution, cleanup }) => {
        this.#uncooperative = false;
        const failures = [
          ...collectCleanupFailures(cleanup?.error),
          ...(execution.error instanceof EffectScopeCleanupError ? execution.error.failures : []),
        ];
        if (failures.length > 0) {
          this.#state = 'failed';
          this.#terminalDiagnostic = {
            kind: 'cleanup-failed',
            message: `Fiber late cleanup failed: ${this.pluginId}@${this.generation}`,
            cleanupFailures: failures,
          };
        }
      });
      this.#state = 'stuck';
      this.#terminalDiagnostic = {
        kind: 'operation-stuck',
        message: `${result.label} did not settle within cleanup grace`,
        timedOut: result.timedOut,
        ...(cleanupFailures.length === 0 ? {} : { cleanupFailures }),
      };
      return { status: 'stuck', diagnostic: this.#terminalDiagnostic };
    }
    if (result.status === 'cancelled') {
      this.#state = 'stopped';
      this.#terminalDiagnostic = {
        kind: 'setup-cancelled',
        message: `${result.label} was cancelled`,
        timedOut: result.timedOut,
        ...(cleanupFailures.length === 0 ? {} : { cleanupFailures }),
      };
      return { status: 'cancelled', diagnostic: this.#terminalDiagnostic };
    }
    this.#state = 'failed';
    this.#terminalDiagnostic = {
      kind: 'setup-failed',
      message: `${result.label} failed`,
      ...(result.cause === undefined ? {} : { cause: summarizeError(result.cause) }),
      ...(cleanupFailures.length === 0 ? {} : { cleanupFailures }),
    };
    return { status: 'failed', diagnostic: this.#terminalDiagnostic };
  }

  async publish(): Promise<void> {
    this.#assertMutable();
    if (!this.#ready || this.#state !== 'activating') {
      throw new Error(`Fiber is not ready for publication: ${this.pluginId}@${this.generation}`);
    }
    try {
      const publishedServices = this.#graph.provideMany(this.#publishScope, this.#stagedServices, this.owner);
      this.#assertMutable();
      this.#publishedServices = publishedServices;
      this.#publishedBindings = [...this.#stagedBindings];
      this.#state = 'active';
    } catch (error) {
      this.#terminalDiagnostic = {
        kind: 'setup-failed',
        message: `Fiber publication failed: ${this.pluginId}@${this.generation}`,
        cause: summarizeError(error),
      };
      this.#state = 'failed';
      await this.#cleanup(error, 'generation-revoked').catch((cleanupError) => {
        this.#terminalDiagnostic!.cleanupFailures = collectCleanupFailures(cleanupError);
      });
      throw error;
    }
  }

  async stop(reason: unknown = 'stopped'): Promise<void> {
    if (this.#state === 'stopped' || this.#state === 'failed') return;
    if (this.#state !== 'stuck') this.#state = 'stopping';
    const cleanup = this.#cleanup(reason, reason === 'provider-loss' ? 'provider-terminated' : 'generation-revoked');
    const settled = await withinGrace(cleanup, this.#cleanupGraceMs);
    if (!settled) {
      this.#state = 'stuck';
      this.#terminalDiagnostic = {
        kind: 'operation-stuck',
        message: `Fiber cleanup did not settle within cleanup grace: ${this.pluginId}@${this.generation}`,
      };
      return;
    }
    if (this.#uncooperative) {
      this.#state = 'stuck';
      return;
    }
    try {
      await cleanup;
      this.#state = 'stopped';
    } catch (error) {
      this.#state = 'failed';
      this.#terminalDiagnostic = {
        kind: 'cleanup-failed',
        message: `Fiber cleanup failed: ${this.pluginId}@${this.generation}`,
        cleanupFailures: collectCleanupFailures(error),
      };
    }
  }

  abort(kind: RuntimeOperationAbortKind = 'cancelled', message?: string): Promise<void> {
    const reason = new Error(message ?? `${this.pluginId}@${this.generation} aborted: ${kind}`);
    return this.stop(reason);
  }

  #createContext(): FiberRuntimeContext {
    return Object.freeze(
      createFiberContext({
        owner: this.owner,
        effects: this.effects,
        graph: this.#graph,
        events: this.#events,
        isActive: () => this.#state === 'active' && this.#isCurrent(this.owner),
        scope: this.serviceScope,
        publishScope: this.#publishScope,
        declarations: this.#services,
        stagedServices: this.#stagedServices,
        stagedBindings: this.#stagedBindings,
        assertMutable: () => this.#assertMutable(),
        createChildScope: (name, kind = 'custom') => this.#createChildScope(name, kind),
      }),
    );
  }

  #createChildScope(name: string, kind: string): FiberChildScope {
    this.#assertMutable();
    const effects = this.effects.createChild(name);
    const services = this.#graph.createScope({
      id: `${this.serviceScope.id}/${name}`,
      kind,
      owner: this.owner,
      parent: this.serviceScope,
      signal: effects.signal,
    });
    return Object.freeze({
      effects,
      services,
      close: async (reason?: unknown) => {
        const results = await Promise.allSettled([
          this.#graph.closeScope(services, 'scope-closed'),
          effects.close(reason),
        ]);
        const failures = results
          .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
          .map((result) => result.reason);
        if (failures.length > 0) throw new AggregateError(failures, `Child scope cleanup failed: ${services.id}`);
      },
    });
  }

  #validateBindings(): void {
    const validation = validateContributionBindings(this.#descriptors, this.#stagedBindings);
    if (!validation.ok || !validation.bindings) {
      throw new AggregateError(validation.issues, 'Runtime contribution bindings are invalid');
    }
    this.#stagedBindings.splice(0, this.#stagedBindings.length, ...validation.bindings);
  }

  #cleanup(reason: unknown, graphReason: 'provider-terminated' | 'generation-revoked'): Promise<void> {
    if (this.#cleanupPromise) return this.#cleanupPromise;
    this.#contextMutable = false;
    this.#cleanupPromise = Promise.resolve().then(async () => {
      const failures: unknown[] = [];
      try {
        await this.#graph.withdrawOwner(this.owner, graphReason);
      } catch (error) {
        failures.push(error);
      }
      try {
        await this.#graph.closeScope(this.serviceScope, graphReason);
      } catch (error) {
        failures.push(error);
      }
      try {
        await this.effects.close(reason);
      } catch (error) {
        failures.push(error);
      }
      this.#publishedServices = [];
      this.#publishedBindings = [];
      if (failures.length > 0)
        throw new AggregateError(failures, `Fiber cleanup failed: ${this.pluginId}@${this.generation}`);
    });
    this.#controller.abort(reason);
    return this.#cleanupPromise;
  }

  #assertMutable(): void {
    if (!this.#contextMutable || this.signal.aborted) {
      throw new RuntimeContextRevokedError(this.pluginId, this.generation);
    }
  }
}

function copyDeclarations(services: ServiceDeclarations | undefined): ServiceDeclarations {
  return {
    ...(services?.required === undefined ? {} : { required: [...services.required] }),
    ...(services?.optional === undefined ? {} : { optional: [...services.optional] }),
    ...(services?.provided === undefined ? {} : { provided: [...services.provided] }),
  };
}

function summarizeError(error: unknown): FiberErrorSummary {
  if (error instanceof Error) return { name: error.name, message: error.message };
  return { name: 'Error', message: String(error) };
}

function collectCleanupFailures(error: unknown): EffectCleanupFailure[] {
  if (error instanceof EffectScopeCleanupError) return [...error.failures];
  if (error instanceof AggregateError) return error.errors.flatMap((entry) => collectCleanupFailures(entry));
  return error === undefined ? [] : [{ scope: 'runtime', error }];
}

async function withinGrace(promise: Promise<void>, graceMs: number): Promise<boolean> {
  const elapsed = Symbol('elapsed');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<typeof elapsed>((resolve) => {
      timer = setTimeout(() => resolve(elapsed), graceMs);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return result !== elapsed;
}
