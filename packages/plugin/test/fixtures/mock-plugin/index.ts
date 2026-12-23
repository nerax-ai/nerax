import { definePlugin } from '@nerax-ai/plugin';

export default definePlugin({
  manifest: {
    manifestVersion: 1,
    id: '@test/mock-plugin',
    name: 'Mock Plugin',
    version: '1.0.0',
    runtime: { main: 'index.ts' },
    contributes: {
      widget: {
        id: 'mock-widget',
        executable: true,
        displayName: 'Mock Widget',
        defaultOptions: { color: 'blue' },
      },
      service: {
        id: 'mock-service',
        executable: true,
        displayName: 'Mock Service',
      },
    },
  },

  setup(ctx) {
    let cleanupCalled = false;
    ctx.bind({
      type: 'widget',
      id: 'mock-widget',
      factory: (_options, hostContext: { instanceId: string }) => ({
        id: hostContext.instanceId,
        name: 'Mock Widget',
      }),
    });

    ctx.bind({
      type: 'service',
      id: 'mock-service',
      factory: (_options, hostContext: { instanceId: string }) => ({
        name: hostContext.instanceId,
        run: () => (cleanupCalled ? 'disposed' : 'ok'),
      }),
    });
    return () => {
      cleanupCalled = true;
    };
  },
});
