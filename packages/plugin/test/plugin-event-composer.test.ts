import { describe, expect, test } from 'bun:test';
import { defineEvent } from '../src/contract/event';
import { EventComposer, EventComposerError, type EventOwner } from '../src/runtime/event-composer';

function owner(pluginId = 'plugin', generation = 1, active = true) {
  const controller = new AbortController();
  const state = { active };
  const value: EventOwner = { pluginId, generation, signal: controller.signal, isActive: () => state.active };
  return { value, controller, state };
}

describe('typed runtime event composition', () => {
  test('empty events return the identity for their mode', async () => {
    const composer = new EventComposer();
    const source = owner();
    expect(
      await composer.dispatch(defineEvent<number>({ id: 'signal', mode: 'signal' }), source.value, 3),
    ).toBeUndefined();
    expect(
      await composer.dispatch(defineEvent<number, string>({ id: 'first', mode: 'first' }), source.value, 3),
    ).toBeUndefined();
    expect(await composer.dispatch(defineEvent<number>({ id: 'pipeline', mode: 'pipeline' }), source.value, 3)).toBe(3);
  });

  test('pipeline follows ascending priority, plugin id, then listener id, not registration time', async () => {
    const composer = new EventComposer({ authorize: () => true });
    const event = defineEvent<string>({ id: 'text.transform', mode: 'pipeline' });
    const a = owner('a');
    const b = owner('b');
    composer.on(event, b.value, (value) => value + 'b', { id: 'b' });
    composer.on(event, a.value, (value) => value + 'z', { id: 'z' });
    composer.on(event, a.value, (value) => value + 'a', { id: 'a' });
    composer.on(event, b.value, (value) => value + '!', { id: 'first', priority: -1 });
    expect(await composer.dispatch(event, a.value, '')).toBe('!azb');
  });

  test('first stops on false and zero, but continues on undefined', async () => {
    for (const result of [false, 0]) {
      const composer = new EventComposer();
      const event = defineEvent<void, boolean | number>({ id: 'resolve', mode: 'first' });
      const source = owner();
      const calls: string[] = [];
      composer.on(
        event,
        source.value,
        () => {
          calls.push('a');
          return undefined;
        },
        { id: 'a' },
      );
      composer.on(
        event,
        source.value,
        () => {
          calls.push('b');
          return result;
        },
        { id: 'b' },
      );
      composer.on(
        event,
        source.value,
        () => {
          calls.push('c');
          return 42;
        },
        { id: 'c' },
      );
      expect(await composer.dispatch(event, source.value, undefined)).toBe(result);
      expect(calls).toEqual(['a', 'b']);
    }
  });

  test('signal waits for all listeners and aggregates both synchronous and async failures', async () => {
    const composer = new EventComposer();
    const event = defineEvent<void>({ id: 'notify', mode: 'signal' });
    const source = owner();
    const calls: string[] = [];
    const first = new Error('first');
    const second = new Error('second');
    composer.on(
      event,
      source.value,
      () => {
        throw first;
      },
      { id: 'a' },
    );
    composer.on(
      event,
      source.value,
      async () => {
        await Promise.resolve();
        calls.push('completed');
      },
      { id: 'b' },
    );
    composer.on(
      event,
      source.value,
      async () => {
        throw second;
      },
      { id: 'c' },
    );
    const error = await composer.dispatch(event, source.value, undefined).catch((error) => error);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.errors).toEqual([first, second]);
    expect(calls).toEqual(['completed']);
  });

  test('pipeline and first fail fast without invoking subsequent listeners', async () => {
    const source = owner();
    const failure = new Error('failed');
    for (const event of [
      defineEvent<number>({ id: 'pipeline', mode: 'pipeline' }),
      defineEvent<number, number>({ id: 'first', mode: 'first' }),
    ]) {
      const composer = new EventComposer();
      let laterCalls = 0;
      composer.on(
        event,
        source.value,
        () => {
          throw failure;
        },
        { id: 'a' },
      );
      composer.on(
        event,
        source.value,
        () => {
          laterCalls++;
          return 2;
        },
        { id: 'b' },
      );
      await expect(composer.dispatch(event, source.value, 1)).rejects.toBe(failure);
      expect(laterCalls).toBe(0);
    }
  });

  test('disposal is idempotent and owner abort removes listeners', async () => {
    const composer = new EventComposer();
    const event = defineEvent<number>({ id: 'change', mode: 'pipeline' });
    const source = owner();
    const listener = owner();
    const dispose = composer.on(event, listener.value, (value) => value + 1, { id: 'a' });
    dispose();
    dispose();
    expect(await composer.dispatch(event, source.value, 1)).toBe(1);
    composer.on(event, listener.value, (value) => value + 2, { id: 'a' });
    listener.controller.abort();
    expect(await composer.dispatch(event, source.value, 1)).toBe(1);
    expect(() => composer.on(event, listener.value, (value) => value, { id: 'b' })).toThrow(EventComposerError);
  });

  test('duplicate ids within the same event and owner generation are rejected', () => {
    const composer = new EventComposer();
    const event = defineEvent<number>({ id: 'change', mode: 'pipeline' });
    const source = owner();
    composer.on(event, source.value, (value) => value, { id: 'one' });
    expect(() => composer.on(event, source.value, (value) => value, { id: 'one' })).toThrow(EventComposerError);
    expect(() => composer.on(event, owner('plugin', 2).value, (value) => value, { id: 'one' })).not.toThrow();
  });

  test('event mode cannot be changed by another token even after all listeners unload', async () => {
    const composer = new EventComposer();
    const source = owner();
    const event = defineEvent<number>({ id: 'stable', mode: 'pipeline' });
    const dispose = composer.on(event, source.value, (value) => value, { id: 'one' });
    dispose();
    const spoof = defineEvent<number>({ id: 'stable', mode: 'signal' });
    await expect(composer.dispatch(spoof, source.value, 1)).rejects.toBeInstanceOf(EventComposerError);
    expect(() => composer.on(spoof, source.value, () => undefined, { id: 'one' })).toThrow(EventComposerError);
  });

  test('cross-plugin dispatch is denied before any listeners execute by default', async () => {
    const composer = new EventComposer();
    const event = defineEvent<number>({ id: 'private', mode: 'pipeline' });
    const source = owner('a');
    let calls = 0;
    composer.on(
      event,
      source.value,
      (value) => {
        calls++;
        return value;
      },
      { id: 'a' },
    );
    composer.on(
      event,
      owner('b').value,
      (value) => {
        calls++;
        return value;
      },
      { id: 'b' },
    );
    await expect(composer.dispatch(event, source.value, 1)).rejects.toBeInstanceOf(EventComposerError);
    expect(calls).toBe(0);
  });

  test('policy controls listen and dispatch access including empty events', async () => {
    const requests: string[] = [];
    const composer = new EventComposer({
      authorize: (request) => {
        requests.push(`${request.action}:${request.requester.pluginId}:${request.provider?.pluginId ?? '-'}`);
        return request.eventId !== 'denied';
      },
    });
    const event = defineEvent<number>({ id: 'allowed', mode: 'pipeline' });
    const a = owner('a');
    const b = owner('b');
    composer.on(event, b.value, (value) => value + 1, { id: 'a' });
    expect(await composer.dispatch(event, a.value, 1)).toBe(2);
    expect(requests).toContain('listen:b:-');
    expect(requests).toContain('dispatch:a:b');
    const denied = defineEvent<number>({ id: 'denied', mode: 'pipeline' });
    expect(() => composer.on(denied, a.value, (value) => value, { id: 'a' })).toThrow(EventComposerError);
    await expect(composer.dispatch(denied, a.value, 1)).rejects.toBeInstanceOf(EventComposerError);
  });

  test('staged listeners stay invisible and inactive callers cannot dispatch', async () => {
    const composer = new EventComposer();
    const event = defineEvent<number>({ id: 'staged', mode: 'pipeline' });
    const source = owner();
    const staged = owner('plugin', 2, false);
    composer.on(event, staged.value, (value) => value + 1, { id: 'one' });
    expect(await composer.dispatch(event, source.value, 1)).toBe(1);
    await expect(composer.dispatch(event, staged.value, 1)).rejects.toBeInstanceOf(EventComposerError);
    staged.state.active = true;
    expect(await composer.dispatch(event, source.value, 1)).toBe(2);
  });

  test('cancellation reaches handlers and rejects even non-cooperative handlers', async () => {
    for (const abortListener of [false, true]) {
      const composer = new EventComposer();
      const event = defineEvent<number>({ id: 'slow', mode: 'pipeline' });
      const source = owner();
      const listener = owner();
      let receivedSignal: AbortSignal | undefined;
      composer.on(
        event,
        listener.value,
        (_value, signal) => {
          receivedSignal = signal;
          return new Promise<number>(() => {});
        },
        { id: 'one' },
      );
      const pending = composer.dispatch(event, source.value, 1);
      (abortListener ? listener : source).controller.abort('unloaded');
      await expect(pending).rejects.toBeInstanceOf(EventComposerError);
      expect(receivedSignal?.aborted).toBe(true);
    }
  });

  test('manual listener removal cancels in-flight work', async () => {
    const composer = new EventComposer();
    const source = owner();
    const event = defineEvent<number>({ id: 'slow', mode: 'pipeline' });
    const dispose = composer.on(event, source.value, () => new Promise<number>(() => {}), { id: 'one' });
    const pending = composer.dispatch(event, source.value, 1);
    dispose();
    await expect(pending).rejects.toBeInstanceOf(EventComposerError);
  });

  test('revoked caller or listener cannot return a late result', async () => {
    for (const revokeListener of [false, true]) {
      const composer = new EventComposer();
      const source = owner();
      const listener = owner();
      const event = defineEvent<number>({ id: 'late', mode: 'pipeline' });
      composer.on(
        event,
        listener.value,
        async () => {
          await Promise.resolve();
          (revokeListener ? listener : source).state.active = false;
          return 99;
        },
        { id: 'one' },
      );
      await expect(composer.dispatch(event, source.value, 1)).rejects.toBeInstanceOf(EventComposerError);
    }
  });

  test('tokens and listener options reject invalid runtime input', () => {
    expect(() => defineEvent({ id: ' ', mode: 'signal' })).toThrow();
    const composer = new EventComposer();
    const source = owner();
    const event = defineEvent<number>({ id: 'valid', mode: 'pipeline' });
    expect(Object.isFrozen(event)).toBe(true);
    expect(() => composer.on(event, source.value, (value) => value, { id: '', priority: 0 })).toThrow();
    expect(() => composer.on(event, source.value, (value) => value, { id: 'one', priority: NaN })).toThrow();
  });

  test('permission revoked during an async handler prevents accepting its result', async () => {
    let permitted = true;
    const composer = new EventComposer({ authorize: () => permitted });
    const source = owner();
    const event = defineEvent<number>({ id: 'permission-change', mode: 'pipeline' });
    composer.on(
      event,
      source.value,
      async (value) => {
        await Promise.resolve();
        permitted = false;
        return value + 1;
      },
      { id: 'one' },
    );
    await expect(composer.dispatch(event, source.value, 1)).rejects.toBeInstanceOf(EventComposerError);
  });

  test('listeners removed during a pipeline are skipped and new listeners wait for the next dispatch', async () => {
    const composer = new EventComposer();
    const source = owner();
    const event = defineEvent<string>({ id: 'snapshot', mode: 'pipeline' });
    let disposeNext = () => {};
    let installed = false;
    composer.on(
      event,
      source.value,
      async (value) => {
        await Promise.resolve();
        disposeNext();
        if (!installed) {
          installed = true;
          composer.on(event, source.value, (next) => next + 'c', { id: 'c' });
        }
        return value + 'a';
      },
      { id: 'a' },
    );
    disposeNext = composer.on(event, source.value, (value) => value + 'b', { id: 'b' });
    expect(await composer.dispatch(event, source.value, '')).toBe('a');
    expect(await composer.dispatch(event, source.value, '')).toBe('ac');
  });
});
