/**
 * Pengiriman `purchase` dan `refund` dari server — kontrak R1a `17` §5 (FR-137).
 *
 * 1. Consumer outbox menulis `analytics_deliveries`; payload tidak disimpan.
 * 2. Loop worker mengklaim satu baris, memeriksa syaratnya, dan menyusun permintaan dalam satu
 *    transaksi pendek; persetujuan karena itu dibaca tepat sebelum panggilan [K].
 * 3. Platform dipanggil DI LUAR transaksi, lalu hasilnya dicatat.
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTenantContext } from '@solva/db';
import { AppError, isUuid, uuidv7 } from '@solva/shared';
import { auditStaff } from '../audit/audit.js';
import { checkUuid, runMutation, runQuery } from '../catalog/mutation.js';
import { forEachCompany } from '../jobs/scheduled.js';
import type { CompanyRef } from '../jobs/scheduled.js';
import { getOrderNumbers, getOrderPurchaseContext } from '../order/payment-ops.js';
import { PoisonEventError } from '../outbox/outbox.js';
import type { EventEnvelope } from '../outbox/outbox.js';
import { getOrderPaidAt } from '../payment/payments.js';
import { getPaidRefundContext } from '../payment/refunds.js';
import { getStorefrontMailInfo } from '../storefront/sites.js';
import { IDENTITY_RETENTION_DAYS, readOrderAttribution, readOrderIdentity } from './attribution.js';
import { DESTINATIONS } from './notice.js';
import type { ConsentChoice, Destination } from './notice.js';
import {
  PLATFORM_ENDPOINTS,
  classifyResponse,
  ga4Purchase,
  ga4Refund,
  metaPurchase,
  postToPlatform,
  sendToPlatform,
  tiktokPurchase,
} from './platforms.js';
import type {
  AdsVisitor,
  PlatformAccount,
  PlatformEndpoints,
  PlatformOutcome,
  PlatformRequest,
  PurchaseEvent,
} from './platforms.js';
import { DESTINATION_COLUMNS, destinationSecret, serverModuleActive } from './settings.js';
import type { AnalyticsCall, AnalyticsConfig, DestinationRow } from './settings.js';

/** 1 percobaan + 5 ulang (§5.1): 1, 5, 30 menit, 2 jam, 12 jam. */
export const DELIVERY_BACKOFF_SECONDS = [60, 300, 1800, 7200, 43_200] as const;
export const DELIVERY_MAX_ATTEMPTS = 6;
/** Lebih lama dari batas waktu panggilan, jadi worker lain tidak mengklaim baris yang sedang dikirim. */
const LEASE_SECONDS = 60;
const PAUSE_AFTER_FAILURES = 3;
const PAUSE_SECONDS = 300;
/** Batas umur event menurut platform (§5.1). */
const MAX_AGE_HOURS: Readonly<Record<Destination, number>> = { GA4: 72, META: 168, TIKTOK: 168 };

export type DeliverySkipReason =
  | 'NO_CONSENT'
  | 'WITHDRAWN'
  | 'NO_IDENTIFIER'
  | 'EXPIRED'
  | 'NOT_APPLICABLE'
  | 'DISABLED'
  | 'WRONG_ENVIRONMENT';

// ---------------------------------------------------------------------------
// Antrean
// ---------------------------------------------------------------------------

/** Consumer `payment.paid` dan `refund.paid`; idempotent lewat kunci unik per tujuan. */
export async function handleAnalyticsEvent(
  pool: Pool,
  config: Pick<AnalyticsConfig, 'environment'>,
  envelope: EventEnvelope,
): Promise<number> {
  const name =
    envelope.event_name === 'payment.paid'
      ? 'purchase'
      : envelope.event_name === 'refund.paid'
        ? 'refund'
        : null;
  if (name === null) return 0;
  const { tenant_id: tenantId, company_id: companyId } = envelope;
  const payload = (envelope.payload ?? {}) as Record<string, unknown>;
  const orderId = payload['orderId'];
  const refundId = name === 'refund' ? payload['refundId'] : null;
  if (
    companyId === null ||
    !isUuid(companyId) ||
    !isUuid(tenantId) ||
    typeof orderId !== 'string' ||
    !isUuid(orderId) ||
    (refundId !== null && (typeof refundId !== 'string' || !isUuid(refundId)))
  ) {
    throw new PoisonEventError(`${envelope.event_name}: id tidak lengkap`);
  }
  return withTenantContext(pool, { tenantId, companyId }, async (tx) => {
    if (!(await serverModuleActive(tx, { tenantId, companyId }))) return 0;
    const order = await getOrderPurchaseContext(tx, orderId);
    if (order === null) return 0;
    // Order manual dan saldo awal memakai storefront internal, yang tidak punya tujuan (§5.2).
    const { rows } = await tx.query<{ destination: Destination }>(
      `SELECT destination FROM analytics_destinations
        WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3 AND environment = $4
          AND server_enabled AND ($5 = 'purchase' OR destination = 'GA4')
        ORDER BY destination`,
      [tenantId, companyId, order.storefrontId, config.environment, name],
    );
    let created = 0;
    for (const { destination } of rows) {
      const res = await tx.query(
        `INSERT INTO analytics_deliveries (id, tenant_id, company_id, storefront_id, order_id,
            refund_id, event_name, event_id, destination)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT ON CONSTRAINT analytics_deliveries_event_uq DO NOTHING`,
        [
          uuidv7(),
          tenantId,
          companyId,
          order.storefrontId,
          orderId,
          refundId,
          name,
          refundId === null
            ? `purchase:${orderId.toLowerCase()}`
            : `refund:${refundId.toLowerCase()}`,
          destination,
        ],
      );
      created += res.rowCount ?? 0;
    }
    return created;
  });
}

