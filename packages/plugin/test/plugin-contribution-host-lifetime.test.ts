import { describe, expect, test } from 'bun:test';
import { getEventListeners } from 'node:events';
import {
  createContributionLease,
  type ContributionFactory,
  type ContributionHostContext,
} from '../src/contract/contribution';

type Resource = { id: string };
type Host = ContributionHostContext<Resource>;
const resource: Resource = { id: 'resource' };
const listeners = (signal: AbortSignal) => getEventListeners(signal, 'abort').length;

function fixture(factory: ContributionFactory<Resource, Host> = () => resource, generation = new AbortController(), candidateFingerprint = 'host-lifetime-candidate') {
  const lease = createContributionLease({
    candidateFingerprint,
    pluginId: 'host-lifetime', generation: 1, signal: generation.signal, isCurrent: () => true,
    descriptor: {
      type: 'command', id: 'run', executable: true, defaultOptions: { count: 1 },
      schema: { fields: [{ name: 'count', type: 'number', minimum: 1 }] },
    },
    binding: { type: 'command', id: 'run', factory },
  });
  return { generation, lease };
}

function host(dispose: Host['dispose'] = () => {}) {
  const controller = new AbortController();
  const aborted: unknown[] = [];
  const disposed: Array<{ value: Resource; reason: unknown }> = [];
  const context: Host = {
    signal: controller.signal,
    abort(reason) { aborted.push(reason); controller.abort(reason); },
    async dispose(value, reason) { disposed.push({ value, reason }); await dispose(value, reason); },
  };
  return { controller, context, aborted, disposed };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}

