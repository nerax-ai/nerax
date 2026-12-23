export type { GithubPluginSource, PluginSourceDescriptor, PluginSourceType } from '../../source/types';
export { parsePluginSource, stripFileSourceDecorators } from '../../source/parse';
export {
  canonicalRefForIdentity,
  canonicalSubdirForIdentity,
  canonicalSubdirParts,
  packageNameForSource,
  sanitizePluginSourceDescriptor,
  sourceLabelForLog,
  sourceRefPartsForCache,
} from '../../source/identity';
export {
  hasUrlCredentialsOrQuery,
  isSensitiveSourceParam,
  scrubSourceForLog,
  scrubUnsafeSourceForLog,
  stripSensitiveQueryParams,
  stripSourceCredentials,
} from '../../source/redaction';
export { assertContainedPath, normalizePathParts, normalizeRemotePathParts } from '../../source/path';
export {
  assertCredentialFreePluginSource,
  assertExactNpmVersion,
  assertSafeGithubBranch,
  assertValidNpmPackageRef,
  encodeGithubPath,
  githubRefForUrl,
  npmPackagePathParts,
  npmPackageRegistryPath,
  parseGithubPluginSource,
  isExactNpmVersion,
} from '../../source/validation';
