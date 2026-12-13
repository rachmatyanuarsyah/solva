/**
 * Transactional outbox — R0-14, ADR-0030 + `04-kontrak-event.md` §2, §3, §5, §6.
 *
 * Aturan yang mengikat:
 *  - Event ditulis ke `outbox_events` DI DALAM transaksi yang menulis datanya.
 *    Tidak ada publisher yang dipanggil dari handler.
 *  - Panggilan provider eksternal di dalam transaksi database DILARANG.
 *    Relay berjalan di luar transaksi domain; ia yang memanggil transport.
 *  - Envelope §2 dipakai untuk SEMUA event, termasuk event tenant-level.
 *    `company_id` boleh NULL — itu satu-satunya perbedaan, bukan envelope lain.
 *  - Katalog event §6 TERTUTUP. Nama di luar katalog ditolak di sini (E-02);
 *    event baru = perubahan kontrak lewat PR + ADR.
 *  - At-least-once: consumer WAJIB idempoten (dedup `event_id`).
 *  - Gagal → backoff eksponensial; setelah 12 percobaan → DEAD_LETTER.
 *  - DEAD_LETTER TIDAK dipangkas (DEF-12) sampai ada kebijakan replay.
 */
import type { Pool, PoolClient } from 'pg';
import { AppError, canonicalize } from '@solva/shared';

/** Batas percobaan sebelum DLQ. Angka ini bagian dari kontrak, bukan tuning. */
export const MAX_PUBLISH_ATTEMPTS = 12;

/** Backoff dasar. Percobaan ke-n menunggu `BASE * 2^(n-1)`, dibatasi `CAP`. */
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 60 * 60 * 1000;

export function backoffDelayMs(attempt: number): number {
  const exponential = BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1);
  return Math.min(exponential, BACKOFF_CAP_MS);
}

/**
 * Katalog event R0 — `04-kontrak-event.md` §6. TERTUTUP.
 *
 * Disalin apa adanya dari kontrak. Menambah nama di sini BUKAN cara menambah
 * event: itu mengubah kontrak tanpa PR, dan consumer yang tidak tahu event baru
 * akan menerimanya sebagai data asing.
 */
export const EVENT_CATALOG = [
  'tenant.provisioned',
  'company.provisioned',
  'membership.created',
  'membership.removed',
  'role.created',
  'role.updated',
  'module.enabled',
  'module.disabled',
  'config.changed',
  'session.revoked',
] as const;

export type EventName = (typeof EVENT_CATALOG)[number];

export function isCataloguedEvent(name: string): name is EventName {
  return (EVENT_CATALOG as readonly string[]).includes(name);
}

export type ActorType = 'USER' | 'SYSTEM' | 'PLATFORM';

export interface EventActor {
  readonly type: ActorType;
  readonly id: string | null;
}

/**
 * Envelope §2 — bentuk PERSIS seperti kontrak (snake_case).
 *
 * Kenapa snake_case di sini padahal kode TypeScript memakai camelCase: envelope
 * ini adalah payload wire yang dibaca consumer, bukan objek internal. Menerjemah-
 * kan nama field "supaya konsisten dengan kode" akan memecah setiap consumer
 * yang mengikuti kontrak.
 */
export interface EventEnvelope {
  readonly event_id: string;
  readonly event_name: EventName;
  readonly event_version: number;
  readonly occurred_at: string;
  readonly recorded_at: string;
  readonly tenant_id: string;
  readonly company_id: string | null;
  readonly actor: EventActor;
  readonly correlation_id: string;
  readonly causation_id: string | null;
  readonly idempotency_key: string | null;
  readonly payload: unknown;
}

export interface AppendEventInput {
  readonly eventId: string;
  readonly eventName: string;
  readonly eventVersion?: number;
  readonly occurredAt: Date;
  readonly tenantId: string;
  /** NULL untuk event tenant-level. Envelope tetap sama. */
  readonly companyId: string | null;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly causationId?: string | null;
  readonly idempotencyKey?: string | null;
  readonly actor: EventActor;
  readonly payload: unknown;
}

/**
 * Tulis event ke outbox. WAJIB dipanggil dengan `tx` milik transaksi domain —
 * parameter `tx` (bukan `pool`) adalah cara tipe memaksa aturan itu.
 *
 * `recorded_at` diisi `now()` oleh database, bukan oleh aplikasi: E-07
 * (`recorded_at >= occurred_at`) ditegakkan CHECK di migration 0002, dan jam
 * aplikasi tidak boleh menjadi penentu invariant database.
 */