describe('contribution invocation host ownership', () => {
  test('cannot create a lease without a candidate identity', () => {
    for (const identity of ['', '   ', null, 42]) {
      expect(() => fixture(undefined, undefined, identity as string)).toThrow('candidate fingerprint');
    }
  });

  test('normal host close releases its generation listener on every invocation', async () => {
    const { generation, lease } = fixture();
    for (let index = 0; index < 25; index++) {
      const h = host();
      expect(await lease.invoke({}, h.context)).toBe(resource);
      expect(listeners(generation.signal)).toBe(1);
      h.controller.abort('host closed');
      expect(listeners(generation.signal)).toBe(0);
      expect(listeners(h.context.signal)).toBe(0);
      expect(h.aborted).toEqual([]);
      expect(h.disposed).toEqual([]); // Successfully returned resources belong to the Host.
    }
    expect(generation.signal.aborted).toBe(false);
  });

  test('retains revocation for a successful resource until its host ends', async () => {
    const { generation, lease } = fixture();
    const h = host();
    await lease.invoke({}, h.context);
    generation.abort('generation revoked');
    expect(h.context.signal.aborted).toBe(true);
    expect(h.aborted).toEqual(['generation revoked']);
    expect(h.disposed).toEqual([]);
    expect(listeners(generation.signal)).toBe(0);
    expect(listeners(h.context.signal)).toBe(0);
  });

  test('an already closed host cannot execute a factory or cleanup side effect', async () => {
    let calls = 0;
    const { generation, lease } = fixture(() => { calls++; return resource; });
    const h = host();
    h.controller.abort('already closed');
    await expect(lease.invoke({}, h.context)).rejects.toThrow('revoked');
    expect(calls).toBe(0);
    expect(h.aborted).toEqual([]);
    expect(h.disposed).toEqual([]);
    expect(listeners(generation.signal)).toBe(0);
  });

  test('invalid options do not retain or abort the host', async () => {
    let calls = 0;
    const { generation, lease } = fixture(() => { calls++; return resource; });
    const h = host();
    await expect(lease.invoke({ count: 0 }, h.context)).rejects.toThrow('minimum');
    expect(calls).toBe(0);
    expect(listeners(generation.signal)).toBe(0);
    expect(listeners(h.context.signal)).toBe(0);
    generation.abort('later revocation');
    expect(h.aborted).toEqual([]);
  });

  test('invalid binding does not retain or abort the host', async () => {
    const generation = new AbortController();
    const lease = createContributionLease({
      candidateFingerprint: 'host-lifetime-candidate',
      pluginId: 'host-lifetime', generation: 1, signal: generation.signal, isCurrent: () => true,
      descriptor: { type: 'command', id: 'run', executable: true },
      binding: { type: 'command', id: 'undeclared', factory: () => resource },
    });
    const h = host();
    await expect(lease.invoke({}, h.context)).rejects.toThrow('undeclared_binding');
    expect(listeners(generation.signal)).toBe(0);
    expect(listeners(h.context.signal)).toBe(0);
  });

  for (const failure of ['throw', 'reject']) {
    test(`factory ${failure} releases only that invocation's listeners`, async () => {
      const error = new Error(`factory ${failure}`);
      const factory: ContributionFactory<Resource, Host> = () => {
        if (failure === 'throw') throw error;
        return Promise.reject(error);
      };
      const { generation, lease } = fixture(factory);
      const h = host();
      await expect(lease.invoke({}, h.context)).rejects.toBe(error);
      expect(listeners(generation.signal)).toBe(0);
      expect(listeners(h.context.signal)).toBe(0);
      generation.abort('later revocation');
      expect(h.aborted).toEqual([]);
      expect(h.disposed).toEqual([]);
    });
  }

  test('a failed invocation on a shared host preserves other successful revocation chains', async () => {
    const first = fixture();
    const second = fixture();
    const failed = fixture(() => { throw new Error('failed invocation'); }, first.generation);
    const h = host();
    await first.lease.invoke({}, h.context);
    await second.lease.invoke({}, h.context);
    await expect(failed.lease.invoke({}, h.context)).rejects.toThrow('failed invocation');
    expect(listeners(first.generation.signal)).toBe(1);
    expect(listeners(second.generation.signal)).toBe(1);
    second.generation.abort('second revoked');
    expect(h.aborted).toEqual(['second revoked']);
    expect(listeners(first.generation.signal)).toBe(0);
    expect(listeners(second.generation.signal)).toBe(0);
    first.generation.abort('first revoked');
    expect(h.aborted).toEqual(['second revoked']);
  });

  test('multiple successful invocations on one host revoke it only once', async () => {
    const { generation, lease } = fixture();
    const h = host();
    await Promise.all([lease.invoke({}, h.context), lease.invoke({}, h.context)]);
    expect(listeners(generation.signal)).toBe(2);
    generation.abort('generation revoked');
    expect(h.aborted).toEqual(['generation revoked']);
    expect(listeners(generation.signal)).toBe(0);
    expect(listeners(h.context.signal)).toBe(0);
  });

  test('host close followed by generation revocation while waiting cannot duplicate ownership cleanup', async () => {
    const pending = deferred<Resource>();
    const { generation, lease } = fixture(() => pending.promise);
    const h = host();
    const invocation = lease.invoke({}, h.context);
    h.controller.abort('host closed');
    generation.abort('generation revoked');
    expect(h.aborted).toEqual([]);
    pending.resolve(resource);
    await expect(invocation).rejects.toThrow('revoked');
    expect(h.disposed).toHaveLength(1);
    expect(listeners(generation.signal)).toBe(0);
    expect(listeners(h.context.signal)).toBe(0);
  });

  for (const cancellation of ['host', 'generation']) {
    test(`${cancellation} cancellation while the factory waits disposes the late value exactly once`, async () => {
      const pending = deferred<Resource>();
      const { generation, lease } = fixture(() => pending.promise);
      const h = host();
      const invocation = lease.invoke({}, h.context);
      if (cancellation === 'host') h.controller.abort('host closed');
      else generation.abort('generation revoked');
      expect(listeners(generation.signal)).toBe(0);
      expect(listeners(h.context.signal)).toBe(0);
      pending.resolve(resource);
      await expect(invocation).rejects.toThrow('revoked');
      expect(h.disposed).toHaveLength(1);
      expect(h.disposed[0]?.value).toBe(resource);
      expect(h.aborted).toHaveLength(cancellation === 'generation' ? 1 : 0);
      generation.abort('later revocation');
      expect(h.disposed).toHaveLength(1);
    });

    test(`factory rejection after ${cancellation} cancellation stays observable without phantom disposal`, async () => {
      const pending = deferred<Resource>();
      const { generation, lease } = fixture(() => pending.promise);
      const h = host();
      const invocation = lease.invoke({}, h.context);
      if (cancellation === 'host') h.controller.abort('host closed');
      else generation.abort('generation revoked');
      const error = new Error('late factory rejected');
      pending.reject(error);
      await expect(invocation).rejects.toBe(error);
      expect(h.disposed).toEqual([]);
      expect(listeners(generation.signal)).toBe(0);
      expect(listeners(h.context.signal)).toBe(0);
    });
  }

  test('late cleanup stays awaited and its failure remains observable without duplicate disposal', async () => {
    const pending = deferred<Resource>();
    const cleanup = deferred<void>();
    const cleanupStarted = deferred<void>();
    const { generation, lease } = fixture(() => pending.promise);
    const h = host(() => { cleanupStarted.resolve(); return cleanup.promise; });
    let settled = false;
    const invocation = lease.invoke({}, h.context).finally(() => { settled = true; });
    h.controller.abort('host closed');
    pending.resolve(resource);
    await cleanupStarted.promise;
    expect(settled).toBe(false);
    expect(h.disposed).toHaveLength(1);
    generation.abort('generation revoked during cleanup');
    expect(listeners(generation.signal)).toBe(0);
    expect(h.disposed).toHaveLength(1);
    const error = new Error('late disposal failed');
    cleanup.reject(error);
    await expect(invocation).rejects.toBe(error);
    expect(settled).toBe(true);
    expect(h.disposed).toHaveLength(1);
  });
});
