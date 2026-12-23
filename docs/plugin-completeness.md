# Plugin layer completeness assessment

Date: 2026-09-15. Nature: **A read-only assessment and future priorities based on the current working tree, not an implementation completion report.**

Later update: [state ownership simplification](./plugin-state-ownership.md) added fixes and targeted tests for disabled/uninstalled state being overwritten, observation of residual instances, and cleanup blocking. It does not mean all completeness items in this assessment are finished.

## 1. Definition of completeness

The plugin layer does not need to own a marketplace, management page, or Agent Loop to be complete. It must independently support this lifecycle without a marketplace:

Explicit plugin identity and contract → installation and validation from an explicit source → configuration and enablement → contribution resolution and use → dependency changes and updates → deactivation/uninstallation → cleanup, failure reporting, and recovery.

Completeness also means more than the existence of methods: accepted operations must have explainable final outcomes, failed resources must not be forgotten, and a restart must not disguise incomplete cleanup as success.

## 2. Ownership boundaries

| Capability | Plugin layer | Other layers |
| --- | --- | --- |
| Contracts, versions, compatibility, sources, artifact verification | Provides and enforces | Marketplace supplies candidate information; host supplies policy |
| Installation, configuration, enablement, uninstallation, locks and recovery | Owns independently without a marketplace | Marketplace must not create another installer |
| Service dependencies, events, contributions, generations, Effect | Generic runtime capabilities | Host defines specific services, hooks and contribution types |
| Authorization and observable state | Provides checkpoints, operation results and observation protocol | Host decides user permissions, protected plugins and presentation |
| Retention and safe reclamation of plugin-private directories | Should have a generic, verifiable boundary | Core does not guess host business data migration or deletion confirmation |
| Pages, workspaces, sessions, health checks, worker sandboxes | Does not take over the product model | Host responsibility |
| Marketplace sources, search, recommendations and remote version discovery | Outside core | Optional plugin-market responsibility |

## 3. Existing foundation

These are existing implementations and test entry points, not a claim that the tests were rerun in this round.

| Capability | Current evidence |
| --- | --- |
| Plugin contract and single author entry point | `contract/plugin.ts`, `contract/manifest.ts`, `contract/contribution.ts`; Manifest and executable binding validation |
| Source installation and permission preflight | `registry.ts`, `supply/filesystem-source.ts`, `supply/installer.ts`; source types are npm/file/github, not arbitrary URI downloads |
| Plugin and service dependencies and cycle blocking | `manager/dependency-graph.ts`, `runtime/service-graph.ts`; `plugin-manager-dependencies.test.ts` |
| Event-driven dependency reconciliation | `manager/reconcile-scheduler.ts`, `runtime/service-topology.ts`; notification tests cover response with periodic scanning disabled |
| Enablement, generations and real results | `manager/reconcile-engine.ts`, `manager/snapshot.ts`; distinguish accepted, pending, failed, stuck and actual convergence |
| Update candidates and old instance retention on failure | `manager/replacement.ts`, `manager/candidate.ts`; hidden candidates and dependency-closure replacement |
| Effect ownership, cancellation and retry after failure | `runtime/effect-scope.ts`; `plugin-effect-recovery.test.ts` and Fiber tests |
| Contribution revocation and management observation | `contract/contribution.ts`, `manager/events.ts`; lease invocation checks generation, event cursors and projections |
| Runtime domain isolation and single writer | `runtime-domain.ts`, `manager/writer-lease.ts`; domain isolation and writer tests |
| Lock recovery and explicit sources | `supply/lock.ts`, `contract/artifact-locator.ts`; exact versions, recovery validation and no automatic online discovery when source is missing |

Distinguish two kinds of dependency: npm package dependencies are prepared at installation; Manifest plugin and service dependencies are checked at runtime. Version/readiness gates for the latter do not imply automatic marketplace download of missing plugins.

## 4. Completeness issues to address first

### P1-A Uninstallation, data retention and artifact reclamation (confirmed capability boundary)

`Registry.uninstall()` currently removes desired state and causes Manager to stop execution. For inline candidates it removes the registration reference, and depending on the runtime domain's secretRetention may attempt secret deletion. Secrets are retained by default.

No unified uninstall data policy and reference-aware reclamation entry point covering artifacts, runtime-cache, plugin storage, settings, cache and secrets was identified. Therefore runtime uninstallation cannot be advertised as deleting everything on disk. This differs from existing temporary directory cleanup and orphan-domain path resolution.

Clarify semantics before deciding whether a new entry point is needed:

- Disable: retain installation and data, stop contributions and runtime side effects.
- Uninstall: remove installation intent and revoke execution; explicitly state retention of private business data.
- Purge data: a separately authorized action limited to paths owned by the specified plugin and runtime domain.
- Artifact/cache reclamation: delete only internal resources without active or incomplete-cleanup references; do not delete the user's original file source directory or other plugins' dependencies.

