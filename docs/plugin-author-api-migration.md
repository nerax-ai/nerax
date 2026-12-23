# Nerax plugin author API simplification and enhancements

This round made five changes to `@nerax-ai/plugin`: a unified entry point, unified Effect cleanup, service dependency change notifications, optional service access, and limited event composition. No npm package was added; Cordis-style Proxy injection, global Context, and a second plugin activation state machine were not copied.

## 1. Before and after

| Area | Before | After |
| --- | --- | --- |
| Defining plugins | Two entry points, `definePlugin` and `definePluginContract` | Only `definePlugin`; both argument forms call the same implementation |
| Plugin cleanup | Separate `teardown` alongside scope cleanup | setup returns cleanup; it shares EffectScope with effect/defer/acquire |
| Collecting test bindings | `collectPluginBindings` ran setup with a mock context | Removed the mock collector; use `runPluginFixtureHost` with real lifecycle |
| Service dependency recovery | Primarily periodic reconciliation | ServiceGraph notifies after commit; Manager coalesces and serializes handling |
| Optional services | Authors caught missing errors themselves | `ctx.optional(token)` returns undefined only for missing services |
| Plugin event extensions | No unified runtime composition interface | Typed `defineEvent` + `ctx.on/dispatch`, with only three semantics |
| Management and runtime events | Management observation stream provided state notifications | Retain management observation; runtime EventComposer is separate |

## 2. Single plugin entry point

Before:

```ts
definePluginContract({ manifest, setup, teardown });
```

Now:

```ts
import { definePlugin } from '@nerax-ai/plugin';

export default definePlugin({
  manifest,
  setup(ctx) {
    const connection = openConnection();
    ctx.bind({ type: 'command', id: 'hello', factory: () => connection });
    return () => connection.close();
  },
});
```

`definePlugin(manifest, setup)` is also supported. This is an argument overload, not a second contract. Manifest remains the sole source for contribution descriptors, service declarations, permissions and other metadata; `ctx.bind()` binds implementations only.

`definePluginContract`, `collectPluginBindings`, `CollectedPluginBindings`, and the `teardown` property were removed. Old teardown must be migrated, not silently ignored. Use `satisfies PluginManifest` for static checking of a plain Manifest, and `normalizeManifestOrThrow` or `validateManifest` for unknown input; the `defineManifest` wrapper is no longer provided.

## 3. Unified Effect resource ownership

Simple plugins return cleanup directly; use `ctx.effect()` for multiple resources:

```ts
setup(ctx) {
  ctx.effect(signal => {
    const controller = startBackgroundWorker(signal);
    return () => controller.close();
  }, 'worker');
}
```

Asynchronous initialization must be awaited:

```ts
async setup(ctx) {
  await ctx.effect(async signal => {
    const client = await connect({ signal });
    return () => client.close();
  }, 'connection');
}
```

The business functions in these examples are implemented by the host or plugin; they are not built-in Nerax APIs.

Rules:

- setup/effect returns only undefined or a cleanup function, optionally asynchronously; it must not return a business result such as `return count++`.
- Synchronous effect registers cleanup immediately; asynchronous effect failures propagate through the Promise, which callers should await.
- `defer()` is for an existing resource; `acquire()` obtains and returns a resource. Both retain their own purposes; no synonymous aliases were added.
- Child scopes clean up first, and resources within a scope are cleaned in reverse registration order. Repeated close does not release twice.
- If one cleanup fails, release the other resources and report an aggregate failure at the end.
- If cancellation precedes a resource's return, release the late resource and report that the scope is closed. If its cleanup fails, report an aggregate cleanup error.
- `on()` subscriptions also belong to the same EffectScope. After manual unsubscription, scope cleanup can safely invoke the disposer again.
- Uncooperative external code is not falsely presented as forcibly terminated; the existing stuck model applies after the cleanup grace period.

## 4. Service dependencies and optional access

```ts
import { createServiceToken } from '@nerax-ai/plugin';

export const telemetry = createServiceToken<{ record(name: string): void }>('example.telemetry');

// Manifest:
// services: { optional: [telemetry.id] }

// Query when needed:
ctx.optional(telemetry)?.record('operation-completed');
```

`ctx.resolve(token)` remains for access that must succeed. `ctx.optional(token)` converts only `service_missing` to undefined; undeclared service, denied authorization, closed scope, and revoked generation still throw. Security errors must not be treated as an uninstalled plugin.

