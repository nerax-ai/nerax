---
title: 'Nerax plugin system refactor: complete before-and-after comparison'
date: 2026-08-15
updated: 2026-08-18
input_shape: diff
subject: 'Comparison of the frozen pre-refactor baseline with the final U1-U12 and six-repository migration implementation'
---

# Nerax plugin system refactor: complete before-and-after comparison

## 1. Current status

This document compares three explicit baselines:

- **Before / frozen baseline**: the existing `packages/plugin/src/` implementation before U1.
- **Nerax foundation phase**: the intermediate state after U1-U6 completed the contracts, runtime, supply chain, Manager, Registry simplification, and package-level verification.
- **Final after**: the current state after U12 and U7-U11 in the authoritative plan were completed, with Nerax, Synax, Cortx, both plugin repositories, and the integration repository working together.

As of this document's update, **the planned functional refactor, controlled consumer migration, and local verification were complete**:

1. Cloned Cordis and DeepSeek Harness under `example/` as research references.
2. Completed the capability and gap analysis of Cordis, DeepSeek Harness, and Nerax.
3. Refined the refactor into an implementation-ready plan covering Nerax, Synax, Cortx, the plugin repositories, and real release verification.
4. U1-U6 completed declarative contracts, runtime ownership, the supply chain, revisioned desired state, the single-writer Manager, Registry simplification, and package distribution verification.
5. U12 completed `PluginRuntimeDomain`, generation-guarded contribution leases, persistent secrets, exact npm restore, authorization ordering, and the final public boundary.
6. U7 completed Synax's host-owned `PluginAdminService`, provider/dispatcher/endpoint/API value lifecycles, and unified management across clients.
7. U8 completed Cortx's `ProjectDomain`, standalone/embedded/remote topology, session/run/sub-agent scopes, and Server and TUI migration.
8. U9 migrated the five retained published Synax plugins; `provider-ai-sdk`, which lacked a complete product path, was removed.
9. U10 completed declaration, grant, revocation, scope cleanup, and process-tree handling for seven Cortx `workspace-tools` tools.
10. U11 completed clean consumer installation, frozen lock, runtime smoke, declaration compilation, and digest verification of 20 real tarballs across six repositories.

The document therefore uses three states:

- **Before**: the code baseline frozen before the refactor.
- **Foundation phase**: explains how U1-U6 removed breaking legacy behavior and rebuilt core boundaries.
- **After**: the final implementation after U1-U6, U12, and U7-U11 all completed and passed local acceptance.

The pre-refactor Nerax plugin package baseline was:

- One published package: `@nerax-ai/plugin`.
- 39 TypeScript files and about 5,419 lines of source in `packages/plugin/src/`.
- 14 test files in `packages/plugin/test/`.
- Baseline verification: 201 plugin tests passed, with lint and build passing.

The final code state was:

- Still one published package, not multiple npm packages.
- 75 TypeScript files and about 11,880 lines of source in `packages/plugin/src/`; the additional files reflect separated responsibilities, runtime domains, authorization, and the supply-chain lifecycle, not additional published packages.
- 35 test files and about 5,652 lines of test code in `packages/plugin/test/`.
- The U1-U6 foundation commits were `9bef982`, `55266b1`, `12046ca`, `8673f0e`, `bb047f0`, and `f610a9a`; U12 completed the final boundaries on top of these.
- U5 alone removed 8,252 lines and added 1,265. The removals were the old Registry/lifecycle/generic-instance implementation and associated large legacy tests; complexity was not hidden by raising the maintainability budget.
- Final Nerax verification passed: 145 plugin tests, 255 repository-wide tests, lint, build, distribution smoke, maintainability, and `git diff --check`.
- Final six-repository verification passed: Synax 201, Cortx 743, Synax Plugins 53, Cortx Plugins 55, and Integration 49 tests.
- 20 real release artifacts, six plugin Manifests, and seven private workspaces were aligned to `0.2.0`; test fixtures retain scenario-specific versions and are not release versions.
- Packed consumer evidence was built from exact commits of the five source repositories and the Integration consumer fixture. Consumer lock SHA-256: `01c0c448a7ee72180360245fdc881bdbde9267c0cbe4cfd5f003d649fbed58b8`; fixture SHA-256: `24b946bfd9031b568b4204342982151e5882e64dc21c0b53e8b2f7a281142782`; executed harness tree SHA-256: `9bbe16e7b88ee06dc221443931c322c5e79a50fa352d4a31554717001e48eca7`.

For a quick account of the changes, read:

1. §3, the overall table comparing each functional area.
2. §3.1, the migration semantics for each old API.
3. §3.5-§3.12, the changes in each implementation unit and delivered file.
4. §19-§20, how old files were removed or migrated and the lists of removed, retained, and added public APIs.

### 1.1 Direct before-and-after comparison

| Check | Before | Current after | Effect |
| --- | --- | --- | --- |
| Registry creation | `PluginRegistry.getInstance({ appName })` returns a process singleton | Host owns a complete `PluginRuntimeDomain` and explicitly constructs `PluginRegistry`, or uses `createFilesystemPluginRegistry({ appName, runtimeDomainId, secretsBackend })` | Projects, tests and hosts no longer share implicit global state |
| State writes | `load/install/enable/activate` each mutate part of the state | `install/register/enable/disable/configure/refresh/retry/uninstall/applyLock` all submit revisioned desired mutations | All writes pass through CAS, authorization, operation and reconciliation |
| Activation | Caller invokes `load()`, `activate()`, `deactivate()`, `unload()` | Remove eager APIs; Manager reconciles actual to desired state | Consumers no longer orchestrate internal transaction order |
| Plugin instances | Core exposes `create/start/stop/health/reconfigure/destroy` and an instance Map | Remove these APIs and types; host resolves bindings and creates product values | Synax/Cortx solely own provider, session, run and TUI state |
| contribution | Manifest and `ctx.register(..., metadata)` can both declare schema/defaults/displayName | Manifest declares descriptors; `ctx.bind()` binds factories | Metadata no longer drifts; management UI can show schema without executing plugin code |
| contribution lookup | Short names supported; conflicts can depend on registration order | `resolveContribution(pluginId, type, contributionId)` accepts only stable identity | Predictable lookup independent of load order |
| Runtime ownership | Distributed across `LoadedPlugin`, several Maps and optional `teardown()` | Each generation is owned by `Fiber + EffectScope + ServiceGraph` | Explicit rules for cleanup ordering, cancellation, service revocation and late results |
| Updates/HMR | Updates repeat load/activate with incomplete candidate/old-runtime boundaries | Hidden candidate performs setup/readiness before cutover; failures retain old runtime | Failed updates do not first destroy the serving version |
| Persistence | Saves process state such as `loaded/activated/status/rollbackVersion` | Saves only artifact, enabled, configuration, retryNonce, revision and redacted terminal summary | Reconcile again on restart instead of trusting the old process's activated flag |
| Dependencies | Manifest dependencies mostly checked only for format | Package and ServiceToken dependencies both gate and participate in replacement closure | Consumer remains pending until provider is ready |
| Operation results | One mutable operation per plugin name; lifecycle methods often return only `void` | Mutation returns `ManagerOperationHandle`, supporting `query/wait/cancel` and recovery by ID | Callers distinguish `succeeded/pending/failed/stuck/cancelled` |
| Events | `listLifecycleEvents()` polls an in-memory array | `snapshot()` + watermark + `subscribe({afterCursor})`; overflow returns gap | Slow subscribers do not block Manager; recover from snapshot after lost events |
| lock | Export only | `exportLock()` + `applyLock()`; one revision represents the complete difference | Locks can restore target state, not merely display it |
| Supply chain | Source/integrity/permission existed, but installation and execution were mixed in controllers | Separate source authorization, candidate authorization, immutable artifact, desired commit and runtime reconciliation | Installation no longer implicitly executes the plugin runtime |
| Distribution format | Claimed packed artifact support without a complete consumption path | Remove `packPluginPackage` and Packed types; retain CJS/ESM/declarations | Public surface retains verifiable, actually used distribution capabilities |
| Package count | One `@nerax-ai/plugin` | Still one `@nerax-ai/plugin` | Internal single responsibilities do not require multiple npm packages |

## 2. Summary

This refactor does not turn Nerax into Cordis or split it into many npm packages.

The change:

> Consolidate the installer, runtime, instance manager, state machine and event recorder previously combined in `PluginRegistry` into a plugin control plane with explicit internal boundaries. Remove host product lifecycles and features without complete paths; add resource ownership, service dependencies, cooperative cancellation, candidate replacement, desired-state reconciliation and recoverable subscriptions.

## 3. Overall change table

| Area | Before | After | Treatment |
| --- | --- | --- | --- |
| Distribution boundary | One `@nerax-ai/plugin` package | Still one package | Retained |
| Internal structure | Many flat files and mutually forwarding controller/context | Four boundaries: `contract/`, `supply/`, `runtime/`, `manager/` | Reorganized |
| Registry | Holds installation, loading, instances, events and global singleton state | Thin explicitly constructed facade | Simplified |
| Global singleton | `getInstance/getExistingInstance/reset` | Entirely removed | Removed |
| Plugin identity | Source-derived `packageName` participates in public identity | `manifest.id` is the sole public identity | Corrected |
| Short names | Contribution short-name resolution can depend on registration order | Only stable full IDs | Removed |
| Plugin dependencies | Manifest checks format but does not govern activation | Package dependencies gate installation, enablement and activation | Completed |
| Runtime services | No unified service dependency graph | Explicit `ServiceToken<T>` and `ServiceGraph` | Added |
| Resource cleanup | Primarily optional `teardown()` | `EffectScope` owns all Context-registered resources | Refactored |
| Plugin runtime state | Persisted `loaded/activated/status` plus in-memory Maps | Persist desired state; actual state is owned only by Manager/Fiber | Deduplicated |
| Lifecycle calls | Callers manually combine install/load/activate | Callers submit desired state; Manager reconciles | Refactored |
| `load()` | Installs, imports, sets up, replaces and persists | Remove eager load transaction | Removed |
| Timeout | `Promise.race` times out while underlying task continues | `AbortSignal`, generation guard, cleanup grace, `stuck` | Completed |
| HMR/update | Reload path with incomplete replacement boundary | Hidden candidate, readiness, cutover barrier, failure classification | Refactored |
| Product instances | Core provides create/start/stop/health/reconfigure/destroy | Owned entirely by hosts such as Synax and Cortx | Moved out of Core |
| Events | In-memory array, polling only; progress with no producer | Cursor, snapshot watermark, bounded subscriptions, gap/resync | Refactored |
| lock | Only `exportLock()` | Supports lock apply/reconcile | Completed |
| packed artifact | Can pack but has no installation consumer path | Remove custom format | Removed |
| semver | Self-maintained range parser | Bun-supported semver | Simplified |
| Permissions | Manifest permission preflight only | Add mutation policy, Token policy and scope visibility | Completed |
| Sensitive data | No unified event and diagnostic redaction boundary | One host-owned sanitizer covers all observation surfaces | Added |
| File watching | Not unified in Core | Still no watcher; only explicit refresh | Explicitly excluded |