export async function appendEvent(tx: PoolClient, input: AppendEventInput): Promise<void> {
  if (!isCataloguedEvent(input.eventName)) {
    // E-02. Ditolak sebelum INSERT supaya pesannya jelas; CHECK di DB tidak ada
    // untuk nama event, jadi ini satu-satunya penegak.
    throw new AppError(
      'VALIDATION_FAILED',
      'Nama event tidak ada di katalog R0',
      input.correlationId,
      { fieldErrors: { event_name: [`tidak terdaftar: ${input.eventName}`] } },
    );
  }

  // Satu statement: `recorded_at` diambil dari jam DATABASE, lalu envelope
  // dirakit di SQL dengan nilai itu. Dua statement (INSERT lalu UPDATE) akan
  // meninggalkan jendela di mana baris berisi envelope tanpa `recorded_at`
  // yang benar — dan relay bisa membacanya di jendela itu.
  //
  // `occurred_at` di-clamp ke `LEAST($10, clock.recorded_at)`: E-07
  // (`recorded_at >= occurred_at`) ditegakkan CHECK, dan jam aplikasi bisa
  // beberapa milidetik di depan jam database. Tanpa clamp, event yang sah
  // ditolak oleh selisih jam — kegagalan yang terlihat seperti bug data.
  await tx.query(
    `WITH clock AS (SELECT now() AS recorded_at)
     INSERT INTO outbox_events
       (id, tenant_id, company_id, event_type, event_version, aggregate_type,
        aggregate_id, payload, headers, occurred_at, recorded_at, status)
     SELECT $1, $2, $3, $4, $5, $6, $7,
            jsonb_set(
              jsonb_set($8::jsonb, '{recorded_at}', to_jsonb(clock.recorded_at::text)),
              '{occurred_at}', to_jsonb(LEAST($10::timestamptz, clock.recorded_at)::text)
            ),
            $9::jsonb, LEAST($10::timestamptz, clock.recorded_at), clock.recorded_at, 'PENDING'
       FROM clock`,
    [
      input.eventId,
      input.tenantId,
      input.companyId,
      input.eventName,
      input.eventVersion ?? 1,
      input.aggregateType,
      input.aggregateId,
      // Payload kolom menyimpan envelope utuh: relay mengirim kolom ini apa
      // adanya, sehingga tidak ada perakitan ulang yang bisa menyimpang.
      JSON.stringify(buildEnvelope(input, new Date(0))),
      JSON.stringify({
        correlation_id: input.correlationId,
        causation_id: input.causationId ?? null,
        actor: input.actor,
      }),
      input.occurredAt,
    ],
  );
}

function buildEnvelope(input: AppendEventInput, recordedAt: Date): EventEnvelope {
  return {
    event_id: input.eventId,
    event_name: input.eventName as EventName,
    event_version: input.eventVersion ?? 1,
    occurred_at: input.occurredAt.toISOString(),
    recorded_at: recordedAt.toISOString(),
    tenant_id: input.tenantId,
    company_id: input.companyId,
    actor: input.actor,
    correlation_id: input.correlationId,
    causation_id: input.causationId ?? null,
    idempotency_key: input.idempotencyKey ?? null,
    payload: input.payload,
  };
}

export interface OutboxRow {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string | null;
  readonly eventName: string;
  readonly attemptCount: number;
  readonly envelope: EventEnvelope;
}

/**
 * Ambil batch siap kirim. `FOR UPDATE SKIP LOCKED` memungkinkan beberapa relay
 * berjalan bersamaan tanpa saling menunggu dan tanpa mengirim event yang sama
 * dua kali dari dua worker.
 */
export async function claimPendingEvents(
  tx: PoolClient,
  limit = 50,
  tenantId: string | null = null,
): Promise<readonly OutboxRow[]> {
  const { rows } = await tx.query<{
    id: string;
    tenant_id: string;
    company_id: string | null;
    event_type: string;
    attempt_count: number;
    payload: EventEnvelope;
  }>(
    `SELECT id, tenant_id, company_id, event_type, attempt_count, payload
       FROM outbox_events
      WHERE status IN ('PENDING', 'FAILED')
        AND (next_attempt_at IS NULL OR next_attempt_at <= now())
        AND ($2::uuid IS NULL OR tenant_id = $2::uuid)
      ORDER BY occurred_at
      LIMIT $1
      FOR UPDATE SKIP LOCKED`,
    [limit, tenantId],
  );

  return rows.map((row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    companyId: row.company_id,
    eventName: row.event_type,
    attemptCount: row.attempt_count,
    envelope: row.payload,
  }));
}

export type PublishOutcome =
  | { readonly kind: 'PUBLISHED' }
  | { readonly kind: 'RETRY'; readonly attempt: number; readonly nextAttemptAt: Date }
  | { readonly kind: 'DEAD_LETTER'; readonly attempt: number };

/**
 * Catat hasil satu percobaan kirim.
 *
 * `attempt` adalah jumlah percobaan SETELAH percobaan ini. Pada percobaan
 * ke-12 yang gagal, status menjadi DEAD_LETTER — bukan percobaan ke-13.
 */
