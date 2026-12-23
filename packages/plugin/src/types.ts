import type { Logger } from '@nerax-ai/logger';
import type {
  PluginEngineManifest,
  PluginManifest,
  PluginManifestVersion,
  PluginPermissionsManifest,
  PluginPermissionValue,
  PluginRuntimeManifest,
} from './contract/manifest';
import type { PluginContributionMap } from './contract/contribution';
import type { BooleanField, NumberField, Schema, SchemaEnumOption, SchemaField, StringField } from './contract/schema';
import type { PluginSourceType } from './source/types';

export type {
  PluginEngineManifest,
  PluginManifest,
  PluginManifestVersion,
  PluginPermissionsManifest,
  PluginPermissionValue,
  PluginRuntimeManifest,
} from './contract/manifest';
export type { PluginContributionMap } from './contract/contribution';
export type { BooleanField, NumberField, Schema, SchemaEnumOption, SchemaField, StringField } from './contract/schema';

export type PluginLogger = Logger;

export interface PluginStorage {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface PluginSettings {
  get<T>(key: string): Promise<T | undefined>;
  set?<T>(key: string, value: T): Promise<void>;
  delete?(key: string): Promise<void>;
}

export interface PluginSecrets {
  get(key: string): Promise<string | undefined>;
  set?(key: string, value: string): Promise<void>;
  delete?(key: string): Promise<void>;
}

export interface PluginDependencyInstallContext {
  sourceType: PluginSourceType;
  manifest: PluginManifest;
  sourceLabel: string;
  /** Cancellation deadline, not forced termination of the in-process callback. */
  timeoutMs: number;
  /** Stop work on abort and settle only after owned work and cleanup finish. */
  signal: AbortSignal;
}
