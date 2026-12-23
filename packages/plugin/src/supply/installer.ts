import { existsSync } from 'fs';
import { join } from 'path';
import { BunInstaller } from '../bun-installer';
import type { PluginCompatibilityConfig } from '../compatibility';
import { normalizeManifestOrThrow, type PluginManifest } from '../contract/manifest';
import type { PluginPermissionPolicy } from '../permissions';
import { scrubSourceForLog } from '../source/redaction';
import type { PluginSourceDescriptor, PluginSourceType } from '../source/types';
import type { PluginDependencyInstallContext, PluginLogger } from '../types';
import { assertPluginArtifactIntegrity, type PluginArtifactIntegrity } from './integrity';
import {
  authorizeSupplySource,
  candidateAuthorizationRequest,
  preflightSupplyCandidate,
  type CandidateAuthorizer,
  type SourceAuthorizer,
} from './preflight';
import { createDesiredPluginState, type DesiredStateCommitResult, type SupplyStateStore } from './state-store';

export interface AcquiredSupplyArtifact {
  pluginDir: string;
  artifactSlot: string;
}

export interface PublishedSupplyArtifact {
  artifactKey: string;
}

export interface SupplyCandidateInspection {
  manifest: PluginManifest;
  integrity?: PluginArtifactIntegrity;
}

export interface SupplyPreparation<TArtifact extends AcquiredSupplyArtifact> {
  kind: 'builtin' | 'custom';
  tooling: { trusted?: boolean; integrity?: string };
  allowScripts?: boolean;
  run(artifact: TArtifact, context: { manifest: PluginManifest; signal?: AbortSignal }): Promise<void> | void;
}

export type SupplyInstallResult<TPublished extends PublishedSupplyArtifact> =
  | ({ accepted: true; pluginId: string; artifact: TPublished } & Extract<DesiredStateCommitResult, { accepted: true }>)
  | ({ accepted: false; pluginId: string; artifact: TPublished } & Extract<
      DesiredStateCommitResult,
      { accepted: false }
    >);

export async function installSupplyCandidate<
  TArtifact extends AcquiredSupplyArtifact,
  TPublished extends PublishedSupplyArtifact,
>(input: {
  source: PluginSourceDescriptor;
  sourceLabel: string;
  enabled: boolean;
  configuration?: Parameters<typeof createDesiredPluginState>[0]['configuration'];
  expectedRevision?: number;
  replaceExistingPlugin?: boolean;
  store: SupplyStateStore;
  authorizeSource: SourceAuthorizer;
  authorizeCandidate: CandidateAuthorizer;
  acquire(source: PluginSourceDescriptor): Promise<TArtifact>;
  inspect(artifact: TArtifact): Promise<SupplyCandidateInspection> | SupplyCandidateInspection;
  discard?(artifact: TArtifact): Promise<void> | void;
  verifyIntegrity?(
    artifact: TArtifact,
    inspection: SupplyCandidateInspection,
    phase: 'before-preparation' | 'after-preparation',
  ): Promise<void> | void;
  preparation?: SupplyPreparation<TArtifact>;
  publish(artifact: TArtifact): Promise<TPublished>;
  reclaim(artifact: TPublished): Promise<void> | void;
  permissionPolicy?: PluginPermissionPolicy;
  compatibility?: PluginCompatibilityConfig;
  signal?: AbortSignal;
}): Promise<SupplyInstallResult<TPublished>> {
  input.signal?.throwIfAborted();
  const source = await authorizeSupplySource(input.source, input.sourceLabel, input.authorizeSource);
  input.signal?.throwIfAborted();

  const acquired = await input.acquire(source);
  let published: TPublished | undefined;
  let publishedReclaimed = false;
  try {
    input.signal?.throwIfAborted();
    const initialInspection = normalizeInspection(await input.inspect(acquired));
    await verifyCandidateIntegrity(input, acquired, initialInspection, 'before-preparation');

    const current = await input.store.read();
    const existing = current.plugins[initialInspection.manifest.id];
    if (existing && existing.packageName !== acquired.artifactSlot && !input.replaceExistingPlugin) {
      throw new Error(
        `Duplicate plugin Manifest id: ${initialInspection.manifest.id} already belongs to ${existing.packageName}`,
      );
    }

    const authorization = await preflightSupplyCandidate({
      source,
      sourceLabel: input.sourceLabel,
      manifest: initialInspection.manifest,
      integrity: initialInspection.integrity,
      artifactIdentity: acquired.artifactSlot,
      permissionPolicy: input.permissionPolicy,
      compatibility: input.compatibility,
      authorize: input.authorizeCandidate,
    });

    if (input.preparation) {
      assertPreparationAllowed(input.preparation, authorization.decision.allowExecutablePreparation === true);
      await input.preparation.run(acquired, { manifest: initialInspection.manifest, signal: input.signal });
      input.signal?.throwIfAborted();
      const preparedInspection = normalizeInspection(await input.inspect(acquired));
      await verifyCandidateIntegrity(input, acquired, preparedInspection, 'after-preparation');
      const preparedRequest = candidateAuthorizationRequest({
        source,
        sourceLabel: input.sourceLabel,
        manifest: preparedInspection.manifest,
        integrity: preparedInspection.integrity,
        artifactIdentity: acquired.artifactSlot,
      });
      if (preparedRequest.fingerprint !== authorization.request.fingerprint) {
        throw new Error('Candidate declarations changed after preparation');
      }
    }

    input.signal?.throwIfAborted();
    published = await input.publish(acquired);
    const desired = createDesiredPluginState({
      packageName: acquired.artifactSlot,
      manifest: initialInspection.manifest,
      source,
      sourceLabel: input.sourceLabel,
      integrity: initialInspection.integrity ?? initialInspection.manifest.integrity,
      artifactKey: published.artifactKey,
      artifactIdentity: acquired.artifactSlot,
      enabled: input.enabled,
      configuration: input.configuration,
      previous: existing,
    });
    const commit = await input.store.commit({
      expectedRevision: input.expectedRevision ?? current.revision,
      upsert: [desired],
    });
    if (!commit.accepted) {
      publishedReclaimed = true;
      await input.reclaim(published);
    }
    return {
      ...commit,
      pluginId: initialInspection.manifest.id,
      artifact: published,
    } as SupplyInstallResult<TPublished>;
  } catch (error) {
    if (published && !publishedReclaimed) await input.reclaim(published);
    else await input.discard?.(acquired);
    throw error;
  }
}

