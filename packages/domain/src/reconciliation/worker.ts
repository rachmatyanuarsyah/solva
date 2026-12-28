/**
 * Antrean rekonsiliasi — kontrak R1a `15` §4. Baris `RUNNING` ditulis `.run`, jadwal, dan rebuild;
 * worker mengklaim yang tertua per company, memeriksa di transaksi snapshot, lalu menulis hasil.
 */
import type { Pool, PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';
import { withTenantContext } from '@solva/db';
import { SYSTEM_ACTOR_ID, forEachCompany } from '../jobs/scheduled.js';
import type { CompanyRef, JobReport } from '../jobs/scheduled.js';
import { appendEvent } from '../outbox/outbox.js';
import { readReconciliationSchedule } from '../registry/parameters.js';
import { runChecks } from './checks.js';
import type { ReconciliationResult } from './checks.js';

/** Satu statement, dan batas seluruh transaksi pemeriksaan; di bawah masa klaim. */
export const RECONCILIATION_STATEMENT_MS = 10 * 60_000;
const TOTAL_MS = 12 * 60_000;
const CLAIM_MINUTES = 15;
const MAX_ATTEMPTS = 3;
const RETRY_MINUTES = 1;

export type RunTrigger = 'SCHEDULED' | 'MANUAL' | 'REBUILD';

export async function insertRun(
  tx: PoolClient,
  scope: CompanyRef,
  input: { readonly trigger: 'MANUAL' | 'REBUILD'; readonly requestedBy: string },
): Promise<string> {
  const id = uuidv7();
  await tx.query(
    `INSERT INTO inventory_reconciliation_runs (id, tenant_id, company_id, trigger, requested_by)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, scope.tenantId, scope.companyId, input.trigger, input.requestedBy],
  );
  return id;
}

/** Jadwal terakhir yang sudah lewat, sekali per jadwal. `invalid`: parameter tersimpan tidak sah. */
async function ensureScheduled(tx: PoolClient, c: CompanyRef): Promise<{ invalid: boolean }> {
  const { minute, hours, invalid } = await readReconciliationSchedule(tx);
  await tx.query(
    `INSERT INTO inventory_reconciliation_runs (id, tenant_id, company_id, trigger, scheduled_for)
     SELECT $1, $2, $3, 'SCHEDULED', s.at
       FROM (SELECT max(x.at) AS at
               FROM (SELECT (d.day + make_time(h.hour, $5, 0)) AT TIME ZONE c.timezone AS at,
                            c.created_at
                       FROM companies c
                      CROSS JOIN LATERAL (VALUES ((now() AT TIME ZONE c.timezone)::date),
                                                 ((now() AT TIME ZONE c.timezone)::date - 1)) d(day)
                      CROSS JOIN unnest($4::int[]) AS h(hour)
                      WHERE c.tenant_id = $2 AND c.id = $3) x
              WHERE x.at <= now() AND x.at >= x.created_at) s
      WHERE s.at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM inventory_reconciliation_runs r
                         WHERE r.tenant_id = $2 AND r.company_id = $3 AND r.scheduled_for >= s.at)
     ON CONFLICT ON CONSTRAINT inventory_reconciliation_runs_schedule_uq DO NOTHING`,
    [uuidv7(), c.tenantId, c.companyId, hours, minute],
  );
  return { invalid };
}

interface Claim {
  readonly id: string;
  readonly trigger: RunTrigger;
  readonly attempt: number;
}

/** Klaim run tertua; `null` bila kosong atau company ini sedang diperiksa worker lain. */
async function claimNext(tx: PoolClient, c: CompanyRef): Promise<Claim | 'EXHAUSTED' | null> {
  const { rows: got } = await tx.query<{ ok: boolean }>(
    `SELECT pg_try_advisory_xact_lock(hashtextextended('reconciliation:' || $1, 0)) AS ok`,
    [c.companyId],
  );
  if (got[0]?.ok !== true) return null;
  const { rows } = await tx.query<{
    id: string;
    trigger: RunTrigger;
    attempts: number;
    busy: boolean;
  }>(
    `SELECT id, trigger, attempts, coalesce(claimed_until > now(), false) AS busy
       FROM inventory_reconciliation_runs
      WHERE tenant_id = $1 AND company_id = $2 AND status = 'RUNNING'
      ORDER BY (attempts > 0) DESC, started_at, id LIMIT 1`,
    [c.tenantId, c.companyId],
  );
  const r = rows[0];
  if (r === undefined || r.busy) return null;
  if (r.attempts >= MAX_ATTEMPTS) {
    await finish(tx, c, { id: r.id, trigger: r.trigger, attempt: r.attempts }, null);
    return 'EXHAUSTED';
  }
  await tx.query(
    `UPDATE inventory_reconciliation_runs
        SET attempts = attempts + 1, claimed_until = now() + make_interval(mins => $2)
      WHERE id = $1`,
    [r.id, CLAIM_MINUTES],
  );
  return { id: r.id, trigger: r.trigger, attempt: r.attempts + 1 };
}

/**
 * Tulis hasil akhir (`null` = tidak selesai, `INTERNAL`) bersama selisih dan event-nya. `false` bila
 * run sudah diklaim percobaan lain atau sudah selesai: percobaan lama tidak menulis apa pun [K].
 */
async function finish(
  tx: PoolClient,
  c: CompanyRef,
  claim: Claim,
  result: ReconciliationResult | null,
): Promise<boolean> {
  const status = result !== null && result.total === 0 ? 'PASSED' : 'FAILED';
  const upd = await tx.query(
    `UPDATE inventory_reconciliation_runs
        SET status = $3, finished_at = clock_timestamp(), checked_pools = $4, exception_count = $5,
            exceptions_by_check = $6::jsonb, error_code = $7
      WHERE id = $1 AND status = 'RUNNING' AND attempts = $2`,
    [
      claim.id,
      claim.attempt,
      status,
      result?.checkedPools ?? null,
      result?.total ?? null,
      result === null ? null : JSON.stringify(result.counts),
      result === null ? 'INTERNAL' : null,
    ],
  );
  if (upd.rowCount !== 1) return false;
  if (result !== null && result.items.length > 0)
    await tx.query(
      `INSERT INTO inventory_reconciliation_exceptions (id, tenant_id, company_id, run_id, position,
          check_code, warehouse_id, sku_id, expected, actual, detail)
       SELECT r.id, $1, $2, $3, r.position, r."check", r."warehouseId", r."skuId", r.expected,
              r.actual, r.detail
         FROM jsonb_to_recordset($4::jsonb) AS r (id uuid, position int, "check" text,
              "warehouseId" uuid, "skuId" uuid, expected numeric, actual numeric, detail jsonb)`,
      [
        c.tenantId,
        c.companyId,
        claim.id,
        JSON.stringify(result.items.map((i, n) => ({ ...i, id: uuidv7(), position: n + 1 }))),
      ],
    );
  // Email (15 §4): run terjadwal selalu; run lain hanya bila run selesai sebelumnya lulus.
  const { rows: prev } = await tx.query<{ status: string }>(
    `SELECT status FROM inventory_reconciliation_runs
      WHERE tenant_id = $1 AND company_id = $2 AND id <> $3 AND status <> 'RUNNING'
      ORDER BY finished_at DESC, id DESC LIMIT 1`,
    [c.tenantId, c.companyId, claim.id],
  );
  await appendEvent(tx, {
    eventId: uuidv7(),
    eventName:
      status === 'PASSED'
        ? 'inventory.reconciliation.completed'
        : 'inventory.reconciliation.failed',
    occurredAt: new Date(),
    tenantId: c.tenantId,
    companyId: c.companyId,
    aggregateType: 'reconciliation_run',
    aggregateId: claim.id,
    correlationId: uuidv7(),
    actor: { type: 'SYSTEM', id: SYSTEM_ACTOR_ID },
    payload: {
      runId: claim.id,
      status,
      exceptionCount: result?.total ?? null,
      ...(status === 'FAILED'
        ? { notify: claim.trigger === 'SCHEDULED' || prev[0]?.status !== 'FAILED' }
        : {}),
    },
  });
  return true;
}

export interface ReconciliationJobOptions {
  readonly onError?: (company: CompanyRef, error: unknown) => void;
  readonly onInvalidSchedule?: (company: CompanyRef) => void;
  /** Proses akan berhenti: run berikutnya tidak diklaim, run berjalan dihentikan antar-kueri. */
  readonly signal?: AbortSignal;
  /** Uji: dipanggil di dalam transaksi snapshot, sesudah keadaannya ditetapkan. */
  readonly afterSnapshot?: () => Promise<void>;
}

async function runOne(
  pool: Pool,
  c: CompanyRef,
  claim: Claim,
  options: ReconciliationJobOptions,
): Promise<void> {
  const deadline = Date.now() + TOTAL_MS;
  const result = await withTenantContext(
    pool,
    c,
    async (tx) => {
      const step = async (): Promise<void> => {
        if (options.signal?.aborted === true) throw new Error('Rekonsiliasi dihentikan');
        const left = Math.min(RECONCILIATION_STATEMENT_MS, deadline - Date.now());
        if (left <= 0) throw new Error('Rekonsiliasi melewati batas waktu');
        await tx.query(`SET LOCAL statement_timeout = ${String(left)}`);
      };
      if (options.afterSnapshot !== undefined) await options.afterSnapshot();
      return runChecks(tx, c, step);
    },
    'snapshot',
  );
  await withTenantContext(pool, c, (tx) => finish(tx, c, claim, result));
}

/**
 * Satu putaran untuk semua company: jadwalkan, lalu kerjakan seluruh antreannya. `processed` = run
 * yang selesai. `pool` wajib punya `query_timeout` klien ≥ `RECONCILIATION_STATEMENT_MS`.
 */
export function runReconciliationJob(
  pool: Pool,
  options: ReconciliationJobOptions = {},
): Promise<JobReport> {
  return forEachCompany(
    pool,
    async (c) => {
      const stopped = (): boolean => options.signal?.aborted === true;
      if (stopped()) return 0;
      const { invalid } = await withTenantContext(pool, c, (tx) => ensureScheduled(tx, c));
      if (invalid) options.onInvalidSchedule?.(c);
      let done = 0;
      for (;;) {
        if (stopped()) return done;
        const claim = await withTenantContext(pool, c, (tx) => claimNext(tx, c));
        if (claim === null) return done;
        if (claim === 'EXHAUSTED')
          options.onError?.(c, new Error('Rekonsiliasi tidak selesai setelah percobaan terakhir'));
        else {
          try {
            await runOne(pool, c, claim, options);
          } catch (error) {
            // Percobaan berikutnya sebentar lagi; percobaan terakhir langsung ditutup.
            await withTenantContext(pool, c, async (tx) => {
              // Penghentian proses juga menghabiskan satu percobaan: `attempts` tidak pernah turun.
              if (claim.attempt >= MAX_ATTEMPTS && !stopped()) await finish(tx, c, claim, null);
              else
                await tx.query(
                  `UPDATE inventory_reconciliation_runs
                      SET claimed_until = now() + make_interval(mins => $3)
                    WHERE id = $1 AND status = 'RUNNING' AND attempts = $2`,
                  [claim.id, claim.attempt, RETRY_MINUTES],
                );
            });
            throw error;
          }
        }
        done += 1;
      }
    },
    options.onError,
  );
}
