import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { nodePolyfills } from 'vite-plugin-node-polyfills';

// The same narrow polyfills the other apps take: the wallet's arbundles signer
// needs crypto/buffer/stream/util and nothing else.
export default defineConfig({
  plugins: [
    react(),
    nodePolyfills({
      include: ['crypto', 'buffer', 'stream', 'util'],
      globals: { Buffer: true, global: true, process: true },
    }),
  ],
  optimizeDeps: { include: ['@dha-team/arbundles'] },
  server: { port: 5175, strictPort: true },
  build: { target: 'es2022' },
});
