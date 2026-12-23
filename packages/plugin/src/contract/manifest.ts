import { StorageError } from '@nerax-ai/storage';
import { validateEngineRanges } from '../compatibility';
import { isRecord } from '../object-utils';
import { isValidPluginId } from './plugin-id';
export { isValidPluginId } from './plugin-id';
import { normalizeContributionDescriptors, type PluginContributionMap } from './contribution';
import { validateSchemaDefinition, type Schema, type SchemaIssueCode } from './schema';
import {
  normalizeServiceDeclarations,
  type ServiceDeclarationIssueCode,
  type ServiceDeclarations,
} from './service-token';

export type PluginManifestVersion = 1;

export interface PluginRuntimeManifest {
  main: string;
  module?: 'esm' | 'commonjs' | string;
}

export interface PluginEngineManifest {
  plugin?: string;
  host?: Record<string, string>;
  [key: string]: unknown;
}

export type PluginPermissionValue =
  | string
  | {
      name: string;
      reason?: string;
      optional?: boolean;
      [key: string]: unknown;
    };

export type PluginPermissionsManifest = PluginPermissionValue[] | Record<string, unknown>;

export interface PluginManifest {
  manifestVersion: PluginManifestVersion;
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  authorUrl?: string;
  publisher?: string;
  license?: string;
  repository?: string;
  homepage?: string;
  keywords?: string[];
  categories?: string[];
  engines?: PluginEngineManifest;
  runtime: PluginRuntimeManifest;
  contributes?: PluginContributionMap;
  /** Unsupported: activation follows desired state and declared dependencies. */
  activation?: never;
  permissions?: PluginPermissionsManifest;
  config?: Schema;
  services?: ServiceDeclarations;
  dependencies?: Record<string, string> | string[];
  optionalDependencies?: Record<string, string> | string[];
  /** Unsupported: Nerax does not load manifest-declared assets. */
  assets?: never;
  checksums?: Record<string, string>;
  integrity?: string | Record<string, unknown>;
  [key: string]: unknown;
}

export type ManifestIssueCode =
  | 'required'
  | 'unsupported_version'
  | 'unsupported_field'
  | 'invalid_plugin_id'
  | 'invalid_type'
  | 'invalid_engine'
  | 'invalid_schema'
  | 'invalid_contribution'
  | SchemaIssueCode
  | ServiceDeclarationIssueCode;

export interface ManifestIssue {
  code: ManifestIssueCode;
  field: string;
  message: string;
  severity: 'error' | 'warning';
}

export interface ManifestValidationResult {
  ok: boolean;
  manifest?: PluginManifest;
  issues: ManifestIssue[];
}

export const manifestFileName = 'manifest.json';

export function assertValidPluginId(value: string, label = 'plugin id'): string {
  if (!isValidPluginId(value)) throw new StorageError('unsafe_path', `Unsafe ${label}: ${value}`);
  return value;
}

export function normalizeManifest(raw: unknown): ManifestValidationResult {
  const issues: ManifestIssue[] = [];
  if (!isRecord(raw)) {
    return { ok: false, issues: [issue('invalid_type', 'manifest', 'Manifest must be an object')] };
  }
  const manifest = { ...raw } as unknown as PluginManifest;

  if (manifest.manifestVersion === undefined) issues.push(issue('required', 'manifestVersion', 'manifestVersion is required'));
  else if (manifest.manifestVersion !== 1) issues.push(issue('unsupported_version', 'manifestVersion', 'Unsupported manifestVersion'));

  if (typeof manifest.id !== 'string' || manifest.id.length === 0) issues.push(issue('required', 'id', 'id is required'));
  else if (!isValidPluginId(manifest.id)) issues.push(issue('invalid_plugin_id', 'id', `Unsafe plugin id: ${manifest.id}`));

  if (typeof manifest.name !== 'string' || manifest.name.trim().length === 0) issues.push(issue('required', 'name', 'name is required'));
  if (typeof manifest.version !== 'string' || manifest.version.trim().length === 0) issues.push(issue('required', 'version', 'version is required'));

  if (manifest.runtime === undefined) issues.push(issue('required', 'runtime.main', 'runtime.main is required'));
  else if (!isRecord(manifest.runtime)) issues.push(issue('invalid_type', 'runtime', 'runtime must be an object'));
  else if (typeof manifest.runtime.main !== 'string' || manifest.runtime.main.trim().length === 0) {
    issues.push(issue('required', 'runtime.main', 'runtime.main is required'));
  } else manifest.runtime = { ...manifest.runtime, main: manifest.runtime.main };

  validateOptionalManifestFields(manifest, issues);

  if (manifest.services !== undefined) {
    const serviceResult = normalizeServiceDeclarations(manifest.services);
    for (const serviceIssue of serviceResult.issues) {
      issues.push(issue(serviceIssue.code, serviceIssue.field, serviceIssue.message));
    }
    if (serviceResult.services) manifest.services = serviceResult.services;
  }

  if (manifest.config !== undefined) {
    const schemaResult = validateSchemaDefinition(manifest.config, 'config');
    for (const schemaIssue of schemaResult.issues) {
      issues.push(issue(schemaIssue.code, schemaIssue.field, schemaIssue.message));
    }
    if (schemaResult.schema) manifest.config = schemaResult.schema;
  }

  if (manifest.contributes !== undefined) {
    const contributionResult = normalizeContributionDescriptors(manifest.contributes);
    for (const contributionIssue of contributionResult.issues) {
      issues.push(issue('invalid_contribution', contributionIssue.field, `${contributionIssue.code}: ${contributionIssue.message}`));
    }
  }

  const errors = issues.filter((entry) => entry.severity === 'error');
  return { ok: errors.length === 0, manifest: errors.length === 0 ? manifest : undefined, issues };
}

