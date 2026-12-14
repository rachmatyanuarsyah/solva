/**
 * Job pembersihan — R0-14.
 *
 * Dua pekerjaan, keduanya memakai index yang SUDAH ADA di migration 0001:
 *  - `idempotency_records_expiry_idx` (expires_at) → pangkas kunci kedaluwarsa.
 *  - `outbox_events_relay_idx` (status, next_attempt_at) → tidak dipakai di
 *    sini; pemangkasan outbox memakai `published_at` dan itu memang scan
 *    terbatas pada status PUBLISHED.
 *
 * Kenapa job terpisah, bukan pemangkasan oportunistik di request: pemangkasan
 * di jalur request membuat latensi p99 bergantung pada ukuran tabel, dan
 * DELETE besar di tengah request adalah cara paling mudah menahan lock.
 *
 * Dijalankan oleh scheduler (cron/worker), bukan oleh HTTP handler.
 */
import type { Pool } from 'pg';
import { pruneExpiredIdempotencyRecords } from '../idempotency/records.js';
import { pruneOutbox } from '../outbox/outbox.js';

export interface CleanupReport {
  readonly idempotencyPruned: number;
  readonly outboxPruned: number;
  readonly batches: number;
}

export interface CleanupOptions {
  /** Batas batch per putaran; mencegah satu putaran berjalan tanpa akhir. */
  readonly maxBatches?: number;
  readonly batchSize?: number;
  readonly publishedRetentionDays?: number;
}

/**
 * Jalankan pembersihan sampai habis atau `maxBatches` tercapai.
 *
 * Setiap batch adalah transaksi sendiri: bila proses mati di tengah, batch
 * yang sudah commit tetap terhapus dan putaran berikutnya melanjutkan. Tidak
 * ada satu transaksi raksasa yang harus di-rollback seluruhnya.
 */
export async function runCleanupJob(
  pool: Pool,
  options: CleanupOptions = {},
): Promise<CleanupReport> {
  const maxBatches = options.maxBatches ?? 20;
  const batchSize = options.batchSize ?? 1000;
  const publishedRetentionDays = options.publishedRetentionDays ?? 30;

  let idempotencyPruned = 0;
  let outboxPruned = 0;
  let batches = 0;

  for (let index = 0; index < maxBatches; index += 1) {
    const client = await pool.connect();
    let idempotencyCount = 0;
    let outboxCount = 0;
    try {
      await client.query('BEGIN');
      idempotencyCount = await pruneExpiredIdempotencyRecords(client, batchSize);
      outboxCount = await pruneOutbox(client, publishedRetentionDays, batchSize);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    idempotencyPruned += idempotencyCount;
    outboxPruned += outboxCount;
    batches += 1;

    // Batch tidak penuh = tidak ada sisa. Berhenti lebih awal menghemat
    // transaksi kosong.
    if (idempotencyCount < batchSize && outboxCount < batchSize) break;
  }

  return { idempotencyPruned, outboxPruned, batches };
}
