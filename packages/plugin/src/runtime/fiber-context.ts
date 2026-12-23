import type { AnyContributionBinding } from '../contract/contribution';
import type { ServiceDeclarations, ServiceToken } from '../contract/service-token';
import type { EffectScope, EffectSetup, EffectDisposer } from './effect-scope';
import type { FiberChildScope } from './fiber';
import type { EventHandler, EventListenerOptions, EventToken } from '../contract/event';
import type { EventComposer, EventOwner } from './event-composer';
import {
  ServiceGraphError,
  type RuntimeOwner,
  type ServiceGraph,
  type ServiceScopeContext,
  type StagedService,
} from './service-graph';

/** Author-facing operations share the Fiber's authorization and generation boundary. */
export function createFiberContext(input: {
  owner: RuntimeOwner;
  events: EventComposer;
  isActive(): boolean;
  effects: EffectScope;
  graph: ServiceGraph;
  scope: ServiceScopeContext;
  publishScope: ServiceScopeContext;
  declarations: ServiceDeclarations;
  stagedServices: StagedService[];
  stagedBindings: AnyContributionBinding[];
  assertMutable(): void;
  createChildScope(name: string, kind?: string): FiberChildScope;
}) {
  const { owner, effects, graph, scope, declarations } = input;
  const eventOwner: EventOwner = { ...owner, signal: effects.signal, isActive: input.isActive };
  function resolve<T>(token: ServiceToken<T>, optional: boolean): T | undefined {
    input.assertMutable();
    if (!declarations.required?.includes(token.id) && !declarations.optional?.includes(token.id)) {
      throw new ServiceGraphError('cross_plugin_denied', `Service was not declared before setup: ${token.id}`, {
        tokenId: token.id,
        scopeId: scope.id,
      });
    }
    return optional ? graph.optional(scope, token, owner)?.value : graph.resolve(scope, token, owner).value;
  }
  return {
    signal: effects.signal,
    pluginId: owner.pluginId,
    generation: owner.generation,
    on<I, O>(token: EventToken<I, O>, handler: EventHandler<I, O>, options: EventListenerOptions): () => void {
      input.assertMutable();
      const dispose = input.events.on(token, eventOwner, handler, options);
      effects.defer(dispose, `event:${token.id}/${options.id}`);
      return dispose;
    },
    dispatch<I, O>(token: EventToken<I, O>, value: I): Promise<O> {
      return input.events.dispatch(token, eventOwner, value);
    },
    effect: ((setup: EffectSetup, label?: string) => {
      input.assertMutable();
      return effects.effect(setup, label);
    }) as EffectScope['effect'],
    defer(disposer: EffectDisposer, label?: string): void {
      input.assertMutable();
      effects.defer(disposer, label);
    },
    acquire<T>(
      acquire: (signal: AbortSignal) => T | Promise<T>,
      dispose: (resource: T) => void | Promise<void>,
      label?: string,
    ) {
      input.assertMutable();
      return effects.acquire(acquire, dispose, label);
    },
    createChildScope: input.createChildScope,
    resolve: <T>(token: ServiceToken<T>): T => resolve(token, false) as T,
    optional: <T>(token: ServiceToken<T>): T | undefined => resolve(token, true),
    provide<T>(token: ServiceToken<T>, value: T): void {
      input.assertMutable();
      if (!declarations.provided?.includes(token.id)) {
        throw new ServiceGraphError('provide_denied', `Service was not declared before setup: ${token.id}`, {
          tokenId: token.id,
          scopeId: input.publishScope.id,
        });
      }
      if (
        input.stagedServices.some(
          (entry) => (typeof entry.token === 'string' ? entry.token : entry.token.id) === token.id,
        )
      ) {
        throw new ServiceGraphError('duplicate_staged_provider', `Duplicate staged provider: ${token.id}`, {
          tokenId: token.id,
          scopeId: input.publishScope.id,
        });
      }
      input.stagedServices.push({ token, value });
    },
    bind(binding: AnyContributionBinding): void {
      input.assertMutable();
      input.stagedBindings.push(binding);
    },
  };
}
