/**
 * Konteks tenant — R0-08.
 *
 * RLS di migration 0001 membaca dua variabel sesi:
 *   app.tenant_id   — wajib untuk setiap query tenant-scoped
 *   app.company_id  — opsional; NULL berarti "semua company dalam tenant"
 *
 * Kontrak yang ditegakkan modul ini:
 *  1. Konteks HANYA di-set di dalam transaksi, dengan `set_config(..., true)`
 *     (SET LOCAL). Di luar transaksi nilainya akan bocor ke koneksi berikutnya
 *     dari pool — itu kebocoran lintas tenant yang paling mudah terjadi.
 *  2. Konteks SELALU di-reset saat transaksi selesai, termasuk saat callback
 *     melempar error. `SET LOCAL` sudah melakukannya; `finally` di sini adalah
 *     sabuk kedua bila driver membatalkan transaksi secara implisit.
 *  3. Tanpa konteks, RLS fail-closed: 0 baris, bukan error. `nullif(..., '')`
 *     di policy mencegah cast string kosong menjadi uuid.
 *  4. `companyId` yang diberikan TIDAK divalidasi milik tenant — RLS-lah yang
 *     menolak. Menambah pemeriksaan aplikasi di sini akan menciptakan jalur
 *     kedua yang bisa berbeda dari policy.
 */
import type { Pool, PoolClient } from 'pg';

export interface TenantContext {
  tenantId: string;
  /** Opsional. Bila diisi, query company-scoped dibatasi ke company ini. */
  companyId?: string | null;
  /** Aktor untuk audit; tidak dipakai RLS, diteruskan ke service. */
  userId?: string | null;
  /** Correlation id untuk audit_logs dan outbox. */
  correlationId?: string;
}

export class TenantContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantContextError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string, field: string): void {
  if (!UUID_RE.test(value)) {
    throw new TenantContextError(`${field} bukan UUID yang sah: ${value}`);
  }
}

/** `!= null` dilarang oleh eqeqeq; helper ini menyatakan niatnya eksplisit. */
function isSet(value: string | null | undefined): value is string {
  return value !== null && value !== undefined;
}

/**
 * Jalankan `fn` di dalam satu transaksi dengan konteks tenant terpasang.
 *
 * @example
 * const rows = await withTenantContext(pool, { tenantId, companyId }, (tx) =>
 *   tx.query('SELECT id, display_name FROM companies'),
 * );
 */
export async function withTenantContext<T>(
  pool: Pool,
  ctx: TenantContext,
  fn: (tx: PoolClient) => Promise<T>,
  /** `snapshot`: semua query membaca satu keadaan database, tanpa menulis. */
  mode: 'write' | 'snapshot' = 'write',
): Promise<T> {
  if (!ctx?.tenantId) throw new TenantContextError('tenantId wajib diisi');
  assertUuid(ctx.tenantId, 'tenantId');
  if (isSet(ctx.companyId)) assertUuid(ctx.companyId, 'companyId');

  const client = await pool.connect();
  try {
    await client.query(
      mode === 'snapshot' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN',
    );
    // set_config(..., true) = SET LOCAL: berlaku sampai COMMIT/ROLLBACK.
    await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', ctx.tenantId]);
    if (isSet(ctx.companyId)) {
      await client.query('SELECT set_config($1, $2, true)', ['app.company_id', ctx.companyId]);
    }
    if (isSet(ctx.userId)) {
      await client.query('SELECT set_config($1, $2, true)', ['app.user_id', ctx.userId]);
    }
    if (isSet(ctx.correlationId)) {
      await client.query('SELECT set_config($1, $2, true)', [
        'app.correlation_id',
        ctx.correlationId,
      ]);
    }

    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    // Sabuk kedua: bila ROLLBACK gagal, pastikan variabel tidak tertinggal.
    await client
      .query(
        "SELECT set_config('app.tenant_id', '', false), set_config('app.company_id', '', false)",
      )
      .catch(() => {});
    client.release();
  }
}

/**
 * Jalankan `fn` TANPA konteks tenant — untuk jalur platform (provisioning,
 * resolver domain, job lintas tenant). RLS tetap fail-closed: query ke tabel
 * tenant-scoped akan mengembalikan 0 baris. Fungsi ini ada supaya niatnya
 * eksplisit dan bisa dicari di code review, bukan supaya RLS bisa dilewati.
 */
export async function withoutTenantContext<T>(
  pool: Pool,
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Baca konteks yang sedang aktif. Berguna untuk assertion di test dan untuk
 * menulis audit_logs tanpa meneruskan ctx ke setiap lapisan.
 */
export async function currentTenantContext(
  tx: PoolClient,
): Promise<{ tenantId: string | null; companyId: string | null }> {
  const { rows } = await tx.query<{ tenant_id: string | null; company_id: string | null }>(
    `SELECT nullif(current_setting('app.tenant_id', true), '') AS tenant_id,
            nullif(current_setting('app.company_id', true), '') AS company_id`,
  );
  return { tenantId: rows[0]?.tenant_id ?? null, companyId: rows[0]?.company_id ?? null };
}
