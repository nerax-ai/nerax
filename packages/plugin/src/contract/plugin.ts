import { normalizeManifestOrThrow, type PluginManifest } from './manifest';
import type { FiberRuntimeContext } from '../runtime/fiber';
import type { EffectDisposer } from '../runtime/effect-scope';
import type { PluginLogger, PluginSecrets, PluginSettings, PluginStorage } from '../types';
import type { JsonObject } from './schema';

export interface DeclarativePluginContext extends FiberRuntimeContext {
  readonly packageName: string;
  readonly manifest: PluginManifest;
  /** Accepted configuration snapshot for this generation; secrets remain SecretRefs. */
  readonly configuration: Readonly<JsonObject>;
  readonly logger: PluginLogger;
  readonly storage: PluginStorage;
  readonly settings: PluginSettings;
  readonly secrets: PluginSecrets;
  readonly cache: PluginStorage;
}

export interface DeclarativePlugin {
  manifest: PluginManifest;
  setup(ctx: DeclarativePluginContext): void | EffectDisposer | Promise<void | EffectDisposer>;
}

export function definePlugin<T extends DeclarativePlugin>(plugin: T): T;
export function definePlugin(manifest: PluginManifest, setup: DeclarativePlugin['setup']): DeclarativePlugin;
export function definePlugin(
  input: DeclarativePlugin | PluginManifest,
  setup?: DeclarativePlugin['setup'],
): DeclarativePlugin {
  const plugin = setup ? { manifest: input as PluginManifest, setup } : (input as DeclarativePlugin);
  if ('teardown' in plugin)
    throw new Error('Plugin teardown was removed; return cleanup from setup or use ctx.effect()');
  if (typeof plugin.setup !== 'function') throw new Error('Plugin setup must be a function');
  return { ...plugin, manifest: normalizeManifestOrThrow(plugin.manifest) };
}