These are recommended semantics, not existing purge/GC APIs. Before implementation decide default retention and when reclamation is permitted after failed cleanup.

Acceptance scenarios: disable and re-enable; uninstall and reinstall; disposer failure or stuck during uninstall; original local directories, shared dependencies, symlinks, other runtime domains, and denied purge authorization.

### P1-B Cleanup failures must remain traceable, and revocation listeners must not accumulate indefinitely (targeted evidence needed)

Core EffectScope already supports retry after failure; resource management is not being introduced from scratch. Verify the complete ownership chain across layers, especially:

1. After disablement/uninstall, failed cleanup must not make snapshots and operations report complete release prematurely; unreleased artifacts must remain retained.
2. After factory/setup failure or cancellation, failed cleanup must not merely be caught and lose the owner responsible for retry.
3. If an asynchronous resource completes after close returns, late cleanup failure must remain observable; responsibility must not disappear because the child scope was detached from its parent.
4. Remove contribution lease generation-abort listeners when no longer needed, such as after a host ends or invocation validation fails, while retaining revocation propagation to active hosts.

Evidence: `invoke` in `contract/contribution.ts` registers a generation abort listener, with no corresponding removal path visible in that method. This warrants a churn regression but does not establish that every use case leaks. Fault injection should also verify the complete chain for EffectScope late cleanup and parent/child closure.

Host-side questions belong to the host: for example, a candidate failure branch in SynaxContributionHost catches close errors. Verify that the business layer retains retry ownership rather than moving its instance ledger back to Nerax.

Acceptance: many short-lived host calls to the same active plugin, invalid-argument calls, concurrent closure/revocation, late resources and recovery after timeout. Resource counts should return down; successful cleanup must not rerun and running cleanup must not be duplicated concurrently.

### P2-A Align contract fields and actual behavior (audit, not API expansion first)

Align accepted Manifest fields with runtime promises one by one. `activation` and `assets` are now explicitly rejected; see the [public entry point migration guide](./plugin-public-api-boundary.md). Interpret `optionalDependencies` and compatibility declarations according to actual consumer boundaries; a type permitting a field does not mean the feature is implemented.

For fields with no consumer or behavior promise, prefer removal, rejection or a documented boundary; do not add a complex mechanism just to fill out fields.

Acceptance: each public behavior has an executable test or explicit host consumption guidance; invalid/unsupported input has consistent diagnostics; types, runtime validation and behavior agree.

### P2-B Update and recovery semantics (verification of existing capabilities)

Candidate replacement and portable locks already exist; another generic rollback framework is unnecessary. Add or confirm evidence that permission changes are checked before candidate execution, failed candidates do not affect the currently available instance, exact source/digest mismatches are not committed, and actual state is rebuilt from desired state after restart.

Keeping the old version when candidate activation fails does not imply arbitrary business database migrations can be rolled back. Plugin/host data format compatibility remains a business responsibility.

Acceptance: failures at download, validation, dependency, setup, cutover and old instance cleanup stages. Explicitly leave version downgrade data compatibility risk to the host.

## 5. Do not add these merely for completeness

- Cordis-style local inject scopes: a possible author experience enhancement, not a prerequisite gap in the install/run lifecycle.
- Proxy injection, a second Context, synonymous registration entry points, or more event modes without a concrete need.
- A generic instance start/stop/health management model: hosts continue to define business instances; do not restore the removed duplicate management layer.
- Dynamic UI loading, marketplace, global accounts or a full sandbox as plugin-core completion criteria.

## 6. Recommended next steps and stopping conditions

Priority: **P1-B targeted failure/lifecycle verification → P1-A uninstall and data semantics → minimal necessary fixes → P2 contract review.** This is not implementation authorization; do not run destructive scenarios, purge plugin data, or change code in this round.

Each subsequent change should begin with a reproducible failure or explicit behavior promise. Do not rewrite capabilities already covered by tests. Schedule enhancements that merely save authors a few lines separately from core completeness.

Minimum completion criteria:

- Install, run, update, disable and uninstall a plugin from an explicit source without a marketplace.
- State and operations accurately reflect dependency blocking, failure, cancellation and stuck, distinguishing acceptance from completion.
- All cleanup resources have owners, failures have outcomes, reclamation has boundaries, and resource churn does not grow without bound with history.
- Manifest, authorization, version, generation and lock recovery contracts have test evidence; acceptance cannot depend on the UI hiding errors.
- Synax/Cortx can reuse the core directly without reimplementing generic ledgers.

Future verification entry points: Nerax `bun run build`, `bun run lint`, `bun test`, followed by Synax/Cortx plugin suites and packaged plugin consumers. See [consumer cleanup](./plugin-consumer-cleanup.md) for actual historical results and known environment/full-suite limits; do not treat those prior passes as evidence for future fixes.

## 7. Scope of this round

This round only reviewed code and tests and recorded this assessment and the deferred marketplace plan. No plugin feature, marketplace subpackage or public interface was added, and the full tests were not rerun, committed or released.
