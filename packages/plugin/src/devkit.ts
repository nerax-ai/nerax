import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { DeclarativePlugin } from './contract/plugin';
import { normalizeContributionDescriptors } from './contract/contribution';
import { PluginRegistry, type PluginRegistryConfig } from './registry';
import { MemoryPluginSecretsBackend } from './registry-storage';
import { createMemoryPluginRuntimeDomain } from './runtime-domain';

export interface PluginFixtureHostOptions {
  plugin: DeclarativePlugin;
  runtimeDomainId?: string;
  leaseRoot?: string;
  managerOptions?: PluginRegistryConfig['managerOptions'];
}

export async function runPluginFixtureHost(options: PluginFixtureHostOptions) {
  const ownedLeaseRoot = options.leaseRoot ? undefined : mkdtempSync(join(tmpdir(), 'nerax-plugin-fixture-'));
  const runtimeDomainId = options.runtimeDomainId ?? `fixture:${options.plugin.manifest.id}`;
  const domain = createMemoryPluginRuntimeDomain({
    runtimeDomainId,
    root: options.leaseRoot ?? ownedLeaseRoot!,
    secretsBackend: new MemoryPluginSecretsBackend(`memory:${runtimeDomainId}`),
  });
  const registry = new PluginRegistry({
    domain,
    managerOptions: options.managerOptions,
  });
  const close = async () => {
    try {
      await registry.close();
    } finally {
      if (ownedLeaseRoot) rmSync(ownedLeaseRoot, { recursive: true, force: true });
    }
  };
  try {
    await registry.start();
    const mutation = await registry.register(options.plugin, { enabled: true });
    if (!mutation.accepted) throw new Error('Fixture plugin desired-state mutation was rejected');
    const operation = await mutation.operation.wait();
    if (operation.status !== 'succeeded') {
      throw new Error(operation.diagnostic?.message ?? `Fixture plugin did not activate: ${operation.status}`);
    }
    const descriptorResult = normalizeContributionDescriptors(options.plugin.manifest.contributes ?? {});
    if (!descriptorResult.ok || !descriptorResult.descriptors) {
      throw new Error(descriptorResult.issues.map((entry) => `${entry.field}: ${entry.message}`).join('; '));
    }
    return {
      registry,
      manifest: options.plugin.manifest,
      contributions: descriptorResult.descriptors,
      snapshot: await registry.snapshot(),
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Fixture initialization and cleanup failed');
    }
    throw error;
  }
}
