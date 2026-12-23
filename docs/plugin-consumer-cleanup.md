# Nerax plugin consumer cleanup

This phase applied the previous author API changes to first-party consumers: Nerax, Synax, Cortx (including TUI), synax-plugins, cortx-plugins, and synax-integration-test. No package was added, and the Agent Loop, Web layout, and published versions were unchanged.

## 1. Changes

| Usage | Before | Now |
| --- | --- | --- |
| Synax host resources | Independent SynaxHostScope implemented its own cancellation, reverse cleanup, timeout and retry | Removed the class and used Nerax EffectScope directly |
| Cortx host resources | CortxHostScope maintained another resource ledger, about 195 lines | An approximately 18-line EffectScope subclass retains only scope kind and business child construction |
| Synax Registry construction | Pure forwarding createSynaxPluginRegistry entry point and synonymous options type | Server directly calls createFilesystemPluginRegistry; old exports removed |
| Synax/Cortx/TUI host types | Each repeated defer/acquire signatures | Extract these method types from EffectScope; each SDK still defines business fields |
| Five Synax plugin entry points | Handwritten default plugin objects | Consistent definePlugin; JSON Manifest goes to standard validation at the boundary |
| workspace-tools entry point | Handwritten default plugin object | Same definePlugin from @cortx/sdk; SDK only re-exports it without a wrapper or undeclared dependency |
| TUI built-in command plugin | Handwritten plugin object | definePlugin; command, session, rendering and other product features retained |
| Plugin contract and behavior tests | Called setup with a fake bind context and obtained the raw factory | runPluginFixtureHost → resolveContribution → lease.invoke |
| Test host resources | Empty defer/acquire or custom disposer arrays | Real EffectScope, released after tests; counters only observe behavior |
| Worker tests | Simulated setup context and manually executed binding.factory | Real fixture activation and lease resolution verify RPC, unauthorized failure and uninstall |
| Packaged contract checks | Manually collected bindings or checked only files and Manifest | Load dist, activate in a real Registry and resolve executable contributions; compare packaged Manifest with actual contributions |
| Integration consumer | Separate fixture plugin object | Use definePlugin; retain real Registry/management adapter flow |
| Test type checking | Synax plugins root shared tests excluded from typecheck; some TUI DTOs incomplete | Include root tests, fix message, Logger and iterator types; use complete session DTO fixtures in TUI |

## 2. One shared cleanup implementation

EffectScope supports:

- Resource ownership through `effect`, `defer`, `acquire`, and child scopes.
- `abort` signals cancellation and starts closure; await `close()` when the cleanup result matters.
- `cleanupTimeoutMs` bounds waiting only; it does not mark ongoing cleanup successful or stopped.
- `retryFailedCleanup()` retries only unsuccessful cleanup. Still-running cleanup shares its original Promise, preventing concurrent duplicate release.
- `ownedEffectCount` checks retained ownership. Successfully closed child scopes are removed from their parent, preventing accumulation of historical children over long runs.
- If a child is closed but cleanup failed, parent closure can retry it. Once the child recovers independently, an explicit parent retry clears the old failure result.

Not every resource operation was renamed to effect: use defer for an existing resource and acquire to obtain one; simple whole-setup cleanup can return a function directly. Await asynchronous effect/acquire, and release late resources even after cancellation.

Hosts still decide instance identity, project/session/run boundaries, authorization, business cancellation, health, failure display, and retry timing. Synax candidate publication, old instance replacement and failed cleanup records were not handed to the generic layer; Cortx business scope kinds were retained.

## 3. Correct usage going forward

Use `definePlugin` at plugin entry points, and put only type, id, and factory in `ctx.bind`. Descriptions, schemas, defaults, and permissions still come from the Manifest.

When a plugin test needs to execute a contribution:

```ts
const fixture = await runPluginFixtureHost({ plugin });
try {
  const lease = await fixture.registry.resolveContribution(plugin.manifest.id, type, id);
  const value = await lease.invoke(options, hostContext);
  // Connect hostContext to a real EffectScope and make resource ownership explicit.
} finally {
  await fixture.close();
}
```

Close host-owned resources before closing the Registry; release both even if an assertion fails. Do not bypass lease argument validation or generation revocation to test factory behavior.

Do not mechanically replace these valid uses:

- Pure business unit tests for factories and protocol conversion may call business functions directly; they are not plugin loaders.
- Synax's dependency-free filesystem installation fixture retains `satisfies DeclarativePlugin` and is validated by a real Registry. It is copied into an isolated cache directory and must not gain an uninstalled runtime dependency just to call definePlugin. Published first-party plugins declare the dependency and use definePlugin.
- Deliberately failing supply-chain/loader fixtures, old API rejection tests, and metadata checks remain; do not turn negative cases into normal plugins.
- Do not force working management subscriptions, business hooks, or protocol events into EventComposer. Query optional services as needed; do not add code for consumers that have no service access.

## 4. Verification and limits

Environment: Bun 1.3.14. The following results were actually obtained in this phase and do not reuse previous numbers.

| Scope | Result |
| --- | --- |
| Nerax | Build and lint passed; 306 tests passed |
| Synax | Build and source type checking passed; 203 tests passed |
| synax-plugins | Leaf packages and root shared tests passed typecheck; 61 tests passed |
| Cortx | All package builds/lint, SDK type-test and TUI test type checking passed; 128 plugin-related regressions passed |
| synax-integration-test | Lint and 49 offline tests passed |
| First-party plugin packaging and installation | test:pack passed for five Synax plugins and workspace-tools, including clean consumer installation, real activation, contribution resolution and declaration checks |

These results do not mean the entire workspace was green:

1. Of 1,125 Cortx full-suite tests, 1,124 passed. The durable-resume queued follow-up recovery test encountered a file ownership conflict and one subsequent unhandled error. It passed alone. The test calls `releaseOwnership()` while the old Runtime is still running, potentially racing subsequent persistence writes. This phase changed neither its persistence logic nor test; the simulated restart scenario still needs separate resolution.
2. Of 80 workspace-tools full-suite tests, 77 passed and three were blocked by the local Xcode license. They explicitly invoke `/usr/bin/git`, so changing PATH alone cannot resolve it. No assertions were skipped, license accepted on the user's behalf, or system configuration modified.
3. Cross-repository `test:packed` requires all release inputs to be committed, and current uncommitted changes correctly blocked it. The commit-evidence gate was not bypassed and no automatic commit was made for verification. The individual plugin test:pack results above passed but do not replace full release evidence.

## 5. Audit boundary

No references to definePluginContract, collectPluginBindings, SynaxHostScope, createSynaxPluginRegistry, or SynaxPluginRegistryOptions remained in active first-party source; fake setup collectors and empty resource management implementations were removed from tests.

`example/`, third-party reference projects, `_legacy-*` archives and historical plans were not migrated. `project/cr-bot` and `project/multi-repo-task-manager` had declared old Nerax dependencies, but their source did not directly use plugin APIs. This phase did not expand into a general upgrade of those projects' old Cortx/Provider APIs or change their dependency manifests.

Existing workspace Provider network security, streaming protocol, workspace sandbox, and Cortx product WIP were preserved and not attributed to this phase. All changes remained local; none was committed, pushed, or released.
