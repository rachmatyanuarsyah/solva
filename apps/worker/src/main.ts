/**
 * Titik masuk `apps/worker`. Variabel lingkungan:
 *   APP_DATABASE_URL  koneksi sebagai `app_rw` (tanpa BYPASSRLS)
 *   REDIS_URL         Redis cache HTML storefront
 */
import process from 'node:process';
import pg from 'pg';
import { Redis } from 'ioredis';
import { redisHtmlInvalidator } from './redis-invalidator.js';
import { runWorkerLoop } from './worker.js';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} wajib di-set`);
  return value;
}

const pool = new pg.Pool({ connectionString: required('APP_DATABASE_URL'), max: 4 });
const redis = new Redis(required('REDIS_URL'), { lazyConnect: false, maxRetriesPerRequest: 3 });
const controller = new AbortController();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => controller.abort());
}

try {
  await runWorkerLoop({ pool, cache: redisHtmlInvalidator(redis) }, controller.signal);
} finally {
  await pool.end();
  redis.disconnect();
}
