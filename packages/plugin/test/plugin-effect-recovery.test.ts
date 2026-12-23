import { expect, test } from 'bun:test';
import { EffectScope } from '../src/runtime/effect-scope';

test('shared EffectScope retries failed cleanup only and remains closed', async () => {
  const scope = new EffectScope('retry');
  const calls: string[] = [];
  let attempts = 0;
  scope.defer(() => { calls.push('success'); });
  scope.defer(() => { calls.push('retry'); if (++attempts === 1) throw new Error('once'); });
  await expect(scope.close()).rejects.toThrow('cleanup failed');
  await scope.retryFailedCleanup();
  await scope.close();
  expect(calls).toEqual(['retry', 'success', 'retry']);
  expect(scope.active).toBe(false);
  expect(scope.ownedEffectCount).toBe(0);
});

test('cleanup timeout does not forget or duplicate still-running work', async () => {
  const scope = new EffectScope({ name: 'slow', cleanupTimeoutMs: 5 });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  scope.defer(async () => { calls++; await gate; });
  try {
    await expect(scope.close()).rejects.toThrow('cleanup stuck');
    await expect(scope.retryFailedCleanup()).rejects.toThrow('cleanup stuck');
    expect(calls).toBe(1);
  } finally { release(); }
  await scope.retryFailedCleanup();
  expect(calls).toBe(1);
});

test('closed children unlink; failed child cleanup remains retryable by its parent', async () => {
  const parent = new EffectScope('parent');
  for (let i = 0; i < 100; i++) {
    const child = parent.createChild(`child:${i}`);
    expect(parent.ownedEffectCount).toBe(1);
    await child.close();
    expect(parent.ownedEffectCount).toBe(0);
  }
  let attempts = 0;
  parent.createChild('failed').defer(() => { if (++attempts === 1) throw new Error('once'); });
  await expect(parent.close()).rejects.toThrow('cleanup failed');
  await parent.retryFailedCleanup();
  expect(attempts).toBe(2);
  expect(parent.ownedEffectCount).toBe(0);
});

test('retry before closing fails and invalid timeout fails immediately', () => {
  expect(() => new EffectScope('open').retryFailedCleanup()).toThrow('active');
  for (const cleanupTimeoutMs of [0, -1, NaN, Infinity]) {
    expect(() => new EffectScope({ name: 'invalid', cleanupTimeoutMs })).toThrow('positive');
  }
});

test('parent cleanup retries a child that already failed its own cleanup', async () => {
  const parent = new EffectScope('parent');
  const child = parent.createChild('child');
  let calls = 0;
  child.defer(() => { if (++calls === 1) throw new Error('first attempt'); });
  await expect(child.close()).rejects.toThrow('cleanup failed');
  await parent.close();
  expect(calls).toBe(2);
  expect(parent.ownedEffectCount).toBe(0);
});

test('parent retry clears stale failure after the child was recovered independently', async () => {
  const parent = new EffectScope('parent');
  const child = parent.createChild('child');
  let calls = 0;
  child.defer(() => { if (++calls === 1) throw new Error('first attempt'); });
  await expect(parent.close()).rejects.toThrow('cleanup failed');
  await child.retryFailedCleanup();
  await parent.retryFailedCleanup();
  await parent.close();
  expect(calls).toBe(2);
});
