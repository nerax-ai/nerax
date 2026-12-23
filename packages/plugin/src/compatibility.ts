import semver from 'semver';
import type { PluginEngineManifest, PluginManifest } from './types';
import { isRecord } from './object-utils';

export interface PluginCompatibilityConfig {
  pluginProtocolVersion?: string;
  host?: Record<string, string>;
}

export interface PluginCompatibilityIssue {
  field: string;
  message: string;
}

export function validateEngineRanges(engines: PluginEngineManifest | undefined): PluginCompatibilityIssue[] {
  const issues: PluginCompatibilityIssue[] = [];
  if (!engines) return issues;
  if (engines.plugin !== undefined && typeof engines.plugin !== 'string') {
    issues.push({ field: 'engines.plugin', message: 'engines.plugin must be a string range' });
  } else if (typeof engines.plugin === 'string' && !isSupportedSemverRange(engines.plugin)) {
    issues.push({ field: 'engines.plugin', message: `Invalid plugin engine range: ${engines.plugin}` });
  }
  if (engines.host !== undefined) {
    if (!isRecord(engines.host)) {
      issues.push({ field: 'engines.host', message: 'engines.host must be an object of host API ranges' });
    } else {
      for (const [host, range] of Object.entries(engines.host)) {
        if (typeof range !== 'string') {
          issues.push({ field: `engines.host.${host}`, message: 'host engine range must be a string' });
        } else if (!isSupportedSemverRange(range)) {
          issues.push({ field: `engines.host.${host}`, message: `Invalid host engine range: ${range}` });
        }
      }
    }
  }
  return issues;
}

export function assertPluginCompatible(manifest: PluginManifest, config: PluginCompatibilityConfig = {}): void {
  const issues = compatibilityIssues(manifest, config);
  if (issues.length > 0) throw new Error(issues.map((issue) => `${issue.field}: ${issue.message}`).join('; '));
}

export function compatibilityIssues(
  manifest: PluginManifest,
  config: PluginCompatibilityConfig = {},
): PluginCompatibilityIssue[] {
  const engines = manifest.engines;
  if (!engines) return [];
  const issues = validateEngineRanges(engines);
  if (issues.length > 0) return issues;

  const pluginVersion = config.pluginProtocolVersion ?? '1.0.0';
  if (typeof engines.plugin === 'string' && !satisfiesRange(pluginVersion, engines.plugin)) {
    issues.push({
      field: 'engines.plugin',
      message: `Plugin protocol ${pluginVersion} does not satisfy ${engines.plugin}`,
    });
  }

  if (isRecord(engines.host)) {
    for (const [host, range] of Object.entries(engines.host)) {
      if (typeof range !== 'string') continue;
      const current = config.host?.[host];
      if (!current) {
        issues.push({ field: `engines.host.${host}`, message: `Host API is not available: ${host}` });
      } else if (!satisfiesRange(current, range)) {
        issues.push({
          field: `engines.host.${host}`,
          message: `Host API ${host}@${current} does not satisfy ${range}`,
        });
      }
    }
  }
  return issues;
}

export function satisfiesRange(version: string, range: string): boolean {
  if (!isSemverVersion(version) || !isSupportedSemverRange(range)) return false;
  return semver.satisfies(version, range);
}

function isSupportedSemverRange(range: string): boolean {
  if (!range.trim()) return false;
  return range.split('||').every((set) => {
    const comparators = set.trim().split(/\s+/).filter(Boolean);
    return comparators.length > 0 && comparators.every(isSemverComparator);
  });
}

function isSemverComparator(value: string): boolean {
  if (value === '*' || value === 'x' || value === 'X') return true;
  return /^(?:\^|~|>=|<=|>|<|=)?v?(?:\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(
    value,
  );
}

function isSemverVersion(value: string): boolean {
  return /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value.trim());
}