// ---------------------------------------------------------------------------
// Pengiriman
// ---------------------------------------------------------------------------

export interface AnalyticsDeliveryDeps {
  /** `secretKey` wajib: tanpa itu loop tidak dijalankan (§8). */
  readonly config: AnalyticsConfig & { readonly secretKey: Buffer };
  readonly publicScheme?: 'http' | 'https';
  /** Hanya uji. */
  readonly endpoints?: PlatformEndpoints;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** Tujuan yang dikirimi bersamaan per platform; platform yang diam tidak menahan yang lain [K]. */
  readonly concurrency?: number;
  /** Lama satu putaran; sesudahnya antrean dipindai lagi. */
  readonly roundMs?: number;
  readonly signal?: AbortSignal;
  readonly onError?: (company: CompanyRef, error: unknown) => void;
}

export interface AnalyticsDeliveryReport {
  readonly sent: number;
  readonly skipped: number;
  readonly retried: number;
  readonly failed: number;
  readonly errors: number;
}

interface Target {
  readonly company: CompanyRef;
  readonly storefrontId: string;
  readonly destination: Destination;
  readonly failures: number;
}

interface Claimed {
  readonly id: string;
  readonly order_id: string;
  readonly refund_id: string | null;
  readonly event_name: 'purchase' | 'refund';
  readonly event_id: string;
  readonly attempts: number;
  readonly last_error: string | null;
  readonly now: Date;
}

type Decision =
  | { readonly kind: 'SEND'; readonly request: PlatformRequest }
  | { readonly kind: 'SKIP'; readonly reason: DeliverySkipReason }
  | { readonly kind: 'FAIL'; readonly code: string }
  | { readonly kind: 'BLOCKED' }
  | { readonly kind: 'WAIT'; readonly until: Date };

interface Sending {
  readonly delivery: Claimed;
  readonly attempt: number;
  readonly request: PlatformRequest;
  /** Akun yang dipakai; hasilnya tidak berlaku lagi bila token diganti selama panggilan. */
  readonly secretNonce: Buffer | null;
}

/** Persetujuan terbaru subjek order ini untuk satu tujuan (§3.4, §5.2) [K]. */
async function consentFor(
  tx: PoolClient,
  c: CompanyRef,
  orderId: string,
  destination: Destination,
): Promise<{ readonly skip: DeliverySkipReason } | { readonly choice: ConsentChoice }> {
  const a = await readOrderAttribution(tx, orderId);
  if (a === null || a.subjectRef === null) return { skip: 'NO_CONSENT' };
  const category = destination === 'GA4' ? 'analytics' : 'marketing';
  if (!a.atCheckout[category]) return { skip: 'NO_CONSENT' };
  if (!a.current[category]) return { skip: 'WITHDRAWN' };
  const { rows } = await tx.query<{ categories: ConsentChoice; recipients: Destination[] }>(
    `SELECT categories, recipients FROM consent_records
      WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3 AND subject_ref = $4
        AND withdrawn_at IS NULL AND granted_at > now() - interval '12 months'`,
    [c.tenantId, c.companyId, a.storefrontId, a.subjectRef],
  );
  const latest = rows[0];
  if (latest === undefined || !latest.categories[category]) return { skip: 'WITHDRAWN' };
  if (!latest.recipients.includes(destination)) return { skip: 'NO_CONSENT' };
  return {
    choice: {
      analytics: a.current.analytics && latest.categories.analytics,
      marketing: a.current.marketing && latest.categories.marketing,
    },
  };
}

