/**
 * Layanan Accounting untuk modul Saldo awal — kontrak R1a `14` §1, §3 (S10a, ADR-017).
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';
import type { PeriodScope } from './periods.js';

type Tenancy = Pick<PeriodScope, 'tenantId' | 'companyId'>;

export interface OpeningAccount {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly active: boolean;
  /**
   * Boleh menjadi baris `OTHER`: akun detail aktif bertipe neraca, bukan control account, bukan
   * akun kas/bank, dan bukan Ekuitas Saldo Awal (`14` §3.4).
   */
  readonly openingOther: boolean;
}

/** Akun company menurut id atau kode; yang tidak ada tidak dikembalikan. */
export async function openingAccounts(
  tx: PoolClient,
  scope: Tenancy,
  by: { readonly ids?: readonly string[]; readonly codes?: readonly string[] },
): Promise<OpeningAccount[]> {
  const { rows } = await tx.query<{
    id: string;
    code: string;
    name: string;
    active: boolean;
    ok: boolean;
  }>(
    `SELECT a.id, a.code, a.name, a.status = 'ACTIVE' AS active,
            a.status = 'ACTIVE' AND NOT a.is_header
              AND a.account_type IN ('ASSET', 'LIABILITY', 'EQUITY')
              AND NOT EXISTS (
                SELECT 1 FROM account_mappings m
                  JOIN accounting_purposes() p ON p.purpose = m.purpose
                 WHERE m.tenant_id = a.tenant_id AND m.company_id = a.company_id
                   AND m.account_id = a.id AND m.valid_to IS NULL
                   AND (p.is_control OR m.purpose IN ('BANK', 'OPENING_BALANCE_EQUITY'))) AS ok
       FROM accounts a
      WHERE a.tenant_id = $1 AND a.company_id = $2
        AND (a.id = ANY($3::uuid[]) OR a.code = ANY($4::text[]))`,
    [scope.tenantId, scope.companyId, by.ids ?? [], by.codes ?? []],
  );
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    name: r.name,
    active: r.active,
    openingOther: r.ok,
  }));
}

export interface OpeningCashBank {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly kind: 'CASH' | 'BANK';
  readonly active: boolean;
}

/** Semua kas/bank company (jumlahnya kecil). */
export async function openingCashBanks(tx: PoolClient, scope: Tenancy): Promise<OpeningCashBank[]> {
  const { rows } = await tx.query<OpeningCashBank>(
    `SELECT id, code, name, kind, status = 'ACTIVE' AS active FROM cash_bank_accounts
      WHERE tenant_id = $1 AND company_id = $2`,
    [scope.tenantId, scope.companyId],
  );
  return rows;
}

/** Tanggal hari ini company, awal pembukuan, dan apakah tahun bukunya sudah terkunci. */
export async function openingCalendar(
  tx: PoolClient,
  scope: PeriodScope,
): Promise<{
  readonly today: string;
  readonly timezone: string;
  readonly firstPeriodStart: string;
  readonly locked: boolean;
  /** 12 bulan sebelum hari ini. */
  readonly oldest: string;
}> {
  const { rows } = await tx.query<{
    today: string;
    timezone: string;
    first: string | null;
    locked: boolean;
    oldest: string;
  }>(
    `SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY-MM-DD') AS today, timezone,
            to_char(first_period_start, 'YYYY-MM-DD') AS first,
            fiscal_year_locked_at IS NOT NULL AS locked,
            to_char((now() AT TIME ZONE timezone)::date - interval '12 months', 'YYYY-MM-DD') AS oldest
       FROM companies WHERE tenant_id = $1 AND id = $2`,
    [scope.tenantId, scope.companyId],
  );
  const c = rows[0];
  if (c === undefined)
    throw new AppError('NOT_FOUND', 'Company tidak ditemukan', scope.correlationId);
  if (c.first === null) {
    throw new AppError(
      'ACCOUNT_MAPPING_MISSING',
      'Akuntansi company belum disiapkan',
      scope.correlationId,
      { reason: 'ACCOUNTING_NOT_PROVISIONED' },
    );
  }
  return {
    today: c.today,
    timezone: c.timezone,
    firstPeriodStart: c.first,
    locked: c.locked,
    oldest: c.oldest,
  };
}

