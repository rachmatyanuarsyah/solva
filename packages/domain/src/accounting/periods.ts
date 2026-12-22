/**
 * Penentuan periode efektif — R1a S6a (kontrak R1a `06` §1.4, §5.2; ADR-017; DEF-R1A-29/36).
 *
 *  - `CURRENT`: periode dari `postedAt` (default `now()` transaksi) di zona waktu company.
 *  - `OPENING_BALANCE` [S10]: periode tanggal dokumen (tanggal cut-over).
 *  - `CUT_OFF` [R1b]: belum didukung.
 *
 * Jalur cepat: periode ada → `FOR SHARE` (period close R1b mengambil `FOR UPDATE`), tanpa
 * advisory lock. Jalur lambat: advisory lock per company, cek ulang, bentuk periode.
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';

export type PeriodMode = 'CURRENT' | 'OPENING_BALANCE' | 'CUT_OFF';

export interface PeriodScope {
  readonly tenantId: string;
  readonly companyId: string;
  readonly userId: string;
  readonly correlationId: string;
}

export interface ResolvePeriodInput {
  readonly mode: PeriodMode;
  /** YYYY-MM-DD. Wajib untuk OPENING_BALANCE. */
  readonly documentDate?: string;
  /** Untuk CURRENT; default `now()` transaksi. */
  readonly postedAt?: Date;
}

export interface ResolvedPeriod {
  readonly periodId: string;
  readonly fiscalYear: number;
  readonly periodNo: number;
  readonly startDate: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

interface PeriodRow {
  id: string;
  fiscal_year: number;
  period_no: number;
  start_date: string;
  status: string;
}

async function selectPeriod(
  tx: PoolClient,
  scope: PeriodScope,
  monthStart: string,
): Promise<PeriodRow | undefined> {
  const { rows } = await tx.query<PeriodRow>(
    `SELECT id, fiscal_year, period_no, to_char(start_date, 'YYYY-MM-DD') AS start_date, status
       FROM accounting_periods
      WHERE tenant_id = $1 AND company_id = $2 AND start_date = $3::date
      FOR SHARE`,
    [scope.tenantId, scope.companyId, monthStart],
  );
  return rows[0];
}

export async function resolvePeriod(
  tx: PoolClient,
  scope: PeriodScope,
  input: ResolvePeriodInput,
): Promise<ResolvedPeriod> {
  if (input.mode === 'CUT_OFF') {
    throw new AppError(
      'VALIDATION_FAILED',
      'Posting cut-off belum tersedia (R1b)',
      scope.correlationId,
      {
        reason: 'CUT_OFF_NOT_AVAILABLE',
      },
    );
  }
  if (
    input.mode === 'OPENING_BALANCE' &&
    (input.documentDate === undefined || !DATE_RE.test(input.documentDate))
  ) {
    throw new AppError(
      'VALIDATION_FAILED',
      'Tanggal dokumen saldo awal wajib (YYYY-MM-DD)',
      scope.correlationId,
      {
        fieldErrors: { documentDate: ['Wajib YYYY-MM-DD'] },
      },
    );
  }

  // Dibandingkan di SQL, dikeluarkan lewat to_char: tidak bergantung DateStyle sesi.
  const { rows } = await tx.query<{
    month_start: string;
    first_period_start: string | null;
    before: boolean;
  }>(
    `SELECT to_char(date_trunc('month', d), 'YYYY-MM-DD') AS month_start,
            to_char(first_period_start, 'YYYY-MM-DD') AS first_period_start,
            coalesce(d < first_period_start, false) AS before
       FROM (SELECT CASE WHEN $3::text = 'OPENING_BALANCE' THEN $4::date
                         ELSE (coalesce($5::timestamptz, now()) AT TIME ZONE c.timezone)::date END AS d,
                    c.first_period_start
               FROM companies c WHERE c.tenant_id = $1 AND c.id = $2) x`,
    [
      scope.tenantId,
      scope.companyId,
      input.mode,
      input.documentDate ?? null,
      input.postedAt ?? null,
    ],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new AppError('NOT_FOUND', 'Company tidak ditemukan', scope.correlationId);
  }
  if (row.first_period_start === null) {
    throw new AppError(
      'ACCOUNT_MAPPING_MISSING',
      'Akuntansi company belum disiapkan',
      scope.correlationId,
      {
        reason: 'ACCOUNTING_NOT_PROVISIONED',
      },
    );
  }
  if (row.before) {
    throw new AppError(
      'VALIDATION_FAILED',
      'Tanggal sebelum periode pertama company',
      scope.correlationId,
      {
        reason: 'BEFORE_FIRST_PERIOD',
        firstPeriodStart: row.first_period_start,
      },
    );
  }

  let period = await selectPeriod(tx, scope, row.month_start);
  if (period === undefined) {
    await tx.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('accounting_period:' || $1::uuid::text, 0))`,
      [scope.companyId],
    );
    period = await selectPeriod(tx, scope, row.month_start);
    if (period === undefined) {
      await tx.query(`SELECT accounting_ensure_periods($1, $2, $3::date, $3::date, $4)`, [
        scope.tenantId,
        scope.companyId,
        row.month_start,
        scope.userId,
      ]);
      period = await selectPeriod(tx, scope, row.month_start);
    }
  }
  if (period === undefined) {
    throw new AppError('INTERNAL_ERROR', 'Periode gagal dibentuk', scope.correlationId);
  }
  if (period.status !== 'OPEN') {
    throw new AppError('PERIOD_CLOSED', 'Periode akuntansi tidak terbuka', scope.correlationId, {
      periodId: period.id,
    });
  }
  return {
    periodId: period.id,
    fiscalYear: period.fiscal_year,
    periodNo: period.period_no,
    startDate: period.start_date,
  };
}
