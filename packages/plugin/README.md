# @nerax-ai/plugin

`@nerax-ai/plugin` is Nerax's Bun-first plugin control plane and runtime
foundation. It keeps declarative contracts, supply-chain handling, scoped
runtime ownership, and desired-state reconciliation in one package while
leaving product instances and their lifecycle to the Host.

Synax, Cortx, and other Hosts own provider, endpoint, session, run, TUI,
health, status, and product-operation models. A Host owns one production
Registry for each persistent runtime domain.

The package exposes its root author/host API and the explicit pure `@nerax-ai/plugin/contracts`
leaf for browser wire-contract validation. Internal Fiber, ServiceGraph,
EventComposer and supply pipeline machines are not root exports. Author with
`definePlugin` and test with `runPluginFixtureHost`; the obsolete scaffold and
ExtensionPointRegistry wrappers are removed. `activation` and `assets` manifest
fields are unsupported and rejected, and Source resource limits use safe internal
defaults rather than public configuration. See the [migration guide](../../docs/plugin-public-api-boundary.md)
for retained contracts, state recovery and breaking changes.

## Quick start

Create the persistent secrets backend first, then compose the Registry from the
same durable `runtimeDomainId`. The Host stores this ID as identity metadata: a
move or rename retains it, while an ordinary clone receives a new ID.

```ts
import {
  createFilesystemPluginRegistry,
  createFilesystemPluginSecretsBackend,
  type ContributionHostContext,
} from '@nerax-ai/plugin';

const appName = 'my-app';
const runtimeDomainId = 'host-generated-durable-id';
const secretsBackend = createFilesystemPluginSecretsBackend({
  appName,
  runtimeDomainId,
});

const plugins = createFilesystemPluginRegistry({
  appName,
  runtimeDomainId,
  secretsBackend,
  authorizeSource: ({ source }) => source.type === 'file' || (source.type === 'npm' && source.version !== undefined),
  authorizeCandidate: () => ({ allowed: true }),
  installDependencies: false,
});

await plugins.start();

try {
  const accepted = await plugins.install('file:/path/to/plugin', {
    enabled: true,
  });

  if (!accepted.accepted) {
    throw new Error(`Desired revision conflict: ${accepted.currentRevision}`);
  }

  const outcome = await accepted.operation.wait();
  if (outcome.status !== 'succeeded') {
    throw new Error(outcome.diagnostic?.message ?? outcome.status);
  }

  const lease = await plugins.resolveContribution('example.plugin', 'command', 'hello');
  const controller = new AbortController();
  const hostContext: ContributionHostContext = {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    async dispose(value) {
      // Close a value that settled after this generation was revoked.
      void value;
    },
  };

  // The Host decides when and where to create and publish the product value.
  const value = await lease.invoke({}, hostContext);
  void value;
} finally {
  await plugins.close();
}
```

`createFilesystemPluginRegistry()` is the production composition root. It
derives desired state, the local writer lease, artifact ownership, runtime
cache, plugin storage, settings, secrets, and cache from one
`runtimeDomainId`. It requires the Host's secrets backend and does not accept a
separately constructed reconciliation engine or unrelated state/lease
collaborators.

Both `start()` and `close()` are asynchronous. A second writer for the same
runtime domain fails closed; online clients should call the Host that owns the
production Registry instead of starting another Registry.

## Writing a plugin

Contribution metadata belongs in the Manifest. Runtime setup only binds
executable factories to declared IDs.

```ts
import { definePlugin } from '@nerax-ai/plugin';

export default definePlugin({
  manifest: {
    manifestVersion: 1,
    id: 'example.plugin',
    name: 'Example Plugin',
    version: '1.0.0',
    runtime: { main: 'dist/index.js' },
    contributes: {
      command: [
        {
          id: 'hello',
          displayName: 'Hello',
          executable: true,
          defaultOptions: { greeting: 'hello' },
          schema: {
            fields: [{ name: 'greeting', type: 'string', required: true }],
          },
        },
      ],
    },
  },
  setup(ctx) {
    ctx.bind({
      type: 'command',
      id: 'hello',
      factory: (options) => ({ greeting: options.greeting }),
    });
  },
});
```

The Manifest is JSON-serializable. Function-valued validators, conditions, and
runtime factories are not descriptor metadata. `ctx.bind()` cannot redeclare a
display name, schema, defaults, or other Manifest-owned fields.

## Runtime ownership

Every active plugin generation runs in one `Fiber`. The setup context exposes:

- `signal` for cooperative cancellation;
- `effect()` for setup/cleanup pairs, plus `defer()` and `acquire()` for deterministic cleanup;
- `createChildScope()` for plugin-owned child lifetimes;
- `resolve()`, `optional()`, and `provide()` for explicit typed services;
- `on()` and `dispatch()` for typed, Host-authorized event composition;
- `bind()` for executable contribution bindings;
- `configuration` for the generation's committed configuration snapshot (secret fields remain `SecretRef` metadata);
- scoped `logger`, `storage`, `settings`, `secrets`, and `cache` surfaces.

Effects registered through the context are closed once in reverse ownership
order. A timeout aborts the same signal and revokes the generation's
publication rights. If plugin work ignores cancellation beyond the cleanup
grace period, the runtime reports `stuck`; it does not claim that work was
forcibly stopped.

Module loading and descriptor validation share the setup deadline. Late loading
cannot start setup. Generation numbers are monotonic attempts, not activation
counts: failed replacements can leave gaps. Failed or stuck replacement cleanup
retains its Fiber and artifact ownership, blocking further replacement/removal
until cleanup is proven settled. An unaffected old generation can remain active
with a degraded diagnostic; this is not a second lifecycle state machine.

## Services and dependencies

Services use explicit tokens rather than Proxy property injection.

```ts
import { createServiceToken, definePlugin } from '@nerax-ai/plugin';

const clock = createServiceToken<{ now(): number }>('example.clock');

export default definePlugin({
  manifest: {
    manifestVersion: 1,
    id: 'clock.provider',
    name: 'Clock Provider',
    version: '1.0.0',
    runtime: { main: 'index.js' },
    services: { provided: [clock.id] },
  },
  setup(ctx) {
    ctx.provide(clock, { now: () => Date.now() });
  },
});
```

Manifest dependencies describe package prerequisites. Service-token
dependencies describe runtime capability availability. Required missing edges
keep a plugin pending; optional edges never block. Provider removal and
replacement stop affected consumers before provider cleanup.

`ctx.optional(token)` returns `undefined` only when the service is missing. The
token must still be declared in `services.required` or `services.optional`;
permission, scope, and revoked-generation errors still propagate. Optional
services do not block startup or automatically restart consumers when they
appear. Look them up at the point of use rather than caching missing values.

Committed service topology changes notify the Manager immediately. Notifications
are coalesced and reconciliation is serialized. `reconcileIntervalMs` now defaults
to 30 seconds as a recovery sweep; `0` disables only that timer. Changes made
outside the Registry, including an external store write or a Host policy revision,
require `reconcileOnce()` or the recovery sweep.
Transient notification-reconciliation failures emit a `reconcile_failed`
diagnostic and retry at most three times with short backoff. After exhaustion,
recovery waits for a fresh request or the configured sweep; close cancels retries.

## Effects and events

`setup()` may return a cleanup function, including asynchronously. Use
`ctx.effect(signal => cleanup)` for additional resources; always await async
effect setup. All returned cleanup functions, event subscriptions, deferred
cleanup, and acquired resources belong to the same Fiber EffectScope. Late
resources are disposed after cancellation rather than published. Setup must
return `undefined` or a cleanup function, never an arbitrary result value.

Hosts can reuse `EffectScope` instead of maintaining another disposer ledger.
`cleanupTimeoutMs` bounds waiting without stopping or forgetting in-flight cleanup;
`retryFailedCleanup()` retries only unsuccessful resources and never starts a
second copy of still-running cleanup. Successfully closed child scopes unlink
from their parent. `abort()` starts closing; await `close()` to observe failures.
Host-specific lifecycle policy and instance metadata remain outside this class.

`definePlugin()` is the only plugin author entry; both `{ manifest, setup }` and
`(manifest, setup)` forms call the same implementation. `definePluginContract`,
`collectPluginBindings`, and the `teardown` property were removed. Use
`runPluginFixtureHost()` to test a plugin in a real lifecycle and close it in a
`finally` block.

```ts
import { defineEvent } from '@nerax-ai/plugin';

export const transformPrompt = defineEvent<string>({
  id: 'example.transform-prompt',
  mode: 'pipeline',
});

// Inside setup(ctx):
// ctx.on(transformPrompt, text => text.trim(), { id: 'trim', priority: 0 });
// Inside a later operation, after activation:
// const text = await ctx.dispatch(transformPrompt, ' hello ');
```

Only three modes are supported: `signal` notifies in parallel and aggregates
failures; `first` runs listeners in order until a result other than `undefined`;
`pipeline` transforms one payload in order. Listener ordering is priority
ascending, then plugin ID, listener ID, and generation. A stable listener ID is
required, and an event ID cannot change mode within a composer.