### 3.1 Public API migration by call

This table shows what each old call becomes. Names match the actual public API after U12; `createFilesystemPluginRegistry()`, persistent secrets backend and contribution lease passed CJS/ESM/declaration smoke.

| Before | After | Migration owner |
| --- | --- | --- |
| `PluginRegistry.getInstance(config)` | `new PluginRegistry({ domain })`, or `createFilesystemPluginRegistry({ appName, runtimeDomainId, secretsBackend })` | Synax/Cortx Host |
| `PluginRegistry.getExistingInstance()` | Removed; pass dependencies explicitly | All consumers |
| `PluginRegistry.reset()` | Removed; tests explicitly close their Managers and scopes | Tests and hosts |
| `registry.install(source, { enabled, configuration, expectedRevision })` | Returns `ManagerMutationResult`; accepted branch carries `operation` | Registry facade |
| `registry.load(source)` | Removed; after desired state submission use `wait/query/subscribe` for convergence | All consumers |
| `registry.enable(id)` / `disable(id)` | Change `enabled` on the same desired record | Registry facade |
| `registry.activate(id)` / `deactivate(id)` | Direct transaction removed; Manager starts or stops according to desired state and dependencies | Manager |
| `registry.unload(id)` | Removed; reconciliation determines runtime existence | Manager |
| `registry.uninstall(id)` | Desired mutation removes installation intent, then stops and removes artifacts in dependency order | Registry + Manager + Supply |
| `registry.register(declarativePlugin)` | Inline candidate enters the same desired state, policy, dependency and reconciliation path | Registry + Manager |
| `registry.listExtensions()` | View active status with `snapshot()`; call `resolveContribution(pluginId, type, contributionId)` with stable tuple | Registry facade |
| `registry.getExtensionSchema(type, ref)` | Query Manifest/catalog descriptor; get a generation lease for an active executable contribution through `resolveContribution()` | Contract + Catalog |
| `registry.create(...)` | Removed; host creates child scope then uses `ContributionLease.invoke(options, hostContext)` to create product value | Synax/Cortx |
| `reinitialize/start/stop/health/reconfigure/destroy` | All removed from Nerax; use host operation/status/health model | Synax/Cortx |
| `getPluginOperation()` | Mutation returns handle; alternatively use `queryOperation/waitOperation/cancelOperation` by ID | Registry facade |
| `listLifecycleEvents()` | Snapshot watermark + bounded `AsyncIterable` subscription | Manager event hub |
| `exportLock()` | Retained, with lock apply/reconcile added | Supply + Manager |

### 3.2 Typical call chains before and after

Before, callers had to know and orchestrate the internal plugin lifecycle:

```ts
const registry = PluginRegistry.getInstance({ appName: 'synax' });
await registry.load(source);
await registry.activate(pluginId);

const provider = await registry.create('provider', contributionRef, providerId, options);
await registry.start(providerId);
```

Afterward, plugin Core handles desired-state reconciliation and contribution resolution only; the host creates product values. The following uses actual current exports:

```ts
import { createFilesystemPluginRegistry, createFilesystemPluginSecretsBackend } from '@nerax-ai/plugin';

const runtimeDomainId = projectId;
const secretsBackend = createFilesystemPluginSecretsBackend({
  appName: 'synax',
  runtimeDomainId,
});

const registry = createFilesystemPluginRegistry({
  appName: 'synax',
  runtimeDomainId,
  secretsBackend,
  authorizeSource,
  authorizeCandidate,
  managerOptions: {
    authorizeMutation,
    authorizeObservation,
    authorizeService,
    sanitize,
  },
});

await registry.start();

const mutation = await registry.install(source, {
  enabled: true,
  configuration,
  expectedRevision,
});

if (!mutation.accepted) {
  throw new Error(`Revision conflict: ${mutation.currentRevision}`);
}

const outcome = await mutation.operation.wait();
if (outcome.status !== 'succeeded') {
  throw new Error(outcome.diagnostic?.message ?? outcome.status);
}

const lease = await registry.resolveContribution('@synax-ai/provider-openai', 'provider', 'openai');
const controller = new AbortController();
const provider = await lease.invoke(options, {
  signal: controller.signal,
  abort: (reason) => controller.abort(reason),
  dispose: (value, reason) => synaxProviders.disposeCandidate(value, reason),
});
await synaxProviders.swap(providerId, provider);
```

Advanced hosts that do not use the filesystem convenience factory explicitly construct it as follows:

```ts
const domain = new PluginRuntimeDomain({
  runtimeDomainId: projectId,
  paths,
  store,
  candidates: candidateRepository,
  secretsBackend,
  source: sourceAdapter,
});

const registry = new PluginRegistry({
  domain,
  managerOptions: {
    authorizeMutation,
    authorizeCandidate,
    authorizeService,
    authorizeObservation,
    sanitize,
  },
});
```

The composition root explicitly owns `paths`, `store`, `candidateRepository`, `secretsBackend`, `sourceAdapter` and policy, all of which must belong to the same `runtimeDomainId`. Registry no longer secretly creates a singleton or permits injecting an external Manager while bypassing a complete runtime domain.

The change is in responsibilities, not just method names:

- Nerax no longer creates, starts or monitors product objects such as provider/endpoint/session/tool.
- The host no longer manually orchestrates the install/load/activate transaction sequence.
- `ContributionLease.invoke()` merges defaults, validates options and checks generation before and after invocation; reuse after old-generation revocation is rejected, and host context releases late unpublished values.
- The host swaps only after successfully creating a candidate product value; on failure the old value continues serving.
- All plugin mutations, queries and subscriptions pass through host policy and data-minimizing projection.

### 3.3 Persisted data before and after

Previous records mixed desired state with the current process state:

```json
{
  "id": "provider-openai",
  "packageName": "provider-openai",
  "version": "0.2.0",
  "enabled": true,
  "loaded": true,
  "activated": true,
  "status": "activated",
  "rollbackVersion": "0.1.0",
  "lastError": null
}
```

Afterward only facts valid after restart are persisted; field names below illustrate the target structure:

```json
{
  "schemaVersion": 2,
  "pluginId": "provider-openai",
  "artifact": {
    "version": "1.0.0",
    "source": "npm:@scope/provider-openai@1.0.0",
    "integrity": "sha256-..."
  },
  "desired": {
    "enabled": true,
    "configuration": {},
    "revision": 42,
    "retryNonce": 0
  },
  "lastReconciliation": {
    "code": "active",
    "sanitizedMessage": "ready"
  }
}
```

Actual state is not written to disk and exists only in runtime snapshots:

```text
installed -> pending -> activating -> active
active -> replacing -> active
active -> stopping -> installed
activating/replacing -> failed | stuck
```

After process restart, historical `activated: true` is not treated as fact; the runtime is reconstructed from the desired record.

### 3.4 Plugin author code before and after

Previously, `ctx.register()` both declared metadata and bound executable functions:

```ts
export default definePlugin({
  manifest,
  setup(ctx) {
    ctx.register('provider', 'openai', createProvider, {
      displayName: 'OpenAI',
      schema,
      defaultOptions,
    });
  },
});
```

Afterward, Manifest/descriptor is the sole metadata source; setup binds behavior and registers resources only:

```ts
export const manifest = defineManifest({
  manifestVersion: 1,
  id: 'provider-openai',
  contributes: {
    provider: [
      {
        id: 'openai',
        displayName: 'OpenAI',
        schema,
        defaults: defaultOptions,
        executable: true,
      },
    ],
  },
  services: {
    consumes: [],
    provides: [],
  },
});

export default definePlugin({
  manifest,
  setup(ctx) {
    ctx.bind({ type: 'provider', id: 'openai', factory: createProvider });
    ctx.defer(disposeProviderResources);
  },
});
```

This eliminates drift between Manifest and runtime registration and allows CLI/management UI to read descriptors without executing plugin code.

### 3.5 Detailed U1-U12 change list

This is the actual work breakdown for the refactor, not an abstract vision. Each after result is an observable deliverable required of the unit.

