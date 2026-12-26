import { defineConfig } from 'monoup';

export default defineConfig({
  monorepo: true,
  sourcemap: false,
  build: {
    main: false,
    typescript: {
      enabled: true,
      declaration: true,
      removeComments: false,
    },
    baseExternals: ['path', 'fs', 'crypto', 'stream', 'events', 'os'],
  },
  outDir: 'dist',
});
