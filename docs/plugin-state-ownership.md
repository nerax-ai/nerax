# Simplifying plugin state ownership

Date: 2026-09-15. Scope: Manager's internal state projection. This does not change the public API, persistence format, or plugin authoring, and does not implement a marketplace.

## Before and after

| Area | Before | After |
| --- | --- | --- |
| Actual runtime state | Manager's writable state and Fiber state maintained separately and copied in several places | `RuntimeRecord.state` is a read-only computed result derived directly from Fiber runtime facts |
| Contribution bindings | Manager maintains another `publishedBindings` copy | Bindings are read from the current Fiber state and become unavailable as soon as it stops |
| Terminal diagnostics | Manager copies or overwrites Fiber failures in different flows | Fiber failure and cleanup diagnostics are projected centrally; Manager stores only its own dependency, authorization, update and other problems |
| Orchestration state | Mixed with runtime state in one writable enum | Only the temporary `activating`, `replacing`, and `stopping` orchestration phases remain |
| Disablement or missing dependencies | Could overwrite `failed`/`stuck` with incomplete cleanup | Cleanup failure takes precedence over intent or dependency diagnostics |
| Removing a non-running plugin | Stop selected only active instances, leaving removed internal records | `installed`, `pending`, and setup failures with completed cleanup can all be removed |
| Observing failed uninstall | Residual instances disappeared from snapshots after desired removal | Snapshots include unreleased runtime records until stop cleanup finishes |
| Retry and dependency-closure replacement | Could bypass an old generation with incomplete cleanup | Check the same `cleanupBlocked` fact and prohibit overwriting its ownership |

## Retained responsibilities

- Supply: target version, installation record, enabled intent and configuration. The latest terminal summary is diagnostic only, not live runtime state.
- Fiber: runtime, contribution and cleanup facts for one plugin generation.
- Manager: candidate preparation, dependency-closure replacement, current generation and cross-generation diagnostics, projecting a consistent external snapshot.
- Operation: the result of one management request, not another copy of plugin lifecycle state.

`generation` remains a generation counter, `desiredFingerprint` represents the published version, and `attemptFingerprint` prevents endless retries of the same failure. These are not copies of `Fiber.state` and must not be removed together.

A RuntimeRecord follows the Fiber it owns: while the old generation is unreleased, do not overwrite its version or artifact information with new configuration. Supply remains authoritative for the current target.

## External semantics

1. Desired enabled but missing dependencies: `pending`, not `active`.
2. v2 replacement fails while v1 remains available: current state `active`, update operation `failed`.
3. Disable intent is saved but cleanup fails: actual state `failed` or `stuck`; the disable operation must not report success.
4. Uninstall removed the desired record but an instance remains unreleased: the snapshot continues to show it. Removal of installation intent does not mean cleanup completed.
5. Cooperative cancellation ended setup but resource cleanup failed: actual state is `failed`; an explicitly cancelled operation still reports according to its independent cancellation semantics.

Successful deactivation clears the completed generation's attempt fingerprint so re-enabling can create a new generation. Ordinary setup failures still permit retry after changing configuration or retryNonce; where cleanup is incomplete, intent to retry is not proof that resources were released.

## Verification and limits

The added `plugin-manager-state-projection.test.ts` covers direct state derivation, binding revocation, derivation after cloning, failed disablement, uninstall remnants, removal of inactive plugins, and cancellation with cleanup failure. Extended service notification tests verify that closure replacement does not overwrite a consumer whose cleanup failed.

Regression coverage includes hot replacement and rollback, service loss and recovery, stability of failed attempts, re-enablement, authorization, operations, distribution types, and Synax/Cortx plugin consumers.

Historical verification: Nerax `bun run build` and `bun run lint` passed; after build, `bun test` passed 313 tests with zero failures. Synax `bun run test:plugin` passed 52 and the same Cortx command passed 40. The downstream suites used the latest local Nerax build and needed no consumer API changes. The full Cortx suite and Web browser acceptance were not run.

No Fiber cleanup retry API, cross-process cleanup recovery ledger, artifact GC, or data deletion policy was added. Retaining failed instances and reporting state accurately does not mean all cleanup failures can recover automatically; see the [completeness assessment](./plugin-completeness.md).

## Replaceable storage boundaries

A host selects one `SupplyStateStore` when creating a runtime domain. Ganyx's extension domain and Cortx TUI's standalone runtime domain use the in-memory implementation, whose lifetime ends with the process; Cortx and Synax Server file registries require recovery across process restarts. Manager depends only on the existing interface and does not inspect storage type. Recreate the runtime domain to switch implementations; do not replace a single store while running or silently fall back to an empty memory store after file initialization fails.

Both backends share state mutation rules, but not I/O:

- For changes to installation, configuration and enabled intent, `commit` can use global `expectedRevision` to prevent concurrent overwrites.
- Diagnostic writeback compares only the target plugin's `expectedUpdatedAt`. For example, changing B while A is starting does not make A's result stale. If A was deleted, return `missing`; if A was updated or reinstalled, return `superseded`. Neither result applies the summary.
- Only after matching the current record, validate summary field types, handle sensitive text and return `updated`. Reject invalid input; the summary advances neither the desired-state revision nor clock and does not prove the plugin remains callable. Manager, Fiber and leases still govern call authorization and generations.
- The memory implementation compares and updates in one synchronous step. The file implementation must read the latest state, compare, write, and propagate errors under the same lock; it must not read before locking. Migration and lock recovery are not the memory backend's responsibility.

### When to extract an interface later

1. First list two actual use cases, their callers, and duplicated rules. Do not add a registry layer when existing interfaces, service tokens, contribution bindings or leases can be reused. Prefer shared internal functions when only implementation details are duplicated.
2. Connect a new store to the backend factory in `packages/plugin/test/plugin-store-contract.test.ts` and run the same contract suite; test persistence, failure recovery and other differences separately. Extra storage capabilities must not impose process, dependency or configuration costs on memory-only consumers.
3. Evaluate a minimal public interface only when the existing contract cannot express a real replacement need. Workspace, permission approval and model policy remain above this layer. Remote execution must bind an explicit target; reject unsupported execution rather than falling back locally.

Compatibility: when reading historical records, terminal summaries with invalid field types are ignored while the plugin's desired state is preserved. This applies only to optional diagnostics; corrupted installation records or mismatched runtime domains are not treated as an empty store.
