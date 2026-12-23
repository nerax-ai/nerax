import { createHash } from 'crypto';
import { stableSerialize } from '../contract/candidate-fingerprint';
import type { DesiredPluginState, DesiredStateCommit } from '../supply/state-store';

export interface ManagerDesiredMutation extends DesiredStateCommit {}

export function desiredPluginFingerprint(desired: DesiredPluginState): string {
  return digest({
    id: desired.id,
    packageName: desired.packageName,
    version: desired.version,
    manifest: desired.manifest,
    source: desired.source,
    sourceLabel: desired.sourceLabel,
    integrity: desired.integrity,
    artifactKey: desired.artifactKey,
    artifactIdentity: desired.artifactIdentity,
    restoreLocator: desired.restoreLocator,
    candidateFingerprint: desired.candidateFingerprint,
    enabled: desired.enabled,
    configuration: desired.configuration,
    retryNonce: desired.retryNonce,
  });
}

export function candidateAuthorizationFingerprint(desired: DesiredPluginState): string {
  return desired.candidateFingerprint;
}

export function dependencyAttemptFingerprint(
  desired: DesiredPluginState,
  dependencyRevision: string,
  policyRevision: string | number,
): string {
  return digest({ desired: desiredPluginFingerprint(desired), dependencyRevision, policyRevision });
}

function digest(value: unknown): string {
  return createHash('sha256').update(stableSerialize(value)).digest('hex');
}

export { stableSerialize } from '../contract/candidate-fingerprint';
