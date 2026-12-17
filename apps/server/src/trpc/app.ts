/**
 * Router aplikasi + handler HTTP tRPC.
 *
 * - `basePath: '/trpc/'`: Vite mem-proxy `/api` dan melepas prefiks, sehingga
 *   klien `POST /api/trpc/<procedure>` tiba sebagai `/trpc/<procedure>`.
 * - `allowMethodOverride: true`: klien web memanggil SEMUA procedure lewat POST
 *   (termasuk query) supaya input tidak masuk URL/log akses.
 * - Batching dimatikan: klien tidak memakainya, dan satu request = satu
 *   correlation id lebih mudah diaudit.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Pool } from 'pg';
import { createHTTPHandler } from '@trpc/server/adapters/standalone';
import {
  createInMemoryRateLimiter,
  createSqlMembershipResolver,
  parseMfaSecretKey,
} from '@solva/domain';
import type { ServerContext, ServerDeps } from './context.js';
import { correlationIdFrom, router } from './trpc.js';
import { authRouter, contextRouter } from './routers/auth.js';
import { catalogRouter, pricingRouter } from './routers/catalog.js';

export const appRouter = router({
  auth: authRouter,
  context: contextRouter,
  catalog: catalogRouter,
  pricing: pricingRouter,
});

export type AppRouter = typeof appRouter;

/**
 * Dependensi server dari environment. Pool `pg` tidak membuka koneksi sampai
 * query pertama, jadi server tetap bisa start (dan `/health` tetap 200) di
 * lingkungan tanpa database, mis. uji e2e-health di CI.
 */
export function loadServerDeps(env: NodeJS.ProcessEnv = process.env): ServerDeps {
  const max = Number.parseInt(env['DATABASE_POOL_MAX'] ?? '10', 10) || 10;
  const appPool = new Pool({ connectionString: env['APP_DATABASE_URL'], max });
  const authPool = new Pool({ connectionString: env['AUTH_DATABASE_URL'], max: 4 });
  const mfaSecretKey = parseMfaSecretKey(env['MFA_SECRET_KEY']);
  return {
    appPool,
    authDeps: {
      appPool,
      authPool,
      rateLimiter: createInMemoryRateLimiter(),
      membershipResolver: createSqlMembershipResolver(authPool),
      ...(mfaSecretKey === undefined ? {} : { mfaSecretKey }),
    },
    secureCookies: env['NODE_ENV'] !== 'development' && env['NODE_ENV'] !== 'test',
  };
}

export function createTrpcHandler(deps: ServerDeps) {
  return createHTTPHandler({
    router: appRouter,
    basePath: '/trpc/',
    allowMethodOverride: true,
    allowBatching: false,
    createContext: ({ req, res }): ServerContext => ({
      req,
      res,
      correlationId: correlationIdFrom(req.headers['x-correlation-id']),
      deps,
    }),
  });
}

/**
 * Mitigasi CSRF untuk cookie session (security.md 12.1): mutation lintas situs
 * dari form HTML biasa tidak bisa mengirim `application/json` tanpa preflight
 * CORS, dan server tidak mengizinkan CORS. Selain JSON → 415.
 */
export function isJsonRequest(req: IncomingMessage): boolean {
  const type = req.headers['content-type'] ?? '';
  return type.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

export function rejectNonJson(res: ServerResponse): void {
  const body = JSON.stringify({
    error: 'UNSUPPORTED_MEDIA_TYPE',
    message: 'Gunakan application/json',
  });
  res.writeHead(415, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}