/** Periode bulan tanggal ini ada dan tidak `OPEN`. */
export async function isPeriodClosed(
  tx: PoolClient,
  scope: Tenancy,
  date: string,
): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM accounting_periods
      WHERE tenant_id = $1 AND company_id = $2 AND start_date = date_trunc('month', $3::date)::date
        AND status <> 'OPEN'`,
    [scope.tenantId, scope.companyId, date],
  );
  return rows.length > 0;
}

/** Tahan perubahan status kas/bank sampai commit. */
export async function lockOpeningCashBanks(
  tx: PoolClient,
  scope: Tenancy,
  ids: readonly string[],
): Promise<void> {
  await tx.query(
    `SELECT id FROM cash_bank_accounts
      WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($3::uuid[]) ORDER BY id FOR SHARE`,
    [scope.tenantId, scope.companyId, [...new Set(ids)]],
  );
}

/** Jurnal saldo awal sendiri: posting dan pembalikan seluruh dokumen (`14` §3.3 butir 1). */
const OWN_SOURCES = ['INVENTORY_POSTING', 'OPENING_BALANCE', 'OPENING_BALANCE_REVERSAL'];

/** Ada jurnal `SYSTEM` selain milik posting atau pembalikan dokumen saldo awal. */
export async function hasOperationalJournal(tx: PoolClient, scope: Tenancy): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM journal_entries
      WHERE tenant_id = $1 AND company_id = $2 AND entry_type = 'SYSTEM'
        AND NOT (posting_purpose = 'P-16' AND source_type = ANY($3::text[])) LIMIT 1`,
    [scope.tenantId, scope.companyId, OWN_SOURCES],
  );
  return rows.length > 0;
}

/** Jumlah jurnal manual `POSTED` (peringatan pratinjau: saldo dapat terhitung dua kali). */
export async function countPostedManualJournals(tx: PoolClient, scope: Tenancy): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM journal_entries
      WHERE tenant_id = $1 AND company_id = $2 AND entry_type = 'MANUAL' AND status = 'POSTED'`,
    [scope.tenantId, scope.companyId],
  );
  return rows[0]?.n ?? 0;
}

/**
 * **Kunci company** (`14` §1): menahan semua posting company lain sampai commit. Advisory lock yang
 * sama dengan `resolvePeriod` menutup celah periode yang belum ada barisnya; `FOR UPDATE` menunggu
 * dan menahan `FOR SHARE` setiap posting. Setelah ini, pembacaan melihat semua posting yang sudah
 * commit dan tidak ada yang dapat menyusul.
 */
export async function lockCompanyPostings(tx: PoolClient, scope: Tenancy): Promise<void> {
  await tx.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('accounting_period:' || $1::uuid::text, 0))`,
    [scope.companyId],
  );
  await tx.query(
    `SELECT id FROM accounting_periods WHERE tenant_id = $1 AND company_id = $2
      ORDER BY start_date FOR UPDATE`,
    [scope.tenantId, scope.companyId],
  );
}

/**
 * Periode pertama = bulan cut-over selama tahun buku belum terkunci (3.1.15.7). Dipanggil di bawah
 * `lockCompanyPostings`; trigger 0012 membangun ulang periodenya.
 */
export async function alignFirstPeriod(
  tx: PoolClient,
  scope: Tenancy,
  cutOverDate: string,
): Promise<void> {
  await tx.query(
    `UPDATE companies SET first_period_start = date_trunc('month', $3::date)::date,
                          cut_over_date = $3::date, updated_at = now()
      WHERE tenant_id = $1 AND id = $2 AND fiscal_year_locked_at IS NULL`,
    [scope.tenantId, scope.companyId, cutOverDate],
  );
  await tx.query(
    `UPDATE companies SET cut_over_date = $3::date, updated_at = now()
      WHERE tenant_id = $1 AND id = $2 AND cut_over_date IS DISTINCT FROM $3::date`,
    [scope.tenantId, scope.companyId, cutOverDate],
  );
}

/** Tanggal cut-over company, atau `null` bila saldo awal belum pernah diposting. */
export async function companyCutOverDate(tx: PoolClient, scope: Tenancy): Promise<string | null> {
  const { rows } = await tx.query<{ d: string | null }>(
    `SELECT to_char(cut_over_date, 'YYYY-MM-DD') AS d FROM companies WHERE tenant_id = $1 AND id = $2`,
    [scope.tenantId, scope.companyId],
  );
  return rows[0]?.d ?? null;
}