function normalizeInspection(inspection: SupplyCandidateInspection): SupplyCandidateInspection {
  const manifest = normalizeManifestOrThrow(inspection.manifest);
  return { manifest, integrity: structuredClone(inspection.integrity ?? manifest.integrity) };
}

function assertPreparationAllowed(
  preparation: SupplyPreparation<AcquiredSupplyArtifact>,
  executablePreparationAuthorized: boolean,
): void {
  if (!preparation.tooling.trusted && !preparation.tooling.integrity) {
    throw new Error('Plugin preparation tooling must be trusted or integrity-pinned');
  }
  if ((preparation.kind === 'custom' || preparation.allowScripts === true) && !executablePreparationAuthorized) {
    throw new Error('Executable custom preparation was not authorized for candidate');
  }
}

async function verifyCandidateIntegrity<TArtifact extends AcquiredSupplyArtifact>(
  input: {
    sourceLabel: string;
    verifyIntegrity?(
      artifact: TArtifact,
      inspection: SupplyCandidateInspection,
      phase: 'before-preparation' | 'after-preparation',
    ): Promise<void> | void;
  },
  artifact: TArtifact,
  inspection: SupplyCandidateInspection,
  phase: 'before-preparation' | 'after-preparation',
): Promise<void> {
  if (input.verifyIntegrity) {
    await input.verifyIntegrity(artifact, inspection, phase);
    return;
  }
  if (inspection.manifest.integrity !== undefined) {
    assertPluginArtifactIntegrity(artifact.pluginDir, inspection.manifest.integrity, input.sourceLabel);
  }
}

export const defaultDependencyInstallTimeoutMs = 300_000;

export type PluginDependencyInstaller = (
  pluginDir: string,
  context: PluginDependencyInstallContext,
) => Promise<void> | void;

export type PluginDependencyInstallPolicy =
  | boolean
  | ((source: PluginSourceType, manifest: PluginManifest) => boolean | Promise<boolean>);

