import { describe, expect, test } from 'bun:test';
import { createServiceToken } from '../src/contract/service-token';
import { Fiber, type FiberRuntimeContext } from '../src/runtime/fiber';
import { ServiceGraph } from '../src/runtime/service-graph';
import { definePlugin, runPluginFixtureHost } from '../src/index';
import { PluginCandidateRepository } from '../src/runtime/candidate-repository';
import { MemoryPluginSecretsBackend } from '../src/registry-storage';
import { createDesiredPluginState } from '../src/supply/state-store';

describe('plugin author API', () => {
  test('custom external loaders reject removed teardown before invoking setup', async () => {
    let setups = 0;
    const plugin = {
      manifest: {
        manifestVersion: 1 as const,
        id: 'legacy',
        name: 'Legacy',
        version: '1.0.0',
        runtime: { main: 'inline' },
      },
      setup() {
        setups++;
      },
      teardown() {},
    };
    const repository = new PluginCandidateRepository({
      runtimeDomainId: 'external-contract',
      secretsBackend: new MemoryPluginSecretsBackend('external-contract'),
      loadExternal: async () => plugin,
    });
    const desired = createDesiredPluginState({ packageName: 'legacy', enabled: true, manifest: plugin.manifest });
    await expect(
      repository.loadCandidate(desired, new AbortController().signal, {
        generation: 1,
        desiredRevision: 1,
      }),
    ).rejects.toThrow('teardown was removed');
    expect(setups).toBe(0);
  });

  test('one definePlugin entry accepts manifest/setup and owns returned cleanup', async () => {
    let cleaned = 0;
    const plugin = definePlugin(
      {
        manifestVersion: 1,
        id: 'author-api',
        name: 'Author API',
        version: '1.0.0',
        runtime: { main: 'inline' },
      },
      async (ctx) => {
        ctx.effect(() => () => {
          cleaned++;
        });
        return () => {
          cleaned++;
        };
      },
    );
    const fixture = await runPluginFixtureHost({ plugin });
    try {
      expect(cleaned).toBe(0);
    } finally {
      await fixture.close();
    }
    expect(cleaned).toBe(2);
  });

  test('optional access returns undefined only for declared missing services', async () => {
    const telemetry = createServiceToken<{ log(): void }>('telemetry');
    const secret = createServiceToken('secret');
    const graph = new ServiceGraph({ authorize: (r) => r.action !== 'consume' });
    const app = graph.createScope({ id: 'app', kind: 'application', owner: { pluginId: '$host', generation: 1 } });
    const fiber = new Fiber({
      pluginId: 'optional',
      desiredRevision: 1,
      generation: 1,
      graph,
      parentScope: app,
      services: { optional: [telemetry.id] },
    });
    let context!: FiberRuntimeContext;
    expect(
      await fiber.start((ctx) => {
        context = ctx;
        expect(ctx.optional(telemetry)).toBeUndefined();
        expect(() => ctx.optional(secret)).toThrow('not declared');
      }),
    ).toEqual({ status: 'ready' });
    await fiber.publish();
    graph.provide(app, telemetry, { log() {} });
    expect(() => context.optional(telemetry)).toThrow('cannot access');
    await fiber.stop();
    expect(() => context.optional(telemetry)).toThrow('revoked');
  });
});
