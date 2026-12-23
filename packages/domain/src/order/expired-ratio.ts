/**
 * Alert rasio order kedaluwarsa (setiap jam) — kontrak R1a `10` §6.4 (S5b), 3.1.3.4,
 * DEF-R1A-61.
 *
 * Per storefront:
 *   rasio(jendela) = order yang kedaluwarsa di jendela / order ditempatkan di jendela.
 *   "Kedaluwarsa di jendela" = transisi `→ EXPIRED` (`PAYMENT_EXPIRED`) di
 *   `order_status_history` — sama dengan `payments.expired_at`, termasuk order yang kemudian
 *   pulih lewat late payment. Dibaca dari tabel modul order sendiri (ADR-001).
 *   Pembanding = rata-rata rasio harian 14 hari sebelum 24 jam terakhir (hari dengan penyebut 0
 *   diabaikan). Alert bila rasio 24 jam > 3 × pembanding DAN ≥ 5 order kedaluwarsa dalam 24 jam
 *   (ambang minimum: keputusan kontrak §11).
 *   Paling banyak satu alert per storefront per 24 jam bergulir: baris `scheduled_alert_state`
 *   dibuat `ON CONFLICT DO NOTHING`, lalu dikunci `FOR UPDATE`.
 */
import type { Pool, PoolClient } from 'pg';
import { withTenantContext } from '@solva/db';
import { uuidv7 } from '@solva/shared';
import { forEachCompany } from '../jobs/scheduled.js';
import type { CompanyRef, JobReport } from '../jobs/scheduled.js';
import { appendEvent } from '../outbox/outbox.js';
import { listCompanyStorefrontIds } from '../storefront/sites.js';

const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000';
export const EXPIRED_RATIO_MULTIPLIER = 3;
export const EXPIRED_RATIO_MIN_EXPIRED = 5;
export const EXPIRED_RATIO_BASELINE_DAYS = 14;
const DAY_MS = 86_400_000;

export interface ExpiredRatioWindow {
  readonly placed: number;
  readonly expired: number;
}

/** Keputusan alert (murni; diuji tanpa database). */
export function expiredRatioDecision(
  last24h: ExpiredRatioWindow,
  baselineDays: readonly ExpiredRatioWindow[],
): { readonly alert: boolean; readonly ratio: number; readonly baseline: number } {
  const ratio = last24h.placed === 0 ? 0 : last24h.expired / last24h.placed;
  const days = baselineDays.filter((d) => d.placed > 0);
  const baseline =
    days.length === 0 ? 0 : days.reduce((a, d) => a + d.expired / d.placed, 0) / days.length;
  const alert =
    last24h.expired >= EXPIRED_RATIO_MIN_EXPIRED && ratio > EXPIRED_RATIO_MULTIPLIER * baseline;
  return { alert, ratio, baseline };
}

