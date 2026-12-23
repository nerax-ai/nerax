import { assertPluginCompatible, type PluginCompatibilityConfig } from '../compatibility';
import { normalizedCandidateFingerprint } from '../contract/candidate-fingerprint';
import type { ImmutableArtifactLocator } from '../contract/artifact-locator';
import { normalizeManifestOrThrow, type PluginManifest } from '../contract/manifest';
import type { ServiceDeclarations } from '../contract/service-token';
import {
  evaluatePermissions,
  normalizePermissions,
  type PluginPermissionPolicy,
  type PluginPermissionRequest,
} from '../permissions';
import { sanitizePluginSourceDescriptor } from '../source/identity';
import { scrubSourceForLog } from '../source/redaction';
import {
  assertCredentialFreePluginSource,
  assertExactNpmVersion,
  assertSafeGithubBranch,
  assertValidNpmPackageRef,
  parseGithubPluginSource,
} from '../source/validation';
import type { PluginSourceDescriptor } from '../source/types';
import type { PluginArtifactIntegrity } from './integrity';

export interface SourceAuthorizationRequest {
  source: PluginSourceDescriptor;
  sourceLabel: string;
}

export interface SupplyAuthorizationDecision {
  allowed: boolean;
  reason?: string;
}

export interface CandidateAuthorizationDecision extends SupplyAuthorizationDecision {
  allowExecutablePreparation?: boolean;
}

export interface CandidateAuthorizationRequest {
  fingerprint: string;
  source: PluginSourceDescriptor;
  sourceLabel: string;
  manifest: PluginManifest;
  integrity?: PluginArtifactIntegrity;
  artifactIdentity: string;
  restoreLocator?: ImmutableArtifactLocator;
  permissions: PluginPermissionRequest[];
  services: ServiceDeclarations;
}

export type SourceAuthorizer = (
  request: SourceAuthorizationRequest,
) => void | boolean | SupplyAuthorizationDecision | Promise<void | boolean | SupplyAuthorizationDecision>;

export type CandidateAuthorizer = (
  request: CandidateAuthorizationRequest,
) => boolean | CandidateAuthorizationDecision | Promise<boolean | CandidateAuthorizationDecision>;

export function validateSupplySource(source: PluginSourceDescriptor): PluginSourceDescriptor {
  assertCredentialFreePluginSource(source);
  if (source.type === 'github') {
    parseGithubPluginSource(source.ref);
    assertSafeGithubBranch(source.branch);
  }
  if (source.type === 'npm') {
    assertValidNpmPackageRef(source.ref);
    assertExactNpmVersion(source.version);
  }
  return sanitizePluginSourceDescriptor(source);
}

export async function authorizeSupplySource(
  source: PluginSourceDescriptor,
  sourceLabel: string,
  authorize: SourceAuthorizer,
): Promise<PluginSourceDescriptor> {
  const sanitized = validateSupplySource(source);
  const decision = await authorize({ source: sanitized, sourceLabel: scrubSourceForLog(sourceLabel) });
  if (decision === false || (typeof decision === 'object' && decision && !decision.allowed)) {
    throw new Error(
      typeof decision === 'object' && decision.reason ? decision.reason : 'Plugin source authorization denied',
    );
  }
  return sanitized;
}

export async function preflightSupplyCandidate(input: {
  source: PluginSourceDescriptor;
  sourceLabel: string;
  manifest: PluginManifest;
  integrity?: PluginArtifactIntegrity;
  artifactIdentity: string;
  restoreLocator?: ImmutableArtifactLocator;
  permissionPolicy?: PluginPermissionPolicy;
  compatibility?: PluginCompatibilityConfig;
  authorize: CandidateAuthorizer;
}): Promise<{ request: CandidateAuthorizationRequest; decision: CandidateAuthorizationDecision }> {
  const manifest = normalizeManifestOrThrow(input.manifest);
  assertPluginCompatible(manifest, input.compatibility);
  const permissionDecision = await evaluatePermissions(manifest, input.permissionPolicy);
  if (!permissionDecision.allowed) throw new Error(permissionDecision.reason ?? 'Plugin permissions denied');
  const request = candidateAuthorizationRequest({
    source: input.source,
    sourceLabel: scrubSourceForLog(input.sourceLabel),
    manifest,
    integrity: input.integrity,
    artifactIdentity: input.artifactIdentity,
    restoreLocator: input.restoreLocator,
  });
  const rawDecision = await input.authorize(request);
  const decision = typeof rawDecision === 'boolean' ? { allowed: rawDecision } : rawDecision;
  if (!decision.allowed) throw new Error(decision.reason ?? 'Plugin candidate authorization denied');
  return { request, decision };
}

export function candidateAuthorizationRequest(input: {
  source: PluginSourceDescriptor;
  sourceLabel: string;
  manifest: PluginManifest;
  integrity?: PluginArtifactIntegrity;
  artifactIdentity: string;
  restoreLocator?: ImmutableArtifactLocator;
}): CandidateAuthorizationRequest {
  const manifest = normalizeManifestOrThrow(input.manifest);
  const request = {
    source: validateSupplySource(input.source),
    sourceLabel: scrubSourceForLog(input.sourceLabel),
    manifest,
    integrity: structuredClone(input.integrity ?? manifest.integrity),
    artifactIdentity: input.artifactIdentity,
    restoreLocator: input.restoreLocator,
    permissions: normalizePermissions(manifest.permissions),
    services: manifest.services ?? {},
  };
  return { ...request, fingerprint: fingerprintCandidate(request) };
}

export function fingerprintCandidate(input: Omit<CandidateAuthorizationRequest, 'fingerprint'>): string {
  return normalizedCandidateFingerprint({
    manifest: input.manifest,
    source: input.source,
    integrity: input.integrity,
    artifactIdentity: input.artifactIdentity,
    restoreLocator: input.restoreLocator,
  });
}