export function validateManifest(raw: unknown): ManifestValidationResult {
  return normalizeManifest(raw);
}

export function normalizeManifestOrThrow(raw: unknown): PluginManifest {
  const result = normalizeManifest(raw);
  if (!result.ok || !result.manifest) {
    const unsafeId = result.issues.find((entry) => entry.code === 'invalid_plugin_id');
    if (unsafeId && isRecord(raw) && typeof raw.id === 'string') throw new StorageError('unsafe_path', `Unsafe plugin id: ${raw.id}`);
    throw new Error(result.issues.map((entry) => `${entry.field}: ${entry.message}`).join('; '));
  }
  return result.manifest;
}

function validateOptionalManifestFields(manifest: PluginManifest, issues: ManifestIssue[]): void {
  if (manifest.description !== undefined && typeof manifest.description !== 'string') issues.push(issue('invalid_type', 'description', 'description must be a string'));
  if (manifest.keywords !== undefined && !isStringArray(manifest.keywords)) issues.push(issue('invalid_type', 'keywords', 'keywords must be a string array'));
  if (manifest.categories !== undefined && !isStringArray(manifest.categories)) issues.push(issue('invalid_type', 'categories', 'categories must be a string array'));
  for (const field of ['activation', 'assets'] as const) {
    if (manifest[field] !== undefined) {
      issues.push(issue('unsupported_field', field, `${field} is not supported; remove the field before installing or restoring this plugin`));
    }
  }
  if (manifest.permissions !== undefined && !isPermissionManifest(manifest.permissions)) issues.push(issue('invalid_type', 'permissions', 'permissions must be an array or object'));
  if (manifest.dependencies !== undefined && !isDependencyManifest(manifest.dependencies)) issues.push(issue('invalid_type', 'dependencies', 'dependencies must be a string array or string map'));
  if (manifest.optionalDependencies !== undefined && !isDependencyManifest(manifest.optionalDependencies)) issues.push(issue('invalid_type', 'optionalDependencies', 'optionalDependencies must be a string array or string map'));
  if (manifest.contributes !== undefined && !isRecord(manifest.contributes)) issues.push(issue('invalid_type', 'contributes', 'contributes must be an object'));
  if (manifest.engines !== undefined && !isRecord(manifest.engines)) issues.push(issue('invalid_type', 'engines', 'engines must be an object'));
  else {
    for (const engineIssue of validateEngineRanges(manifest.engines)) issues.push(issue('invalid_engine', engineIssue.field, engineIssue.message));
  }
  if (manifest.integrity !== undefined && typeof manifest.integrity !== 'string' && !isRecord(manifest.integrity)) {
    issues.push(issue('invalid_type', 'integrity', 'integrity must be a string or object'));
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.trim().length > 0);
}

function isDependencyManifest(value: unknown): value is Record<string, string> | string[] {
  if (isStringArray(value)) return true;
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === 'string');
}

function isPermissionManifest(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.every((entry) => typeof entry === 'string' || (isRecord(entry) && typeof entry.name === 'string' && entry.name.trim().length > 0));
  }
  return isRecord(value);
}

function issue(
  code: ManifestIssueCode,
  field: string,
  message: string,
  severity: ManifestIssue['severity'] = 'error',
): ManifestIssue {
  return { code, field, message, severity };
}