| Unit | Before | Specific changes | After result | Status |
| --- | --- | --- | --- | --- |
| U1 Contract | Manifest, schema, contribution and runtime binding mixed across `types.ts`, `manifest.ts`, `extension-point.ts`; `ctx.register()` declared metadata and behavior; schemas allowed functions | Add `contract/manifest.ts`, `plugin.ts`, `service-token.ts`, `contribution.ts`, `schema.ts` and `ServiceToken<T>`; separate descriptors from bindings; unify default merge and options validation; derive full IDs from Manifest ID; turn old `manifest.ts` into a compatibility export | All declarations readable and validatable without setup; missing, extra, duplicate or mismatched bindings fail before publication; contract supports JSON round-trip | **Completed `9bef982`** |
| U2 Runtime | Runtime relied on `LoadedPlugin`, optional `teardown()` and Registry Maps; timeout was only `Promise.race` | Add `runtime/effect-scope.ts`, `service-graph.ts`, `fiber.ts`, `operation.ts`; move loader/snapshot into runtime boundary; EffectScope reverse cleanup, Fiber owns generation and AbortController, ServiceGraph owns lightweight scope context | Every generation, resource, service and child scope has one owner; timed-out tasks lose publication rights; uncooperative tasks can become `stuck` without blocking others | **Completed `55266b1`** |
| U3 Supply and state | Source, installer, integrity, catalog and state scattered; persisted `loaded/activated/status/rollbackVersion`; lock export only | Reorganize as `supply/*`; retain source/integrity/staging/scripts-disabled safety; add source/candidate two-stage authorization; use Manifest ID + revisioned desired state; add legacy migration, lock apply/reconcile and orphan artifact cleanup; replace custom semver with Bun | Installation commits immutable artifacts and desired state without executing runtime; restart reconstructs from desired state; expected revision conflicts do not lose updates; persisted state contains no false runtime facts | **Completed `12046ca`** |
| U4 Manager | Install/load/activate/update each owned partial transactions; dependencies did not gate activation; events polled from an in-memory array | Add `manager/desired-state.ts`, `dependency-graph.ts`, `reconciler.ts`, `candidate.ts`, `snapshot.ts`, `events.ts`, `diagnostic.ts`, `writer-lease.ts` and other modules; implement single-writer loop, combined dependency graph, hidden candidates, provider-consumer closure, cutover, failed fingerprints, cursor/gap/resync, authorization and redaction | One Manager reconciles desired to actual state; candidate failure preserves old runtime; queries, waits and subscriptions recover and use permission projection | **Completed `8673f0e`** |
| U5 Facade simplification | Registry was singleton, installer, runtime, instance manager, operation store and event store; exposed `load/activate/create/start/...` | Rewrite `registry.ts` and exports; retain canonical mutation, snapshot/subscription, contribution resolution and wait/cancel; install/enable/refresh/retry/uninstall/lock APIs are thin adapters; remove singleton, generic instance, progress, short names, packed artifact and old lifecycle/controller files | Registry no longer owns duplicate Maps or business instance state; callers cannot bypass Manager to drive lifecycle | **Completed `bb047f0`** |
| U6 Nerax package acceptance | READMEs and tests centered on old Registry/instance APIs; removed declarations could remain in distribution | Update READMEs, metadata and tests; add `createFilesystemPluginRegistry()` and CJS, ESM and declaration smoke; shrink large legacy tests and lower maintainability budgets; audit removed APIs and stale modules out of artifacts | `@nerax-ai/plugin` remains one package with CJS/ESM/types; simple author path remains short; old APIs disappear at type and runtime levels | **Completed `f610a9a`** |
| U12 Final boundary | U1-U6 had not bound durable runtime identity, a complete domain, cross-generation contribution calls, persistent secret revisions and recoverable locks into one indivisible public boundary | Add `PluginRuntimeDomain`, domain path derivation, persistent secrets backend, generation-guarded `ContributionLease`, late value disposal, exact npm artifact restore, stable pending for rejected candidates, final exports and distribution smoke | One `runtimeDomainId` unifies desired/store/lease/artifact/cache/storage/settings/secrets; hosts cannot assemble half a production Registry; old generations cannot be reused | **Completed, HEAD `a5d6212`** |
| U7 Synax | CLI/server/core read singleton and call `load()` and `registry.create()`; Nerax and Synax both own provider/dispatcher lifecycle | Composition root injects production Registry; add serializable `PluginAdminService`; CLI/Web/agent/HTTP share one authorized control plane; Synax creates/manages provider/dispatcher/endpoint/API values through leases; complete bootstrap, secret revision, static route revocation and shutdown ordering | Online clients no longer create local Manager; Synax solely owns product operation/status/health; runtime domains share no implicit global state | **Completed, HEAD `7ab9390`** |
| U8 Cortx | Server/TUI use singleton; runtime/TUI cross-cast Registry types; generic instances hold session/run/TUI values | Define Cortx + Synax contribution union; add `ProjectDomain` and standalone/embedded/remote topology; host scopes for session/run/continue/sub-agent; Server uses shared management service; TUI atomically swaps command/renderer candidates and removes incomplete keybind/region contributions | Cortx manages application/session/run/sub-agent/TUI lifecycles; remote clients create no local writer; abort, completion and destruction close scopes by ownership | **Completed, HEAD `4608c9c`** |
| U9 Synax plugins | Six historical plugin paths duplicated schema, display data and factories through `ctx.register()`; `provider-ai-sdk` had no retention value | Retain/migrate five published plugins: two endpoints, three providers; Manifest holds stable ID, schema, defaults, secrets and executable descriptors; setup binds only factories; remove `provider-ai-sdk`; OpenAI Responses `response.completed` outputs complete Response and output items | Five plugins' metadata no longer drifts from runtime; bad bindings fail before activation/publication; packed consumer verifies terminal protocol shape; package contract, pack and behavior tests pass | **Completed, HEAD `5749327`** |
| U10 Cortx plugins | `workspace-tools` seven tools, file/command capabilities and host grants lacked a complete declaration–authorization–revocation path | Manifest declares seven descriptors and filesystem/shell/write capabilities; setup only binds; missing grant means zero setup calls; revocation closes affected scopes; add process-tree termination, tarball allowlist, clean consumer and declaration verification | `workspace-tools` is a reference plugin for declarative descriptors, privileged capability, scope cleanup and external process ownership | **Completed, HEAD `1f933b7`** |
| U11 Integration and release | Integration test duplicated `INLINE_PLUGIN_MANIFESTS`; workspace/file aliases could hide real package dependencies; versions lacked an aligned breaking release chain | Remove duplicate Manifests; archive five repositories and consumer fixture at exact commits; retain/audit original lock, rewrite only cross-repository `workspace/file/link` resolutions to reviewed tarballs; use frozen build lock; build, pack and immediately publish 20 `0.2.0` tarballs in Nerax → Synax → Cortx → plugin repositories order | Package names bind repository and directory; root/private workspace, Manifest, route/path, fixture, harness, frozen Registry downloads and terminal protocol fail closed; clean consumer completes smoke, declaration compile and digest proof | **Completed, HEAD `f6a6dec`** |

### 3.6 Completed commit overview

The commits below are the implementation/release inputs actually used for this packed release proof; later documentation-only commits do not change verified artifact bytes.

| Repository             | Implementation/release input commit | Final verification | Main result                                                                                          |
| ---------------------- | -------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Nerax                  | `a5d6212`            | plugin `145/145`, repository-wide `255/255`, lint, build, distribution and static audit     | U1-U6 + U12; one complete runtime domain, thin Registry, host-owned contribution lease; root workspace `0.2.0`   |
| Synax                  | `7ab9390`            | `201/201`, five-package gate                                              | `PluginAdminService`, secure transport, host-owned provider/dispatcher/endpoint/API values          |
| Cortx                  | `4608c9c`            | focused `35/35`, dogfood `2/2`, repository-wide `743/743`, six-package gate         | `ProjectDomain`, Runtime/Server/TUI scopes, stable sibling-workspace lockfile                       |
| Synax Plugins          | `5749327`            | `53/53`, five-package pack/activation gate                                        | Five retained plugins completed declarative descriptor/binding, DNS pinning, full Responses stream terminal and distribution migration    |
| Cortx Plugins          | `1f933b7`            | `55/55`, workspace-tools pack/activation gate                             | `workspace-tools` grant, revocation, process and package lifecycle for seven tools                                       |
| Synax Integration Test | `f6a6dec`            | `49/49`, 20-artifact packed consumer, runtime smoke, declaration compile | Exact commit → audited frozen build lock → incremental registry → frozen consumer → digest/promotion evidence |

#### 3.6.1 Final packed release proof evidence

The final proof used Bun `1.3.14` and these actual input commits:

| Repository             | Full commit                                |
| ---------------------- | ------------------------------------------ |
| Nerax                  | `a5d62128e39aa2d77b926376b9d6d52c0f238fe2` |
| Synax                  | `7ab93909f590df92bac55dc10431d36c76568929` |
| Cortx                  | `4608c9ca505498ebab51880bc33c3411a6f3b5c6` |
| Synax Plugins          | `574932777266d5d4846822ec6360a83e411a67cd` |
| Cortx Plugins          | `1f933b70c4b54b688ee50832dd5bd652bdaab5c1` |
| Synax Integration Test | `f6a6dec047447eb2a2fbd16732cacc696a2309d7` |

Audited build lock SHA-256 values generated and used frozen for each source repository:

| Repository     | build lock SHA-256                                                 |
| ------------- | ------------------------------------------------------------------ |
| Nerax         | `4753609cafad13ff2b563ba4865c02f78f5c31f579c785583a28bd48a195fa35` |
| Synax         | `471bd6880e01d27847e880e7eaf22dccb754576b840632ed82e9e96cd4b90a62` |
| Cortx         | `25a429c63182ef029ea88281c078a118d496c4bf3054e5d2e7b89979e659c23a` |
| Synax Plugins | `7d931f48bbaf540bc26289f46abb32d6dd864609a46596898d5998a9dce285c1` |
| Cortx Plugins | `39389688edc10b0a886801520d97e25eb61458640a2b2999251a87ccd9795725` |

Final SHA-256 values of the 20 tarballs:

| Published package                     | Version    | tarball SHA-256                                                    |
| ------------------------------------- | ------- | ------------------------------------------------------------------ |
| `@nerax-ai/storage`                   | `0.2.0` | `513c92fff42b604dbf9ca23819056d4e1dce34d2abe60d8f20065be55b8a1d56` |
| `@nerax-ai/logger`                    | `0.2.0` | `ecc106d983b0f90845557828dad9bf54bdcd82efb2825b9b607be236a8dd4b73` |
| `@nerax-ai/plugin`                    | `0.2.0` | `a41c916b1af98d230346935cb6ce1163750508dcee780a89e58b6ece15bf2160` |
| `@synax-ai/sdk`                       | `0.2.0` | `efd3c17e7a4e1a6590e8eb460d19211097c9581f57f663e3680b76c18c8f71f1` |
| `@synax-ai/core`                      | `0.2.0` | `6308c7c5f64d4e6022fa9c3213524062edce962ed32436c8e2ec84cfb6ef0d67` |
| `@synax-ai/server`                    | `0.2.0` | `0afbbbc2cc2569448991fc76bb0336fca26e2faf89fbe1732e991f1e091015ca` |
| `@synax-ai/cli`                       | `0.2.0` | `db23cca882153e5f599f94d033a9cba29908b1cffa7978c072e33ffa0ba4e6cf` |
| `@synax-ai/web`                       | `0.2.0` | `9dcae6128d92b46bfa8244854e2d92c37d70bdb06e04b1a6f4d3df524014ed0a` |
| `@cortx/sdk`                          | `0.2.0` | `408e4737013de5fa20e33bf21b15dea7c82189c18a29f4cb3c1ebbaba39d6d14` |
| `@cortx/core`                         | `0.2.0` | `f92920db8a3db258280e9a6371632e36e2edd38712a0cfa06c4e528312593a18` |
| `@cortx/store`                        | `0.2.0` | `e595f00f5079b8fee1162fbf2c800c81d89bebcb84f5c200b2cc1cda1cf47b18` |
| `@cortx/runtime`                      | `0.2.0` | `c22ce9f61048c1cd61f519afa47be3186b6e4f60d97e83f9ac3c5dbe989bf7a1` |
| `@cortx/server`                       | `0.2.0` | `82e018828b2824f73511c623a1bc063574733b9313031edecbf30e78ccca95d8` |
| `@cortx/tui`                          | `0.2.0` | `abbcfeddc988d096727da3714c8d4e137a7856a745bd6c8bd44c9f4514113fd5` |
| `@synax-ai/endpoint-anthropic`        | `0.2.0` | `ef9d4259e9e12e05bbc57dd195cb042c8321a802247e8d482cf02328d67cfc07` |
| `@synax-ai/endpoint-openai`           | `0.2.0` | `ea8c697af7b2f9d97419fe5c3274fcde027de919221fab7cf2ed121372988eec` |
| `@synax-ai/provider-anthropic`        | `0.2.0` | `d0432faccf48e6a477b5ef10e402f43ae068a3f710e9d0b45f0537fbf2696512` |
| `@synax-ai/provider-openai-chat`      | `0.2.0` | `ce2547adced44f17ef07f5aefff83720940aa88708004be4849faf03a4219146` |
| `@synax-ai/provider-openai-responses` | `0.2.0` | `dd937f5eb624f169ffba68de456eccc3f3364b4811febdbc557a0144ab5e5649` |
| `@cortx-ai/workspace-tools`           | `0.2.0` | `641ace50feda2b540feb987a17c6cc6ac90bdcf3b763b8c55fed0824f268f237` |

Consumer and harness binding evidence:

- consumer fixture SHA-256: `24b946bfd9031b568b4204342982151e5882e64dc21c0b53e8b2f7a281142782`
- consumer `package.json` SHA-256: `6d9c26ee7f8fc5e3055fc1eacdf8ce9856ab9ed5bf23fc8ba3a18e90b4e367bb`
- frozen consumer lock SHA-256: `01c0c448a7ee72180360245fdc881bdbde9267c0cbe4cfd5f003d649fbed58b8`
- executed harness tree SHA-256: `9bbe16e7b88ee06dc221443931c322c5e79a50fa352d4a31554717001e48eca7`
- Evidence files: `synax-integration-test/.artifacts/u11-release/artifact-report.json`, `synax-integration-test/.artifacts/u11-release/release-inputs.json`

