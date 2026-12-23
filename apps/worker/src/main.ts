/**
 * Titik masuk `apps/worker`. Variabel lingkungan:
 *   APP_DATABASE_URL  koneksi sebagai `app_rw` (tanpa BYPASSRLS)
 *   REDIS_URL         Redis cache HTML storefront
 *   RESEND_API_KEY, EMAIL_FROM                  email notifikasi (kontrak R1a 10 §7.1)
 *   CHECKOUT_IDENTITY_HASH_KEY, ORDER_ACCESS_TOKEN_KEY  hash penerima + tautan order (09 §2.0)
 *   STOREFRONT_PUBLIC_SCHEME  skema tautan storefront (default https)
 */
import process from 'node:process';
import pg from 'pg';
import { Redis } from 'ioredis';
import { readCheckoutSecrets } from '@solva/domain';
import { loadEmailSender } from './email-config.js';
import { redisHtmlInvalidator } from './redis-invalidator.js';
import { DEFAULT_SCHEDULED_JOBS, notificationJobs, runWorkerLoop } from './worker.js';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} wajib di-set`);
  return value;
}

function log(entry: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

// Gagal start sebelum koneksi dibuka bila konfigurasi email/kunci tidak sah (10 §7.1).
const secrets = readCheckoutSecrets(process.env, (name) =>
  log({ level: 'warn', msg: 'worker.secret_missing', name }),
);
const sender = loadEmailSender(process.env, log);
// Sama dengan apps/storefront: default https di production, http selain itu.
const rawScheme = process.env['STOREFRONT_PUBLIC_SCHEME'];
const publicScheme: 'http' | 'https' =
  rawScheme === 'http' || rawScheme === 'https'
    ? rawScheme
    : process.env['DEPLOYMENT_ENV'] === 'production'
      ? 'https'
      : 'http';
if (publicScheme === 'http' && process.env['DEPLOYMENT_ENV'] === 'production') {
  throw new Error('STOREFRONT_PUBLIC_SCHEME=http tidak boleh di production');
}

const pool = new pg.Pool({
  connectionString: required('APP_DATABASE_URL'),
  max: 4,
  connectionTimeoutMillis: 10_000,
  statement_timeout: 30_000,
  query_timeout: 35_000,
});
// Client idle yang putus (restart/failover DB) memancarkan 'error'; tanpa listener
// proses worker mati.
pool.on('error', (error) => {
  process.stdout.write(
    `${JSON.stringify({ level: 'error', msg: 'pg.pool.error', error: error.message })}\n`,
  );
});
const redis = new Redis(required('REDIS_URL'), { lazyConnect: false, maxRetriesPerRequest: 3 });
const controller = new AbortController();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => controller.abort());
}

try {
  await runWorkerLoop(
    {
      pool,
      cache: redisHtmlInvalidator(redis),
      notifications: { identityKey: secrets.identityKey },
      jobs: [
        ...DEFAULT_SCHEDULED_JOBS,
        // Tautan /pesanan/akses/<token> di email customer (10 §7.2).
        ...notificationJobs({ sender, secrets, publicScheme, includeOrderLink: true }),
      ],
      log,
    },
    controller.signal,
  );
} finally {
  await pool.end();
  redis.disconnect();
}
