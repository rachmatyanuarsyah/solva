/**
 * Unit-of-work untuk kerja inventory (kontrak R1a `04` §5.5, `05` §4).
 *
 * - Membuka transaksi berkonteks (RLS) lewat `withResolvedContext`.
 * - `SET LOCAL lock_timeout = '5s'`, `statement_timeout = '30s'` di awal.
 * - Mengulang SELURUH transaksi pada deadlock (40P01) / lock timeout (55P03)
 *   hingga 3 kali dengan backoff + jitter, lalu `CONCURRENCY_RETRY_EXHAUSTED`.
 *   Idempotency key di dalam `fn` tetap sama antar percobaan.
 * - Memetakan pelanggaran constraint inventory per NAMA ke kode kontrak.
 */
import { mapAccountingDbError } from '../accounting/errors.js';
import type { Pool, PoolClient } from 'pg';
import { AppError } from '@solva/shared';
import { withResolvedContext } from '../context/resolve.js';
import type { RequestContext } from '../context/resolve.js';
import { mapDatabaseError } from '../catalog/mutation.js';

const RETRYABLE = new Set(['40P01', '55P03']);
const MAX_RETRIES = 3;

/** Kontrak `05` §4: constraint/trigger inventory → kode error. */
const CONSTRAINT_CODES: Readonly<
  Record<
    string,
    'INSUFFICIENT_STOCK' | 'INVALID_STATE_TRANSITION' | 'VALIDATION_FAILED' | 'INTERNAL_ERROR'
  >
> = {
  inventory_balances_on_hand_ck: 'INSUFFICIENT_STOCK',
  inventory_balances_reserved_ck: 'INSUFFICIENT_STOCK',
  inventory_balance_details_on_hand_ck: 'INSUFFICIENT_STOCK',
  inventory_cost_balances_value_ck: 'INTERNAL_ERROR',
  inventory_movement_target_active: 'VALIDATION_FAILED',
  inventory_movement_sku_tracked: 'VALIDATION_FAILED',
  inventory_reservation_warehouse: 'VALIDATION_FAILED',
  warehouse_inactive_with_stock: 'INVALID_STATE_TRANSITION',
  warehouse_unsellable_with_reservations: 'INVALID_STATE_TRANSITION',
  location_inactive_with_stock: 'INVALID_STATE_TRANSITION',
  location_default_required: 'INVALID_STATE_TRANSITION',
  warehouse_in_transit_locked: 'INVALID_STATE_TRANSITION',
  location_system_locked: 'INVALID_STATE_TRANSITION',
  warehouse_type_immutable: 'INVALID_STATE_TRANSITION',
  sku_inventory_fields_locked: 'INVALID_STATE_TRANSITION',
  inventory_append_only: 'INTERNAL_ERROR',
  inventory_reservation_immutable: 'INTERNAL_ERROR',
  inventory_in_transit_movement: 'INTERNAL_ERROR',
  inventory_in_transit_reserved: 'INTERNAL_ERROR',
  inventory_posting_gl_required: 'INTERNAL_ERROR',
  inventory_projection_key_immutable: 'INTERNAL_ERROR',
  inventory_movements_sign_ck: 'INTERNAL_ERROR',
  inventory_movements_r1a_null_ck: 'INTERNAL_ERROR',
  inventory_balance_details_r1a_null_ck: 'INTERNAL_ERROR',
};

/** Pesan spesifik per constraint (bila ada); selain itu pesan per kode. */
const CONSTRAINT_MESSAGES: Readonly<Record<string, string>> = {
  warehouse_inactive_with_stock: 'Gudang masih punya saldo atau reservasi aktif',
  warehouse_unsellable_with_reservations: 'Gudang masih punya reservasi aktif',
  location_inactive_with_stock: 'Lokasi masih punya saldo',
  location_default_required: 'Gudang wajib punya satu lokasi default yang aktif',
  warehouse_in_transit_locked: 'Gudang dalam perjalanan (sistem) hanya dapat diganti namanya',
  location_system_locked: 'Lokasi sistem tidak dapat diubah',
  warehouse_type_immutable: 'Jenis gudang tidak dapat diubah',
};

const MESSAGES: Readonly<Record<string, string>> = {
  INSUFFICIENT_STOCK: 'Stok tidak mencukupi',
  INVALID_STATE_TRANSITION: 'Perubahan tidak diizinkan pada status saat ini',
  VALIDATION_FAILED: 'Data tidak memenuhi aturan',
  INTERNAL_ERROR: 'Terjadi kesalahan internal',
};

export function mapInventoryError(error: unknown, correlationId: string): never {
  if (error instanceof AppError) throw error;
  const pg = error as { code?: string; constraint?: string };
  // Migration 0010: reversal kedua atas posting asal yang sama (lapis kedua
  // setelah advisory lock di engine).
  if (pg.code === '23505' && pg.constraint === 'inventory_postings_reversal_uq') {
    throw new AppError('REVERSAL_NOT_ALLOWED', 'Posting ini sudah direversal', correlationId);
  }
  // Posting inventory menulis jurnal di transaksi yang sama (S6a): constraint akuntansi
  // dipetakan menurut kontrak R1a 07 §4.
  const accounting = mapAccountingDbError(error, correlationId);
  if (accounting !== null) throw accounting;
  if (pg.code === '23514' && pg.constraint !== undefined) {
    const code = CONSTRAINT_CODES[pg.constraint];
    if (code !== undefined) {
      const message = CONSTRAINT_MESSAGES[pg.constraint] ?? MESSAGES[code] ?? '';
      throw new AppError(code, message, correlationId);
    }
    // 23514 tak dikenal dari jalur inventory = bug, bukan input (kontrak 05 §4).
    throw new AppError('INTERNAL_ERROR', 'Terjadi kesalahan internal', correlationId);
  }
  return mapDatabaseError(error, correlationId);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `fn` WAJIB hanya melakukan kerja database: pada deadlock/lock timeout seluruh
 * `fn` diulang, jadi efek samping di luar transaksi (HTTP, file, antrian) akan
 * terulang. Panggilan provider eksternal di dalam transaksi DILARANG (AGENTS.md §4).
 */
export async function runInventoryUnit<T>(
  pool: Pool,
  ctx: RequestContext,
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await withResolvedContext(pool, ctx, async (tx) => {
        await tx.query(`SET LOCAL lock_timeout = '5s'`);
        await tx.query(`SET LOCAL statement_timeout = '30s'`);
        return fn(tx);
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== undefined && RETRYABLE.has(code)) {
        if (attempt >= MAX_RETRIES) {
          throw new AppError(
            'CONCURRENCY_RETRY_EXHAUSTED',
            'Bentrok dengan transaksi lain; coba lagi',
            ctx.correlationId,
          );
        }
        await sleep(25 * 2 ** attempt + Math.floor(Math.random() * 25));
        continue;
      }
      return mapInventoryError(error, ctx.correlationId);
    }
  }
}