The U1-U6 foundation commits retain reviewable history for each step; U12 and U7-U11 completed final public boundaries and cross-repository migration. U5 reduced the codebase by a net 6,987 lines relative to the beginning of that unit, removing duplicate old Registry, generic instance and lifecycle/controller paths.

### 3.7 Completed U1 code changes

These changes were completed in commit `9bef982` and passed U1-scoped verification. This intermediate account shows how the final structure developed from the frozen baseline; §3.5, §3.6 and §21 describe the final cross-repository state.

| File | Before | Change |
| --- | --- | --- |
| `contract/manifest.ts` | All Manifest validation lived in top-level `manifest.ts` | Own Manifest V1, structured issue codes and combined service/contribution/schema validation |
| `contract/service-token.ts` | No runtime service declaration contract | Add typed tokens and serialization/duplicate validation for required/optional/provided |
| `contract/contribution.ts` | Contribution metadata mixed with factory registration | Add canonical contribution IDs, descriptor normalization, binding validation and factory invocation |
| `contract/schema.ts` | Schema could contain `condition`/`validate` functions and could not reliably serialize | Use JSON-only field constraints and unify default merge, secret marking and options validation |
| `contract/plugin.ts` | Only old `definePlugin`/`ctx.register` path | Add declarative plugin context, `ctx.bind`, binding collection and contract helpers |
| `types.ts` | Defined Manifest, schema, runtime, instance and other types centrally | Begin re-exporting from `contract/*`, reducing duplicate type owners |
| `manifest.ts` | Contained full implementation directly | Re-export from `contract/manifest.ts`, preserving existing import paths |
| `extension-point.ts` | Full contribution ID used source-derived `packageName` | Use `manifest.id/contributionId`; source slot remains private artifact information |
| `devkit.ts` | Scaffold generated `ctx.register()` | Generate Manifest descriptor + `ctx.bind()`; retain define/scaffold/docs/fixture paths |
| `index.ts` | Did not export new contract primitives | Begin exporting ServiceToken, descriptor, binding, schema validation and declarative plugin API |
| U1 tests | No independent service token or options validation tests | Add `plugin-service-token-contract.test.ts`, `plugin-options-validation.test.ts` and update Manifest/devkit/catalog assertions |

U1 verification evidence:

- Five focused test files: 45 pass, 0 fail.
- `bun test packages/plugin/test`: 212 pass, 0 fail; pre-refactor baseline was 201.
- `bunx tsc -b packages/plugin --pretty false`: passed.
- `bun run build`: storage, logger and plugin all passed.
- Maintainability and `git diff --check`: passed.
- Generated declarations contain neither Proxy injection nor public function-valued schema `condition`/`validate`.

U1 deliberately retained the old Registry's internal `ctx.register()` execution path for later U2-U5 migration and removal; the new declarative binding contract was already active. This was not a final decision to retain a compatibility layer.

### 3.8 Completed U2 code changes

| File | Before | Change |
| --- | --- | --- |
| `runtime/effect-scope.ts` | Cleanup depended mainly on optional plugin `teardown()` with no unified resource owner | Add tree-shaped `EffectScope`; children close before parents, effects clean up LIFO, one failure does not block others, and late resources are released immediately |
| `runtime/service-graph.ts` | Manifest had no service dependency graph actually gating runtime | Add graph with owner, generation and scope; missing required service keeps setup pending, optional service does not block; provider revocation precisely notifies consumers |
| `runtime/operation.ts` | Timeout was only `Promise.race`; underlying work could continue writing state after return | Add operation handles, unified AbortSignal, timeout/cancel/supersede/shutdown/provider-loss reasons, cleanup grace and late settlement; explicitly return `stuck` for uncooperative tasks |
| `runtime/fiber.ts` | Registry Maps and `LoadedPlugin` implicitly owned plugin runtime | Add Fiber state machine and generation guard; stage services and contributions during setup and publish once successful; revoke consumers before releasing provider and effects on stop |
| `runtime/loader.ts`, `runtime/snapshot.ts` | Top-level loader/snapshot implementations were separate from runtime ownership boundary | Move real implementation to `runtime/`; retain temporary forwarding files for U5 to remove |
| U2 tests | No independent proof of scope ownership, service revocation, generation invalidation and uncooperative cancellation | Add four test files covering cleanup order, aggregate errors, service gating, provider-consumer revocation, Fiber publication, timeout, late acquisition and `stuck` isolation |

Key U2 behavior difference:

```text
Before: Promise.race timeout -> caller receives failure -> original task may still finish and publish an old result
After: operation timeout -> same signal aborts -> generation revoked -> late result has no publication rights -> mark stuck after cleanup grace
```

U2 verification: 230 plugin tests, 340 repository-wide tests, lint, build, maintainability, Prettier and `git diff --check` all passed.

### 3.9 Completed U3 code changes

| File | Before | Change |
| --- | --- | --- |
| `supply/state-store.ts` | `InstalledPluginState` keyed by source/package name and persisted runtime fields such as `loaded/activated/status` | Add `DesiredPluginState` keyed by `manifest.id`; each commit uses `expectedRevision` CAS; disk contains only recoverable source/artifact/enabled/configuration/retryNonce facts; old runtime fields remain only in a temporary process overlay |
| `supply/installer.ts` | Acquisition, dependency preparation, integrity, publication and state commit scattered through Registry/controllers | Establish source authorization → acquire → inspect/integrity → candidate authorization → preparation → recheck → publish → revision commit; reclaim published artifacts if commit loses a race |
| `supply/preflight.ts` | Permissions mostly checked at Manifest level without separate source and preparation-tool policy boundaries | Add two-stage source/candidate authorization; authorize source before any network/file I/O; executable preparation requires explicit authorization and a trusted or integrity-pinned tool |
| `supply/lock.ts` | Lock could be exported but not restored to a state root | Add create/export/apply/reconcile; one revision can express install/update/enable/disable/remove/pending; apply to a fresh state root without incorrectly reusing the source lock revision for target CAS |
| `supply/integrity.ts` | Top-level implementation loosely coupled to installation transaction | Move into supply; validate before and after candidate preparation; declaration or artifact drift fails before publication |
| `supply/catalog.ts`, `supply/source/*` | Catalog/source logic scattered across top-level modules | U3 moved it into supply boundary; U5 removed top-level `catalog.ts` and retained only a stable top-level `source.ts` re-export |
| `compatibility.ts` | Self-maintained semver parsing and comparison | Consolidate on Bun semver and Manifest compatibility checks, removing duplicate parsing |
| `state.ts` | File/memory stores directly saved mixed state | Revisioned supply store adapter; atomically migrate legacy package-name state to Manifest-ID state without partially overwriting old files on failure |
| `registry.ts` | `exportLock()` was one-way | U3 added `applyLock()` adapter; U5 made it a Manager-backed desired mutation in the new Registry facade |
| U3 tests | No independent evidence for revision CAS, lock apply, two-stage source/candidate authorization and migration | Add three test files covering stale revisions, atomic migration, fresh-root lock, source-less pending persistence, no implicit network discovery, preparation authorization and artifact reclaim |

Key U3 transaction difference:

```text
Before: installation directly changes records internally; callers can overwrite each other; locks can be viewed but not restored
After: all desired mutations carry expectedRevision; conflicts reject explicitly; lock apply commits the difference in one revision; a failed post-publication CAS reclaims the candidate artifact
```

U3 verification: three focused test files, 15 pass; 245 plugin tests and 355 repository-wide tests; lint, build, maintainability, Prettier and `git diff --check` all passed.

The temporary runtime overlay retained at U3 was removed in U5. Secret configuration still persists only redacted results; real secrets must be injected from the host's secret store/reference during runtime assembly. `[redacted]` must not be treated as the actual value.

### 3.10 Completed U4 Manager changes

U4 was committed as `8673f0e feat(plugin): add serialized reconciliation manager`, covering 27 files and `+4126/-105`. It split the control plane into single-responsibility modules rather than merely adding one large Manager:

| File | Before | After |
| --- | --- | --- |
| `manager/reconciler.ts` | Multiple public lifecycle entry points each queued and changed state | One explicit `PluginManager` serializes mutation, reconcile, snapshot, subscription, operation and shutdown |
| `manager/reconcile-engine.ts` | Install/load/activate/update each owned part of a transaction | Compute and execute reconciliation from desired state, dependencies, policy and runtime generation |
| `manager/dependency-graph.ts` | Package dependencies did not drive activation; service dependencies did not exist | Build combined package + service graph and output topological order, cycles, blockers and reverse consumer closure |
| `manager/candidate.ts` | Plugin setup results directly entered the active Map | `HiddenCandidate` validates Manifest descriptor, binding, permissions and readiness before publication |
| `manager/replacement.ts` | Cutover boundary between old and new runtime was incomplete | Handle consumer closure before cutover when provider changes; failure classification determines old-runtime retention or degraded diagnostic |
| `manager/operation.ts` | Lifecycle methods returned `void` or stored one mutable operation per plugin name | Mutations create handles with stable IDs, query/wait/cancel and five distinct terminal outcomes |
| `manager/snapshot.ts` | Queries assembled multiple Registry Maps and persisted flags | Snapshot includes desired revision, actual state, generation, operation and event watermark, with permission projection |
| `manager/events.ts` | Callers polled a bounded event array | Global cursor, per-subscriber bounded queues, future/overflow gaps, close and concurrent `next()` protection |
| `manager/diagnostic.ts`, `terminal-summary.ts` | Errors could be scattered as strings in state and events | Structured code/message/retryable and consistent redaction at all observation/persistence boundaries |
| `manager/writer-lease.ts` | Multiple processes could write the same namespace | Writer lease with heartbeat, stale detection, PID reuse protection, symlink rejection and owner token verification |
| `runtime/service-graph-types.ts`, `service-graph.ts` | Service bindings could only be revoked under the old owner | Cutover transfers binding ownership to the new Fiber; stopping the old Fiber does not wrongly revoke the new binding |

Issues found during U4 review were fixed before commit:

- Bindings returned by loaders must be checked for real drift against Manifest descriptors.
- An operation is `succeeded` only when the target generation reaches its desired active, installed or absent state; dependency blocking is `pending`, while failure, noncooperation and cancellation are `failed/stuck/cancelled` respectively.
- Provider replacement closure includes active consumers and newly enabled consumers still pending.
- After cutover, binding ownership belongs to the new Fiber; closing the old Fiber does not leak or wrongly revoke it.
- Updating terminal diagnostics does not increment desired revision, avoiding a new desired state merely from recording a result.
- Interval reconciliation coalesces backlog so slow setup does not accumulate unbounded tasks.
- Snapshots contain operation results so callers can recover queries by ID after losing a handle.
- `close()` cancels unfinished operations, stops runtime, closes the root scope and releases the lease.

