/**
 * Router aplikasi + handler HTTP tRPC.
 *
 * - `basePath: '/trpc/'`: Vite mem-proxy `/api` dan melepas prefiks, sehingga
 *   klien `POST /api/trpc/<procedure>` tiba sebagai `/trpc/<procedure>`.
 * - `allowMethodOverride: true`: klien web memanggil SEMUA procedure lewat POST
 *   (termasuk query) supaya input tidak masuk URL/log akses.
 * - Batching dimatikan: klien tidak memakainya, dan satu request = satu
 *   correlation id lebih mudah diaudit.
 * - Gerbang HTTP ada DI handler (bukan di pemanggilnya), supaya setiap mount
 *   mewarisinya: hanya POST (input tidak pernah masuk URL/log akses), hanya
 *   `application/json` (mitigasi CSRF), badan ≤ 64 KiB, `Cache-Control: no-store`
 *   (cookie session, otpauth URI, recovery code tidak boleh di-cache).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Pool } from 'pg';
import { createHTTPHandler } from '@trpc/server/adapters/standalone';
import {
  configurePolicyGate,
  createInMemoryRateLimiter,
  readAnalyticsConfig,
  readCheckoutSecrets,
  createSqlMembershipResolver,
  parseMfaSecretKey,
  parseWebhookSecret,
  readPolicyGateConfig,
  readCustomDomainConfig,
} from '@solva/domain';
import type { ServerContext, ServerDeps } from './context.js';
import type { CaptchaVerifier } from '@solva/domain';
import { correlationIdFrom, router } from './trpc.js';
import { authRouter, contextRouter } from './routers/auth.js';
import { parseTrustedProxies } from './client-ip.js';
import { catalogRouter, pricingRouter } from './routers/catalog.js';
import { cmsRouter } from './routers/cms.js';
import { accountingRouter } from './routers/accounting.js';
import { inventoryCostingRouter, inventoryRouter } from './routers/inventory.js';
import { storefrontRouter } from './routers/storefront.js';
import { shippingRouter } from './routers/shipping.js';
import { storeDomainRouter } from './routers/store-domain.js';
import { fulfillmentRouter } from './routers/fulfillment.js';
import { purchasingRouter } from './routers/purchasing.js';
import { refundRouter } from './routers/refund.js';
import { shipmentRouter } from './routers/shipment.js';
import { analyticsRouter } from './routers/analytics.js';
import { auditRouter } from './routers/audit.js';
import { exportRouter } from './routers/export.js';
import { orderRouter } from './routers/order.js';
import { paymentRouter } from './routers/payment.js';
import { loadObjectStore } from '@solva/domain/storage-s3';
import { loadCaptchaVerifier } from '../captcha/turnstile.js';

export const appRouter = router({
  auth: authRouter,
  context: contextRouter,
  catalog: catalogRouter,
  cms: cmsRouter,
  pricing: pricingRouter,
  inventory: inventoryRouter,
  accounting: accountingRouter,
  inventoryCosting: inventoryCostingRouter,
  storefront: storefrontRouter,
  shipping: shippingRouter,
  storeDomain: storeDomainRouter,
  fulfillment: fulfillmentRouter,
  purchasing: purchasingRouter,
  refund: refundRouter,
  shipment: shipmentRouter,
  order: orderRouter,
  payment: paymentRouter,
  analytics: analyticsRouter,
  audit: auditRouter,
  export: exportRouter,
});

export type AppRouter = typeof appRouter;

/**
 * Dependensi server dari environment. Pool `pg` tidak membuka koneksi sampai
 * query pertama, jadi server tetap bisa start (dan `/health` tetap 200) di
 * lingkungan tanpa database, mis. uji e2e-health di CI.
 */