Optional access does not block activation, nor does the appearance of an optional service automatically rerun setup. Do not permanently cache a missing result in setup; query again when needed. The acquired service value is not an automatically updated or revoked Proxy; do not continue using an old reference after cancellation.

The underlying `ServiceGraph.subscribe(listener)` returns an unsubscribe function. Notifications have shape `{ scope, changes }`, with each change containing `tokenId`, `previous?`, and `current?`. Batch publication/replacement provides a single committed batch; revocation is reported after consumers process it. Subscriber exceptions cannot roll back the committed graph or prevent other subscribers from receiving notifications.

Manager listens only to its public root scope; changes in hidden candidate scopes do not masquerade as public capability changes. Notifications enter the same serialized reconciliation queue, coalescing duplicate wakeups without starting a second concurrent reconciliation. Relevant pending plugins can retry; unrelated failed plugins with unchanged fingerprints do not repeatedly execute setup.

The default `reconcileIntervalMs` changed from 250ms to 30,000ms as a fallback scan. Setting it to 0 disables only the timer: service notifications and normal Registry mutations still trigger immediately. Direct external Store changes or Host policy changes are not ServiceGraph notifications; call Registry `reconcileOnce()` or wait for the fallback scan.

Transient failures in notification-triggered reconciliation emit a `reconcile_failed` diagnostic and retry at most three times after short backoff. Persistent failures wait for a new notification, explicit call, or fallback scan rather than retrying indefinitely. Closing Manager cancels retry timers. During dependency revocation Manager awaits bounded cleanup of the old Fiber; it must not treat an instance still stopping as restartable pending or lose failed/stuck state.

Unknown dependencies are not automatically discovered online. Existing supply-chain constraints on installation sources, permissions, Manifest, lock files and so on remain.

## 5. Limited event composition

Place shared event contracts in the Host SDK or an independent contract module for participating plugins to import:

```ts
import { defineEvent } from '@nerax-ai/plugin';

export const saved = defineEvent<{ path: string }>({
  id: 'example.saved',
  mode: 'signal',
});
export const resolveTitle = defineEvent<string, string>({
  id: 'example.resolve-title',
  mode: 'first',
});
export const transformPrompt = defineEvent<string>({
  id: 'example.transform-prompt',
  mode: 'pipeline',
});
```

| Mode | Purpose | Return value and failure |
| --- | --- | --- |
| signal | Notify all listeners | Run in parallel, await all results, and throw aggregated failures |
| first | Find a handler in priority order | Only undefined continues; false, 0, and empty string can finish; errors abort |
| pipeline | Transform data sequentially | Pass each output to the next; input and output have the same type; errors abort |

With no listeners, signal and first return undefined; pipeline returns the original input.

```ts
setup(ctx) {
  ctx.on(transformPrompt, (text, signal) => {
    signal.throwIfAborted();
    return text.trim();
  }, { id: 'trim', priority: 0 });

  ctx.bind({
    type: 'command', id: 'format',
    factory: async () => ctx.dispatch(transformPrompt, ' hello '),
  });
}
```

Listener IDs are required and unique within the same event and plugin generation. Ordering is ascending priority, pluginId, listenerId, then generation. Signal guarantees deterministic invocation start order only, not parallel completion order.

An event ID cannot change mode within one Composer. ID and mode are checked at runtime; TypeScript contracts constrain payload types, but there is no generic runtime schema validation. The host should validate across untrusted data boundaries.

### Authorization and lifecycle

Each Manager owns its own Composer; there is no process-global event bus. Registration and same-plugin calls are allowed by default; cross-plugin calls are denied by default. The host explicitly authorizes them via Registry `managerOptions.authorizeEvent`, for example:

```ts
managerOptions: {
  authorizeEvent(request) {
    const participants = new Set(['example.editor', 'example.formatter']);
    return request.eventId === transformPrompt.id
      && participants.has(request.requester.pluginId)
      && (!request.provider || participants.has(request.provider.pluginId));
  },
}
```

The policy receives listen/dispatch, eventId, requester and an optional provider; the host can restrict registrants, callers and recipients independently. Participants are checked before dispatch; authorization and generation are checked again before and after asynchronous handlers. If a listener is unauthorized, dispatch rejects rather than silently skipping it.

Candidates may register listeners during setup, but only the current published generation participates in dispatch. Do not dispatch during setup and wait for external interaction. During hot-replacement preparation the old generation remains available; failed candidates are cleaned up, and only the new generation is effective after cutover.

