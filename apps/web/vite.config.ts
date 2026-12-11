import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Admin SPA. Port dev mengikuti `.env.example` (`WEB_PORT=5173`).
 * Proxy `/api` diarahkan ke server lokal supaya pengembang tidak perlu
 * menyentuh kode untuk memanggil API di mesin sendiri.
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: Number.parseInt(process.env['WEB_PORT'] ?? '5173', 10),
    strictPort: true,
    proxy: {
      '/api': {
        target: process.env['API_BASE_URL'] ?? 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
