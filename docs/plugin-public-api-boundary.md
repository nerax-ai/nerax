# Plugin public entry points and breaking migration

`@nerax-ai/plugin` provides a root author/host entry point and an explicit contracts-only entry point, `@nerax-ai/plugin/contracts`. Deep paths under `src/`, `dist/`, and other internals are unsupported. Authors continue to use `definePlugin`, `ctx.bind`, service dependencies, and Effect cleanup; hosts use Registry, RuntimeDomain, and Source contracts. No package, DI, event bus, or lifecycle center was added.

Browser management clients import `isJsonValue`, `validateSchemaDefinition`, `isValidPluginId`, `ManagerAuthorizationError`, and JSON types from `contracts` without loading filesystem or host runtime code. The four runtime symbols share the same functions and error class as the root entry point, preserving `instanceof` identity. This is not a browser version of the root API capable of loading plugins. Other symbols are not re-exposed through deep paths.

## Author and host migration

- `defineManifest`, `validatePluginPackage`, `scaffoldPlugin`, `generateExtensionPointDocs`, and their wrapper types were removed. Use `satisfies PluginManifest` for manifests and `validateManifest` / `normalizeManifestOrThrow` for runtime validation. Write plugins directly as `definePlugin({ manifest, setup(ctx) {} })`; `runPluginFixtureHost` still runs real activation, contributions, and unloading.
- `ExtensionPointRegistry`, `defineExtensionPoint`, and their descriptor types were removed. Contribution metadata remains in the Manifest and is validated with `normalizeContributionDescriptors` and `validateContributionBindings`; `ctx.bind` binds executable implementations only.
- `definePlugin` function and dual overloads, and callback context inference, are unchanged. `DeclarativePlugin`, `DeclarativePluginContext`, `PluginFixtureHostOptions`, and Contribution and Effect contracts remain public.

## Internal machinery is no longer exported from the root

The following are hidden: `Fiber` / `FiberOptions`, `ServiceGraph` / `ServiceGraphOptions` / `CreateServiceScopeOptions`, `EventComposer` / `EventComposerOptions` / `EventOwner`, and `SupplyCatalog` / `readManifestFile`. Internal implementations remain; `FiberRuntimeContext`, `FiberChildScope`, `FiberSetup`, diagnostic errors, service scope/ownership/dependency change types, and service and event authorization types used by `managerOptions` remain public.

Internal Supply pipeline functions are no longer exported from the root: `applyDesiredStateCommit`, `applyPluginLock`, `authorizeSupplySource`, `createPluginLock`, `installSupplyCandidate`, `lockFromSupplyState`, `migrateLegacyState`, `preflightSupplyCandidate`, `prepareSupplyPluginDependencies`, `resolveDependencySource`, `sanitizeConfiguration`, `sanitizeTerminalSummary`, and `validateSupplySource`. Hosts use Registry's `install`, `exportLock`, `applyLock`, `listCatalog`, `getCatalogEntry`, and `inspectSource`.

`normalizeSupplyState`, `createDesiredPluginState`, Store/Desired/Supply/Lock result types, `CandidateLoader`, and other limited host integration points remain public. The old `dependency-installer.ts` adapter, which had no consumers, was removed; it was not a root API and is not counted as a public entry point reduction.

## Manifest: reject unimplemented promises

`activation` and `assets` have no corresponding scheduling or loading implementation. Non-`undefined` values now produce an `unsupported_field` error; merely filling them in through types cannot make them execute. The static contract marks these reserved but unsupported fields as `never` and removes the `PluginActivationEvent` and `PluginAssetManifest` types. Other descriptive extension metadata is not prohibited as a result.

Activation continues to be determined by desired-state enabled status and dependencies. Product hosts manage styles, icons, and similar assets; the old fields are not renamed into another implicit execution protocol.

New installation or registration of an unsupported Manifest fails before publishing the desired mutation and does not unload a healthy active plugin. If an old persisted inventory contains these fields, recovery fails explicitly; the entire inventory, configuration, and user data retain their original bytes. The entry is not discarded and the inventory is not rewritten empty to start. The host should report the field diagnostics, back up the data, correct both the source Manifest and the corresponding inventory Manifest, and reopen the Registry/Store to retry; do not edit state underneath a running instance. If an artifact has integrity constraints, its original publisher must republish a valid package and restore it through the normal installation and integrity chain. Do not modify protected artifacts to bypass verification.

Recovery tests cover old package-name inventories and current-version inventories, another healthy entry, ordinary settings, secret reference migration, and reopening. A Store instance whose initialization failed remains failed; create a new instance after correcting the data. No silently degraded compatibility execution layer was introduced.

## Source default safety limits

`FilesystemPluginSourceOptions.limits` is no longer public configuration. Defaults still limit compressed size to 64 MiB, expanded size to 256 MiB, each file to 64 MiB, total staging to 512 MiB, files to 20,000, path depth to 32, lock entries to 1,024, lock files to 4 MiB, and concurrent preparations to 4. Each stage uses its own existing limits; not all are controlled by Source options.

Internal tests inject lower thresholds using a per-instance symbol; there is no global test switch, second Source, or published package test entry point. Existing protections remain for npm/Git acquisition, malicious tarball rejection, default path depth, cross-process writer locks, dead-process recovery, late disposers, and secret/legacy data migration.

## Verification entry points

Run `bun --no-env-file run build`, `bun --no-env-file run lint`, and `bun --no-env-file test packages/plugin/test`. Distribution tests pack a real tarball, install and perform a frozen reinstall in a temporary consumer, and verify the published contract using Node CJS/ESM loading, positive and negative tsc cases, callback inference, internal deep-path rejection, and real plugin activation and unloading. They do not rely on source aliases.
