import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  MemoryPluginSecretsBackend,
  PluginRegistry,
  createMemoryPluginRuntimeDomain,
  type ContributionHostContext,
} from '../src/index';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('generation-guarded contribution leases', () => {
  test('requires Host context, rechecks generation after settlement, and disposes late values', async () => {
    const registry = registryFor('late-settlement');
    let settle!: (value: { id: string }) => void;
    const pending = new Promise<{ id: string }>((resolve) => {
      settle = resolve;
    });
    await registry.start();
    const mutation = await registry.register(
      {
        manifest: {
          manifestVersion: 1,
          id: 'lease.plugin',
          name: 'Lease plugin',
          version: '1.0.0',
          runtime: { main: 'index.ts' },
          contributes: {
            provider: {
              id: 'main',
              executable: true,
              defaultOptions: { region: 'default' },
              schema: { fields: [{ name: 'region', type: 'string', required: true }] },
            },
          },
        },
        setup(ctx) {
          ctx.bind({ type: 'provider', id: 'main', factory: () => pending });
        },
      },
      { enabled: true },
    );
    if (!mutation.accepted) throw new Error('registration rejected');
    await mutation.operation.wait();
    const lease = await registry.resolveContribution('lease.plugin', 'provider', 'main');
    expect('binding' in lease).toBe(false);
    expect(lease.generation).toBe(1);
    await expect(lease.invoke({}, undefined as never)).rejects.toThrow('Host context');

    const disposed: unknown[] = [];
    const context = createHostContext((value) => disposed.push(value));
    const invocation = lease.invoke({}, context);
    const disabled = await registry.disable('lease.plugin');
    if (!disabled.accepted) throw new Error('disable rejected');
    await disabled.operation.wait();
    expect(lease.signal.aborted).toBe(true);
    expect(context.signal.aborted).toBe(true);
    settle({ id: 'late' });
    await expect(invocation).rejects.toThrow('revoked');
    expect(disposed).toEqual([{ id: 'late' }]);
    await expect(lease.invoke({}, createHostContext())).rejects.toThrow('revoked');
    await registry.close();
  });

  test('validates defaults and options through the lease without exporting a factory', async () => {
    const registry = registryFor('validated-lease');
    await registry.start();
    const mutation = await registry.register(
      {
        manifest: {
          manifestVersion: 1,
          id: 'validated.plugin',
          name: 'Validated plugin',
          version: '1.0.0',
          runtime: { main: 'index.ts' },
          contributes: {
            command: {
              id: 'run',
              executable: true,
              defaultOptions: { count: 2 },
              schema: { fields: [{ name: 'count', type: 'number', minimum: 1 }] },
            },
          },
        },
        setup(ctx) {
          ctx.bind({ type: 'command', id: 'run', factory: (options) => options.count });
        },
      },
      { enabled: true },
    );
    if (!mutation.accepted) throw new Error('registration rejected');
    await mutation.operation.wait();
    const lease = await registry.resolveContribution('validated.plugin', 'command', 'run');
    expect(await lease.invoke({}, createHostContext())).toBe(2);
    await expect(lease.invoke({ count: 0 }, createHostContext())).rejects.toThrow('minimum');
    await registry.close();
  });
});

function registryFor(runtimeDomainId: string): PluginRegistry {
  const root = mkdtempSync(join(tmpdir(), 'nerax-contribution-lease-'));
  roots.push(root);
  return new PluginRegistry({
    domain: createMemoryPluginRuntimeDomain({
      runtimeDomainId,
      root,
      secretsBackend: new MemoryPluginSecretsBackend('test-memory'),
    }),
  });
}

function createHostContext(dispose: (value: unknown) => void | Promise<void> = () => undefined): ContributionHostContext {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    abort: (reason) => controller.abort(reason),
    dispose,
  };
}
