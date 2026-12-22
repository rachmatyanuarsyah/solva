/**
 * Titik masuk `apps/storefront`. Variabel lingkungan:
 *   API_INTERNAL_URL  API Solva di jaringan internal (mis. http://api:3000)
 *   REDIS_URL         cache HTML (opsional di dev; tanpa itu render tanpa cache)
 *   CDN_BASE_URL      basis URL media produk
 *   DEPLOYMENT_ENV    `production` → index; selain itu noindex (15.4)
 *   STOREFRONT_PORT / STOREFRONT_HOST  alamat dengar (default 3100 / 127.0.0.1)
 */
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { UNSAFE_createFetchRequestListener } from '@react-router/node';
import { Redis } from 'ioredis';
import type { ServerBuild } from 'react-router';
import { storefrontApi } from '../app/lib/api.server.js';
import { redisStore } from './cache.js';
import { CLIENT_ADDR_HEADER, createStorefrontHandler } from './server.js';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} wajib di-set`);
  return value;
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const build = (await import(join(root, 'build', 'server', 'index.js'))) as ServerBuild;
const redisUrl = process.env.REDIS_URL;
const redis = redisUrl
  ? new Redis(redisUrl, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 2000,
      commandTimeout: 150,
    })
  : null;
redis?.on('error', (e: Error) =>
  process.stdout.write(
    `${JSON.stringify({ level: 'warn', msg: 'redis.error', error: e.message })}\n`,
  ),
);

const handler = createStorefrontHandler({
  build,
  api: storefrontApi(required('API_INTERNAL_URL')),
  cache: redis === null ? null : redisStore(redis),
  assetsDir: join(root, 'build', 'client'),
  cdnBaseUrl: required('CDN_BASE_URL'),
  production: process.env.DEPLOYMENT_ENV === 'production',
});

const listener = UNSAFE_createFetchRequestListener(handler);
// Alamat socket untuk X-Forwarded-For ke API (ADR-0046). Selalu menimpa header kiriman klien.
const server = createServer((req, res) => {
  req.headers[CLIENT_ADDR_HEADER] = req.socket.remoteAddress ?? '';
  return listener(req, res);
});
server.listen(
  Number(process.env.STOREFRONT_PORT ?? 3100),
  process.env.STOREFRONT_HOST ?? '127.0.0.1',
);
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    server.close();
    redis?.disconnect();
  });
}
