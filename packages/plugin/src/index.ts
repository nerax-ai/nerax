export type {
  PluginStorage,
  PluginLogger,
  PluginManifest,
  PluginDependencyInstallContext,
  PluginSettings,
  PluginSecrets,
  PluginRuntimeManifest,
  PluginManifestVersion,
  PluginEngineManifest,
  PluginContributionMap,
  PluginPermissionsManifest,
  PluginPermissionValue,
  Schema,
  SchemaField,
  StringField,
  NumberField,
  BooleanField,
  SchemaEnumOption,
} from './types';
export {
  PluginRegistry,
  type PluginRegistryConfig,
  type PluginSourceAdapter,
  type PreparedPluginInstall,
  type RegistryInstallOptions,
  type RegistryLockApplyResult,
  type RegistryMutationOptions,
  type SensitiveConfigurationAuthorizationPolicy,
  type SensitiveConfigurationAuthorizationRequest,
} from './registry';
export {
  createFilesystemPluginRegistry,
  createFilesystemPluginSecretsBackend,
  type FilesystemPluginRegistryOptions,
  type FilesystemPluginSecretsBackendOptions,
} from './host';
export {
  PluginRuntimeDomain,
  createMemoryPluginRuntimeDomain,
  deriveRuntimeDomainPaths,
  resolveRuntimeDomainIdentity,
  resolveRuntimeDomainOrphanCleanup,
  type PluginRuntimeDomainOptions,
  type PluginRuntimeDomainPaths,
  type RuntimeDomainIdentityMode,
  type SecretRetentionPolicy,
} from './runtime-domain';
export { FilePluginSecretsBackend, MemoryPluginSecretsBackend } from './registry-storage';
export { ManagerAuthorizationError } from './manager/types';
export type {
  ManagerEvent,
  ManagerMutationResult,
  MutationPolicy,
  ObservationAction,
  ObservationDecision,
  ObservationPolicy,
  ObservationRequest,
} from './manager/types';
export type {
  CandidateLoadContext,
  CandidateLoader,
  ExternalCandidateLoaderWrapper,
  LoadedPluginCandidate,
} from './manager/candidate';
export type { ManagerDiagnostic, ManagerDiagnosticCode, ManagerSanitizer } from './manager/diagnostic';
export type { ManagerOperationHandle, ManagerOperationResult, ManagerOperationStatus } from './manager/operation';
export type {
  ManagerActualState,
  ManagerPluginField,
  ManagerPluginSnapshot,
  ManagerSnapshot,
  ObservationProjection,
} from './manager/snapshot';
export type { CursorEvent, CursorGap, EventDelivery, EventSubscription } from './manager/events';
export {
  EffectScope,
  EffectScopeCleanupError,
  EffectScopeClosedError,
  type EffectCleanupFailure,
  type EffectDisposer,
  type EffectSetup,
  type EffectScopeOptions,
  type EffectScopeState,
} from './runtime/effect-scope';
export {
  RuntimeContextRevokedError,
  type FiberChildScope,
  type FiberErrorSummary,
  type FiberRuntimeContext,
  type FiberSetup,
  type FiberStartResult,
  type FiberState,
  type FiberTerminalDiagnostic,
} from './runtime/fiber';
export {
  ServiceGraphError,
  type RuntimeOwner,
  type ServiceAccessAction,
  type ServiceAccessRequest,
  type ServiceAccessPolicy,
  type ServiceScopeContext,
  type ServiceBinding,
  type ServiceTopologyChange,
  type ServiceTopologyEvent,
  type StagedService,
  type ReplacementService,
  type ServiceGateDenial,
  type ServiceGateResult,
  type ServiceRevocationReason,
  type ServiceRevocationEvent,
  type ServiceDependencyObservation,
  type ServiceGraphErrorCode,
} from './runtime/service-graph-types';
export {
  defineEvent,
  type EventMode,
  type EventToken,
  type EventHandler,
  type EventListenerOptions,
} from './contract/event';
export {
  EventComposerError,
  type EventComposerErrorCode,
  type EventAccessRequest,
  type EventAccessPolicy,
} from './runtime/event-composer';
export {
  manifestFileName,
  validateManifest,
  normalizeManifest,
  normalizeManifestOrThrow,
  isValidPluginId,
  assertValidPluginId,
  type ManifestIssue,
  type ManifestIssueCode,
  type ManifestValidationResult,
} from './manifest';
export {
  createServiceToken,
  normalizeServiceDeclarations,
  normalizeServiceId,
  type ServiceDeclarationIssue,
  type ServiceDeclarationIssueCode,
  type ServiceDeclarationValidationResult,
  type ServiceDeclarations,
  type ServiceToken,
} from './contract/service-token';
export {
  canonicalContributionId,
  normalizeContributionDescriptors,
  validateContributionBindings,
  ContributionContractError,
  ContributionLeaseRevokedError,
  type AnyContributionBinding,
  type ContributionBinding,
  type ContributionBindingValidationResult,
  type ContributionDescriptor,
  type ContributionDescriptorValidationResult,
  type ContributionFactory,
  type ContributionHostContext,
  type ContributionIssue,
  type ContributionIssueCode,
  type ContributionLease,
  type ManifestContributionDescriptor,
} from './contract/contribution';
export { isSecretRef, type PluginSecretScope, type PluginSecretsBackend, type SecretRef } from './contract/secret';
export {
  isJsonValue,
  validateOptions,
  validateSchemaDefinition,
  type JsonObject,
  type JsonPrimitive,
  type JsonValue,
  type OptionsValidationResult,
  type SchemaIssue,
  type SchemaIssueCode,
  type SchemaValidationResult,
} from './contract/schema';
export { definePlugin, type DeclarativePlugin, type DeclarativePluginContext } from './contract/plugin';
export { parsePluginSource } from './source/parse';
export { scrubSourceForLog, stripSensitiveQueryParams } from './source/redaction';
export type { PluginSourceDescriptor, PluginSourceType } from './source/types';
export {
  normalizePermissions,
  evaluatePermissions,
  type PluginPermissionRequest,
  type PluginPermissionDecision,
  type PluginPermissionPolicy,
} from './permissions';
export {
  assertPluginCompatible,
  compatibilityIssues,
  satisfiesRange,
  validateEngineRanges,
  type PluginCompatibilityConfig,
  type PluginCompatibilityIssue,
} from './compatibility';
export {
  assertPluginArtifactIntegrity,
  computePluginArtifactDigest,
  type ComputePluginArtifactDigestOptions,
  type PluginArtifactDigest,
  type PluginArtifactIntegrity,
} from './integrity';
export {
  FileSupplyStateStore,
  MemorySupplyStateStore,
  SUPPLY_STATE_SCHEMA_VERSION,
  createDesiredPluginState,
  normalizeSupplyState,
  type AcceptedDesiredStateCommit,
  type AcquiredSupplyArtifact,
  type CandidateAuthorizationDecision,
  type CandidateAuthorizationRequest,
  type CandidateAuthorizer,
  type DependencySourceResolution,
  type DesiredPluginLockEntry,
  type DesiredPluginLockSnapshot,
  type DesiredPluginState,
  type DesiredStateCommit,
  type DesiredStateCommitResult,
  type LockReconcileAction,
  type LockReconcileIntent,
  type PluginLockApplyResult,
  type PublishedSupplyArtifact,
  type RejectedDesiredStateCommit,
  type SourceAuthorizationRequest,
  type SourceAuthorizer,
  type SupplyAuthorizationDecision,
  type SupplyCandidateInspection,
  type SupplyCatalogEntry,
  type SupplyInstallResult,
  type SupplyPreparation,
  type SupplyStateSnapshot,
  type SupplyStateStore,
  type SupplyTerminalSummary,
} from './supply';
export { FilesystemPluginSource, type FilesystemPluginSourceOptions } from './supply/filesystem-source';
export { runPluginFixtureHost, type PluginFixtureHostOptions } from './devkit';
