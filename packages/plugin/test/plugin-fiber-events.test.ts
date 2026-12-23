import { expect, test } from 'bun:test';
import { defineEvent } from '../src/contract/event';
import { EventComposer } from '../src/runtime/event-composer';
import { Fiber, type FiberRuntimeContext } from '../src/runtime/fiber';
import { ServiceGraph } from '../src/runtime/service-graph';

test('Fiber listeners are published with the generation and removed on stop', async () => {
  const event = defineEvent<number>({ id: 'double', mode: 'pipeline' });
  const events = new EventComposer({ authorize: () => true });
  const graph = new ServiceGraph();
  let visible = false;
  let caller!: FiberRuntimeContext;
  const a = new Fiber({
    pluginId: 'listener',
    desiredRevision: 1,
    generation: 1,
    graph,
    events,
    isCurrent: () => visible,
  });
  const b = new Fiber({ pluginId: 'caller', desiredRevision: 1, generation: 1, graph, events });
  try {
    expect(
      await a.start((ctx) => {
        ctx.on(event, (n) => n * 2, { id: 'double' });
      }),
    ).toEqual({ status: 'ready' });
    expect(
      await b.start((ctx) => {
        caller = ctx;
      }),
    ).toEqual({ status: 'ready' });
    await a.publish();
    await b.publish();
    expect(await caller.dispatch(event, 3)).toBe(3);
    visible = true;
    expect(await caller.dispatch(event, 3)).toBe(6);
    await a.stop();
    expect(await caller.dispatch(event, 3)).toBe(3);
    await b.stop();
    await expect(caller.dispatch(event, 3)).rejects.toThrow();
  } finally {
    await a.stop();
    await b.stop();
  }
});
