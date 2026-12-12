#!/usr/bin/env node
/**
 * CLI seeder — R0-22.
 *
 *   DATABASE_URL=postgres://... node --import tsx packages/db/src/seed-cli.ts
 *
 * Wajib role migrasi/owner. Role aplikasi (`app_rw`) akan ditolak RLS FORCE
 * saat menyisipkan baris lintas tenant — itu perilaku yang benar, bukan bug.
 */
import pg from 'pg';
import { seedFixtures } from './seed.js';

const { Pool } = pg;

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL wajib di-set');
  process.exit(2);
}

const pool = new Pool({ connectionString: url });
const client = await pool.connect();
try {
  await client.query('BEGIN');
  const summary = await seedFixtures(client);
  await client.query('COMMIT');
  console.log('seed selesai:', JSON.stringify(summary));
} catch (err) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('seed gagal:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