async function decide(
  tx: PoolClient,
  c: CompanyRef,
  row: DestinationRow | undefined,
  d: Claimed,
  deps: AnalyticsDeliveryDeps,
): Promise<Decision> {
  const skip = (reason: DeliverySkipReason): Decision => ({ kind: 'SKIP', reason });
  if (row === undefined) return skip('DISABLED');
  if (row.environment !== deps.config.environment) return skip('WRONG_ENVIRONMENT');
  if (!row.server_enabled || !(await serverModuleActive(tx, c))) return skip('DISABLED');
  const { destination } = row;

  const order = await getOrderPurchaseContext(tx, d.order_id);
  const refund = d.refund_id === null ? null : await getPaidRefundContext(tx, d.refund_id);
  const at = d.event_name === 'refund' ? refund?.paidAt : await getOrderPaidAt(tx, d.order_id);
  // Belum lunas tidak pernah dikirim [K].
  if (order === null || at === undefined || at === null) return skip('NOT_APPLICABLE');
  if (d.now.getTime() - at.getTime() > MAX_AGE_HOURS[destination] * 3_600_000)
    return skip('EXPIRED');

  if (refund !== null) {
    if (
      (refund.reason !== 'ORDER_CANCELLED' && refund.reason !== 'LINE_CANCELLED') ||
      Number(refund.goodsAmount) <= 0
    )
      return skip('NOT_APPLICABLE');
    // FOR SHARE: ulang manual yang bersamaan terbaca di sini, atau membuka lagi refund ini sesudahnya.
    const { rows } = await tx.query<{ status: string; next_attempt_at: Date }>(
      `SELECT status, next_attempt_at FROM analytics_deliveries
        WHERE tenant_id = $1 AND company_id = $2 AND order_id = $3 AND destination = $4
          AND event_name = 'purchase'
          FOR SHARE`,
      [c.tenantId, c.companyId, d.order_id, destination],
    );
    const purchase = rows[0];
    if (purchase?.status === 'PENDING') return { kind: 'WAIT', until: purchase.next_attempt_at };
    if (purchase?.status !== 'SENT') return skip('NOT_APPLICABLE');
  }

  const consent = await consentFor(tx, c, d.order_id, destination);
  if ('skip' in consent) return skip(consent.skip);
  const id = await readOrderIdentity(tx, d.order_id);
  // Sesudah 180 hari tidak dikirim, juga sebelum job penghapusannya berjalan [K].
  if (
    id === null ||
    d.now.getTime() - id.recordedAt.getTime() > IDENTITY_RETENTION_DAYS * 86_400_000
  )
    return skip('NO_IDENTIFIER');

  const secret = destinationSecret(c, deps.config.secretKey, row);
  if (secret === null) return { kind: 'BLOCKED' };
  const account: PlatformAccount = {
    destination,
    publicId: row.public_id,
    secret,
    testEventCode: row.test_event_code,
  };
  const endpoints = deps.endpoints ?? PLATFORM_ENDPOINTS;
  const purchase: PurchaseEvent = {
    eventId: d.event_id,
    orderId: d.order_id,
    at,
    value: Number(order.value),
    tax: Number(order.tax),
    shipping: Number(order.shipping),
    items: order.items.map((i) => ({
      id: i.skuCode,
      name: i.name,
      price: Number(i.unitPrice),
      quantity: Number(i.qty),
    })),
  };
  if (destination === 'GA4') {
    if (id.gaClientId === null) return skip('NO_IDENTIFIER');
    const visitor = {
      clientId: id.gaClientId,
      sessionId: id.gaSessionId,
      ads: consent.choice.marketing,
    };
    return {
      kind: 'SEND',
      request:
        refund === null
          ? ga4Purchase(endpoints, account, visitor, purchase)
          : ga4Refund(endpoints, account, visitor, {
              eventId: d.event_id,
              orderId: d.order_id,
              at,
              value: Number(refund.goodsAmount),
            }),
    };
  }
  // Wajib untuk event web Meta.
  if (destination === 'META' && id.userAgent === null) return skip('NO_IDENTIFIER');
  const host = (await getStorefrontMailInfo(tx, order.storefrontId))?.host ?? null;
  if (host === null) return { kind: 'FAIL', code: 'NO_DOMAIN' };
  const visitor: AdsVisitor = {
    email: order.email,
    phone: order.phone,
    userAgent: id.userAgent,
    fbclid: id.fbclid,
    fbp: id.fbp,
    fbc: id.fbc,
    clickedAt: id.recordedAt,
    ttclid: id.ttclid,
    ttp: id.ttp,
    pageUrl: `${deps.publicScheme ?? 'https'}://${host}/`,
  };
  return {
    kind: 'SEND',
    request: (destination === 'META' ? metaPurchase : tiktokPurchase)(
      endpoints,
      account,
      visitor,
      purchase,
    ),
  };
}