Final U4 verification: 33 focused Manager tests, 277 plugin tests and 388 repository-wide tests passed; lint, build, maintainability, Prettier and `git diff --check` passed.

### 3.11 Completed U5 breaking simplification

U5 was committed as `bb047f0 refactor(plugin): replace registry with manager facade`, covering 44 files and `+1265/-8252`. This was the clearest reduction in the round.

#### Production code actually removed

| Removed | Former responsibility | Ownership after removal |
| --- | --- | --- |
| `lifecycle.ts`, `lifecycle/controller.ts`, `lifecycle/instance.ts` | Generic product instance create/start/stop/health/reconfigure/destroy | Hosts such as Synax/Cortx |
| `lifecycle/events.ts` | In-memory lifecycle event recorder | `manager/events.ts` cursor subscription |
| `registry-activation.ts` | Imperative activate/deactivate/unload/uninstall | Manager reconciliation + desired mutation |
| `registry-installation.ts` | Install/load mixed source, artifact, setup and state | `supply/*` + `PluginManager` |
| `registry-lifecycle.ts` | Forwarded numerous Registry Maps/controllers through getters | No replacement; remove intermediate layer |
| `registry-runtime.ts` | LoadedPlugin, extension Maps, short names and runtime replacement | `Fiber`, candidate repository, Manager snapshot |
| `registry-config.ts` | Singleton config key | No replacement; unnecessary after singleton removal |
| Top-level `catalog.ts`, `state.ts` | Old catalog/state implementation and runtime flags | `supply/catalog.ts`, `supply/state-store.ts` |
| Top-level `runtime-loader.ts`, `runtime-snapshot.ts` | U2 temporary forwarding files | `runtime/loader.ts`, `runtime/snapshot.ts` become sole implementations |

#### Production code actually added or rewritten

| File | Purpose |
| --- | --- |
| `registry.ts` | Rewritten as thin host facade; no longer keeps loaded/extensions/instances/events/operations Maps |
| `runtime/candidate-repository.ts` | Stores inline candidates centrally and injects external artifact loading through a narrow interface |
| `runtime/filesystem-candidate.ts` | Loads candidate modules from immutable filesystem artifacts |
| `supply/filesystem-source.ts` | Prepares file/npm/GitHub sources into immutable artifacts and desired records without executing runtime |
| `registry-utils.ts` | Removes old serialized queue and timeout helpers, retaining only 16 lines of narrow `shortHash/stableJson` helpers |
| `index.ts` | Removes singleton, generic instance, lifecycle and packed artifact exports; exposes new contract/runtime/manager/supply boundaries |

#### Actual Registry public surface changes

```text
Before:
PluginRegistry<TTypes, TFactoryMap>
  static getInstance/getExistingInstance/reset
  load/activate/deactivate/unload
  create/reinitialize/start/stop/health/reconfigure/destroy
  listInstances/getInstance/getPluginOperation/listLifecycleEvents
  install/register/enable/disable/uninstall/exportLock

After:
PluginRegistry
  start/close
  mutate/snapshot/subscribe/resolveContribution
  queryOperation/waitOperation/cancelOperation
  register/install/enable/disable/configure/refresh/retry/uninstall
  exportLock/applyLock
  listCatalog/getCatalogEntry/inspectSource/checkVersion
```

Named methods are not a second state machine: `install/enable/refresh/...` all ultimately become `manager.mutate()`; accepted results return the same kind of operation handle. `start()`/`close()` now start and close Manager, not a generic product instance.

U5 also removed large tests for the old architecture: `plugin-registry.test.ts`, `plugin-lifecycle.test.ts`, `plugin-instance-lifecycle.test.ts`, `plugin-lifecycle-timeout.test.ts` and `plugin-operations.test.ts`; it added `plugin-registry-facade.test.ts` for the thin facade. Plugin tests shrank to 103 by removing coverage of deleted duplicate behavior, and all 213 repository-wide tests, lint, build, maintainability, Prettier and `git diff --check` passed.

### 3.12 Completed U6 package-level acceptance

U6 was committed as `f610a9a docs(plugin): verify runtime foundation distribution`; the following changes passed full acceptance:

| File | Before | Workspace change |
| --- | --- | --- |
| `src/host.ts` | Host manually assembled storage, store, candidate loader, source and Registry | Add `createFilesystemPluginRegistry()` as default filesystem composition root while retaining advanced explicit injection |
| `src/index.ts` | No convenience composition root exported | Export factory and `FilesystemPluginRegistryOptions` |
| `packages/*/package.json` | Declared `"type": "module"`, conflicting with `.js` CommonJS output | Remove the field while distinguishing `require: index.js` and `import: index.mjs` in exports |
| Root `package.json` `lint` | `tsc -b` rewrote ESNext `.js` into `dist` after Rollup generated CJS | Use per-package `tsc -p ... --noEmit` so type checking no longer modifies or damages distribution artifacts |
| `test/plugin-distribution.test.ts` | Removed APIs were not verified against final dist | Add Node CJS, Node ESM, generated declaration compilation, old singleton/instance API compile failure and stale-declaration absence smoke; output child stdout/stderr on failure |
| `README.md`, `packages/plugin/README.md`, `docs/README.md` | Documentation still centered on singleton, load and instance lifecycle | Rewrite around Manager/desired-state/host-owned lifecycle and link this comparison document |
| `scripts/check-maintainability.ts` | High budgets retained for two already removed large legacy tests | Remove obsolete budgets without relaxing thresholds to accommodate complexity |

U6 was verified in an order exposing artifact overwrite issues:

```text
bun run clean
bun run build
bun run lint
bun test packages/plugin/test/plugin-distribution.test.ts
bun test packages/plugin/test
bun test
git diff --check
```

Results: three distribution smoke tests, 106 plugin tests and 216 repository-wide tests all passed; type checking, maintainability, Prettier and diff check passed.

## 4. Overall architecture before and after

### 4.1 Before

The original `PluginRegistry` combined several responsibilities:

```mermaid
flowchart TB
  Caller["Synax / Cortx / CLI / Server"] --> Singleton["PluginRegistry singleton or constructor"]
  Singleton --> Install["InstallationController"]
  Singleton --> Activate["ActivationController"]
  Singleton --> Instances["PluginInstanceController"]
  Singleton --> Catalog["PluginCatalog"]
  Singleton --> Events["LifecycleEventRecorder"]
  Install --> LifecycleContext["PluginLifecycleContext getter forwarding"]
  Activate --> LifecycleContext
  LifecycleContext --> Persisted["Persisted loaded / activated / status"]
  LifecycleContext --> Maps["loaded / extensions / shortNames / instances maps"]
```

The main issue was not the number of files, but multiple owners of the same facts:

- Whether a plugin was active appeared in both persisted state and the `loaded` Map.
- Contribution metadata came from both Manifest and setup `ctx.register()`.
- Both Nerax and the host maintained product instance state.
- Installation, loading, activation and updates each had their own partial transaction boundaries.

### 4.2 After

```mermaid
flowchart TB
  Host["Host composition root"] --> Registry["Thin Registry facade"]
  Registry --> Manager["Single-writer Manager"]
  Manager --> Desired["Revisioned desired state"]
  Manager --> Supply["Supply chain"]
  Manager --> Runtime["Fiber candidate runtime"]
  Runtime --> Effects["EffectScope"]
  Runtime --> Services["Scoped ServiceGraph"]
  Contract["Manifest / descriptors / tokens / schemas"] --> Supply
  Contract --> Runtime
  Manager --> Observation["Snapshot / wait / subscribe"]
  Host --> HostScopes["Host-owned application/session/run scopes"]
  HostScopes --> Runtime
```

Afterward, each area owns one authoritative set of facts:

| Area          | Sole responsibility                                              |
| ------------- | ----------------------------------------------------- |
| `contract/`   | Declares what a plugin is, its dependencies and contributions, and how to validate it          |
| `supply/`     | Turns a source into a validated, traceable, immutable installation artifact        |
| `runtime/`    | Executes one plugin generation and owns its resources, services and scopes |
| `manager/`    | Continuously reconciles persisted desired state into actual runtime state                |
| `registry.ts` | Exposes a narrow control plane without copying Manager state                     |
| Host          | Creates and manages product instances, health, operations, sessions and run lifecycles    |

## 5. Package and directory structure changes

### 5.1 Before

Source was largely flat under `packages/plugin/src/`:

```text
packages/plugin/src/
├── types.ts
├── manifest.ts
├── state.ts
├── catalog.ts
├── permissions.ts
├── compatibility.ts
├── extension-point.ts
├── registry.ts
├── registry-lifecycle.ts
├── registry-installation.ts
├── registry-activation.ts
├── registry-runtime.ts
├── lifecycle/controller.ts
├── lifecycle/instance.ts
├── lifecycle/events.ts
├── source/*
└── other installer, integrity, snapshot and devkit files
```

### 5.2 After

Still one published package, internally reorganized by responsibility:

```text
packages/plugin/src/
├── contract/
│   ├── contribution.ts
│   ├── manifest.ts
│   ├── plugin.ts
│   ├── schema.ts
│   └── service-token.ts
├── supply/
│   ├── catalog.ts
│   ├── filesystem-source.ts
│   ├── installer.ts
│   ├── integrity.ts
│   ├── lock.ts
│   ├── preflight.ts
│   ├── source/
│   └── state-store.ts
├── runtime/
│   ├── candidate-repository.ts
│   ├── effect-scope.ts
│   ├── fiber.ts
│   ├── filesystem-candidate.ts
│   ├── operation.ts
│   ├── service-graph-types.ts
│   ├── service-graph.ts
│   ├── loader.ts
│   └── snapshot.ts
├── manager/
│   ├── candidate.ts
│   ├── dependency-graph.ts
│   ├── desired-state.ts
│   ├── diagnostic.ts
│   ├── events.ts
│   ├── operation.ts
│   ├── reconcile-engine.ts
│   ├── reconciler.ts
│   ├── replacement.ts
│   ├── runtime-record.ts
│   ├── snapshot.ts
│   ├── terminal-summary.ts
│   ├── types.ts
│   └── writer-lease.ts
├── host.ts
├── registry.ts
└── index.ts
```

This does not mechanically split one package into four. The directories are internal ownership boundaries; private files may be combined according to code size, but responsibilities must not be concentrated back into Registry.

## 6. Registry changes

### Before

Previously `PluginRegistry` simultaneously held:

- A static global instance.
- Installation and activation controllers.
- `loaded`, `extensions`, `shortNames`, `instances` Maps.
- Plugin and instance operations.
- A lifecycle event array.
- A generic instance controller.
- Catalog and state store.

Public methods included:

```ts
PluginRegistry.getInstance();
PluginRegistry.getExistingInstance();
PluginRegistry.reset();

registry.install(source);
registry.load(source);
registry.enable(id);
registry.activate(id);
registry.deactivate(id);
registry.unload(id);
registry.disable(id);
registry.uninstall(id);

registry.create(type, ref, instanceId, options);
registry.reinitialize(instanceId, options);
registry.start(instanceId);
registry.stop(instanceId);
registry.health(instanceId);
registry.reconfigure(instanceId, options);
registry.destroy(instanceId);
```

