import { definePlugin } from '@nerax-ai/plugin';

export default definePlugin({
  manifest: {
    manifestVersion: 1,
    id: 'packed-author',
    name: 'Packed author',
    version: '1.0.0',
    runtime: { main: 'index.ts' },
    contributes: { command: [{ id: 'hello', executable: true }] },
  },
  setup(ctx) {
    ctx.bind({ type: 'command', id: 'hello', factory: () => ({ id: 'hello' }) });
  },
});
