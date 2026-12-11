/**
 * Satu tempat membuat koneksi PostgreSQL.
 *
 * Schema Drizzle, migration, RLS, dan helper konteks tenant **belum** ada di
 * sini: itu lingkup R0-06, R0-07, dan R0-08. Paket ini hanya menyiapkan
 * koneksi sehingga scaffold tidak menyentuh area wajib-review.
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { PoolConfig } from 'pg';
import type { DatabaseConfig } from './env.js';

/** Bentuk database sebelum schema terdaftar (R0-06 mengisi parameter tipe ini). */
export type SolvaDatabase = NodePgDatabase<Record<string, never>>;

export interface DbHandle {
  readonly db: SolvaDatabase;
  readonly pool: Pool;
  close(): Promise<void>;
}

function toPoolConfig(config: DatabaseConfig): PoolConfig {
  return {
    connectionString: config.connectionString,
    max: config.poolMax,
    statement_timeout: config.statementTimeoutMs,
    application_name: 'solva',
  };
}

/**
 * Buat koneksi baru. Pemanggil wajib memanggil `close()` saat selesai;
 * tidak ada koneksi global yang dibuat saat modul diimpor.
 */
export function createDb(config: DatabaseConfig): DbHandle {
  const pool = new Pool(toPoolConfig(config));
  const db = drizzle(pool);

  return {
    db,
    pool,
    close: async (): Promise<void> => {
      await pool.end();
    },
  };
}
