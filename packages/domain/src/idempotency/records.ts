/**
 * Idempotency — R0-14, ADR-0030.
 *
 * Bentuk yang mengikat:
 *  - Kunci unik: `(tenant_id, operation, idempotency_key)`.
 *  - `request_hash` kanonis: hash dari payload yang SUDAH dinormalisasi
 *    (`canonicalJson`), bukan dari string mentah. Dua klien yang mengirim
 *    urutan key berbeda untuk payload yang sama harus dianggap sama.
 *  - Kunci sama + hash sama  → kembalikan hasil pertama (replay).
 *  - Kunci sama + hash beda  → IDEMPOTENCY_CONFLICT.
 *  - TTL 24 jam; 30 hari untuk operasi provisioning (DEF-08).
 *
 * Kenapa TTL, bukan penyimpanan selamanya: tabel idempotency tumbuh sebanding
 * jumlah mutation. Tanpa pemangkasan ia menjadi tabel terbesar di database
 * dalam hitungan bulan. `expires_at` + index parsial adalah yang membuat
 * pemangkasan murah.
 *
 * Kenapa `tenant_id` UUID deterministik dipertahankan (DEF-08): R0 belum punya
 * jalur provisioning yang menghasilkan UUID acak yang stabil antar-retry.
 * Utang teknis ini dicatat, bukan disembunyikan.
 */
import type { PoolClient } from 'pg';
import { AppError, requestHash } from '@solva/shared';

/** Operasi yang TTL-nya 30 hari (DEF-08). Selain ini 24 jam. */
const PROVISIONING_OPERATIONS: ReadonlySet<string> = new Set([
  'tenant.provision',
  'tenant.provisioning.retry',
]);

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const PROVISIONING_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function ttlForOperation(operation: string): number {
  return PROVISIONING_OPERATIONS.has(operation) ? PROVISIONING_TTL_MS : DEFAULT_TTL_MS;
}

export interface IdempotencyRecord {
  readonly id: string;
  readonly requestHash: string;
  readonly responseStatus: number | null;
  readonly responseBody: unknown;
  readonly expiresAt: Date;
}

export interface IdempotencyClaim {
  readonly tenantId: string;
  /**
   * Company konteks pemanggil (companyProcedure). WAJIB diisi bila
   * `app.company_id` di-set: policy RLS company-scoped menyembunyikan baris
   * ber-`company_id` NULL dari konteks company, sehingga `INSERT … RETURNING`
   * gagal 42501. Ditemukan R1a-03 — R0 hanya memakai konteks tenant.
   */
  readonly companyId?: string | null;
  readonly operation: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
}

export type IdempotencyOutcome =
  { readonly kind: 'CLAIMED' } | { readonly kind: 'REPLAY'; readonly record: IdempotencyRecord };

/**
 * Klaim kunci idempotency di DALAM transaksi domain.
 *
 * `INSERT ... ON CONFLICT DO NOTHING` + `SELECT` adalah pola yang benar di
 * PostgreSQL: dua request bersamaan dengan kunci sama, satu menang INSERT,
 * yang lain membaca baris pemenang. Tidak ada jendela "cek lalu tulis".
 *
 * Baris kedaluwarsa diperlakukan sebagai tidak ada: kunci yang TTL-nya lewat
 * boleh dipakai ulang. Ini disengaja — TTL adalah janji bahwa kunci tidak
 * berlaku selamanya.
 */
