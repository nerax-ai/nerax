import { describe, expect, test } from 'bun:test';
import { EventHub } from '../src/manager/events';

describe('plugin manager event recovery', () => {
  test('uses a global cursor and snapshot watermark without a blind interval', async () => {
    const hub = new EventHub<{ pluginId: string; state: string }>({ capacity: 8, subscriberCapacity: 4 });
    hub.publish({ pluginId: 'alpha', state: 'activating' });
    const watermark = hub.watermark;
    hub.publish({ pluginId: 'alpha', state: 'active' });
    const subscription = hub.subscribe({ afterCursor: watermark });
    expect(await subscription.next()).toEqual({
      done: false,
      value: { type: 'event', cursor: 2, value: { pluginId: 'alpha', state: 'active' } },
    });
    await subscription.return();
  });

  test('never awaits subscribers and emits an explicit gap after retention or queue overflow', async () => {
    const hub = new EventHub<number>({ capacity: 2, subscriberCapacity: 1 });
    hub.publish(1);
    hub.publish(2);
    hub.publish(3);
    const old = hub.subscribe({ afterCursor: 0 });
    expect(await old.next()).toEqual({ done: false, value: { type: 'gap', afterCursor: 0, watermark: 3 } });
    await old.return();

    const slow = hub.subscribe({ afterCursor: 3 });
    hub.publish(4);
    hub.publish(5);
    hub.publish(6);
    expect(await slow.next()).toEqual({ done: false, value: { type: 'gap', afterCursor: 3, watermark: 6 } });
    await slow.return();
  });

  test('turns a future cursor or oversized replay into a recoverable gap', async () => {
    const hub = new EventHub<number>({ capacity: 8, subscriberCapacity: 2 });
    hub.publish(1);
    hub.publish(2);
    hub.publish(3);

    const future = hub.subscribe({ afterCursor: 100 });
    expect(await future.next()).toEqual({
      done: false,
      value: { type: 'gap', afterCursor: 100, watermark: 3 },
    });
    hub.publish(4);
    expect(await future.next()).toEqual({ done: false, value: { type: 'event', cursor: 4, value: 4 } });
    await future.return();

    const replay = hub.subscribe({ afterCursor: 0, capacity: 2 });
    expect(await replay.next()).toEqual({
      done: false,
      value: { type: 'gap', afterCursor: 0, watermark: 4 },
    });
    await replay.return();
  });

  test('closes a pending iterator and rejects concurrent next calls without leaking a subscriber', async () => {
    const hub = new EventHub<number>();
    const subscription = hub.subscribe();
    expect(hub.subscriberCount).toBe(1);
    const pending = subscription.next();
    await expect(subscription.next()).rejects.toThrow('Concurrent subscription.next()');
    await subscription.return();
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(hub.subscriberCount).toBe(0);
  });
});