export function loadServerDeps(env: NodeJS.ProcessEnv = process.env): ServerDeps {
  const max = Number.parseInt(env['DATABASE_POOL_MAX'] ?? '10', 10) || 10;
  const appUrl = env['APP_DATABASE_URL'];
  const authUrl = env['AUTH_DATABASE_URL'];
  // Tanpa URL, `pg` diam-diam memakai PG* env / localhost: koneksi ke database
  // yang salah lebih buruk daripada gagal start.
  if (env['NODE_ENV'] === 'production' && (!appUrl || !authUrl)) {
    throw new Error('APP_DATABASE_URL dan AUTH_DATABASE_URL wajib disetel');
  }
  const appPool = new Pool({ connectionString: appUrl, max });
  const authPool = new Pool({ connectionString: authUrl, max: 4 });
  const mfaSecretKey = parseMfaSecretKey(env['MFA_SECRET_KEY']);
  // ADR-0049: tanpa kunci tidak ada yang dapat mendaftar MFA, dan semua Owner tertahan.
  if (env['NODE_ENV'] === 'production' && mfaSecretKey === undefined) {
    throw new Error('MFA_SECRET_KEY wajib disetel di production (ADR-0049)');
  }
  const trustedProxies = parseTrustedProxies(env['TRUSTED_PROXY_CIDRS']);
  // ADR-0045: tanpa daftar proxy, semua klien terlihat sebagai alamat Caddy dan
  // satu sumber dapat mengunci login seluruh platform (bucket auth.ip bersama).
  if (env['NODE_ENV'] === 'production' && trustedProxies.size === 0) {
    throw new Error('TRUSTED_PROXY_CIDRS wajib disetel di production (alamat Caddy, ADR-0045)');
  }
  // DEC-R1A-07: gerbang kebijakan posting; kombinasi DEPLOYMENT_ENV/flag terlarang = gagal start.
  const gate = readPolicyGateConfig(env);
  configurePolicyGate(gate);
  const captcha = loadCaptchaVerifier(env);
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
    trustedProxies,
    objectStore: loadObjectStore(env),
    analytics: readAnalyticsConfig(env, gate.deploymentEnv),
    ...captchaDep(captcha),
    customDomain: readCustomDomainConfig(env, captcha !== undefined),
    ...webhookDep(loadResendWebhookKey(env)),
    checkoutSecrets: readCheckoutSecrets(env, (name) => {
      process.stderr.write(`${name} kosong: kunci acak per proses dipakai (bukan production)\n`);
    }),
  };
}

/**
 * `RESEND_WEBHOOK_SECRET` (kontrak R1a 10 §7.1, deployment.md 13.2): wajib di production;
 * di luar production kosong → route webhook 404.
 */
export function loadResendWebhookKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  const raw = env['RESEND_WEBHOOK_SECRET']?.trim() ?? '';
  if (raw === '') {
    if (env['NODE_ENV'] === 'production') {
      throw new Error('RESEND_WEBHOOK_SECRET wajib disetel di production (kontrak R1a 10 §7.1)');
    }
    return undefined;
  }
  return parseWebhookSecret(raw);
}

function webhookDep(key: Buffer | undefined): { resendWebhookKey?: Buffer } {
  return key === undefined ? {} : { resendWebhookKey: key };
}

function captchaDep(v: CaptchaVerifier | undefined): { captcha?: CaptchaVerifier } {
  return v === undefined ? {} : { captcha: v };
}

export const TRPC_MAX_BODY_BYTES = 64 * 1024;

export function createTrpcHandler(
  deps: ServerDeps,
): (req: IncomingMessage, res: ServerResponse) => void {
  const handler = createHTTPHandler({
    router: appRouter,
    basePath: '/trpc/',
    allowMethodOverride: true,
    allowBatching: false,
    maxBodySize: TRPC_MAX_BODY_BYTES,
    createContext: ({ req, res }): ServerContext => ({
      req,
      res,
      correlationId: correlationIdFrom(req.headers['x-correlation-id']),
      deps,
    }),
  });
  return (req, res) => {
    res.setHeader('cache-control', 'no-store');
    if (req.method !== 'POST') {
      rejectRequest(res, 405, 'METHOD_NOT_ALLOWED', 'Gunakan POST', { allow: 'POST' });
      return;
    }
    if (!isJsonRequest(req)) {
      rejectNonJson(res);
      return;
    }
    handler(req, res);
  };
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
  rejectRequest(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Gunakan application/json');
}

function rejectRequest(
  res: ServerResponse,
  status: number,
  error: string,
  message: string,
  headers: Record<string, string> = {},
): void {
  const body = JSON.stringify({ error, message });
  res.writeHead(status, {
    ...headers,
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}