export async function claimIdempotencyKey(
  tx: PoolClient,
  claim: IdempotencyClaim,
  correlationId: string,
): Promise<IdempotencyOutcome> {
  // `idempotency_key` bertipe uuid di skema. Kunci non-UUID ditolak di sini
  // dengan kode kontrak, bukan dibiarkan menjadi error 22P02 dari driver.
  // typeof: kunci dari klien dapat berupa nilai JSON apa pun.
  if (typeof claim.idempotencyKey !== 'string' || !UUID_RE.test(claim.idempotencyKey)) {
    throw new AppError('VALIDATION_FAILED', 'Idempotency-Key harus berupa UUID', correlationId, {
      field: 'Idempotency-Key',
    });
  }

  const ttlMs = ttlForOperation(claim.operation);
  const expiresAt = new Date(Date.now() + ttlMs);

  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO idempotency_records
       (id, tenant_id, company_id, operation, idempotency_key, request_hash, expires_at)
     VALUES (gen_random_uuid(), $1, $6, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, operation, idempotency_key) DO NOTHING
     RETURNING id`,
    [
      claim.tenantId,
      claim.operation,
      claim.idempotencyKey,
      claim.requestHash,
      expiresAt,
      claim.companyId ?? null,
    ],
  );

  if (inserted.rowCount === 1) {
    return { kind: 'CLAIMED' };
  }

  const { rows } = await tx.query<{
    id: string;
    request_hash: string;
    response_status: number | null;
    response_body: unknown;
    expires_at: Date;
  }>(
    `SELECT id, request_hash, response_status, response_body, expires_at
       FROM idempotency_records
      WHERE tenant_id = $1 AND operation = $2 AND idempotency_key = $3
      FOR UPDATE`,
    [claim.tenantId, claim.operation, claim.idempotencyKey],
  );

  const existing = rows[0];
  if (existing === undefined && claim.companyId !== undefined && claim.companyId !== null) {
    // Kunci unik per (tenant, operasi, kunci), tetapi RLS company-scoped
    // menyembunyikan baris milik company lain: kunci ini sudah dipakai di
    // company lain dalam tenant yang sama. Itu konflik pemakaian kunci, bukan
    // kerusakan data.
    throw new AppError(
      'IDEMPOTENCY_CONFLICT',
      'Kunci idempotency sudah dipakai untuk permintaan lain',
      correlationId,
      { operation: claim.operation },
    );
  }
  if (existing === undefined) {
    // Baris hilang di antara INSERT dan SELECT: hanya mungkin bila ada yang
    // memangkasnya. Gagal tertutup — jangan jalankan operasi dua kali.
    throw new AppError('INTERNAL_ERROR', 'Rekaman idempotency hilang saat dibaca', correlationId);
  }

  if (existing.expires_at.getTime() <= Date.now()) {
    // Kedaluwarsa: ambil alih kunci dengan hash baru.
    await tx.query(
      `UPDATE idempotency_records
          SET request_hash = $2, response_status = NULL, response_body = NULL,
              status = 'IN_PROGRESS', expires_at = $3, updated_at = now()
        WHERE id = $1`,
      [existing.id, claim.requestHash, expiresAt],
    );
    return { kind: 'CLAIMED' };
  }

  if (existing.request_hash !== claim.requestHash) {
    throw new AppError(
      'IDEMPOTENCY_CONFLICT',
      'Kunci idempotency dipakai ulang dengan payload berbeda',
      correlationId,
      { operation: claim.operation },
    );
  }

  return {
    kind: 'REPLAY',
    record: {
      id: existing.id,
      requestHash: existing.request_hash,
      responseStatus: existing.response_status,
      responseBody: existing.response_body,
      expiresAt: existing.expires_at,
    },
  };
}

/** Simpan hasil operasi pada baris yang sudah diklaim. */
export async function recordIdempotentResult(
  tx: PoolClient,
  claim: IdempotencyClaim,
  status: number,
  body: unknown,
): Promise<void> {
  await tx.query(
    `UPDATE idempotency_records
        SET response_status = $4, response_body = $5, status = 'COMPLETED', updated_at = now()
      WHERE tenant_id = $1 AND operation = $2 AND idempotency_key = $3`,
    [claim.tenantId, claim.operation, claim.idempotencyKey, status, JSON.stringify(body)],
  );
}

/** Hash kanonis payload. Satu implementasi, dipakai semua operasi. */
export function hashRequestPayload(payload: unknown): string {
  return requestHash(payload);
}

/**
 * Pemangkasan baris kedaluwarsa. Dipanggil job, bukan request.
 *
 * `LIMIT` + loop: satu DELETE besar menahan lock lama dan menggelembungkan WAL.
 * Batch kecil menjaga transaksi pendek.
 */
export async function pruneExpiredIdempotencyRecords(
  tx: PoolClient,
  batchSize = 1000,
): Promise<number> {
  const { rowCount } = await tx.query(
    `DELETE FROM idempotency_records
      WHERE id IN (
        SELECT id FROM idempotency_records
         WHERE expires_at < now()
         ORDER BY expires_at
         LIMIT $1
      )`,
    [batchSize],
  );
  return rowCount ?? 0;
}
