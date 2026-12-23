import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Admin SPA. Port dev mengikuti `.env.example` (`WEB_PORT=5173`).
 * Proxy `/api` diarahkan ke server lokal supaya pengembang tidak perlu
 * menyentuh kode untuk memanggil API di mesin sendiri.
 *
 * `rewrite` WAJIB: server hanya melayani `/health` dan `/healthz`, bukan
 * `/api/health`. Tanpa rewrite, `/api/health` diteruskan apa adanya dan
 * selalu 404 meski API sehat.
 */
export default defineConfig({
  plugins: [react()],
  server: {
    // `host` WAJIB eksplisit. Default Vite adalah `localhost`, yang di Linux
    // hanya mengikat 127.0.0.1/::1. Caddy berjalan di container dan menjangkau
    // host lewat gateway bridge (host.docker.internal -> 172.17.0.1), BUKAN
    // loopback, sehingga koneksi ke 127.0.0.1:5173 ditolak dan semua path
    // non-/api di :8080 berakhir 502.
    //
    // 0.0.0.0 membuat dev server terjangkau dari container. Konsekuensinya dev
    // server juga terbuka di LAN mesin Anda; set WEB_HOST=127.0.0.1 bila Anda
    // tidak memakai Caddy dan ingin loopback saja.
    host: process.env['WEB_HOST'] ?? '0.0.0.0',
    port: Number.parseInt(process.env['WEB_PORT'] ?? '5173', 10),
    strictPort: true,
    // Vite menolak Host header yang tidak dikenal (proteksi DNS rebinding).
    // Lewat Caddy, Host adalah localhost:8080 / domain dev, bukan 127.0.0.1:5173.
    allowedHosts: true,
    proxy: {
      // Unggah bukti staf (kontrak R1a 10 §7.3): server mewajibkan Origin = Host, jadi Host
      // asli dipertahankan untuk route ini. Kunci lebih spesifik harus di atas '/api'.
      '/api/uploads': {
        target: process.env['API_BASE_URL'] ?? 'http://127.0.0.1:3000',
        changeOrigin: false,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
      '/api': {
        target: process.env['API_BASE_URL'] ?? 'http://127.0.0.1:3000',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