Handlers receive a combined AbortSignal. Cancellation stops waiting for results but cannot undo external side effects already performed or forcibly stop code that ignores the signal. Signal handler errors are aggregated; sequential modes abort on error. Events provide no persistence, historical replay, or message queue guarantees.

`registry.subscribe()` remains a cursor event stream for management UI and operations, entirely distinct from `ctx.on()` here.

## 6. Testing and migration

Plugin tests use `runPluginFixtureHost({ plugin })`, inspect returned contributions/snapshots, and call `fixture.close()` in finally. It executes real setup, scope and management lifecycles rather than letting a fake ctx absorb effect/service behavior.

Fixture initialization failure also closes the Registry and reclaims temporary directories it created, preventing failed tests from holding the writer lease. A caller-owned custom leaseRoot is not deleted.

The first phase also migrated Cortx SDK setup return types and old entry point references in runtime/server tests. See [plugin consumer cleanup](./plugin-consumer-cleanup.md) for subsequent actual simplification of Synax/Cortx/TUI, first-party plugins, tests and packaging verification. Old names in historical plans are retained as history, not a claim of current support.

Regression coverage includes the unified entry point and setup cleanup, synchronous/asynchronous Effect and cancellation races, optional authorization, service graph batches and subscriber fault isolation, dependency recovery with polling disabled, event order/composition/authorization/cancellation, real Registry hot replacement and rollback, and positive/negative type tests for published declarations.

A writer lease identity comparison issue exposed by the full suite was also fixed: different start identity formats for the current process and other processes could incorrectly mark a live writer stale. Both now use operating-system process identity queries.

Core API first-phase verification (Bun 1.3.14; see consumer cleanup above for later results and limits):

- Nerax: `bun run build` and `bun run lint` passed; full `bun test` passed 300, failed 0.
- Distribution tests checked CommonJS, ESM, generated TypeScript declarations and removed APIs, including positive and negative event input/output type assertions.
- Cortx: SDK type checking passed; plugin-foundation, plugin-admin, workspace-provider, plugin-worker and U8 Server passed 42 tests combined.
- Synax: `test:plugin` passed 52 and `test:plugin-adapters` passed 4.
- Review confirmed and fixed premature replacement of a stopping Fiber, lost notification reconciliation exceptions, and custom loaders bypassing old contract checks; corresponding regressions passed.

This verifies plugin infrastructure and the listed downstream contracts, not manual acceptance of the entire Cortx Web product. This round did not commit, push or release a version.

## 7. Explicitly out of scope

Nerax retains the supply-chain control plane and scoped runtime, but does not take over host projects, sessions, Agent Loop, health checks, UI layout or business instance operations. Event composition provides an extension mechanism; the host defines which events and permissions are exposed. It does not automatically produce Cortx page slots or business hooks.

These changes draw on Cordis's low-boilerplate author API, scoped resource ownership, dependency responsiveness and event composition while retaining Nerax's explicit tokens, permission boundaries, supply chain and desired-state management model. Code still executes in-process; permission checks are not a process or system-call sandbox.

## 8. 2026-09-16 configuration and secret interface corrections

- `ctx.configuration` is a snapshot of committed configuration for this runtime generation. Reads return copies and do not rewrite desired state. It is separate from plugin-owned `ctx.settings`.
- Secrets in configuration remain SecretRefs. Plugins read plaintext bound to the current runtime generation through `ctx.secrets.get(field)`; old generations do not suddenly see new-generation or unauthorized candidate secrets.
- Configuration secrets can only be updated via `Registry.configure()`; `ctx.secrets.set/delete()` manages non-configuration fields only, preventing bypass of configuration authorization.
- Custom `PluginSecretsBackend.prepare(scope, value)` now stages only an immutable revision, does not change current, and no longer accepts previous. New `set(scope, value)` writes plugin-owned mutable secrets. Built-in memory and file backends were updated; no transaction coordinator was added.
- SecretRef structure and plaintext content are validated separately; secret enum/length constraints are no longer applied to placeholder strings. Ordinary fields and raw secrets remain fully validated against Schema.
- Failed candidates also consume a generation. Callers must treat generation only as runtime identity and must not assume successful generations are consecutive.
- Custom installers must honor AbortSignal and await their own tasks and cleanup before ending. Timeout only signals cancellation; it does not pretend to kill an in-process callback or prematurely delete a staging directory still in use.

Existing Synax/Cortx callers have no custom secret backend implementation and passed compilation against existing interfaces and plugin regressions; no compatibility layer was added for them. See the review fixes record for findings and regression evidence.
