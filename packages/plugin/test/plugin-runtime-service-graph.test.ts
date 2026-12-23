import { describe, expect, test } from 'bun:test';
import { createServiceToken } from '../src/contract/service-token';
import {
  ServiceGraph,
  ServiceGraphError,
  type RuntimeOwner,
  type ServiceAccessRequest,
} from '../src/runtime/service-graph';

const host: RuntimeOwner = { pluginId: '$host', generation: 1 };
const providerA: RuntimeOwner = { pluginId: 'provider-a', generation: 3 };
const providerB: RuntimeOwner = { pluginId: 'provider-b', generation: 4 };
const consumer: RuntimeOwner = { pluginId: 'consumer', generation: 8 };

function allow(request: ServiceAccessRequest): boolean {
  return ['provide', 'consume'].includes(request.action);
}

describe('runtime ServiceGraph ownership', () => {
  test('gates setup on required services but never on absent optional services', () => {
    const graph = new ServiceGraph({ authorize: allow });
    const app = graph.createScope({ id: 'app', kind: 'application', owner: host });
    const plugin = graph.createScope({ id: 'consumer', kind: 'plugin', owner: consumer, parent: app });
    const search = createServiceToken<{ search(): string }>('search');

    graph.provide(app, search, { search: () => 'ok' }, providerA);
    const blocked = graph.gate(plugin, consumer, {
      required: ['search', 'workspace'],
      optional: ['telemetry'],
    });

    expect(blocked.ready).toBe(false);
    expect(blocked.missingRequired).toEqual(['workspace']);
    expect(blocked.optional.get('telemetry')).toBeUndefined();
    expect(blocked.required.get('search')?.value.search()).toBe('ok');

    graph.provide(app, createServiceToken('workspace'), { root: '/tmp' }, providerB);
    expect(graph.gate(plugin, consumer, { required: ['search', 'workspace'], optional: ['telemetry'] }).ready).toBe(
      true,
    );
  });

  test('records owner and generation and rejects conflicts, denied lookup, and parent shadowing', () => {
    const search = createServiceToken<{ source: string }>('search');
    const open = new ServiceGraph({ authorize: allow });
    const app = open.createScope({ id: 'app', kind: 'application', owner: host });
    const plugin = open.createScope({ id: 'plugin-a', kind: 'plugin', owner: providerA, parent: app });
    const binding = open.provide(app, search, { source: 'a' }, providerA);

    expect(binding.owner).toEqual(providerA);
    expect(binding.tokenId).toBe('search');
    expect(() => open.provide(app, search, { source: 'b' }, providerB)).toThrow(
      expect.objectContaining({ code: 'provider_conflict' }),
    );
    expect(() => open.provide(plugin, search, { source: 'shadow' }, providerA)).toThrow(
      expect.objectContaining({ code: 'parent_shadow_denied' }),
    );

    const closed = new ServiceGraph();
    const closedApp = closed.createScope({ id: 'closed-app', kind: 'application', owner: host });
    const closedConsumer = closed.createScope({
      id: 'closed-consumer',
      kind: 'plugin',
      owner: consumer,
      parent: closedApp,
    });
    closed.provide(closedApp, search, { source: 'host' }, host);
    expect(() => closed.resolve(closedConsumer, search, consumer)).toThrow(
      expect.objectContaining({ code: 'cross_plugin_denied' }),
    );
  });

  test('withdrawal and scope abort revoke only consumers of the authoritative binding', async () => {
    const graph = new ServiceGraph({ authorize: allow });
    const appController = new AbortController();
    const app = graph.createScope({
      id: 'app',
      kind: 'application',
      owner: host,
      signal: appController.signal,
    });
    const plugin = graph.createScope({ id: 'consumer', kind: 'plugin', owner: consumer, parent: app });
    const search = createServiceToken('search');
    const telemetry = createServiceToken('telemetry');
    const searchBinding = graph.provide(app, search, { ok: true }, providerA);
    graph.provide(app, telemetry, { ok: true }, providerB);
    const revoked: string[] = [];

    const observed = graph.observeRequired(plugin, consumer, ['search'], async (event) => {
      await Promise.resolve();
      revoked.push(`${event.tokenId}:${event.reason}`);
    });
    expect(observed.gate.ready).toBe(true);

    await graph.withdraw(searchBinding, 'token-withdrawn');
    expect(revoked).toEqual(['search:token-withdrawn']);
    expect(() => graph.resolve(plugin, search, consumer)).toThrow(expect.objectContaining({ code: 'service_missing' }));
    expect(graph.resolve(plugin, telemetry, consumer)).toBeDefined();

    const replacement = graph.provide(app, search, { ok: 'replacement' }, providerA);
    graph.observeRequired(plugin, consumer, ['search'], (event) => revoked.push(`${event.tokenId}:${event.reason}`));
    appController.abort('application shutdown');
    await graph.whenScopeClosed(app);

    expect(revoked).toContain('search:scope-aborted');
    await expect(graph.withdraw(replacement, 'again')).resolves.toBe(false);
  });

  test('uses stable structured errors', () => {
    const error = new ServiceGraphError('service_missing', 'missing search', { tokenId: 'search' });
    expect(error).toMatchObject({ name: 'ServiceGraphError', code: 'service_missing', tokenId: 'search' });
  });
});
