import { describe, expect, test } from 'bun:test';
import { createServiceToken } from '../src/contract/service-token';
import { ServiceGraph, type ServiceTopologyEvent } from '../src/runtime/service-graph';

const host = { pluginId: '$host', generation: 1 };
const provider = { pluginId: 'provider', generation: 1 };
const replacement = { pluginId: 'provider', generation: 2 };

function fixture() {
  const graph = new ServiceGraph({ authorize: () => true });
  const scope = graph.createScope({ id: 'app', kind: 'application', owner: host });
  return { graph, scope };
}

describe('ServiceGraph topology notifications', () => {
  test('publishes one immutable batch after every service is visible', () => {
    const { graph, scope } = fixture();
    const events: ServiceTopologyEvent[] = [];
    const visible: unknown[][] = [];
    graph.subscribe((event) => {
      events.push(event);
      visible.push(event.changes.map((change) => graph.resolve(scope, change.tokenId).value));
    });

    const bindings = graph.provideMany(
      scope,
      [
        { token: 'first', value: 1 },
        { token: 'second', value: 2 },
      ],
      provider,
    );

    expect(events).toHaveLength(1);
    expect(events[0]?.scope).toBe(scope);
    expect(events[0]?.changes).toEqual([
      { tokenId: 'first', current: bindings[0] },
      { tokenId: 'second', current: bindings[1] },
    ]);
    expect(visible).toEqual([[1, 2]]);
    expect(Object.isFrozen(events[0])).toBe(true);
    expect(Object.isFrozen(events[0]?.changes)).toBe(true);
    expect(events[0]?.changes.every(Object.isFrozen)).toBe(true);
  });

  test('replaces, removes and adds services in one committed notification', () => {
    const { graph, scope } = fixture();
    const previous = graph.provideMany(
      scope,
      [
        { token: 'kept', value: 1 },
        { token: 'removed', value: 2 },
      ],
      provider,
    );
    const events: ServiceTopologyEvent[] = [];
    const values: unknown[] = [];
    graph.subscribe((event) => {
      events.push(event);
      values.push(graph.resolve(scope, 'kept').value);
    });
    const current = graph.replaceMany(
      scope,
      [provider],
      [
        { token: 'kept', value: 3, owner: replacement },
        { token: 'added', value: 4, owner: replacement },
      ],
    );

    expect(events).toHaveLength(1);
    expect(events[0]?.changes).toEqual([
      { tokenId: 'kept', previous: previous[0], current: current[0] },
      { tokenId: 'removed', previous: previous[1] },
      { tokenId: 'added', current: current[1] },
    ]);
    expect(values).toEqual([3]);
  });

  test('does not notify empty writes, failed writes or obsolete withdrawals', async () => {
    const { graph, scope } = fixture();
    const existing = graph.provide(scope, 'existing', 1, provider);
    const events: ServiceTopologyEvent[] = [];
    graph.subscribe((event) => events.push(event));
    graph.provideMany(scope, []);
    graph.replaceMany(scope, [], []);
    expect(() =>
      graph.provideMany(scope, [
        { token: 'new', value: 2 },
        { token: 'existing', value: 3 },
      ]),
    ).toThrow();
    expect(() => graph.replaceMany(scope, [], [{ token: 'existing', value: 4, owner: replacement }])).toThrow();
    expect(events).toEqual([]);
    await graph.withdraw(existing);
    expect(events).toHaveLength(1);
    await graph.withdraw(existing);
    expect(events).toHaveLength(1);
  });

  test('notifies after asynchronous revocation completes even when cleanup fails', async () => {
    const { graph, scope } = fixture();
    const binding = graph.provide(scope, 'database', 1, provider);
    const order: string[] = [];
    graph.observeRequired(scope, host, ['database'], async () => {
      order.push('cleanup-start');
      await Promise.resolve();
      order.push('cleanup-end');
      throw new Error('cleanup failure');
    });
    const events: ServiceTopologyEvent[] = [];
    graph.subscribe((event) => {
      order.push('notify');
      events.push(event);
    });

    await expect(graph.withdraw(binding)).rejects.toThrow('Service revocation failed');
    expect(order).toEqual(['cleanup-start', 'cleanup-end', 'notify']);
    expect(events[0]?.changes).toEqual([{ tokenId: 'database', previous: binding }]);
  });

  test('isolates failed subscribers and allows explicit subscription cleanup', async () => {
    const { graph, scope } = fixture();
    graph.subscribe(() => {
      throw new Error('observer failure');
    });
    graph.subscribe(async () => {
      throw new Error('async observer failure');
    });
    const events: ServiceTopologyEvent[] = [];
    const dispose = graph.subscribe((event) => events.push(event));
    expect(() => graph.provide(scope, 'first', 1)).not.toThrow();
    dispose();
    dispose();
    graph.provide(scope, 'second', 2);
    await Promise.resolve();
    expect(events).toHaveLength(1);
    expect(graph.resolve(scope, 'second').value).toBe(2);
  });

  test('preserves exact child scope identity including scope shutdown removals', async () => {
    const { graph, scope } = fixture();
    const child = graph.createScope({ id: 'candidate', kind: 'plugin', owner: provider, parent: scope });
    const events: ServiceTopologyEvent[] = [];
    graph.subscribe((event) => events.push(event));
    const binding = graph.provide(child, 'private', 1);
    await graph.closeScope(child);
    expect(events.map((event) => event.scope)).toEqual([child, child]);
    expect(events[1]?.changes).toEqual([{ tokenId: 'private', previous: binding }]);
  });
});

describe('ServiceGraph optional resolution', () => {
  test('returns typed bindings or undefined for absent services', () => {
    const { graph, scope } = fixture();
    const token = createServiceToken<{ ready: boolean }>('optional');
    expect(graph.optional(scope, token)).toBeUndefined();
    const binding = graph.provide(scope, token, { ready: true });
    expect(graph.optional(scope, token)).toBe(binding);
    expect(graph.optional(scope, token)?.value.ready).toBe(true);
  });

  test('does not hide permission errors or invalid scopes', async () => {
    const graph = new ServiceGraph();
    const scope = graph.createScope({ id: 'app', kind: 'application', owner: host });
    graph.provide(scope, 'private', 1);
    expect(() => graph.optional(scope, 'private', provider)).toThrow(
      expect.objectContaining({ code: 'cross_plugin_denied' }),
    );
    const foreign = new ServiceGraph().createScope({ id: 'foreign', kind: 'application', owner: host });
    expect(() => graph.optional(foreign, 'missing')).toThrow(expect.objectContaining({ code: 'unknown_scope' }));
    await graph.closeScope(scope);
    expect(() => graph.optional(scope, 'missing')).toThrow(expect.objectContaining({ code: 'scope_closed' }));
  });
});
