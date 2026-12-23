import { describe, expect, test } from 'bun:test';
import { EffectScope, EffectScopeCleanupError, EffectScopeClosedError } from '../src/runtime/effect-scope';

describe('runtime EffectScope ownership', () => {
  test('effect registers synchronous cleanup immediately and owns async cleanup', async () => {
    const scope = new EffectScope('effects');
    const order: string[] = [];
    scope.effect(() => () => {
      order.push('sync');
    });
    await scope.effect(async () => () => {
      order.push('async');
    });
    await scope.close();
    await scope.close();
    expect(order).toEqual(['async', 'sync']);
  });

  test('effect cleans an async setup result that arrives after shutdown', async () => {
    const scope = new EffectScope('late-effect');
    let finish!: (cleanup: () => void) => void;
    let cleaned = 0;
    const pending = scope.effect(
      () =>
        new Promise<() => void>((resolve) => {
          finish = resolve;
        }),
    );
    await scope.close();
    finish(() => {
      cleaned++;
    });
    await expect(pending).rejects.toBeInstanceOf(EffectScopeClosedError);
    expect(cleaned).toBe(1);
  });

  test('effect surfaces synchronous setup errors to the caller', () => {
    const scope = new EffectScope('broken-effect');
    expect(() =>
      scope.effect(() => {
        throw new Error('broken');
      }),
    ).toThrow('broken');
  });

  test('effect observes a late disposer even when setup synchronously closes the scope', async () => {
    const scope = new EffectScope('reentrant-setup');
    let finish!: (cleanup: () => void) => void;
    let cleaned = 0;
    const pending = scope.effect(() => {
      void scope.close();
      return new Promise<() => void>((resolve) => {
        finish = resolve;
      });
    });
    finish(() => {
      cleaned++;
    });
    await expect(pending).rejects.toBeInstanceOf(EffectScopeClosedError);
    expect(cleaned).toBe(1);
  });

  test('effect rejects non-disposer return values instead of deferring an invalid cleanup', async () => {
    const scope = new EffectScope('invalid-effect');
    // Deliberately exercise untyped JavaScript plugins at the runtime boundary.
    expect(() => scope.effect((() => 42) as never)).toThrow(TypeError);
    await expect(scope.effect((async () => false) as never)).rejects.toBeInstanceOf(TypeError);
    await scope.close();
  });

  test('closes children before parents and disposes every effect exactly once in LIFO order', async () => {
    const order: string[] = [];
    const parent = new EffectScope({ name: 'parent' });
    parent.defer(() => order.push('parent-first'));
    const child = parent.createChild('child');
    child.defer(() => order.push('child-first'));
    child.defer(async () => {
      await Promise.resolve();
      order.push('child-last');
    });
    parent.defer(() => order.push('parent-last'));

    await parent.close('normal unload');
    await parent.close('duplicate unload');
    await child.close('duplicate child unload');

    expect(order).toEqual(['child-last', 'child-first', 'parent-last', 'parent-first']);
    expect(parent.state).toBe('closed');
    expect(child.state).toBe('closed');
  });

  test('continues cleanup after failures and reports one aggregate error', async () => {
    const order: string[] = [];
    const scope = new EffectScope({ name: 'failure-scope' });
    scope.defer(() => order.push('first'), 'first');
    scope.defer(() => {
      order.push('broken');
      throw new Error('disposer exploded');
    }, 'broken');
    scope.defer(() => order.push('last'), 'last');

    let failure: unknown;
    try {
      await scope.close('setup failed');
    } catch (error) {
      failure = error;
    }

    expect(order).toEqual(['last', 'broken', 'first']);
    expect(failure).toBeInstanceOf(EffectScopeCleanupError);
    expect((failure as EffectScopeCleanupError).failures).toEqual([
      expect.objectContaining({ scope: 'failure-scope', label: 'broken', error: expect.any(Error) }),
    ]);
    await expect(scope.close('again')).rejects.toBe(failure);
    expect(order).toEqual(['last', 'broken', 'first']);
  });

  test('disposes a resource acquired after close instead of accepting a late mutation', async () => {
    let resolveResource!: (value: { id: string }) => void;
    const acquired = new Promise<{ id: string }>((resolve) => {
      resolveResource = resolve;
    });
    const disposed: string[] = [];
    const scope = new EffectScope({ name: 'acquisition-race' });

    const pending = scope.acquire(
      () => acquired,
      (resource) => disposed.push(resource.id),
      'late-resource',
    );
    await scope.close('abort won');
    resolveResource({ id: 'late' });

    await expect(pending).rejects.toBeInstanceOf(EffectScopeClosedError);
    expect(disposed).toEqual(['late']);
    expect(() => scope.defer(() => undefined)).toThrow(EffectScopeClosedError);
  });

  test('caches close ownership before synchronous abort reentry', async () => {
    const scope = new EffectScope({ name: 'reentrant-close' });
    let cleanupCalls = 0;
    scope.signal.addEventListener('abort', () => void scope.close('abort listener'));
    scope.defer(() => {
      cleanupCalls += 1;
    });

    await scope.close('shutdown');

    expect(cleanupCalls).toBe(1);
  });
});
