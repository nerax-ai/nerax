import { describe, expect, test } from 'bun:test';
import { createServiceToken } from '../src/contract/service-token';
import { Fiber, RuntimeContextRevokedError, type FiberChildScope } from '../src/runtime/fiber';
import { ServiceGraph, type ServiceAccessRequest } from '../src/runtime/service-graph';

function allow(request: ServiceAccessRequest): boolean {
  return ['provide', 'consume'].includes(request.action);
}

describe('runtime Fiber generation ownership', () => {
  test('keeps missing required services pending before setup while optional services do not block', async () => {
    const graph = new ServiceGraph({ authorize: allow });
    const app = graph.createScope({ id: 'app', kind: 'application', owner: { pluginId: '$host', generation: 1 } });
    let blockedSetupCalls = 0;
    const blocked = new Fiber({
      pluginId: 'blocked-consumer',
      desiredRevision: 2,
      generation: 5,
      graph,
      parentScope: app,
      services: { required: ['search'], optional: ['telemetry'] },
    });

    const blockedResult = await blocked.start(() => {
      blockedSetupCalls += 1;
    });
    expect(blockedResult).toMatchObject({ status: 'pending', missingRequired: ['search'] });
    expect(blocked.state).toBe('pending');
    expect(blockedSetupCalls).toBe(0);

    graph.provide(app, createServiceToken('search'), { ready: true }, { pluginId: 'provider', generation: 1 });
    expect(
      await blocked.start(() => {
        blockedSetupCalls++;
      }),
    ).toMatchObject({ status: 'ready' });
    await blocked.publish();
    expect(blockedSetupCalls).toBe(1);
    await blocked.stop('dependency became available');

    let optionalSetupCalls = 0;
    const optional = new Fiber({
      pluginId: 'optional-consumer',
      desiredRevision: 2,
      generation: 6,
      graph,
      parentScope: app,
      services: { optional: ['telemetry'] },
    });
    expect(
      await optional.start(() => {
        optionalSetupCalls++;
      }),
    ).toMatchObject({ status: 'ready' });
    await optional.publish();
    expect(optional.state).toBe('active');
    expect(optionalSetupCalls).toBe(1);
    await optional.stop('test complete');
  });

  test('owns setup effects and surfaces setup plus aggregate cleanup failures', async () => {
    const graph = new ServiceGraph();
    const order: string[] = [];
    const fiber = new Fiber({ pluginId: 'failing', desiredRevision: 1, generation: 1, graph });

    const result = await fiber.start((ctx) => {
      ctx.defer(() => order.push('first'), 'first');
      ctx.defer(() => {
        order.push('broken');
        throw new Error('cleanup broke');
      }, 'broken');
      ctx.defer(() => order.push('last'), 'last');
      throw new Error('setup broke');
    });

    expect(result.status).toBe('failed');
    expect(fiber.state).toBe('failed');
    expect(order).toEqual(['last', 'broken', 'first']);
    expect(fiber.terminalDiagnostic).toMatchObject({
      kind: 'setup-failed',
      cause: expect.objectContaining({ message: 'setup broke' }),
      cleanupFailures: [expect.objectContaining({ label: 'broken' })],
    });
  });

  test('keeps declared services and contribution bindings staged until runtime publication', async () => {
    const graph = new ServiceGraph({ authorize: allow });
    const appOwner = { pluginId: '$host', generation: 1 };
    const app = graph.createScope({ id: 'staging-app', kind: 'application', owner: appOwner });
    const observer = graph.createScope({ id: 'observer', kind: 'plugin', owner: appOwner, parent: app });
    const search = createServiceToken('staged-search');
    const fiber = new Fiber({
      pluginId: 'staged-provider',
      desiredRevision: 3,
      generation: 9,
      graph,
      parentScope: app,
      publishScope: app,
      services: { provided: [search.id] },
      contributionDescriptors: [{ type: 'tool', id: 'search', executable: true }],
    });

    expect(
      await fiber.start((ctx) => {
        ctx.provide(search, { ok: true });
        ctx.bind({ type: 'tool', id: 'search', factory: () => ({ ok: true }) });
      }),
    ).toMatchObject({ status: 'ready' });
    expect(fiber.stagedBindings).toHaveLength(1);
    expect(fiber.publishedBindings).toHaveLength(0);
    expect(() => graph.resolve(observer, search, appOwner)).toThrow(
      expect.objectContaining({ code: 'service_missing' }),
    );

    await fiber.publish();
    expect(fiber.publishedBindings).toHaveLength(1);
    expect(graph.resolve(observer, search, appOwner).value).toEqual({ ok: true });
    await fiber.stop('test complete');
  });

  test('revokes consumers before closing provider resources on termination or token withdrawal', async () => {
    const graph = new ServiceGraph({ authorize: allow });
    const app = graph.createScope({ id: 'app', kind: 'application', owner: { pluginId: '$host', generation: 1 } });
    const search = createServiceToken<{ health: string }>('search');
    const order: string[] = [];
    const value = { health: 'healthy' };
    const provider = new Fiber({
      pluginId: 'provider',
      desiredRevision: 1,
      generation: 1,
      graph,
      parentScope: app,
      publishScope: app,
      services: { provided: ['search'] },
    });
    await provider.start((ctx) => {
      ctx.provide(search, value);
      ctx.defer(() => order.push('provider'));
    });
    await provider.publish();

    const consumer = new Fiber({
      pluginId: 'consumer',
      desiredRevision: 1,
      generation: 1,
      graph,
      parentScope: app,
      services: { required: ['search'] },
    });
    await consumer.start((ctx) => {
      expect(ctx.resolve(search)).toBe(value);
      ctx.defer(() => order.push('consumer'));
    });
    await consumer.publish();

    value.health = 'degraded';
    await Promise.resolve();
    expect(consumer.state).toBe('active');

    const binding = provider.publishedServices[0]!;
    await graph.withdraw(binding, 'token-withdrawn');
    expect(consumer.state).toBe('stopped');
    expect(order).toEqual(['consumer']);

    await provider.stop('provider termination');
    expect(order).toEqual(['consumer', 'provider']);
  });

  test('provider Fiber termination revokes and disposes its active consumer first', async () => {
    const graph = new ServiceGraph({ authorize: allow });
    const app = graph.createScope({
      id: 'termination-app',
      kind: 'application',
      owner: { pluginId: '$host', generation: 1 },
    });
    const search = createServiceToken('termination-search');
    const order: string[] = [];
    const provider = new Fiber({
      pluginId: 'termination-provider',
      desiredRevision: 1,
      generation: 1,
      graph,
      parentScope: app,
      publishScope: app,
      services: { provided: [search.id] },
    });
    await provider.start((ctx) => {
      ctx.provide(search, { ok: true });
      ctx.defer(() => order.push('provider'));
    });
    await provider.publish();

    const consumerFiber = new Fiber({
      pluginId: 'termination-consumer',
      desiredRevision: 1,
      generation: 1,
      graph,
      parentScope: app,
      services: { required: [search.id] },
    });
    await consumerFiber.start((ctx) => {
      expect(ctx.resolve(search)).toEqual({ ok: true });
      ctx.defer(() => order.push('consumer'));
    });
    await consumerFiber.publish();

    await provider.stop('provider termination');
    expect(consumerFiber.state).toBe('stopped');
    expect(order).toEqual(['consumer', 'provider']);
  });

  test('rejects all context mutation after generation revocation', async () => {
    const fiber = new Fiber({
      pluginId: 'revoked',
      desiredRevision: 1,
      generation: 7,
      graph: new ServiceGraph(),
    });
    let captured!: Parameters<Parameters<typeof fiber.start>[0]>[0];
    await fiber.start((ctx) => {
      captured = ctx;
    });
    await fiber.publish();
    await fiber.stop('superseded');

    expect(() => captured.defer(() => undefined)).toThrow(RuntimeContextRevokedError);
    expect(() => captured.bind({ type: 'tool', id: 'late', factory: () => undefined })).toThrow(
      RuntimeContextRevokedError,
    );
  });

  test('cleans child effects even when child service revocation fails', async () => {
    const graph = new ServiceGraph({ authorize: allow });
    const fiber = new Fiber({ pluginId: 'child-owner', desiredRevision: 1, generation: 1, graph });
    let child!: FiberChildScope;
    const cleanup: string[] = [];

    await fiber.start((ctx) => {
      child = ctx.createChildScope('worker');
      child.effects.defer(() => cleanup.push('effect'));
    });
    await fiber.publish();

    const token = createServiceToken('child-service');
    graph.provide(child.services, token, { ok: true }, fiber.owner);
    graph.observeRequired(child.services, { pluginId: 'child-consumer', generation: 1 }, [token.id], () => {
      throw new Error('consumer cleanup failed');
    });

    await expect(child.close('child complete')).rejects.toBeInstanceOf(AggregateError);
    expect(cleanup).toEqual(['effect']);
    await fiber.stop('test complete');
  });
});
