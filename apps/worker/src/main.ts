/**
 * Titik masuk `apps/worker`. Variabel lingkungan:
 *   APP_DATABASE_URL  koneksi sebagai `app_rw` (tanpa BYPASSRLS)
 *   REDIS_URL         Redis cache HTML storefront
 *   RESEND_API_KEY, EMAIL_FROM                  email notifikasi (kontrak R1a 10 §7.1)
 *   CHECKOUT_IDENTITY_HASH_KEY, ORDER_ACCESS_TOKEN_KEY  hash penerima + tautan order (09 §2.0)
 *   OBJECT_STORAGE_*  bucket privat yang sama dengan api; kosong = ekspor data gagal, job lain jalan
 *   OBJECT_STORAGE_BUCKET_PUBLIC  bucket media publik; kosong = gambar tetap menunggu diolah
 *   STOREFRONT_PUBLIC_SCHEME  skema tautan storefront (default https)
 *   DEPLOYMENT_ENV, INTEGRATION_SECRET_KEY  pengiriman analytics (17 §2.2, §8); sama dengan api
 *   CUSTOM_DOMAIN_IPV4, CUSTOM_DOMAIN_CNAME_TARGET, TURNSTILE_HOSTNAMES  domain custom (19 §8);
 *                     tanpa CUSTOM_DOMAIN_IPV4 job domain tidak dijalankan
 */
import process from 'node:process';
import pg from 'pg';
import { Redis } from 'ioredis';
import {
  RECONCILIATION_STATEMENT_MS,
  createTlsProbe,
  readAnalyticsConfig,
  readCheckoutSecrets,
  readCustomDomainConfig,
  readPolicyGateConfig,
  removeStaleExportFiles,
} from '@solva/domain';
import { loadPublicMediaStore, loadSharedObjectStore } from '@solva/domain/storage-s3';
import { loadEmailSender } from './email-config.js';
import { redisHtmlInvalidator } from './redis-invalidator.js';
import { renderRenditions } from './render.js';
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

// Kosong atau salah tidak menghentikan job lain (17 §8).
const analytics = (() => {
  const invalid = (error: unknown): void =>
    log({
      level: 'error',
      msg: 'worker.analytics_config_invalid',
      error: error instanceof Error ? error.message : String(error),
    });
  let environment;
  try {
    environment = readPolicyGateConfig(process.env).deploymentEnv;
  } catch (error) {
    invalid(error);
    return null;
  }
  try {
    return readAnalyticsConfig(process.env, environment);
  } catch (error) {
    // Kunci yang salah bentuk = tanpa kunci: event tetap diantre dan menunggu.
    invalid(error);
    return readAnalyticsConfig({}, environment);
  }
})();
const analyticsKey = analytics?.secretKey;
if (analytics !== null && analyticsKey === undefined)
  log({ level: 'error', msg: 'worker.secret_missing', name: 'INTEGRATION_SECRET_KEY' });

const exportStore = loadSharedObjectStore(process.env, (missing) =>
  log({ level: 'error', msg: 'worker.export_storage_missing', missing }),
);
// Hanya worker yang menulis ke bucket publik (20 §2.2).
const publicMedia = loadPublicMediaStore(process.env, (missing) =>
  log({ level: 'error', msg: 'worker.media_storage_missing', missing }),
);
await removeStaleExportFiles().catch((error: unknown) =>
  log({
    level: 'error',
    msg: 'worker.export_temp_cleanup',
    error: error instanceof Error ? error.message : String(error),
  }),
);

// Salah isi = gagal start, sama dengan api. Captcha aktif bila secret Turnstile terisi.
const customDomain = readCustomDomainConfig(
  process.env,
  (process.env['TURNSTILE_SECRET_KEY'] ?? '').trim() !== '',
);
const customDomainIpv4 = customDomain.ipv4;

const pool = new pg.Pool({
  connectionString: required('APP_DATABASE_URL'),
  max: 4,
  connectionTimeoutMillis: 10_000,
  statement_timeout: 30_000,
  query_timeout: 35_000,
});
// Rekonsiliasi membaca seluruh riwayat: batas waktunya sendiri, di database dan di klien (15 §4).
const reconciliationPool = new pg.Pool({
  connectionString: required('APP_DATABASE_URL'),
  max: 1,
  connectionTimeoutMillis: 10_000,
  statement_timeout: RECONCILIATION_STATEMENT_MS,
  query_timeout: RECONCILIATION_STATEMENT_MS + 5_000,
});
// Tidak pernah dipegang selama menunggu platform (17 §5.1).
const analyticsPool = new pg.Pool({
  connectionString: required('APP_DATABASE_URL'),
  max: 1,
  connectionTimeoutMillis: 10_000,
  statement_timeout: 10_000,
  query_timeout: 15_000,
});
// Loop domain custom: kueri pendek, DNS dan TLS di luar koneksi (19 §4).
const domainPool = new pg.Pool({
  connectionString: required('APP_DATABASE_URL'),
  max: 2,
  connectionTimeoutMillis: 10_000,
  statement_timeout: 10_000,
  query_timeout: 15_000,
});
// Tidak pernah dipegang selama mengunduh atau meng-encode gambar (20 §2.3).
const mediaPool = new pg.Pool({
  connectionString: required('APP_DATABASE_URL'),
  max: 1,
  connectionTimeoutMillis: 10_000,
  statement_timeout: 10_000,
  query_timeout: 15_000,
});
// Client idle yang putus (restart/failover DB) memancarkan 'error'; tanpa listener
// proses worker mati.
for (const p of [pool, reconciliationPool, analyticsPool, domainPool, mediaPool])
  p.on('error', (error) => log({ level: 'error', msg: 'pg.pool.error', error: error.message }));
const redis = new Redis(required('REDIS_URL'), { lazyConnect: false, maxRetriesPerRequest: 3 });
const controller = new AbortController();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => controller.abort());
}

try {
  await runWorkerLoop(
    {
      pool,
      reconciliationPool,
      exportStore,
      ...(analytics === null ? {} : { analytics }),
      ...(analytics === null || analyticsKey === undefined
        ? {}
        : {
            analyticsDelivery: {
              pool: analyticsPool,
              deps: { config: { ...analytics, secretKey: analyticsKey }, publicScheme },
            },
          }),
      ...(customDomainIpv4 === null
        ? {}
        : {
            domains: {
              pool: domainPool,
              config: { ...customDomain, ipv4: customDomainIpv4 },
              probe: createTlsProbe(),
            },
          }),
      ...(exportStore === null || publicMedia === null
        ? {}
        : {
            media: {
              pool: mediaPool,
              deps: {
                privateStore: exportStore,
                publicStore: publicMedia,
                render: renderRenditions,
              },
            },
          }),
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
  await Promise.all(
    [pool, reconciliationPool, analyticsPool, domainPool, mediaPool].map((p) => p.end()),
  );
  redis.disconnect();
}
