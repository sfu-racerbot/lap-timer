/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// BASE_PATH lets the build live under a sub-path of sfuracerbot.ca
// (e.g. BASE_PATH=/lap-timer/ npm run build). There is no backend URL: the
// dashboard talks to the timer over Web Bluetooth or Web Serial only.
export default defineConfig({
  base: (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.BASE_PATH || '/',
  plugins: [react(), tailwindcss()],
  // No modulepreload polyfill: it fetch()es chunks, and every browser with Web
  // Bluetooth or Web Serial (Chrome, Edge) supports modulepreload natively.
  build: { modulePreload: { polyfill: false } },
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  test: {
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    environment: 'node',
  },
});