async function windowCounts(
  tx: PoolClient,
  storefrontId: string,
  now: Date,
): Promise<{ last24h: ExpiredRatioWindow; baseline: ExpiredRatioWindow[] }> {
  // Indeks 0 = 24 jam terakhir; 1..14 = hari pembanding (24 jam per hari, mundur).
  // Satu lintasan per tabel, dibatasi waktu: order kedaluwarsa paling lama
  // `deadline_hours` (≤ 168 jam) setelah ditempatkan, jadi order yang relevan untuk
  // pembilang ditempatkan ≤ 15 + 8 hari lalu.
  const { rows } = await tx.query<{ bucket: number; placed: number; expired: number }>(
    `WITH bounds AS (
       SELECT $2::timestamptz AS now_at,
              $2::timestamptz - make_interval(days => $3 + 1) AS lo
     ),
     placed AS (
       SELECT floor(extract(epoch FROM (b.now_at - o.placed_at)) / 86400)::int AS bucket,
              count(*)::int AS n
         FROM orders o, bounds b
        WHERE o.storefront_id = $1 AND o.placed_at >= b.lo AND o.placed_at < b.now_at
        GROUP BY 1
     ),
     expired AS (
       SELECT floor(extract(epoch FROM (b.now_at - h.occurred_at)) / 86400)::int AS bucket,
              count(*)::int AS n
         FROM order_status_history h
         JOIN orders o ON o.id = h.order_id, bounds b
        WHERE o.storefront_id = $1
          AND o.placed_at >= b.lo - interval '8 days'
          AND h.to_status = 'EXPIRED'
          AND h.occurred_at >= b.lo AND h.occurred_at < b.now_at
        GROUP BY 1
     )
     SELECT g.b AS bucket, coalesce(p.n, 0) AS placed, coalesce(e.n, 0) AS expired
       FROM generate_series(0, $3) AS g(b)
       LEFT JOIN placed p ON p.bucket = g.b
       LEFT JOIN expired e ON e.bucket = g.b
      ORDER BY g.b`,
    [storefrontId, now.toISOString(), EXPIRED_RATIO_BASELINE_DAYS],
  );
  const byBucket = new Map(rows.map((r) => [r.bucket, { placed: r.placed, expired: r.expired }]));
  const at = (b: number) => byBucket.get(b) ?? { placed: 0, expired: 0 };
  return {
    last24h: at(0),
    baseline: Array.from({ length: EXPIRED_RATIO_BASELINE_DAYS }, (_, i) => at(i + 1)),
  };
}

/** Satu storefront: `true` bila alert dipancarkan panggilan ini. */
async function checkStorefront(
  tx: PoolClient,
  c: CompanyRef,
  storefrontId: string,
  now: Date,
): Promise<boolean> {
  const { last24h, baseline } = await windowCounts(tx, storefrontId, now);
  const d = expiredRatioDecision(last24h, baseline);
  if (!d.alert) return false;
  await tx.query(
    `INSERT INTO scheduled_alert_state (id, tenant_id, company_id, storefront_id, alert_kind)
     VALUES ($1, $2, $3, $4, 'EXPIRED_RATIO_SPIKE')
     ON CONFLICT (tenant_id, company_id, storefront_id, alert_kind) DO NOTHING`,
    [uuidv7(), c.tenantId, c.companyId, storefrontId],
  );
  const { rows } = await tx.query<{ last_raised_at: Date | null }>(
    `SELECT last_raised_at FROM scheduled_alert_state
      WHERE storefront_id = $1 AND alert_kind = 'EXPIRED_RATIO_SPIKE' FOR UPDATE`,
    [storefrontId],
  );
  const last = rows[0]?.last_raised_at ?? null;
  if (last !== null && last.getTime() > now.getTime() - DAY_MS) return false;
  await tx.query(
    `UPDATE scheduled_alert_state SET last_raised_at = $2, updated_at = now()
      WHERE storefront_id = $1 AND alert_kind = 'EXPIRED_RATIO_SPIKE'`,
    [storefrontId, now.toISOString()],
  );
  await appendEvent(tx, {
    eventId: uuidv7(),
    eventName: 'storefront.expired_ratio_spiked',
    occurredAt: now,
    tenantId: c.tenantId,
    companyId: c.companyId,
    aggregateType: 'storefront',
    aggregateId: storefrontId,
    correlationId: uuidv7(),
    actor: { type: 'SYSTEM', id: SYSTEM_ACTOR_ID },
    payload: {
      storefrontId,
      placed24h: last24h.placed,
      expired24h: last24h.expired,
      ratio24h: Number(d.ratio.toFixed(4)),
      baselineRatio: Number(d.baseline.toFixed(4)),
    },
  });
  return true;
}

export function runExpiredRatioJob(
  pool: Pool,
  options: { now?: () => Date; onError?: (company: CompanyRef, e: unknown) => void } = {},
): Promise<JobReport> {
  const now = options.now ?? (() => new Date());
  return forEachCompany(
    pool,
    (c) =>
      withTenantContext(pool, c, async (tx) => {
        const ids = await listCompanyStorefrontIds(tx);
        let n = 0;
        const at = now();
        for (const id of ids) if (await checkStorefront(tx, c, id, at)) n += 1;
        return n;
      }),
    options.onError,
  );
}
