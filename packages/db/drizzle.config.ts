import { defineConfig } from 'drizzle-kit';

/**
 * Konfigurasi drizzle-kit. `db:generate` belum menghasilkan tabel sampai
 * R0-06 menambahkan schema di `src/schema/`. URL diambil dari environment,
 * tidak pernah ditulis di berkas ini.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/*.ts',
  out: './migrations',
  dbCredentials: {
    url: process.env['DATABASE_URL'] ?? 'postgres://localhost:5432/solva',
  },
  strict: true,
  verbose: true,
});
