import { describe, expect, test } from 'bun:test';
import { Fiber } from '../src/runtime/fiber';
import { startRuntimeOperation } from '../src/runtime/operation';
import { ServiceGraph } from '../src/runtime/service-graph';

describe('runtime cooperative cancellation', () => {
  test('retains a disposer failure returned during cancellation grace', async () => {
    const fiber = new Fiber({
      pluginId: 'cancel-cleanup',
      desiredRevision: 1,
      generation: 1,
      graph: new ServiceGraph(),
      operationTimeoutMs: 5,
      cleanupGraceMs: 100,
    });
    const result = await fiber.start(async ({ signal }) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      return () => {
        throw new Error('late disposer failed');
      };
    });
    expect(result.status).toBe('cancelled');
    expect(
      fiber.terminalDiagnostic?.cleanupFailures?.some(
        ({ error }) => error instanceof Error && error.message === 'late disposer failed',
      ),
    ).toBe(true);
    expect(fiber.effects.ownedEffectCount).toBe(1);
  });

  test('separates operation timeout from cleanup grace and names uncooperative work as stuck', async () => {
    let cleanupCalls = 0;
    const operation = startRuntimeOperation({
      label: 'uncooperative setup',
      timeoutMs: 5,
      cleanupGraceMs: 10,
      execute: async () => new Promise<never>(() => undefined),
      cleanup: async () => {
        cleanupCalls += 1;
      },
    });

    const result = await operation.result;

    expect(result).toMatchObject({ status: 'stuck', timedOut: true, label: 'uncooperative setup' });
    expect(operation.signal.aborted).toBe(true);
    expect(cleanupCalls).toBe(1);
  });

  test('one stuck operation does not block an unrelated operation or Fiber', async () => {
    const stuck = startRuntimeOperation({
      label: 'stuck',
      timeoutMs: 5,
      cleanupGraceMs: 10,
      execute: async () => new Promise<never>(() => undefined),
      cleanup: () => undefined,
    });
    const healthy = startRuntimeOperation({
      label: 'healthy',
      timeoutMs: 100,
      cleanupGraceMs: 20,
      execute: async () => 42,
      cleanup: () => undefined,
    });
    const fiber = new Fiber({ pluginId: 'healthy', desiredRevision: 1, generation: 1, graph: new ServiceGraph() });

    expect(await healthy.result).toMatchObject({ status: 'succeeded', value: 42 });
    expect(await fiber.start(() => undefined)).toMatchObject({ status: 'ready' });
    await fiber.publish();
    expect(fiber.state).toBe('active');
    expect(await stuck.result).toMatchObject({ status: 'stuck' });
    await fiber.stop('test complete');
  });

  test('Fiber timeout aborts the same signal, disposes late acquisition, and revokes publication', async () => {
    let resolveResource!: (resource: { id: string }) => void;
    const resource = new Promise<{ id: string }>((resolve) => {
      resolveResource = resolve;
    });
    const disposed: string[] = [];
    let signal!: AbortSignal;
    const fiber = new Fiber({
      pluginId: 'timeout',
      desiredRevision: 1,
      generation: 2,
      graph: new ServiceGraph(),
      operationTimeoutMs: 5,
      cleanupGraceMs: 10,
    });

    const starting = fiber.start(async (ctx) => {
      signal = ctx.signal;
      await ctx.acquire(
        () => resource,
        (value) => disposed.push(value.id),
        'late',
      );
    });
    const result = await starting;
    resolveResource({ id: 'resource' });
    await Promise.resolve();
    await Promise.resolve();

    expect(signal.aborted).toBe(true);
    expect(result.status).toBe('stuck');
    expect(fiber.state).toBe('stuck');
    expect(fiber.terminalDiagnostic).toMatchObject({ kind: 'operation-stuck', timedOut: true });
    expect(disposed).toEqual(['resource']);
    await expect(fiber.publish()).rejects.toThrow('generation is revoked');
  });
});