type Step =
  | { readonly kind: 'EMPTY' }
  | { readonly kind: 'BLOCKED' }
  | { readonly kind: 'DONE'; readonly result: 'skipped' | 'failed' | 'waiting' }
  | { readonly kind: 'SEND'; readonly sending: Sending };

async function claimNext(
  tx: PoolClient,
  target: Target,
  deps: AnalyticsDeliveryDeps,
): Promise<Step> {
  const { company: c, storefrontId, destination } = target;
  const { rows } = await tx.query<Claimed>(
    `SELECT id, order_id, refund_id, event_name, event_id, attempts, last_error, now() AS now
       FROM analytics_deliveries
      WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3 AND destination = $4
        AND status = 'PENDING' AND next_attempt_at <= now()
      ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
    [c.tenantId, c.companyId, storefrontId, destination],
  );
  const d = rows[0];
  if (d === undefined) return { kind: 'EMPTY' };
  const finish = async (status: 'SKIPPED' | 'FAILED', code: string): Promise<Step> => {
    await tx.query(
      `UPDATE analytics_deliveries SET status = $2,
              skip_reason = CASE WHEN $2 = 'SKIPPED' THEN $3 END,
              last_error = CASE WHEN $2 = 'FAILED' THEN $3 ELSE last_error END,
              updated_at = now()
        WHERE id = $1`,
      [d.id, status, code],
    );
    return { kind: 'DONE', result: status === 'SKIPPED' ? 'skipped' : 'failed' };
  };
  // Percobaan sebelumnya terputus sebelum hasilnya dicatat; GA4 tidak menjamin deduplikasi refund.
  if (d.event_name === 'refund' && d.attempts > 0 && d.last_error === null)
    return finish('FAILED', 'MAYBE_RECEIVED');
  if (d.attempts >= DELIVERY_MAX_ATTEMPTS) return finish('FAILED', 'MAX_ATTEMPTS');

  const { rows: found } = await tx.query<DestinationRow>(
    `SELECT ${DESTINATION_COLUMNS} FROM analytics_destinations
      WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3 AND destination = $4`,
    [c.tenantId, c.companyId, storefrontId, destination],
  );
  const decision = await decide(tx, c, found[0], d, deps);
  if (decision.kind === 'SKIP') return finish('SKIPPED', decision.reason);
  if (decision.kind === 'FAIL') return finish('FAILED', decision.code);
  if (decision.kind === 'BLOCKED') {
    // Kunci worker salah atau token perlu diisi ulang: antreannya menunggu, bukan gagal satu per satu.
    await tx.query(
      `UPDATE analytics_destinations
          SET problem = 'SECRET_UNUSABLE', paused_until = now() + make_interval(secs => $6)
        WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3 AND destination = $4
          AND secret_nonce IS NOT DISTINCT FROM $5`,
      [
        c.tenantId,
        c.companyId,
        storefrontId,
        destination,
        found[0]?.secret_nonce ?? null,
        PAUSE_SECONDS,
      ],
    );
    return { kind: 'BLOCKED' };
  }
  if (decision.kind === 'WAIT') {
    await tx.query(
      `UPDATE analytics_deliveries
          SET next_attempt_at = greatest($2, now()) + interval '1 minute', updated_at = now()
        WHERE id = $1`,
      [d.id, decision.until],
    );
    return { kind: 'DONE', result: 'waiting' };
  }
  const attempt = d.attempts + 1;
  await tx.query(
    `UPDATE analytics_deliveries SET attempts = $2, last_error = NULL,
            next_attempt_at = now() + make_interval(secs => $3), updated_at = now()
      WHERE id = $1`,
    [d.id, attempt, LEASE_SECONDS],
  );
  return {
    kind: 'SEND',
    sending: {
      delivery: d,
      attempt,
      request: decision.request,
      secretNonce: found[0]?.secret_nonce ?? null,
    },
  };
}

async function recordOutcome(
  tx: PoolClient,
  target: Target,
  s: Sending,
  outcome: PlatformOutcome,
): Promise<'sent' | 'retried' | 'failed'> {
  const { company: c, storefrontId, destination } = target;
  const key = [c.tenantId, c.companyId, storefrontId, destination, s.secretNonce];
  // Token yang diganti selama panggilan tidak ikut dinilai.
  const same = `tenant_id = $1 AND company_id = $2 AND storefront_id = $3 AND destination = $4
        AND secret_nonce IS NOT DISTINCT FROM $5`;
  if (outcome.kind === 'SENT') {
    await tx.query(
      `UPDATE analytics_deliveries SET status = 'SENT', sent_at = now(), last_error = NULL,
              updated_at = now()
        WHERE id = $1 AND status = 'PENDING'`,
      [s.delivery.id],
    );
    await tx.query(
      `UPDATE analytics_destinations
          SET consecutive_failures = 0, paused_until = NULL, problem = NULL
        WHERE ${same}
          AND (consecutive_failures > 0 OR paused_until IS NOT NULL OR problem IS NOT NULL)`,
      key,
    );
    return 'sent';
  }
  // Refund yang mungkin sudah diterima tidak diulang otomatis (§5.4).
  const uncertain =
    outcome.kind === 'RETRY' && outcome.ambiguous === true && s.delivery.event_name === 'refund';
  const final = outcome.kind !== 'RETRY' || uncertain || s.attempt >= DELIVERY_MAX_ATTEMPTS;
  const wait = DELIVERY_BACKOFF_SECONDS[
    Math.min(s.attempt, DELIVERY_BACKOFF_SECONDS.length) - 1
  ] as number;
  await tx.query(
    `UPDATE analytics_deliveries
        SET status = CASE WHEN $3 THEN 'FAILED' ELSE status END, last_error = $2,
            next_attempt_at = now() + make_interval(secs => $4), updated_at = now()
      WHERE id = $1 AND status = 'PENDING' AND attempts = $5`,
    [s.delivery.id, uncertain ? 'MAYBE_RECEIVED' : outcome.code, final, wait, s.attempt],
  );
  // Permintaan yang ditolak karena isinya tidak berarti tujuannya bermasalah.
  if (outcome.kind !== 'FAILED') {
    await tx.query(
      `UPDATE analytics_destinations
          SET consecutive_failures = consecutive_failures + 1,
              paused_until = CASE WHEN consecutive_failures + 1 >= $6
                THEN now() + make_interval(secs => $7) ELSE paused_until END,
              problem = CASE WHEN $8 THEN 'TOKEN_REJECTED' ELSE problem END
        WHERE ${same}`,
      [...key, PAUSE_AFTER_FAILURES, PAUSE_SECONDS, outcome.kind === 'TOKEN'],
    );
  }
  return final ? 'failed' : 'retried';
}

/** Tujuan dengan baris jatuh tempo; yang sedang gagal dikerjakan terakhir. */
async function dueTargets(pool: Pool, deps: AnalyticsDeliveryDeps): Promise<Target[]> {
  const targets: Target[] = [];
  await forEachCompany(
    pool,
    async (company) => {
      if (deps.signal?.aborted === true) return 0;
      const { rows } = await withTenantContext(pool, company, (tx) =>
        tx.query<{ storefront_id: string; destination: Destination; failures: number }>(
          `SELECT v.storefront_id, v.destination, d.consecutive_failures AS failures
             FROM (SELECT DISTINCT storefront_id, destination FROM analytics_deliveries
                    WHERE tenant_id = $1 AND company_id = $2 AND status = 'PENDING'
                      AND next_attempt_at <= now()) v
             JOIN analytics_destinations d
               ON d.tenant_id = $1 AND d.company_id = $2 AND d.storefront_id = v.storefront_id
              AND d.destination = v.destination
            WHERE d.paused_until IS NULL OR d.paused_until <= now()`,
          [company.tenantId, company.companyId],
        ),
      );
      for (const r of rows)
        targets.push({
          company,
          storefrontId: r.storefront_id,
          destination: r.destination,
          failures: r.failures,
        });
      return rows.length;
    },
    deps.onError,
  );
  return targets.sort((a, b) => a.failures - b.failures);
}

/** Baris per tujuan per putaran, supaya satu toko tidak memonopoli. */
const PER_TARGET = 50;
/** Event yang masuk di tengah putaran tidak menunggu tujuan-tujuan yang lambat. */
const ROUND_MS = 30_000;

/** Satu putaran untuk semua company. Koneksi tidak dipegang selama menunggu platform. */
export async function runAnalyticsDeliveries(
  pool: Pool,
  deps: AnalyticsDeliveryDeps,
): Promise<AnalyticsDeliveryReport> {
  const report = { sent: 0, skipped: 0, retried: 0, failed: 0, errors: 0 };
  const due = await dueTargets(pool, deps);
  const deadline = Date.now() + (deps.roundMs ?? ROUND_MS);
  const send = async (target: Target): Promise<void> => {
    for (let i = 0; i < PER_TARGET && deps.signal?.aborted !== true; i += 1) {
      if (i > 0 && Date.now() >= deadline) return;
      const step = await withTenantContext(pool, target.company, (tx) =>
        claimNext(tx, target, deps),
      );
      if (step.kind === 'EMPTY') return;
      if (step.kind === 'BLOCKED') throw new Error(`${target.destination}: SECRET_UNUSABLE`);
      if (step.kind === 'DONE') {
        if (step.result !== 'waiting') report[step.result] += 1;
        continue;
      }
      const outcome = await sendToPlatform(target.destination, step.sending.request, deps);
      report[
        await withTenantContext(pool, target.company, (tx) =>
          recordOutcome(tx, target, step.sending, outcome),
        )
      ] += 1;
      // Tujuan yang sedang bermasalah dicoba lagi pada putaran berikutnya.
      if (outcome.kind === 'RETRY' || outcome.kind === 'TOKEN') return;
    }
  };
  const worker = async (queue: Target[]): Promise<void> => {
    for (let t = queue.shift(); t !== undefined; t = queue.shift()) {
      if (deps.signal?.aborted === true) return;
      try {
        await send(t);
      } catch (error) {
        report.errors += 1;
        deps.onError?.(t.company, error);
      }
      if (Date.now() >= deadline) return;
    }
  };
  // Antrean per platform: gangguan satu platform tidak memakai tempat platform lain.
  await Promise.all(
    DESTINATIONS.flatMap((destination) => {
      const queue = due.filter((t) => t.destination === destination);
      return Array.from({ length: deps.concurrency ?? 4 }, () => worker(queue));
    }),
  );
  return report;
}

// ---------------------------------------------------------------------------
// Status dan ulang manual (§6)
// ---------------------------------------------------------------------------

export interface AnalyticsDeliveryList {
  readonly days: number;
  readonly destinations: readonly {
    readonly storefrontId: string;
    readonly destination: Destination;
    readonly sent: number;
    readonly pending: number;
    readonly failed: number;
    readonly skipped: Readonly<Partial<Record<DeliverySkipReason, number>>>;
    readonly problem: 'TOKEN_REJECTED' | 'SECRET_UNUSABLE' | null;
    readonly pausedUntil: string | null;
  }[];
  /** Terbaru dulu, paling banyak 50. */
  readonly failures: readonly {
    readonly id: string;
    readonly storefrontId: string;
    readonly destination: Destination;
    readonly event: 'purchase' | 'refund';
    readonly orderId: string;
    readonly orderNumber: string;
    readonly error: string;
    readonly failedAt: string;
  }[];
}

const SUMMARY_DAYS = 7;

/** `analytics.delivery.list`. */
export function listAnalyticsDeliveries(call: AnalyticsCall): Promise<AnalyticsDeliveryList> {
  return runQuery(call, 'analytics.read', async (tx, scope) => {
    const at = [scope.tenantId, scope.companyId];
    const { rows: destinations } = await tx.query<{
      storefront_id: string;
      destination: Destination;
      problem: 'TOKEN_REJECTED' | 'SECRET_UNUSABLE' | null;
      paused_until: Date | null;
    }>(
      `SELECT storefront_id, destination, problem,
              CASE WHEN paused_until > now() THEN paused_until END AS paused_until
         FROM analytics_destinations
        WHERE tenant_id = $1 AND company_id = $2 AND environment = $3
        ORDER BY storefront_id, destination`,
      [...at, call.analytics.environment],
    );
    const { rows: counts } = await tx.query<{
      storefront_id: string;
      destination: Destination;
      status: string;
      skip_reason: DeliverySkipReason | null;
      n: number;
    }>(
      `SELECT storefront_id, destination, status, skip_reason, count(*)::int AS n
         FROM analytics_deliveries
        WHERE tenant_id = $1 AND company_id = $2
          AND created_at > now() - make_interval(days => $3)
        GROUP BY storefront_id, destination, status, skip_reason`,
      [...at, SUMMARY_DAYS],
    );
    const { rows: failures } = await tx.query<{
      id: string;
      storefront_id: string;
      destination: Destination;
      event_name: 'purchase' | 'refund';
      order_id: string;
      last_error: string;
      updated_at: Date;
    }>(
      `SELECT id, storefront_id, destination, event_name, order_id, last_error, updated_at
         FROM analytics_deliveries
        WHERE tenant_id = $1 AND company_id = $2 AND status = 'FAILED'
          AND created_at > now() - make_interval(days => $3)
        ORDER BY created_at DESC, id DESC LIMIT 50`,
      [...at, SUMMARY_DAYS],
    );
    const numbers = await getOrderNumbers(tx, [...new Set(failures.map((f) => f.order_id))]);
    return {
      days: SUMMARY_DAYS,
      destinations: destinations.map((d) => {
        const mine = counts.filter(
          (r) => r.storefront_id === d.storefront_id && r.destination === d.destination,
        );
        const of = (status: string): number =>
          mine.filter((r) => r.status === status).reduce((sum, r) => sum + r.n, 0);
        return {
          storefrontId: d.storefront_id,
          destination: d.destination,
          sent: of('SENT'),
          pending: of('PENDING'),
          failed: of('FAILED'),
          skipped: Object.fromEntries(
            mine.flatMap((r) => (r.skip_reason === null ? [] : [[r.skip_reason, r.n]])),
          ),
          problem: d.problem,
          pausedUntil: d.paused_until?.toISOString() ?? null,
        };
      }),
      failures: failures.map((f) => ({
        id: f.id,
        storefrontId: f.storefront_id,
        destination: f.destination,
        event: f.event_name,
        orderId: f.order_id,
        orderNumber: numbers.get(f.order_id) ?? '',
        error: f.last_error,
        failedAt: f.updated_at.toISOString(),
      })),
    };
  });
}

/** `analytics.delivery.retry` — hanya baris `FAILED`; selainnya diabaikan. */
export function retryAnalyticsDeliveries(
  call: AnalyticsCall,
  input: { readonly deliveryIds: readonly string[]; readonly idempotencyKey: string },
): Promise<{ readonly retried: number }> {
  const { idempotencyKey, deliveryIds } = input;
  return runMutation(
    call,
    {
      operation: 'analytics.delivery.retry',
      permission: 'storefront.manage',
      idempotencyKey,
      payload: { deliveryIds },
      validate: (e) => {
        if (!Array.isArray(deliveryIds) || deliveryIds.length < 1 || deliveryIds.length > 50) {
          e.add('deliveryIds', 'Pilih 1–50 pengiriman');
          return;
        }
        for (const id of deliveryIds) checkUuid(e, 'deliveryIds', id);
      },
    },
    async (tx, scope) => {
      const at = [scope.tenantId, scope.companyId];
      if (!(await serverModuleActive(tx, scope)))
        throw new AppError(
          'CONFLICT',
          'Aktifkan pengiriman dari server dulu',
          scope.correlationId,
          { reason: 'MODULE_DISABLED' },
        );
      const { rows } = await tx.query<{ order_id: string; event_name: string }>(
        `UPDATE analytics_deliveries v
            SET status = 'PENDING', attempts = 0, last_error = NULL,
                next_attempt_at = now(), updated_at = now()
           FROM analytics_destinations d
          WHERE v.tenant_id = $1 AND v.company_id = $2 AND v.id = ANY($3::uuid[])
            AND v.status = 'FAILED'
            AND d.tenant_id = $1 AND d.company_id = $2 AND d.storefront_id = v.storefront_id
            AND d.destination = v.destination AND d.server_enabled AND d.environment = $4
          RETURNING v.order_id, v.event_name`,
        [...at, deliveryIds, call.analytics.environment],
      );
      // Refund yang dilewati karena pembeliannya gagal dinilai lagi (§5.4).
      await tx.query(
        `UPDATE analytics_deliveries
            SET status = 'PENDING', skip_reason = NULL, attempts = 0, last_error = NULL,
                next_attempt_at = now(), updated_at = now()
          WHERE tenant_id = $1 AND company_id = $2 AND order_id = ANY($3::uuid[])
            AND event_name = 'refund' AND status = 'SKIPPED' AND skip_reason = 'NOT_APPLICABLE'`,
        [...at, rows.filter((r) => r.event_name === 'purchase').map((r) => r.order_id)],
      );
      if (rows.length > 0) {
        await auditStaff(
          tx,
          scope,
          'analytics.delivery.retried',
          { type: 'company', id: scope.companyId },
          { after: { rowCount: rows.length } },
        );
      }
      return { result: { retried: rows.length } };
    },
  );
}

// ---------------------------------------------------------------------------
// Uji kirim (§6)
// ---------------------------------------------------------------------------

export interface TestSendResult {
  readonly ok: boolean;
  /** Kode galat; `null` bila berhasil. */
  readonly code: string | null;
  /** Temuan server validasi GA4. */
  readonly findings: readonly string[];
}

export interface TestSendDeps {
  readonly endpoints?: PlatformEndpoints;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

/**
 * `analytics.settings.testSend` — data sintetis dengan token yang tersimpan. GA4 lewat server
 * validasi (tidak masuk laporan, dan tidak memeriksa API secret); Meta dan TikTok selalu dengan kode
 * uji yang diketik saat itu.
 */
export async function testSendAnalytics(
  call: AnalyticsCall,
  input: {
    readonly storefrontId: string;
    readonly destination: Destination;
    readonly testEventCode?: string | null;
  },
  deps: TestSendDeps = {},
): Promise<TestSendResult> {
  const { destination, storefrontId } = input;
  const account = await runQuery(call, 'storefront.manage', async (tx, scope) => {
    const fail = (name: string, message: string): AppError =>
      new AppError('VALIDATION_FAILED', 'Input tidak lolos validasi', scope.correlationId, {
        fieldErrors: { [name]: [message] },
      });
    if (typeof storefrontId !== 'string' || !isUuid(storefrontId))
      throw fail('storefrontId', 'Toko tidak sah');
    if (!DESTINATIONS.includes(destination)) throw fail('destination', 'Tujuan tidak dikenal');
    const code = input.testEventCode ?? null;
    if (destination !== 'GA4' && (code === null || !/^[A-Za-z0-9_-]{1,64}$/.test(code)))
      throw fail('testEventCode', 'Isi kode uji dari Test Events: huruf, angka, - dan _');
    const { rows } = await tx.query<DestinationRow>(
      `SELECT ${DESTINATION_COLUMNS} FROM analytics_destinations
        WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3 AND destination = $4
          AND environment = $5`,
      [scope.tenantId, scope.companyId, storefrontId, destination, call.analytics.environment],
    );
    const row = rows[0];
    const secret =
      row === undefined ? null : destinationSecret(scope, call.analytics.secretKey, row);
    if (row === undefined || secret === null)
      throw new AppError(
        'INTEGRATION_NOT_CONFIGURED',
        'Simpan token tujuan ini dulu',
        scope.correlationId,
      );
    return {
      destination,
      publicId: row.public_id,
      secret,
      testEventCode: destination === 'GA4' ? null : code,
    };
  });

  const endpoints = deps.endpoints ?? PLATFORM_ENDPOINTS;
  const now = new Date();
  const event: PurchaseEvent = {
    eventId: `test:${randomUUID()}`,
    orderId: 'UJI-SOLVA',
    at: now,
    value: 10_000,
    tax: 0,
    shipping: 0,
    items: [{ id: 'UJI', name: 'Produk uji Solva', price: 10_000, quantity: 1 }],
  };
  const visitor: AdsVisitor = {
    email: 'uji@example.com',
    phone: '+6281200000000',
    userAgent: 'Solva uji kirim',
    fbclid: null,
    fbp: null,
    fbc: null,
    clickedAt: now,
    ttclid: null,
    ttp: null,
    pageUrl: 'https://example.com/',
  };
  const request =
    destination === 'GA4'
      ? ga4Purchase(
          endpoints,
          account,
          { clientId: '100000001.1700000000', sessionId: null, ads: false },
          event,
          true,
        )
      : (destination === 'META' ? metaPurchase : tiktokPurchase)(
          endpoints,
          account,
          visitor,
          event,
        );
  const res = await postToPlatform(request, deps);
  const outcome = 'kind' in res ? res : classifyResponse(destination, res.status, res.body);
  if (outcome.kind !== 'SENT') return { ok: false, code: outcome.code, findings: [] };
  if (destination !== 'GA4' || 'kind' in res) return { ok: true, code: null, findings: [] };
  const messages = (res.body as { validationMessages?: unknown } | null)?.validationMessages;
  if (!Array.isArray(messages)) return { ok: false, code: 'NO_CONFIRMATION', findings: [] };
  const findings = messages.slice(0, 10).map((m: unknown) => {
    const { fieldPath, description } = (m ?? {}) as Record<string, unknown>;
    return [fieldPath, description]
      .filter((x) => typeof x === 'string' && x !== '')
      .join(': ')
      .slice(0, 300);
  });
  return {
    ok: findings.length === 0,
    code: findings.length === 0 ? null : 'VALIDATION',
    findings,
  };
}
