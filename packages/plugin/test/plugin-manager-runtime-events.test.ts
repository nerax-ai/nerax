import { expect, test } from 'bun:test';
import { defineEvent } from '../src/contract/event';
import { definePlugin, type DeclarativePlugin, type DeclarativePluginContext } from '../src/contract/plugin';
import { runPluginFixtureHost } from '../src/devkit';
import type { PluginRegistry } from '../src/registry';

const transform = defineEvent<number>({ id: 'example.transform', mode: 'pipeline' });
const manifest = (id: string, version = '1.0.0') => ({
  manifestVersion: 1 as const,
  id,
  name: id,
  version,
  runtime: { main: 'inline' },
});

test('Manager shares runtime events and atomically exposes successful replacements only', async () => {
  const fixture = await runPluginFixtureHost({
    plugin: definePlugin(manifest('listener'), (ctx) => {
      ctx.on(transform, (n) => n + 1, { id: 'add' });
    }),
    managerOptions: { authorizeEvent: () => true, reconcileIntervalMs: 0 },
  });
  let caller!: DeclarativePluginContext;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prepared = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    expect(
      await install(
        fixture.registry,
        definePlugin(manifest('caller'), (ctx) => {
          caller = ctx;
        }),
      ),
    ).toBe('succeeded');
    expect(await caller.dispatch(transform, 1)).toBe(2);

    const replacement = install(
      fixture.registry,
      definePlugin(manifest('listener', '2.0.0'), async (ctx) => {
        ctx.on(transform, (n) => n * 100, { id: 'add' });
        entered();
        await gate;
        throw new Error('candidate failed');
      }),
    );
    await prepared;
    // The old generation still serves during preparation; the candidate is hidden.
    expect(await caller.dispatch(transform, 1)).toBe(2);
    release();
    expect(await replacement).toBe('failed');
    expect(await caller.dispatch(transform, 1)).toBe(2);

    expect(
      await install(
        fixture.registry,
        definePlugin(manifest('listener', '3.0.0'), (ctx) => {
          ctx.on(transform, (n) => n + 10, { id: 'add' });
        }),
      ),
    ).toBe('succeeded');
    expect(await caller.dispatch(transform, 1)).toBe(11);
    const disabled = await fixture.registry.disable('listener');
    if (!disabled.accepted) throw new Error('disable rejected');
    expect((await disabled.operation.wait()).status).toBe('succeeded');
    expect(await caller.dispatch(transform, 1)).toBe(1);
  } finally {
    release();
    await fixture.close();
  }
  await expect(caller.dispatch(transform, 1)).rejects.toThrow();
});

async function install(registry: PluginRegistry, plugin: DeclarativePlugin) {
  const result = await registry.register(plugin, { enabled: true });
  if (!result.accepted) throw new Error('register rejected');
  return (await result.operation.wait()).status;
}
