export { SupplyCatalog } from './catalog';
export { FilesystemPluginSource, type FilesystemPluginSourceOptions } from './filesystem-source';
export {
  installSupplyCandidate,
  preparePluginDependencies as prepareSupplyPluginDependencies,
  defaultDependencyInstallTimeoutMs,
  type AcquiredSupplyArtifact,
  type PublishedSupplyArtifact,
  type SupplyCandidateInspection,
  type SupplyInstallResult,
  type SupplyPreparation,
  type PluginDependencyInstaller,
  type PluginDependencyInstallPolicy,
  type PreparePluginDependenciesOptions,
} from './installer';
export {
  assertPluginArtifactIntegrity,
  computePluginArtifactDigest,
  type ComputePluginArtifactDigestOptions,
  type PluginArtifactDigest,
  type PluginArtifactIntegrity,
} from './integrity';
export {
  applyPluginLock,
  createPluginLock,
  lockFromSupplyState,
  resolveDependencySource,
  type DependencySourceResolution,
  type LockReconcileAction,
  type LockReconcileIntent,
  type PluginLockApplyResult,
  type PluginLockEntry as DesiredPluginLockEntry,
  type PluginLockSnapshot as DesiredPluginLockSnapshot,
  type SupplyCatalogEntry,
} from './lock';
export {
  authorizeSupplySource,
  candidateAuthorizationRequest,
  fingerprintCandidate,
  preflightSupplyCandidate,
  validateSupplySource,
  type CandidateAuthorizationDecision,
  type CandidateAuthorizationRequest,
  type CandidateAuthorizer,
  type SourceAuthorizationRequest,
  type SourceAuthorizer,
  type SupplyAuthorizationDecision,
} from './preflight';
export {
  FileSupplyStateStore,
  MemorySupplyStateStore,
  SUPPLY_STATE_SCHEMA_VERSION,
  applyDesiredStateCommit,
  createDesiredPluginState,
  migrateLegacyState,
  normalizeSupplyState,
  sanitizeConfiguration,
  sanitizeTerminalSummary,
  type AcceptedDesiredStateCommit,
  type DesiredPluginState,
  type DesiredStateCommit,
  type DesiredStateCommitResult,
  type RejectedDesiredStateCommit,
  type SupplyStateSnapshot,
  type SupplyStateStore,
  type SupplyTerminalSummary,
} from './state-store';
export * from './source';