export interface PreparePluginDependenciesOptions {
  signal?: AbortSignal;
  sourceType: PluginSourceType;
  pluginDir: string;
  manifest: PluginManifest;
  sourceLabel: string;
  installDependencies?: PluginDependencyInstallPolicy;
  allowDependencyInstallScripts?: boolean;
  dependencyInstaller?: PluginDependencyInstaller;
  customPreparationAuthorized?: boolean;
  customToolingTrusted?: boolean;
  customToolingIntegrity?: string;
  bunChecksum?: string | Record<string, string>;
  timeoutMs?: number;
  logger: PluginLogger;
}

export async function preparePluginDependencies(options: PreparePluginDependenciesOptions): Promise<void> {
  options.signal?.throwIfAborted();
  const timeoutMs = options.timeoutMs ?? defaultDependencyInstallTimeoutMs;
  const shouldInstall = await shouldPrepareDependencies(options);
  options.signal?.throwIfAborted();
  if (!shouldInstall) return;

  if (options.dependencyInstaller) {
    if (!options.customPreparationAuthorized) {
      throw new Error('Executable custom preparation was not authorized for candidate');
    }
    if (!options.customToolingTrusted && !options.customToolingIntegrity) {
      throw new Error('Plugin preparation tooling must be trusted or integrity-pinned');
    }
    await runCustomInstaller(options, timeoutMs);
    return;
  }

  if (options.allowDependencyInstallScripts === true && !options.customPreparationAuthorized) {
    throw new Error('Executable dependency lifecycle scripts were not authorized for candidate');
  }

  await runBunInstaller(options, timeoutMs);
}

async function shouldPrepareDependencies(options: PreparePluginDependenciesOptions): Promise<boolean> {
  if (options.sourceType === 'npm') return false;
  if (typeof options.installDependencies === 'function') {
    return options.installDependencies(options.sourceType, options.manifest);
  }
  if (options.installDependencies !== undefined) return options.installDependencies;
  return options.sourceType === 'file' && existsSync(join(options.pluginDir, 'package.json'));
}

async function runCustomInstaller(options: PreparePluginDependenciesOptions, timeoutMs: number): Promise<void> {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const timeout = setTimeout(() => {
    controller.abort(new Error(`Plugin dependency install timed out for "${options.sourceLabel}"`));
  }, timeoutMs);
  timeout.unref?.();
  try {
    signal.throwIfAborted();
    // In-process callbacks cannot be killed. Keep staging owned until their cleanup settles.
    await options.dependencyInstaller!(options.pluginDir, {
      sourceType: options.sourceType,
      manifest: options.manifest,
      sourceLabel: options.sourceLabel,
      timeoutMs,
      signal,
    });
    signal.throwIfAborted();
  } finally {
    clearTimeout(timeout);
  }
}

async function runBunInstaller(options: PreparePluginDependenciesOptions, timeoutMs: number): Promise<void> {
  const systemBun = Bun.which('bun');
  if (!systemBun && !options.bunChecksum) {
    throw new Error(
      `Cannot install plugin dependencies for "${options.sourceLabel}" without a trusted system bun or pinned checksum`,
    );
  }
  const bunExe =
    systemBun ??
    (await new BunInstaller({
      logger: options.logger,
      checksum: options.bunChecksum,
      preferSystem: false,
    }).ensureBun(options.signal));
  options.signal?.throwIfAborted();
  const args = options.allowDependencyInstallScripts === true ? ['install'] : ['install', '--ignore-scripts'];
  const proc = Bun.spawn([bunExe, ...args], {
    cwd: options.pluginDir.replace(/\\/g, '/'),
    stderr: 'pipe',
  });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    proc.kill('SIGKILL');
  }, timeoutMs);
  timeout.unref?.();
  const abort = () => proc.kill('SIGKILL');
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  const stderr = new Response(proc.stderr).text();
  const exitCode = await proc.exited.finally(() => {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', abort);
  });
  const output = await stderr;
  options.signal?.throwIfAborted();
  if (timedOut) throw new Error(`Plugin install timed out for "${options.sourceLabel}"`);
  if (exitCode !== 0) {
    throw new Error(`Plugin install failed for "${options.sourceLabel}": ${scrubInstallerOutput(output)}`);
  }
  options.logger.info(`Installed plugin: ${options.sourceLabel}`);
}

function scrubInstallerOutput(value: string): string {
  return scrubSourceForLog(value)
    .replace(/[A-Za-z0-9._%+-]+:[A-Za-z0-9._%+-]+@/g, '[redacted]@')
    .trim()
    .slice(0, 2_000);
}
