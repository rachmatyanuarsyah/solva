/**
 * Nomor dokumen — R0-15, DEF-05.
 *
 * DEF-05 hidup: nomor dokumen BOLEH berlubang. Yang dijamin hanya:
 *  - tidak pernah memakai ulang nomor (monoton naik, `next_value` tidak pernah
 *    diturunkan);
 *  - alokasi atomik per (tenant, company, doc_type, period_key) lewat satu
 *    `UPDATE ... RETURNING`, sehingga dua permintaan paralel tidak mendapat
 *    nomor yang sama.
 *
 * Lubang terjadi bila transaksi yang sudah mengambil nomor kemudian rollback —
 * itu disengaja: menutup lubang berarti memakai ulang nomor, yang justru
 * dilarang. DEF-05 — DIPUTUSKAN (ADR-0035, 2026-12-13): nomor dokumen internal
 * BOLEH berlubang. Lubang adalah konsekuensi desain yang harus dijelaskan ke
 * auditor, bukan indikasi dokumen hilang, dan tidak perlu dilaporkan sebagai
 * anomali.
 */
import type { PoolClient } from 'pg';

export interface AllocateNumberInput {
  readonly tenantId: string;
  readonly companyId: string;
  readonly docType: string;
  readonly periodKey: string;
  readonly prefix: string;
  readonly padding?: number;
  readonly count?: number;
}

export interface AllocatedNumber {
  readonly value: number;
  readonly formatted: string;
}

/**
 * Alokasi `count` nomor sekaligus. `next_value` adalah nomor BERIKUTNYA yang
 * akan diberikan, jadi nomor yang dipakai adalah `next_value .. next_value+count-1`.
 */
export async function allocateDocumentNumbers(
  client: PoolClient,
  input: AllocateNumberInput,
): Promise<AllocatedNumber[]> {
  const count = input.count ?? 1;
  if (!Number.isInteger(count) || count < 1) {
    throw new RangeError('count harus bilangan bulat >= 1');
  }
  const padding = input.padding ?? 6;

  // Satu statement: ambil rentang dan naikkan penanda secara atomik.
  const { rows } = await client.query<{ first_value: string }>(
    `UPDATE document_sequences
        SET next_value = next_value + $5,
            version = version + 1,
            updated_at = now()
      WHERE tenant_id = $1 AND company_id = $2 AND doc_type = $3 AND period_key = $4
      RETURNING (next_value - $5) AS first_value`,
    [input.tenantId, input.companyId, input.docType, input.periodKey, count],
  );

  const row = rows[0];
  if (row === undefined) {
    throw new Error(
      `Sequence ${input.docType}/${input.periodKey} belum ada untuk company ${input.companyId}`,
    );
  }

  const first = Number(row.first_value);
  return Array.from({ length: count }, (_, index) => {
    const value = first + index;
    return { value, formatted: `${input.prefix}${String(value).padStart(padding, '0')}` };
  });
}

/**
 * Pastikan baris sequence ada. Idempotent: bila sudah ada, TIDAK menurunkan
 * `next_value` — itu yang mencegah nomor dipakai ulang saat provisioning diulang.
 */
export async function ensureDocumentSequence(
  client: PoolClient,
  input: {
    tenantId: string;
    companyId: string;
    docType: string;
    periodKey: string;
    prefix: string;
    padding?: number;
    createdBy: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO document_sequences
       (id, tenant_id, company_id, doc_type, period_key, prefix, next_value, padding, version, created_by)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 1, $6, 1, $7)
     ON CONFLICT (tenant_id, company_id, doc_type, period_key) DO NOTHING`,
    [
      input.tenantId,
      input.companyId,
      input.docType,
      input.periodKey,
      input.prefix,
      input.padding ?? 6,
      input.createdBy,
    ],
  );
}