Each Manager owns a separate EventComposer. Candidates can register listeners,
but cannot dispatch or receive events before publication. Replacement and rollback
retain generation isolation. Cross-plugin dispatch is denied by default; configure
`managerOptions.authorizeEvent` on the Registry to grant only the intended event
and participant pairs. Authorization runs before and after asynchronous handlers.
Cancellation stops waiting; handlers must honor their AbortSignal to stop work.
This is an in-process composition API, not a durable queue or a security sandbox.
It is separate from the Registry's cursor-based management subscription stream.

See the [migration guide](../../docs/plugin-author-api-migration.md)
for complete before/after examples and boundaries.

## Contribution leases and Host-owned values

`resolveContribution(pluginId, type, contributionId)` returns an active,
generation-guarded `ContributionLease`; it does not expose a reusable raw
factory. The lease contains the authoritative descriptor, plugin generation,
canonical ID, revocation signal, and readonly `candidateFingerprint` of the
actually published candidate. This identity is captured with the binding and
generation: a failed replacement leaves the old active lease's identity intact,
even when the catalog already describes the new desired candidate. Hosts must
use the lease identity, not an independent catalog read, to authorize that
contribution. Configuration-only changes replace the generation but preserve
the candidate fingerprint. The fingerprint identifies the candidate; it is not
by itself proof of trust or file integrity.

Invoke only through `lease.invoke(options, hostContext)`. Invocation applies
Manifest defaults and schema validation, checks the generation before factory
entry and after asynchronous settlement, and requires a Host-owned context. A
refresh, disable, uninstall, provider loss, policy change, or shutdown revokes
the lease. A value that settles after revocation is passed to
`hostContext.dispose()` and is never published.

The Host owns value scopes, replacement, health, status, cancellation, and
cleanup. Same-generation configuration replacement can be make-before-break;
plugin-generation replacement is revoke-then-rebuild and can have a brief
availability gap.

## Desired-state operations

The canonical write API is `mutate()`. Named methods are thin adapters over the
same revisioned desired state:

- `install()` and `register()`;
- `enable()` and `disable()`;
- `configure()`;
- `refresh()` and `retry()`;
- `uninstall()`;
- `applyLock()`.

Accepted mutations return an operation handle with `query()`, `wait()`, and
`cancel()`. The Registry also exposes `queryOperation()`, `waitOperation()`, and
`cancelOperation()` by operation ID. Operation IDs belong to one
`managerEpoch`; outcomes distinguish `succeeded`, `pending`, `failed`, `stuck`,
and `cancelled`.

There is no eager `load()`, direct `activate()`, `deactivate()`, or `unload()`
transaction. The Manager continuously converges actual state toward installed,
enabled, configured, and source intent.

## Observation and recovery

```ts
const snapshot = await plugins.snapshot();
const events = await plugins.subscribe({ afterCursor: snapshot.watermark });

for await (const delivery of events) {
  if (delivery.type === 'gap') {
    // The subscriber fell behind. Read a fresh authoritative snapshot.
    break;
  }
  console.log(delivery.cursor, delivery.value);
}
```

Publication never waits for subscribers. Buffers are bounded, ordering is
cursor-based, and overflow or a future cursor produces an explicit gap. Hosts
should resynchronize from `snapshot()`.

Actual state and contribution bindings are projected from the owned Fiber;
the Manager retains only its own orchestration phases and diagnostics, not a
second writable lifecycle state. Desired intent, actual state, and operation
results remain separate. Disabling or removing desired intent cannot hide
failed or stuck cleanup: retained generations remain visible in snapshots,
and retries or closure replacements cannot overwrite their cleanup ownership.
This does not imply automatic recovery of every cleanup failure.

One local writer lease is allowed per `runtimeDomainId`. The lease is supported
only on a local, non-network filesystem. Heartbeat age alone never reclaims a
live writer; ownership loss aborts reconciliation and rejects later mutations.

Online CLI, UI, agent, and remote-TUI clients should use one authorized Host
administration service. Offline descriptor inspection should use the
supply-only `FilesystemPluginSource.inspect()` path: it takes no writer lease,
does not mutate desired state or publish an artifact, installs no dependencies,
and never imports runtime code or executes plugin setup.

## Supply chain

The filesystem source adapter supports local file sources, GitHub sources, and
npm sources. Source authorization runs before remote or filesystem acquisition;
candidate authorization then covers the normalized Manifest, source, integrity,
artifact identity, permissions, services, and immutable restore locator before
publication and desired-state commit.

### Exact npm registry acquisition

An npm registry fetch requires an exact package version, for example:

```ts
await plugins.install('npm:@example/hello-plugin@1.2.3', { enabled: true });
```

The source fetches exact `package@version` metadata from the configured registry,
requires matching name/version plus `dist.tarball` and `dist.integrity`, and
verifies the tarball with Subresource Integrity (SRI). If
`npmRegistryAuthorization` is configured, it is sent to registry metadata and
same-origin tarball requests only; it is never forwarded to a cross-origin
tarball URL. Registry and tarball URLs cannot contain embedded credentials,
query parameters, or fragments.

Acquisition and extraction enforce non-zero bounds for compressed bytes,
expanded bytes, file count, path depth, per-file size, total staging space, lock
size, and concurrent preparation. Limit, validation, authorization, integrity,
or CAS failures reclaim the staging attempt instead of leaving a partial
desired-state mutation.

Dependency lifecycle scripts are disabled by default. The built-in Bun
preparation path passes `--ignore-scripts` unless scripts are explicitly enabled
and candidate authorization allows executable preparation. A custom dependency
installer requires all of the following:

- candidate authorization with executable preparation explicitly allowed;
- a trusted or integrity-pinned custom installer;
- cooperative use of the provided abort signal.

Caller cancellation reaches manifest/tarball downloads and dependency preparation.
The built-in installer kills and awaits its direct child before releasing staging.
Custom in-process callbacks must stop on abort and settle only after their work and
cleanup finish. Their timeout requests cancellation; it cannot forcibly terminate
JavaScript. Staging remains owned until the callback settles.

Source credentials and raw secrets must not reach persisted desired state,
locks, logs, events, snapshots, catalog projections, or diagnostics.

## Persistent secrets

Production composition requires a `PluginSecretsBackend`. The
`createFilesystemPluginSecretsBackend()` helper provides a persistent,
revisioned backend scoped by `runtimeDomainId`, plugin ID, configuration field,
and secret revision. `createFilesystemPluginRegistry()` requires that backend
explicitly; the in-memory backend is intended for tests and development only.

Durable desired state and portable locks contain `SecretRef { backend, name,
revision }` metadata, never raw secret values. Rotation prepares a new backend
revision before the desired-state compare-and-swap and reclaims it if that write
fails. The Host selects whether uninstall retains or deletes stored secret
revisions through `secretRetention`.

`prepare()` stages an immutable revision without changing `current()`. A running
generation reads configured secret fields from its committed references through
`ctx.secrets.get()`, so a rejected concurrent update cannot roll back another
update or change an older generation's view. Use `Registry.configure()` to change
configured fields. `ctx.settings` remains plugin-owned mutable state, not an alias
for configuration. Configuration defaults are applied when configuration is validated.

For non-configuration secrets, `ctx.secrets.set/delete()` manage plugin-owned
mutable values. Custom backends must implement `set(scope, value)` to publish these
values separately from `prepare(scope, value)`. Deleting a staged revision must not
restore an older global current pointer. This is an intentional backend contract change.

Legacy enabled records missing artifact locators are restored through the normal
authorized supply path before the migrated state is saved. Their Manifest and any
recorded integrity must match; source drift or an unrestorable enabled record fails
closed. Failed state writes reclaim newly staged artifacts and secrets. Original
legacy files are retained; successful migration/restart uses the copied artifact.

## Portable locks and catalog

`exportLock()` captures installed versions, immutable locators, integrity,
configuration references, and enabled intent. A portable locator must be one of:

- an exact npm package version plus integrity;
- an exact 40-character Git commit;
- a retrievable artifact URI plus content digest.

Mutable versions and machine-local `file:` artifact locators are rejected.
`applyLock()` validates the lock, prepares and verifies every missing artifact
within bounded concurrency, checks identity, locator, and candidate fingerprint,
then performs one desired-state compare-and-swap. A preparation failure or
revision conflict reclaims newly prepared artifacts and leaves no partial lock
mutation. Dependencies without an explicit lock or catalog source remain
pending instead of triggering implicit network discovery.

`listCatalog()` and `getCatalogEntry()` expose authorized distribution metadata
without executing plugin runtime code.

## Distribution

The runtime engine declaration supports Bun `>=1.3.0`. Coordinated build, test,
pack, registry-seeding, clean-install, digest, and publish evidence is pinned to
Bun `1.3.14`; newer supported Bun releases belong in a separate compatibility
check so published artifact bytes remain reproducible.

Builds expose:

- `dist/index.js` for CommonJS;
- `dist/index.mjs` for ESM;
- `dist/index.d.ts` for TypeScript declarations.

The package manifest intentionally does not declare `"type": "module"` while
the CommonJS output uses the `.js` extension.