### After

Registry retains three kinds of capability:

1. **Submit control-plane commands**: source installation, desired enabled state, configuration, refresh, retry and lock apply.
2. **Read authoritative state**: query, snapshot and operation outcome.
3. **Observe state changes**: wait or bounded subscription.

The following old APIs were removed entirely:

- `PluginRegistry.getInstance()`
- `PluginRegistry.getExistingInstance()`
- `PluginRegistry.reset()`
- eager `load()`
- generic `create()`
- `listInstances()` and `getInstance()`
- `reinitialize()`
- generic instance `start(instanceId)`, `stop(instanceId)`, `health(instanceId)`, `reconfigure(instanceId)`, `destroy(instanceId)`
- `getPluginOperation()` old in-memory object model
- returning only an in-memory array `listLifecycleEvents()`

The actual public Registry surface is:

```ts
await registry.start(); // Start Manager, not a product instance

const mutation = await registry.install(source, { enabled: true });
if (mutation.accepted) {
  const outcome = await mutation.operation.wait();
}

const snapshot = await registry.snapshot();
const subscription = await registry.subscribe({ afterCursor: snapshot.watermark });
const lease = await registry.resolveContribution(pluginId, type, contributionId);
const value = await lease.invoke(options, hostContext);

await registry.close();
```

Also retained: `register/enable/disable/configure/refresh/retry/uninstall/exportLock/applyLock/listCatalog/getCatalogEntry/inspectSource/checkVersion`. These are thin entry points for desired mutations, supply-chain queries or catalog queries; they do not own another lifecycle state machine.

## 7. Plugin identity changes

### Before

Previously source first derived a `packageName` used for:

- state store key.
- loaded Map key.
- Full extension ID: `${packageName}/${id}`.
- Logger and storage namespaces.

A `shortNames` map also permitted lookup by contribution ID alone; on conflict, the first registration was retained and a warning logged.

This caused two problems:

1. The same Manifest installed from different sources could acquire different public identities.
2. Short-name results depended on registration order and were unsuitable as stable control-plane identifiers.

### After

- `manifest.id` is the sole plugin identity for Manager, the dependency graph, ServiceGraph and contribution references.
- The source-derived name is only a private artifact slot, not part of the public ID.
- The full contribution ID is fixed as `pluginId + contributionId`.
- Duplicate `manifest.id` in the same state namespace fails before desired state is committed.
- Short-name resolution was entirely removed.

## 8. Plugin declaration and contribution changes

### Before

Manifest could declare `contributes`, but setup could redeclare display information, schema and defaults at runtime:

```ts
ctx.register('provider', 'openai', createProvider, {
  displayName: 'OpenAI',
  description: 'OpenAI provider',
  schema,
  defaultOptions,
});
```

Manifest metadata and runtime registration could therefore drift. Instance creation only merged defaults and did not actually perform unified schema validation.

### After

Manifest or inline descriptor is the sole authority for metadata:

```ts
const descriptor = {
  manifestVersion: 1,
  id: 'provider-openai',
  contributes: {
    provider: [
      {
        id: 'openai',
        displayName: 'OpenAI',
        schema,
        defaultOptions,
        executable: true,
      },
    ],
  },
};
```

Setup binds only declared executable behavior; the actual API is:

```ts
setup(ctx) {
  ctx.bind({ type: 'provider', id: 'openai', factory: createProvider });
}
```

The constraints are:

- Descriptor missing a binding: activation fails.
- Binding without a descriptor: activation fails.
- Duplicate bindings for one ID: activation fails.
- Binding type differs from descriptor: activation fails.
- Runtime must not redeclare metadata such as name, schema or defaults.
- Options are merged with defaults and validated before being passed to the host factory.

## 9. Persisted state changes

### Before

Previously `InstalledPluginState` stored distribution, desired and actual runtime state together:

```ts
interface InstalledPluginState {
  id: string;
  packageName: string;
  version: string;
  manifest: PluginManifest;
  source?: PluginSourceDescriptor;
  integrity?: string | Record<string, unknown>;
  enabled: boolean;
  loaded: boolean;
  activated: boolean;
  status: 'installed' | 'enabled' | 'loaded' | 'activated' | 'disabled' | 'failed';
  lastError?: string;
  rollbackVersion?: string;
}
```

The problem is that `loaded`, `activated` and `status` can remain after a process crash even though the actual in-memory runtime no longer exists.

### After

Persistence stores only recoverable facts:

- Plugin canonical ID.
- Source, version, integrity and Manifest.
- Desired enabled state.
- Desired configuration.
- catalog desired revision.
- retry nonce.
- Redacted terminal summary of the last reconciliation.

The following fields were removed:

- `loaded`
- `activated`
- Persisted runtime lifecycle `status`
- `rollbackVersion`

Actual runtime state exists only in Manager/Fiber snapshots:

```text
absent
installed
pending
activating
active
replacing
stopping
failed
stuck
```

After restart, reconcile from durable desired state instead of trusting old runtime flags.

## 10. Installation and supply-chain changes

### Retained

The following Nerax strengths relative to Cordis Core are all retained:

- Manifest V1 validation.
- Parsing and redaction of supported sources such as file, npm and GitHub.
- staging directory.
- Path escape and symlink protection.
- Integrity verification and double checking.
- Manifest permission preflight.
- host/plugin compatibility.
- catalog inspection.
- Storage, settings, secrets, cache and scoped logger.
- Dependency lifecycle scripts disabled by default.
- runtime snapshot content hash.

### Removed or replaced

| Current capability                                       | Target treatment                  | Reason                         |
| ---------------------------------------------- | ------------------------- | ---------------------------- |
| `packPluginPackage()` and `PackedPluginPackage` | Remove                    | Has a producer but no installation consumer path   |
| Custom `satisfiesRange()` parser               | Use Bun semver           | Reduce risk of maintaining incomplete semver |
| `exportLock()` only                            | Add lock apply/reconcile | Lock must restore desired state      |
| `load()` prepares dependencies, imports and sets up together       | Split into Supply and Manager    | Installation must not execute candidate runtime |

Installation completion means only that the artifact was safely committed, not that the plugin has completed setup or is active.

## 11. Dependency system changes

### Before

Manifest already permitted:

```ts
dependencies?: Record<string, string> | string[]
optionalDependencies?: Record<string, string> | string[]
```

The implementation only validated field format. Production code did not read `manifest.dependencies` to determine activation order, version gating or consumer/provider uninstall order.

### After

Dependencies have two types and authors must express them explicitly:

| Dependency                   | Meaning                                  | Blocks setup  |
| ---------------------------- | ---------------------------------------- | --------------- |
| Manifest package dependency  | A compatible version of a plugin ID must be installed and enabled | Blocks when required |
| `ServiceToken<T>` dependency | A runtime capability must exist in a visible scope    | Blocks when required |

Neither implicitly satisfies the other:

- Installing a package does not mean it already provides a service.
- A service may be provided by the host rather than another plugin package.
- When both package identity and service capability are needed, declare both.

Activation uses a combined graph:

```mermaid
flowchart LR
  A["Plugin A"] -- "Manifest dependency" --> B["Plugin B"]
  B -- "ServiceToken dependency" --> A
```

Even if each graph is acyclic separately, a combined cycle must be rejected before setup and diagnostics must retain each edge type.

## 12. Runtime resource ownership changes

### Before

The previous runtime primarily had:

- Create a `LoadedPlugin` during setup.
- Synchronously register extensions during setup.
- Optional `teardown(ctx)`.
- Registry removes entries from the extension Map.

Plugin-created listeners, timers, background tasks and child runtimes had no unified owner. The system could release them only if the plugin correctly cleaned them in `teardown()`.

### After

Three separate, compact runtime primitives were added; `Scope` is only a lightweight context owned by ServiceGraph, not a fourth lifecycle engine:

| Primitive    | Sole responsibility                                                |
| ------------ | --------------------------------------------------------- |
| Fiber        | State, configuration, dependency view and child scopes for one plugin generation |
| EffectScope  | Ownership and reverse cleanup of Context-registered resources                        |
| ServiceGraph | Service declaration, visibility, waiting, revocation and dependency gating              |

Simple plugins still need only Manifest and setup:

```ts
export default {
  manifest,
  setup(ctx) {
    ctx.defer(registerFeature(ctx));
  },
};
```

The runtime automatically creates Fiber and the root EffectScope. Only plugins needing cross-plugin services or child scopes use advanced APIs.

EffectScope guarantees:

- Owns only resources registered through Context.
- Disposers execute in reverse registration order.
- Each accepted disposer is called at most once.
- Cleanup of other resources continues if one disposer fails.
- All failures enter terminal diagnostics.
- Direct changes to process globals, external databases or remote systems are outside automatic rollback.

## 13. Timeout and cancellation changes

### Before

Previously `withTimeout()` was essentially:

```ts
await Promise.race([action(), timeoutPromise]);
```

The caller received a timeout error, but `action()` could continue running and modifying Registry, external systems or shared objects.

### After

Each lifecycle operation gets an `AbortSignal` and runtime generation:

1. Timeout, shutdown, replacement update or explicit cancellation aborts the signal.
2. Context closes immediately, preventing further resource registration or binding publication.
3. Generation guard prevents expired tasks from modifying manager-owned state.
4. Scope-owned cleanup begins.
5. Operation timeout and cleanup grace are separate budgets.
6. If cleanup does not finish within grace, the plugin becomes `stuck` without blocking reconciliation of others.

The system does not claim to forcibly terminate arbitrary in-process JavaScript. It guarantees expired tasks lose publication rights, registered resources receive a cleanup attempt, and uncooperative code is accurately marked.

## 14. Update, configuration change and HMR changes

### Before

`loadResolved()` combined:

- source staging.
- Integrity and dependency preparation.
- import runtime.
- setup candidate.
- Persisting `loaded/activated`.
- Publishing the catalog.
- Unloading the old runtime.
- Publishing new extensions.

Although these steps had some recovery logic, they had no explicit cutover barrier or model for stopping and reactivating dependent consumers.

### After

Candidate replacement follows a fixed process:

```mermaid
sequenceDiagram
  participant M as Manager
  participant S as Supply
  participant C as Candidate
  participant D as Dependents
  participant O as Old Runtime

  M->>S: acquire and commit immutable artifact
  M->>C: setup hidden candidate with AbortSignal
  C-->>M: validated bindings and readiness
  M->>M: recheck generation, dependencies and grants
  M->>D: stop consumers in reverse dependency order
  M->>O: withdraw old provider
  M->>C: publish candidate
  M->>D: reactivate eligible consumers
  M->>O: cleanup old generation
```

Failure semantics are also fixed:

- **Failure before cutover**: candidate is not published and old runtime remains active.
- **Old resource cleanup fails after cutover**: new runtime remains active, old artifact is pinned and a degraded diagnostic is recorded.
- **Candidate changed an unmanaged external system**: automatic rollback requires host-provided transaction or compensation.

The first HMR version supports explicit source refresh only. Core does not watch files; Cortx or development tools can watch externally and submit refresh commands.

## 15. Manager and reconciliation changes

