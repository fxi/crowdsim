import { defineConfig } from 'vite';

export default defineConfig({
  base: '/crowdsim/',
  server: {
    port: 5173,
    open: false,
  },
});
