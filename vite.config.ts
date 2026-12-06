import { fileURLToPath, URL } from 'node:url';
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
  // One React: the DAO UI (@runerealm/orderbook/dao-ui) resolves from the orderbook's node_modules.
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) }, dedupe: ['react', 'react-dom', 'vite-plugin-node-polyfills'] },
  optimizeDeps: { include: ['@dha-team/arbundles'] },
  server: { port: 5175, strictPort: true },
  build: { target: 'es2022' },
});