### Before

Callers had to decide the call order:

```text
install -> enable -> activate
or
load
or
deactivate -> unload -> install -> activate
```

Although each packageName had a serialized queue, install, load and activate remained separate public transaction entry points.

### After

Each `runtimeDomainId` has one active Manager and writer; desired state, writer lease, artifact, runtime cache, storage, settings, secrets and cache all derive from that runtime domain:

```mermaid
sequenceDiagram
  participant Caller
  participant Registry
  participant Policy
  participant Store
  participant Manager

  Caller->>Registry: desired mutation + expected revision
  Registry->>Policy: authorize command and candidate
  Policy-->>Registry: allow or deny
  Registry->>Manager: submit authorized desired mutation
  Manager->>Store: atomically commit next desired revision
  Manager-->>Registry: accepted revision and operation handle
  Registry-->>Caller: accepted revision and operation handle
  Manager->>Manager: converge actual state
  Manager-->>Caller: query / wait / subscribe / snapshot
```

Key rules:

- Mutations can include an expected revision.
- Revision conflicts return the current redacted snapshot rather than silently overwriting another caller.
- The same accepted revision does not rerun setup.
- A failed fingerprint remains stably failed rather than entering a hot retry loop.
- Retry only after a change to desired revision, source, dependency, policy, configuration or retry nonce, or an explicit retry.
- Only explicitly transient failures may use bounded backoff.

## 16. Event and observability changes

### Before

`LifecycleEventRecorder`:

- Write events to a bounded in-memory array.
- Use random UUIDs.
- Poll using `listLifecycleEvents()`.
- No subscription, cursor, watermark or gap.
- `progress` was defined, but plugin installation and activation had no complete progress production protocol.
- Errors were converted directly to strings without a unified sanitizer.

### After

The unified event hub provides:

- A Manager-wide monotonically increasing cursor.
- Plugin generation and desired revision.
- snapshot watermark.
- `afterCursor` subscriptions.
- A separate bounded queue per subscriber.
- Explicit gap/resync signals on overflow.
- Slow or failing subscribers do not block reconciliation.
- Snapshot is authoritative state; events are incremental observation only.

Old generic progress was removed from Core. Synax/Cortx continue using their own product operation model if progress is needed.

## 17. Permission and sensitive data changes

### Before

Previously the main check was Manifest-declared permissions evaluated by a `PluginPermissionPolicy`.

Missing boundaries included:

- Who can submit install/enable/config mutations.
- Whether a plugin can provide or consume a privileged Token.
- Whether a plugin can publish or overwrite a service across scopes.
- How plugin errors, source credentials and secret configuration enter events, snapshots and diagnostics.

### After

Three policies execute independently:

1. **Mutation authorization**: whether the caller can change desired state.
2. **Manifest permission preflight**: whether permissions declared by the candidate package are allowed.
3. **ServiceToken visibility policy**: whether a plugin can provide/consume a capability and in which scope it is visible.

Denied by default:

- Undeclared privileged capabilities.
- Unauthorized cross-plugin service access.
- Publishing services to a parent scope not owned by the plugin.
- Agent, CLI, UI or server directly mutating plugin state without host authorization.

The same host-owned sanitizer covers:

- logs.
- events.
- snapshots.
- persisted terminal diagnostics.
- audit envelopes.

Secrets and credential-bearing sources must not appear in plaintext on any observation surface.

## 18. Why product instance lifecycle was removed from Core

### Before

Nerax checked whether a factory return value had these methods:

```ts
start();
stop();
health();
reconfigure();
destroy();
```

Then it created a `PluginInstance` and maintained:

- `status`
- `health`
- `currentOperation`
- `lastError`
- `createdAt/updatedAt`

This was a generic product instance model, but Synax and Cortx already maintain their own provider, endpoint, session, run, gateway and TUI domain state and operations.

### After

Nerax Core is responsible only for:

- Finding and validating contribution descriptors.
- Returning a factory binding matching the descriptor.
- Providing host child scopes.
- Notifying and closing related scopes when the plugin runtime is revoked.

The host owns the actual value lifecycle:

| Host  | Objects it owns                                            |
| ----- | --------------------------------------------------------- |
| Synax | provider, dispatcher, endpoint, API, state, operations and health     |
| Cortx | application, session, run, continue, sub-agent, TUI value |

Replace the old value only after the candidate value is successfully created; close the old host scope on removal or replacement.

## 19. Actual disposition of pre-refactor files

| Pre-refactor file or area | Ownership after | Action performed |
| --- | --- | --- |
| `types.ts` | `contract/*` and narrow public types | Split; removed instance/lifecycle product types |
| `manifest.ts` | `contract/manifest.ts` | Retained Manifest V1; added service and descriptor validation |
| `extension-point.ts` | `contract/contribution.ts` | Changed to descriptor + binding + options validation |
| `source/*` | `supply/source/*` | Retained behavior and moved it |
| `integrity.ts` | `supply/integrity.ts` | Retained and added characterization tests |
| `permissions.ts` | `supply/preflight.ts` and manager policy | Split permission preflight from runtime authorization |
| `compatibility.ts` | `supply/preflight.ts` | Removed custom semver evaluator and switched to Bun |
| `dependency-installer.ts`, `bun-installer.ts` | `supply/installer.ts` | Retained safety policy and narrowed interfaces |
| `state.ts` | `supply/state-store.ts`, `manager/desired-state.ts` | Removed runtime flags; added revision/retry/summary |
| `catalog.ts` | `supply/catalog.ts` and manager snapshot join | Catalog no longer owns runtime truth |
| `runtime-loader.ts`, `runtime-snapshot.ts` | `runtime/loader.ts`, `runtime/snapshot.ts` | Retained safe loading and content hash |
| `registry-runtime.ts` | `runtime/*`, `manager/candidate.ts` | Replaced with Fiber, EffectScope and hidden candidate |
| `registry-installation.ts` | `supply/*`, `manager/reconciler.ts` | Removed eager load; separated installation and execution |
| `registry-activation.ts` | `manager/reconciler.ts` | Replaced imperative activation with desired convergence |
| `registry-lifecycle.ts` | No direct replacement | Removed getter-forwarding context |
| `lifecycle/controller.ts` | Host | Removed from Nerax |
| `lifecycle/instance.ts` | Host | Removed from Nerax |
| `lifecycle/events.ts` | `manager/events.ts` | Replaced with cursor subscription hub |
| `registry-utils.ts` | Narrow public helper + Manager/runtime | Removed queue/timeout; retained only `shortHash/stableJson` |
| `devkit.ts` | Simplified devkit retained | Retained define/scaffold/docs/fixture; removed packed artifact |
| `registry.ts` | Public facade | Rewritten as a thin facade |
| `host.ts` | Filesystem composition root | U6 added factory; U12 changed to complete runtime domain composition using `runtimeDomainId` + persistent secrets backend |
| `index.ts` | Public exports | Removed old APIs and exported new contract/control-plane types |

## 20. Public APIs removed, retained and added

### 20.1 Explicitly removed

- Registry static singleton API.
- Eager `load()`.
- All generic instance lifecycle APIs and types.
- Public lifecycle progress model.
- Contribution short-name lookup.
- `rollbackVersion`.
- Persisted `loaded/activated/status`.
- `packPluginPackage()`, `PackedPluginEntry`, `PackedPluginPackage`.
- Public dependency on the custom semver range evaluator.
- `PluginLifecycleContext` getter forwarding.

### 20.2 Explicitly retained

- `PluginManifest` V1 and validation.
- Simple author paths via `definePlugin()` and `defineManifest()`.
- Source parsing and source log redaction.
- Integrity.
- Permission preflight.
- Compatibility contract.
- Catalog inspection.
- Extension point definitions.
- Storage, settings, secrets, cache and scoped logger.
- Currently supported installation sources such as file/npm/GitHub.
- CJS, ESM and declarations distribution outputs.

### 20.3 Explicitly added

- `ServiceToken<T>` declarations.
- Required/optional/provided service metadata.
- Separation of descriptors and executable bindings.
- Options default merge and unified validation.
- Fiber, EffectScope, ServiceGraph and lightweight Scope context owned by ServiceGraph.
- Operation `AbortSignal` and generation guard.
- Revisioned desired state.
- Expected-revision conflict.
- Single-writer reconciliation Manager.
- Lock apply/reconcile.
- Hidden candidate and cutover barrier.
- Stable `failed` and `stuck` states.
- Snapshot watermark, cursor subscription and gap/resync.
- Host-owned mutation authorization and sanitizer.
- Explicit source refresh.

## 21. Changes in each of the six repositories

What was removed was the process-global singleton registry and dynamic metadata registration in setup, not unified management. Five layers maintain unified management after the change:

1. Manifest uses stable plugin IDs and contribution descriptors to form a catalog readable without executing plugin code.
2. `PluginRuntimeDomain` unifies desired state, writer lease, artifact, runtime, storage, settings, secrets and cache under one `runtimeDomainId`.
3. Each online host owns one production `PluginRegistry` and Manager; every write enters one revisioned mutation/reconciliation flow.
4. Synax and Cortx each expose a host-owned `PluginAdminService`; CLI, Web, TUI and agent clients use one serializable protocol for queries, install, enablement, configuration, retry, locks and subscriptions, without creating a second local Registry.
5. Cortx `ProjectDomain` combines project identity, Registry, Synax Host values, Cortx Runtime and shutdown order into a project-level ownership boundary. Offline inspection uses a lease-free inspector rather than pretending to show online runtime state.

The authority for consistency thus changed from everyone registering with one global object to stable declarations, a single runtime-domain writer and host management services. Plugins can be developed and loaded independently, while management state, authorization, operations, events and persistence still have one online authority.

### 21.1 Nerax

U1-U6 and U12 are complete:

- Established `contract/`, `supply/`, `runtime/`, `manager/`.
- Removed singleton, instance lifecycle, eager load and incomplete public surfaces.
- Rewrote Registry and package exports.
- Retained Manifest/source/integrity/permission/catalog capabilities.
- Added dependency, cleanup, cancellation, replacement, reconciliation and event tests.
- Added complete `PluginRuntimeDomain`, persistent secrets backend, contribution leases, exact npm restore and runtime domain isolation.
- Maintained CJS/ESM/declaration distribution compatibility; final plugin tests `145/145`, repository-wide `255/255`.

### 21.2 Synax

Previous dependencies included:

- CLI `getPluginRegistry()` and singleton fallback.
- `registry.load(source)` in CLI/provider/endpoint.
- Server creating a global singleton and loading plugins.
- Core using `registry.create()` to create providers and dispatchers.

Completed:

- Composition root explicitly creates and injects the production Registry.
- `SynaxPluginAdminService` unifies the serializable action/result contract for direct, HTTP, CLI, Web and agent adapters.
- Source becomes a desired mutation and waits for convergence through Manager operations.
- Synax creates and manages provider, dispatcher, endpoint and API values via generation-guarded contribution leases.
- Same-generation configuration updates use make-before-break; plugin generation changes revoke the old lease before rebuilding to prevent old factories from continuing.
- Server owns transport security, grant projection, credential rotation, subscription and cursor resync; clients no longer fall back to a local Manager.
- Synax's own operation, status, health and cancellation are the sole authority for product state; final tests `201/201`, five-package gate passed.

