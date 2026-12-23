# Nerax Foundation Summary

Nerax is a compact infrastructure layer for extensible AI applications. It
publishes storage, logging, and plugin foundations; product-specific provider,
endpoint, session, run, health, operation, and UI semantics remain in hosts such
as Synax and Cortx.

Package documentation:

- [`@nerax-ai/storage`](../packages/storage/README.md)
- [`@nerax-ai/logger`](../packages/logger/README.md)
- [`@nerax-ai/plugin`](../packages/plugin/README.md)
- [Plugin author API simplification and enhancements](./plugin-author-api-migration.md)
- [Plugin consumer cleanup, change comparison, and verification limits](./plugin-consumer-cleanup.md)
- [Plugin layer completeness assessment and priorities](./plugin-completeness.md)
- [Plugin state ownership: before and after, and behavioral boundaries](./plugin-state-ownership.md)
- [Nerax plugin system refactor: complete before-and-after comparison](./explainers/2026-08-15-nerax-plugin-runtime-foundation-modification-explainer.md)

## Storage

`@nerax-ai/storage` provides XDG-aware local directories, contained namespaces,
safe reads and writes, atomic JSON replacement, locked JSON updates, append
coordination, and explicit stale-lock policy. It rejects traversal, absolute
path aliases, unsafe app identities, and symlink escapes.

Database engines, schemas, migrations, indexes, retention, and query models are
outside the package.

## Logger

`@nerax-ai/logger` provides scoped structured logging, runtime-owned sinks,
redaction, flush and close behavior, console/text/JSONL outputs, file rotation,
retention, and local append coordination. Libraries consume injected loggers or
the safe noop/global fallback; they do not configure product logging policy.

Audit schemas, compliance retention, search, dashboards, and remote collectors
remain host concerns.

## Plugin foundation

`@nerax-ai/plugin` remains one Bun-first package with four internal boundaries:

- `contract/`: Manifest V1, JSON schema, service tokens, contribution
  descriptors, bindings, and authoring helpers;
- `supply/`: source acquisition, staging, integrity, compatibility,
  permissions, dependency preparation, revisioned desired state, catalog, and
  lock application;
- `runtime/`: EffectScope, Fiber, ServiceGraph, hierarchical scopes, executable
  loading, and cooperative cancellation;
- `manager/`: serialized reconciliation, hidden candidates, dependency closure
  replacement, operations, snapshots, subscriptions, diagnostics, and writer
  leases.

`PluginRegistry` is now a thin explicitly constructed facade. It delegates
canonical desired mutations, snapshots and subscriptions, contribution
resolution, operation query/wait/cancel, source adapters, lock adapters, and
catalog reads to the owning component.

The package deliberately removed:

- the process-global Registry singleton;
- eager `load/activate/deactivate/unload` transactions;
- persisted `loaded/activated/status` runtime flags;
- generic product instances and inferred lifecycle methods;
- short-name lookup, lifecycle progress polling, and the custom packed artifact
  format.

Every active plugin generation is one Fiber. Context-registered effects,
services, bindings, child scopes, and disposers have explicit ownership.
Required services gate setup, provider loss demotes consumers, candidate
replacement stays hidden until ready, timeout uses the same AbortSignal, and
uncooperative work is reported as `stuck` instead of being described as forcibly
stopped.

Persistent state contains recoverable desired facts only. Actual runtime state
comes from Manager/Fiber snapshots. Mutations use expected revisions, accepted
writes return operation handles, and event subscriptions use bounded cursors
with explicit gap/resynchronization semantics.

## Package distribution

The three packages build CommonJS `.js`, ESM `.mjs`, and TypeScript `.d.ts`
outputs. Their package manifests intentionally do not use `"type": "module"`
while CommonJS keeps the `.js` extension.

## Verification

```sh
bun run lint
bun test
bun run build
```

The plugin distribution additionally verifies clean CJS and ESM loading,
generated declarations, removed API absence, and stale-build-module absence.

## Deferred scope

- Hosted marketplace, registry UI, and publishing service.
- Full process sandboxing, signatures, provenance, quotas, or network policy.
- Generic raw HTTP(S), arbitrary Git transport, or registry federation.
- Host-specific extension types and product lifecycle models.
- Durable audit storage beyond the control-plane observation contract.
