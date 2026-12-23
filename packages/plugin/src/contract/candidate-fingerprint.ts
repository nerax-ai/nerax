import { createHash } from 'crypto';
import { normalizeManifestOrThrow, type PluginManifest } from './manifest';
import type { ImmutableArtifactLocator } from './artifact-locator';
import { normalizeImmutableArtifactLocator } from './artifact-locator';
import { sanitizePluginSourceDescriptor } from '../source/identity';
import type { PluginSourceDescriptor } from '../source/types';

export interface NormalizedCandidateIdentity {
  manifest: PluginManifest;
  source?: PluginSourceDescriptor;
  integrity?: string | Record<string, unknown>;
  artifactIdentity: string;
  restoreLocator?: ImmutableArtifactLocator;
}

export function normalizedCandidateFingerprint(input: NormalizedCandidateIdentity): string {
  if (!input.artifactIdentity.trim()) throw new Error('Candidate artifact identity is required');
  return createHash('sha256')
    .update(
      stableSerialize({
        manifest: normalizeManifestOrThrow(input.manifest),
        source: input.source ? sanitizePluginSourceDescriptor(input.source) : undefined,
        integrity: input.integrity,
        artifactIdentity: input.artifactIdentity,
        restoreLocator: input.restoreLocator ? normalizeImmutableArtifactLocator(input.restoreLocator) : undefined,
      }),
    )
    .digest('hex');
}

export function stableSerialize(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, sortValue(entry)]),
  );
}