### 21.3 Cortx

Previous dependencies included:

- Server/TUI `PluginRegistry.getInstance()`.
- Project plugin `registry.load()`.
- Core/runtime/TUI use of generic registry instances and cross-casts between types.
- TUI maintaining dynamic contribution categories through `getInstance/reinitialize`.

Completed:

- `ProjectDomain` explicitly owns project `runtimeDomainId`, Registry, Synax Host values and shutdown order, supporting standalone, embedded and remote topologies.
- Project move/rename retains identity, ordinary clone creates a new identity, and collisions fail before opening mutable state.
- SDK defines an explicit union contract for Cortx and Synax contributions instead of a Registry intersection cast.
- Runtime creates host child scopes for session, run, continue and sub-agent; abort, normal completion and session destruction all close the corresponding scope.
- Server exposes the same online management protocol through `CortxPluginAdminService`; remote topology does not create a local project writer.
- TUI built-in plugins use a separate runtime domain per host instance and retain only complete command and renderer contributions; candidate failure retains the old arrays.
- Final focused `35/35`, dogfood `2/2`, repository-wide `743/743`, six-package gate and frozen install all passed.

### 21.4 Synax Plugins

Five published plugins were retained and migrated:

- `endpoint-anthropic`
- `endpoint-openai`
- `provider-anthropic`
- `provider-openai-chat`
- `provider-openai-responses`

`provider-ai-sdk` was removed: it did not provide independent, necessary and verifiable product capability, while retaining it would increase provider abstraction and release maintenance costs.

Previously `ctx.register(type, id, factory, { schema })` registered both metadata and behavior.

Completed:

- Manifest declares stable ID, display information, schema, defaults and executable kind.
- Setup binds only the corresponding factory.
- Missing, duplicate or incorrectly typed bindings fail before publication.
- Secret fields remain explicitly marked and participate in unified redaction.
- Provider transport resolves and validates target and proxy DNS before requests, rejects public hostnames pointing to private/loopback/link-local addresses, and uses an IP-pinned connector preserving the original Host/SNI to prevent DNS rebinding after validation.
- OpenAI Responses endpoint returns completed message, tool call and reasoning items in `response.completed.response.output`; packed proof no longer accepts an incomplete terminal containing only `status: completed`.
- Contract, behavior, network security, pack and declaration verification for five packages passed `53/53`.

### 21.5 Cortx Plugins

`workspace-tools` became a reference implementation for permission and capability:

- Seven tool descriptors enter the Manifest.
- Setup binds only read, bash, edit, write, grep, find and ls implementations.
- Filesystem, shell and write capabilities are declared before setup.
- If Cortx host grants are insufficient, setup must be called zero times.
- Grant revocation closes affected tool scopes.
- Bash timeout, abort and close terminate the entire child process tree.
- Tarball allowlist, clean consumer, types and activation of all seven tools are included in the package gate; final tests `55/55`.

### 21.6 Synax Integration Test

Previously `src/setup.ts` maintained `INLINE_PLUGIN_MANIFESTS` and manually called singleton, load or register.

Completed:

- Removed duplicate Manifests.
- Used actual plugin descriptors/Manifests.
- Explicitly created and closed manager.
- Submitted source desired state and waited for active snapshot.
- Resolved and invoked endpoint/provider/tool bindings through contribution leases.
- Verified `PluginAdminService` direct/HTTP/CLI/Web/agent conformance, lock apply, restart reconstruction and clean shutdown.
- Built 20 real tarballs from exact HEADs of Nerax, Synax, Cortx, Synax Plugins and Cortx Plugins.
- Archived each repository as an independent snapshot before building; retained reviewed lock external resolutions, rewriting only cross-repository sibling workspace, `file:` and `link:` resolutions to reviewed upstream tarballs, then installed with frozen lock.
- Release policy binds each package name to a fixed repository/directory and checks the exact names and `0.2.0` versions of seven private workspaces: five source roots, Cortx Web and Integration. Swapped directories, renames or preserving only the global name set still fail.
- Unless a commit is explicitly specified, root `package.json`, publishable package tree, private workspace tree, lock, build scripts and configuration must all be committed. The Integration executable proof tree must exactly match the reported Integration commit.
- Build path audit uses the TypeScript AST to exempt only root-relative route keys in a `proxy` object pointing to HTTP/HTTPS/WS/WSS; arbitrary absolute source-path object keys, cross-repository aliases and package script paths still fail.
- Registry supports incremental publishing in dependency order and rejects differing digests for the same name/version, preventing later bytes from replacing a reviewed artifact.
- Integration consumer fixture also comes from an exact commit archive, not the working tree; fixture hashing fails on symlinks. Artifact/release report schema v2 records integration commit, fixture hash, executed harness tree hash, package version, Manifest version, resolved version and digest.
- Protocol proof aggregates fragmented SSE text for the same content/choice/block, requires Anthropic and Responses event names to match data types, rejects output after terminal, and validates Anthropic `message_delta.stop_reason`, Chat `[DONE]` and the complete Responses `response.completed.response`.
- In a clean consumer, completed npm-compatible registry installation, frozen lock, runtime smoke, declaration compile, resolved version and digest audit. Registry tarball evidence counts only the frozen-install phase; earlier activation downloads cannot stand in for it.
- Final tests `49/49`; consumer package.json SHA-256 `6d9c26ee7f8fc5e3055fc1eacdf8ce9856ab9ed5bf23fc8ba3a18e90b4e367bb`, consumer lock SHA-256 `01c0c448a7ee72180360245fdc881bdbde9267c0cbe4cfd5f003d649fbed58b8`, fixture SHA-256 `24b946bfd9031b568b4204342982151e5882e64dc21c0b53e8b2f7a281142782`, executed harness SHA-256 `9bbe16e7b88ee06dc221443931c322c5e79a50fa352d4a31554717001e48eca7`.

## 22. What was adopted from Cordis and DeepSeek Harness

| Source | Adopted | Not copied directly |
| --- | --- | --- |
| Cordis | Fiber ownership, effect cleanup, scope, service dependency gating, provider changes driving consumers | Proxy property injection, Cordis API, epoch implementation, current RC lifecycle semantics |
| DeepSeek Harness | Transactional reconciliation, rollback boundaries, serialized refresh, durable writes, HMR hardening | Vendored Cordis code, Profile + pnpm product structure, Harness-specific configuration model |
| Existing Nerax implementation | Manifest/source/integrity/permission/catalog/lock/storage | Duplicate runtime flags, generic instances, singleton, incomplete APIs |

The goal is not to stack all three systems:

- Apply Cordis resource ownership principles to complete the runtime.
- Apply DeepSeek Harness production hardening experience to reconciliation.
- Retain Nerax's complete plugin supply-chain control plane.
- Remove parts outside core or without a complete consumption path.

## 23. Why complexity remains controlled

The target intentionally excludes:

- Multiple published packages.
- A Cordis dependency.
- Proxy injection.
- Multiprocess leases, distributed locks or remote consistency.
- A Core file watcher.
- A cross-restart operation journal.
- Generic database and external service transactions.
- Synax/Cortx product instance models in Nerax.
- Compatibility shims for old APIs.

Complexity is added only where missing from existing code but required for core plugin operation:

- Resources must have owners.
- Dependencies must be assessable before setup.
- Updates must have a candidate and publication boundary.
- Timed-out tasks must lose write rights.
- State must have one authoritative source.
- Event loss must be recoverable.

## 24. Key acceptance completed

| Scenario | What the current implementation demonstrated |
| --- | --- |
| Simple plugin | Manifest V1 + setup activates directly; authors need not operate Fiber |
| Missing package dependency | Consumer remains pending before setup |
| Missing service dependency | Consumer remains pending before setup |
| Mixed dependency cycle | Returns complete cycle diagnostic with edge types |
| Setup failure | Context-registered resources cleaned in reverse order at most once |
| Timeout | Signal aborts; expired generation cannot publish Manager state |
| Uncooperative plugin | Enters stuck without blocking unrelated plugins |
| Candidate failure | Old runtime remains active |
| Cleanup failure after cutover | New runtime remains active; old artifact is pinned |
| Repeated failure | The same fingerprint does not repeatedly run setup |
| Event overflow | Subscriber receives gap and recovers through snapshot |
| Secret error | Logs/events/snapshots/diagnostics contain no raw secret |
| Missing permission | Privileged Token rejected before setup |
| Lock apply | New state root restores version and desired enabled state |
| Restart | Actual state reconstructed from desired state without trusting old runtime flags |
| Synax/Cortx update | Old product instance retained on candidate value failure |

Final repository-level evidence:

| Verification layer | Result |
| --- | --- |
| Nerax plugin core | `145/145` plugin tests, `255/255` repository-wide tests |
| Synax Host and management plane | `201/201`, five-package gate |
| Cortx Host, Runtime and TUI | Focused `35/35`, dogfood `2/2`, repository-wide `743/743` |
| Synax Plugins | Five retained plugins `53/53`, DNS pinning, complete Responses stream terminal, pack/activation gate |
| Cortx Plugins | workspace-tools seven tools `55/55` |
| Six-repository integration | `49/49`, 20 `0.2.0` tarballs, audited frozen build lock, incremental registry, frozen install, runtime smoke, declaration compile, version/digest audit |
| Release inputs | Five source commits and Integration fixture/harness commit pinned; package/Manifest/resolved version, build lock, fixture, harness and SHA-256/SHA-1/SHA-512 SRI recorded |
| Static and package gates | lint, build, maintainability, CJS/ESM/types, package allowlist, old API audit and `git diff --check` all passed |

## 25. Final outcome

The Nerax plugin system was refactored from a Registry with many overlapping responsibilities and states into single-package plugin infrastructure with a complete supply chain, runtime ownership, a convergent control plane and clear host boundaries.

The main concrete changes fall into four groups:

1. **Remove redundancy**: singleton, generic instances, eager load, runtime persistence flags, short names, packed artifact, progress without a producer and getter forwarding.
2. **Retain core**: Manifest, source, integrity, permissions, compatibility, catalog, lock, storage, settings, secrets, cache and multi-format distribution.
3. **Complete runtime**: Fiber, EffectScope, ServiceGraph, lightweight Scope context, AbortSignal, generation guard and candidate cutover.
4. **Complete control plane**: revisioned desired state, single-writer reconciliation, lock apply, structured outcomes, snapshot/cursor subscription, authorization and redaction.

Unified management no longer depends on a process-level registry. It depends on stable Manifest identity, one `PluginRuntimeDomain` writer, a host-owned `PluginAdminService` and project-level `ProjectDomain`. This retains centralized observation, authorization, installation, configuration and operations while allowing plugin and host product lifecycles to evolve independently.

Future code reviews continue to enforce four structural invariants: do not reintroduce two state authorities; do not put product instances back in Core; do not allow setup to dynamically create declarations; do not add compatibility layers for old APIs. These are ongoing maintenance constraints on the completed implementation, not pending implementation items.
