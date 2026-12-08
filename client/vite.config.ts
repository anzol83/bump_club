import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    host: true, // expose on LAN so phones on the same Wi-Fi can join during local testing
  },
  build: {
    target: 'es2020',
    sourcemap: false,
  },
});
