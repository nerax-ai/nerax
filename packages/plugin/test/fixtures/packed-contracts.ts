import {
  definePlugin, defineEvent, createServiceToken, runPluginFixtureHost, FilesystemPluginSource,
  type FilesystemPluginSourceOptions, type PluginRegistryConfig, type FiberRuntimeContext,
  type FiberChildScope, type FiberSetup, type ServiceAccessPolicy, type EventAccessPolicy,
  type CandidateLoader, type PluginManifest, type ContributionLease,
} from '@nerax-ai/plugin';

const service = createServiceToken<{ value: string }>('typed.service');
declare const lease: ContributionLease;
const candidateFingerprint: string = lease.candidateFingerprint;
void candidateFingerprint;
// @ts-expect-error a Host cannot rewrite the published candidate identity
lease.candidateFingerprint = 'forged';
// @ts-expect-error a Lease without a published candidate identity is not valid
const unidentified: ContributionLease = { pluginId: lease.pluginId, canonicalId: lease.canonicalId,
  descriptor: lease.descriptor, generation: lease.generation, signal: lease.signal, invoke: lease.invoke };
void unidentified;
const event = defineEvent<{ value: string }>({ id: 'typed.event', mode: 'signal' });
const plugin = definePlugin({
  manifest: {
    manifestVersion: 1, id: 'typed.author', name: 'Typed', version: '1.0.0',
    runtime: { main: 'index.js' }, services: { provided: [service.id] },
  },
  setup(ctx) {
    ctx.provide(service, { value: 'ok' });
    ctx.on(event, (input, signal) => {
      const value: string = input.value;
      const cancellation: AbortSignal = signal;
      // @ts-expect-error inferred callback payload is not any
      const invalid: number = input.value;
      void value; void cancellation; void invalid;
    }, { id: 'listener' });
    ctx.effect(() => () => {});
    // @ts-expect-error typed service values are checked
    ctx.provide(service, { value: 42 });
    // @ts-expect-error event payload is checked
    ctx.dispatch(event, { value: 42 });
    // @ts-expect-error effect setup must return cleanup or void
    ctx.effect(() => 42);
  },
});
const authorizeService: ServiceAccessPolicy = request => request.requester.pluginId !== '';
const authorizeEvent: EventAccessPolicy = request => request.eventId !== '';
const managerOptions: PluginRegistryConfig['managerOptions'] = { authorizeService, authorizeEvent };
void runPluginFixtureHost({ plugin, managerOptions });
const sourceOptions: FilesystemPluginSourceOptions = { runtimeDomainId: 'typed', pluginsDir: '/tmp/typed' };
void new FilesystemPluginSource(sourceOptions);
// @ts-expect-error low-level resource limits are not a public Source option
sourceOptions.limits = { maxFileCount: 1 };
declare const ctx: FiberRuntimeContext;
declare const child: FiberChildScope;
declare const setup: FiberSetup;
declare const loader: CandidateLoader;
void ctx; void child; void setup; void loader;
const manifest: PluginManifest = plugin.manifest;
// @ts-expect-error activation scheduling is unsupported
manifest.activation = ['onStartup'];
// @ts-expect-error asset loading is unsupported
manifest.assets = { styles: ['style.css'] };

// @ts-expect-error internal machines are not root exports
import { Fiber } from '@nerax-ai/plugin';
// @ts-expect-error internal machine options are not root exports
import type { FiberOptions } from '@nerax-ai/plugin';
// @ts-expect-error internal machines are not root exports
import { ServiceGraph } from '@nerax-ai/plugin';
// @ts-expect-error internal machine options are not root exports
import type { ServiceGraphOptions } from '@nerax-ai/plugin';
// @ts-expect-error internal scope creation is not a root export
import type { CreateServiceScopeOptions } from '@nerax-ai/plugin';
// @ts-expect-error internal machines are not root exports
import { EventComposer } from '@nerax-ai/plugin';
// @ts-expect-error internal machine options are not root exports
import type { EventComposerOptions } from '@nerax-ai/plugin';
// @ts-expect-error internal event ownership is not a root export
import type { EventOwner } from '@nerax-ai/plugin';
// @ts-expect-error obsolete author wrappers are removed
import { defineManifest } from '@nerax-ai/plugin';
// @ts-expect-error obsolete author wrappers are removed
import { scaffoldPlugin } from '@nerax-ai/plugin';
// @ts-expect-error obsolete author wrappers are removed
import { validatePluginPackage } from '@nerax-ai/plugin';
// @ts-expect-error obsolete author wrappers are removed
import { generateExtensionPointDocs } from '@nerax-ai/plugin';
// @ts-expect-error parallel descriptor registry is removed
import { ExtensionPointRegistry } from '@nerax-ai/plugin';
// @ts-expect-error parallel descriptor wrapper is removed
import { defineExtensionPoint } from '@nerax-ai/plugin';
// @ts-expect-error obsolete descriptor type is removed
import type { ExtensionPointDefinition } from '@nerax-ai/plugin';
// @ts-expect-error obsolete descriptor type is removed
import type { DefineExtensionPointOptions } from '@nerax-ai/plugin';
// @ts-expect-error obsolete descriptor type is removed
import type { ContributionValidationIssue } from '@nerax-ai/plugin';
// @ts-expect-error obsolete descriptor type is removed
import type { ExtensionPointContribution } from '@nerax-ai/plugin';
// @ts-expect-error obsolete package wrapper is removed
import type { PluginPackageValidation } from '@nerax-ai/plugin';
// @ts-expect-error obsolete scaffold type is removed
import type { PluginScaffold } from '@nerax-ai/plugin';
// @ts-expect-error obsolete scaffold type is removed
import type { PluginScaffoldFile } from '@nerax-ai/plugin';
// @ts-expect-error obsolete scaffold type is removed
import type { PluginScaffoldOptions } from '@nerax-ai/plugin';
// @ts-expect-error obsolete plugin alias is removed
import type { ManifestPluginModule } from '@nerax-ai/plugin';
// @ts-expect-error unsupported manifest promise is removed
import type { PluginActivationEvent } from '@nerax-ai/plugin';
// @ts-expect-error unsupported manifest promise is removed
import type { PluginAssetManifest } from '@nerax-ai/plugin';
// @ts-expect-error package exports do not permit an internal deep-path escape
import { Fiber as InternalFiber } from '@nerax-ai/plugin/dist/runtime/fiber';