export async function recordPublishResult(
  tx: PoolClient,
  eventId: string,
  attempt: number,
  error: string | null,
): Promise<PublishOutcome> {
  if (error === null) {
    await tx.query(
      `UPDATE outbox_events
          SET status = 'PUBLISHED', published_at = now(), attempt_count = $2,
              last_error = NULL, next_attempt_at = NULL
        WHERE id = $1`,
      [eventId, attempt],
    );
    return { kind: 'PUBLISHED' };
  }

  if (attempt >= MAX_PUBLISH_ATTEMPTS) {
    await tx.query(
      `UPDATE outbox_events
          SET status = 'DEAD_LETTER', attempt_count = $2, last_error = $3,
              next_attempt_at = NULL
        WHERE id = $1`,
      [eventId, attempt, error],
    );
    return { kind: 'DEAD_LETTER', attempt };
  }

  const nextAttemptAt = new Date(Date.now() + backoffDelayMs(attempt));
  await tx.query(
    `UPDATE outbox_events
        SET status = 'FAILED', attempt_count = $2, last_error = $3,
            next_attempt_at = $4
      WHERE id = $1`,
    [eventId, attempt, error, nextAttemptAt],
  );
  return { kind: 'RETRY', attempt, nextAttemptAt };
}

export type EventTransport = (envelope: EventEnvelope) => Promise<void>;

export interface RelayReport {
  readonly published: number;
  readonly retried: number;
  readonly deadLettered: number;
}

/**
 * Satu putaran relay.
 *
 * Transport dipanggil DI LUAR transaksi klaim: klaim + commit dulu, baru
 * kirim, lalu catat hasil di transaksi baru. Bila proses mati setelah kirim
 * tetapi sebelum mencatat, event terkirim ulang — itu at-least-once, dan
 * consumer yang idempoten menyerapnya. Alternatifnya (kirim di dalam
 * transaksi) menahan lock selama panggilan jaringan, yang dilarang ADR-0030.
 */
export async function runRelayOnce(
  pool: Pool,
  transport: EventTransport,
  limit = 50,
  tenantId: string | null = null,
): Promise<RelayReport> {
  const claimClient = await pool.connect();
  let claimed: readonly OutboxRow[];
  try {
    await claimClient.query('BEGIN');
    claimed = await claimPendingEvents(claimClient, limit, tenantId);
    await claimClient.query('COMMIT');
  } catch (error) {
    await claimClient.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    claimClient.release();
  }

  let published = 0;
  let retried = 0;
  let deadLettered = 0;

  for (const row of claimed) {
    let error: string | null = null;
    try {
      await transport(row.envelope);
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }

    const resultClient = await pool.connect();
    try {
      await resultClient.query('BEGIN');
      const outcome = await recordPublishResult(
        resultClient,
        row.id,
        row.attemptCount + 1,
        error,
      );
      await resultClient.query('COMMIT');
      if (outcome.kind === 'PUBLISHED') published += 1;
      else if (outcome.kind === 'RETRY') retried += 1;
      else deadLettered += 1;
    } catch (caught) {
      await resultClient.query('ROLLBACK').catch(() => {});
      throw caught;
    } finally {
      resultClient.release();
    }
  }

  return { published, retried, deadLettered };
}

/**
 * Retensi outbox — DEF-12. **TIDAK DAPAT DITEGAKKAN DI R0.**
 *
 * `outbox_events` bersifat APPEND-ONLY: trigger `outbox_events_append_only`
 * (migration 0001) menolak DELETE dan menolak perubahan kolom domain. Jadi
 * retensi DEF-12 ("PUBLISHED disimpan 30 hari") TIDAK bisa dijalankan sebagai
 * DELETE pada tabel ini.
 *
 * Kenapa fungsi ini tidak memaksa jalan:
 *  - Menghapus baris memerlukan melumpuhkan trigger append-only. Itu perubahan
 *    pada penegak isolasi/audit — dilarang H5, dan tidak boleh dilakukan
 *    diam-diam hanya karena test retensi ingin hijau.
 *  - Alternatifnya (tabel arsip + migration baru) adalah perubahan SKEMA, yang
 *    di luar lingkup N09 (lapisan penegakan di atas skema yang ada) dan harus
 *    lewat PR kontrak/skema terpisah.
 *
 * Yang dikembalikan: 0, selalu. Pemanggil (job pembersihan) mencatatnya sebagai
 * `outboxPruned: 0` — bukan kegagalan, tetapi juga bukan klaim bahwa retensi
 * berjalan.
 *
 * TODO-DEF-12 — butuh keputusan: (a) tabel arsip `outbox_events_archive` +
 * migration baru, atau (b) pengecualian trigger untuk job retensi. Sampai itu
 * diputuskan, `outbox_events` tumbuh tanpa batas dan itu risiko yang diketahui.
 */
export async function pruneOutbox(
  _tx: PoolClient,
  _publishedRetentionDays = 30,
  _batchSize = 1000,
): Promise<number> {
  return 0;
}

/** Sidik jari kanonis envelope — dipakai consumer untuk dedup bila perlu. */
export function envelopeFingerprint(envelope: EventEnvelope): string {
  return canonicalize(envelope);
}
