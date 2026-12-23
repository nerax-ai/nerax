import { expect, test } from 'bun:test';
import { ReconcileScheduler } from '../src/manager/reconcile-scheduler';

test('a failed notification retries without requiring another event', async () => {
  let attempts = 0;
  const errors: unknown[] = [];
  const scheduler = new ReconcileScheduler(
    async () => {
      if (++attempts === 1) throw new Error('temporary read failure');
    },
    (error) => {
      errors.push(error);
    },
  );
  try {
    scheduler.request();
    for (let i = 0; i < 100 && attempts < 2; i++) await Bun.sleep(10);
    expect(attempts).toBe(2);
    expect(errors).toHaveLength(1);
  } finally {
    scheduler.close();
  }
});

test('persistent failure has a bounded retry budget and close cancels retries', async () => {
  let attempts = 0;
  const scheduler = new ReconcileScheduler(async () => {
    attempts++;
    throw new Error('offline');
  });
  try {
    scheduler.request();
    await Bun.sleep(1100);
    expect(attempts).toBe(4);
    scheduler.request();
    await Bun.sleep(10);
    expect(attempts).toBe(5);
    scheduler.close();
    await Bun.sleep(150);
    expect(attempts).toBe(5);
  } finally {
    scheduler.close();
  }
});

test('requests arriving during a running pass coalesce without reentry', async () => {
  let finish!: () => void;
  const barrier = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let attempts = 0;
  let active = 0;
  let peak = 0;
  const scheduler = new ReconcileScheduler(async () => {
    peak = Math.max(peak, ++active);
    if (++attempts === 1) await barrier;
    active--;
  });
  try {
    scheduler.request();
    await Promise.resolve();
    for (let i = 0; i < 10; i++) scheduler.request();
    finish();
    for (let i = 0; i < 100 && attempts < 2; i++) await Bun.sleep(5);
    expect(attempts).toBe(2);
    expect(peak).toBe(1);
  } finally {
    finish();
    scheduler.close();
  }
});
