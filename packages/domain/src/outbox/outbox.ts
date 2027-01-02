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

/** Lama lease klaim relay (detik) — lihat `claimPendingEvents`. */
export const CLAIM_LEASE_SECONDS = 300;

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
  // R1a S7a — architecture 7.7.3 (Platform), kontrak R1a 11 §2.7.
  'config.parameter_changed',
  'session.revoked',
  // R1a slice 1 — docs/contracts/r1a/02-kontrak-trpc-katalog-pricing.md §4.
  'product.created',
  'product.updated',
  'product.slug_changed',
  'price_list.activated',
  // R1a S2d — kontrak R1a 20 §4: rendition gambar selesai dibuat.
  'media.ready',
  // R1a S2d — kontrak R1a 20 §4: konten dan pengaturan SEO.
  'content.published',
  'content.archived',
  'storefront.seo_updated',
  'shipping_method.changed',
  // R1a S2c — kontrak R1a 19 §5.
  'storefront_domain.status_changed',
  'storefront_domain.check_failed',
  // R1a S3a — docs/contracts/r1a/05-kontrak-trpc-inventory.md §3.
  'inventory.reserved',
  'inventory.reservation_released',
  'inventory.cost.updated',
  // R1a S3b — kontrak R1a 05 §3.
  'inventory.adjustment.posted',
  'inventory.stock_count.posted',
  // R1a S6a — architecture 7.7.3 (Akuntansi), kontrak R1a 06 §5.3.
  'journal.posted',
  'journal.reversed',
  // R1a S4a — architecture 7.7.3, kontrak R1a 09 §2.9.
  'order.placed',
  // R1a S5a — architecture 7.7.3, kontrak R1a 10 §4–§5, §9.
  'order.confirmed',
  'payment.proof_uploaded',
  'payment.proof_rejected',
  'payment.receipt_recorded',
  'payment.paid',
  'payment.review_sla_breached',
  // R1a S5b — architecture 7.7.3, kontrak R1a 10 §6 (refund.requested dan
  // storefront.expired_ratio_spiked: DEF-R1A-73).
  'order.expired',
  'order.cancelled',
  'order.lines_cancelled',
  // S7a handover (kontrak r1a 11 §4.1).
  'order.fulfilled',
  'fulfillment.handed_over',
  // S7b shipment dan penyelesaian order (kontrak r1a 11 §8.3, §8.6).
  'shipment.booked',
  'shipment.status_changed',
  'shipment.delivered_assumed',
  'order.completed',
  'order.late_payment_restored',
  'payment.expired',
  'refund.requested',
  // S9 (kontrak r1a 12 §3).
  'refund.approved',
  'refund.paid',
  'storefront.expired_ratio_spiked',
  // S8a (kontrak r1a 13 §4).
  'purchase_order.approved',
  'goods_receipt.posted',
  'goods_receipt.reversed',
  // S8b (kontrak r1a 13 §6.2, §7.3).
  'supplier_bill.posted',
  'supplier_bill.voided',
  'supplier_payment.recorded',
  'supplier_payment.reversed',
  'shipping_pass_through.closed',
  // S10a (kontrak r1a 14 §5).
  'opening_balance.posted',
  // S10b (kontrak r1a 15 §3.2, §5.1).
  'inventory.reconciliation.completed',
  'inventory.reconciliation.failed',
  'inventory.projection.rebuilt',
  // S10c (kontrak r1a 16 §5.2).
  'export.completed',
  // S2b (kontrak r1a 18 §3.1, §4; DEF-R1A-153).
  'customer.access_requested',
  'customer.password_changed',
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
export const appendEvent = (tx: PoolClient, input: AppendEventInput): Promise<void> =>
  appendEvents(tx, [input]);

/** Beberapa event dalam satu statement, ditulis menurut urutan `inputs`. */
export async function appendEvents(
  tx: PoolClient,
  inputs: readonly AppendEventInput[],
): Promise<void> {
  if (inputs.length === 0) return;
  for (const input of inputs) requireCatalogued(input);
  // Satu statement: `recorded_at` diambil dari jam DATABASE, lalu envelope
  // dirakit di SQL dengan nilai itu. Dua statement (INSERT lalu UPDATE) akan
  // meninggalkan jendela di mana baris berisi envelope tanpa `recorded_at`
  // yang benar — dan relay bisa membacanya di jendela itu.
  //
  // `occurred_at` di-clamp ke `LEAST(e.occurred, clock.recorded_at)`: E-07
  // (`recorded_at >= occurred_at`) ditegakkan CHECK, dan jam aplikasi bisa
  // beberapa milidetik di depan jam database. Tanpa clamp, event yang sah
  // ditolak oleh selisih jam — kegagalan yang terlihat seperti bug data.
  await tx.query(
    `WITH clock AS (SELECT now() AS recorded_at)
     INSERT INTO outbox_events
       (id, tenant_id, company_id, event_type, event_version, aggregate_type,
        aggregate_id, payload, headers, occurred_at, recorded_at, status)
     SELECT e.id, e.tenant, e.company, e.type, e.version, e.aggregate, e."aggregateId",
            jsonb_set(
              jsonb_set(e.payload, '{recorded_at}', to_jsonb(clock.recorded_at::text)),
              '{occurred_at}', to_jsonb(LEAST(e.occurred, clock.recorded_at)::text)
            ),
            e.headers, LEAST(e.occurred, clock.recorded_at), clock.recorded_at, 'PENDING'
       FROM clock, jsonb_to_recordset($1::jsonb)
         AS e (ord int, id uuid, tenant uuid, company uuid, type text, version int, aggregate text,
               "aggregateId" uuid, payload jsonb, headers jsonb, occurred timestamptz)
      ORDER BY e.ord`,
    [
      JSON.stringify(
        inputs.map((input, ord) => ({
          ord,
          id: input.eventId,
          tenant: input.tenantId,
          company: input.companyId,
          type: input.eventName,
          version: input.eventVersion ?? 1,
          aggregate: input.aggregateType,
          aggregateId: input.aggregateId,
          // Payload kolom menyimpan envelope utuh: relay mengirim kolom ini apa
          // adanya, sehingga tidak ada perakitan ulang yang bisa menyimpang.
          payload: buildEnvelope(input, new Date(0)),
          headers: {
            correlation_id: input.correlationId,
            causation_id: input.causationId ?? null,
            actor: input.actor,
          },
          occurred: input.occurredAt,
        })),
      ),
    ],
  );
}

function requireCatalogued(input: AppendEventInput): void {
  if (!isCataloguedEvent(input.eventName)) {
    // E-02. Ditolak sebelum INSERT supaya pesannya jelas; CHECK di DB tidak ada
    // untuk nama event, jadi ini satu-satunya penegak.
    throw new AppError(
      'VALIDATION_FAILED',
      'Nama event tidak ada di katalog event',
      input.correlationId,
      { fieldErrors: { event_name: [`tidak terdaftar: ${input.eventName}`] } },
    );
  }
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

  // Lease: baris yang diklaim tidak jatuh tempo lagi selama transport berjalan, sehingga
  // replika worker lain tidak mengklaimnya (klaim commit sebelum transport). Bila worker
  // mati di tengah, baris jatuh tempo lagi setelah lease habis (at-least-once).
  if (rows.length > 0) {
    await tx.query(
      `UPDATE outbox_events
          SET next_attempt_at = now() + make_interval(secs => $2)
        WHERE id = ANY($1::uuid[])`,
      [rows.map((r) => r.id), CLAIM_LEASE_SECONDS],
    );
  }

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
  forceDeadLetter = false,
): Promise<PublishOutcome | { readonly kind: 'STALE' }> {
  // Hanya baris yang masih menunggu yang dicatat: hasil terlambat dari replika lain
  // tidak boleh menimpa PUBLISHED/DEAD_LETTER.
  const pending = `id = $1 AND status IN ('PENDING', 'FAILED')`;
  if (error === null) {
    const r = await tx.query(
      `UPDATE outbox_events
          SET status = 'PUBLISHED', published_at = now(), attempt_count = $2,
              last_error = NULL, next_attempt_at = NULL
        WHERE ${pending}`,
      [eventId, attempt],
    );
    return r.rowCount === 0 ? { kind: 'STALE' } : { kind: 'PUBLISHED' };
  }

  if (forceDeadLetter || attempt >= MAX_PUBLISH_ATTEMPTS) {
    const r = await tx.query(
      `UPDATE outbox_events
          SET status = 'DEAD_LETTER', attempt_count = $2, last_error = $3,
              next_attempt_at = NULL
        WHERE ${pending}`,
      [eventId, attempt, error],
    );
    return r.rowCount === 0 ? { kind: 'STALE' } : { kind: 'DEAD_LETTER', attempt };
  }

  const nextAttemptAt = new Date(Date.now() + backoffDelayMs(attempt));
  const r = await tx.query(
    `UPDATE outbox_events
        SET status = 'FAILED', attempt_count = $2, last_error = $3,
            next_attempt_at = $4
      WHERE ${pending}`,
    [eventId, attempt, error, nextAttemptAt],
  );
  return r.rowCount === 0 ? { kind: 'STALE' } : { kind: 'RETRY', attempt, nextAttemptAt };
}

export type EventTransport = (envelope: EventEnvelope) => Promise<void>;

/**
 * Event yang tidak akan pernah berhasil diproses (mis. pasangan tenant/company tidak
 * cocok). Relay langsung menjadikannya DEAD_LETTER tanpa retry (kontrak R1a `08`
 * §5.1, AT-SF-10).
 */
export class PoisonEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PoisonEventError';
  }
}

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
  // Dengan tenantId, transaksi memasang `app.tenant_id` supaya `app_rw` melihat outbox
  // tenant itu di bawah RLS FORCE (kontrak R1a `08` §5.1, DEC-R1A-17).
  const scope = async (client: PoolClient): Promise<void> => {
    if (tenantId !== null) {
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    }
  };
  const claimClient = await pool.connect();
  let claimed: readonly OutboxRow[];
  try {
    await claimClient.query('BEGIN');
    await scope(claimClient);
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
    let poison = false;
    try {
      // Envelope (jsonb) wajib sama dengan kolom baris yang dijaga RLS/FK; consumer
      // memakai envelope, jadi isi yang tidak cocok tidak pernah diteruskan.
      if (
        row.envelope.tenant_id !== row.tenantId ||
        (row.envelope.company_id ?? null) !== row.companyId ||
        row.envelope.event_id !== row.id
      ) {
        throw new PoisonEventError(`envelope tidak cocok dengan baris outbox ${row.id}`);
      }
      await transport(row.envelope);
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
      poison = caught instanceof PoisonEventError;
    }

    const resultClient = await pool.connect();
    try {
      await resultClient.query('BEGIN');
      await scope(resultClient);
      const outcome = await recordPublishResult(
        resultClient,
        row.id,
        row.attemptCount + 1,
        error,
        poison,
      );
      await resultClient.query('COMMIT');
      if (outcome.kind === 'PUBLISHED') published += 1;
      else if (outcome.kind === 'RETRY') retried += 1;
      else if (outcome.kind === 'DEAD_LETTER') deadLettered += 1;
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
 * Retensi outbox — DEF-12.
 *
 * `outbox_events` bersifat APPEND-ONLY: trigger `outbox_events_append_only`
 * (migration 0001) menolak DELETE dan menolak perubahan kolom domain.
 *
 * **Diperbarui oleh DEF-12 / ADR-0042 §4.** Kebijakan retensi kini ditetapkan:
 * `PUBLISHED` disimpan 30 hari lalu dipurge; `DEAD_LETTER` disimpan sampai
 * di-replay atau diputuskan manual; `inbox_processed_events` 30 hari.
 *
 * Penegakannya TIDAK melumpuhkan trigger append-only. Migration `0004`
 * memberi trigger itu SATU pengecualian sempit: DELETE hanya sah untuk baris
 * berstatus `PUBLISHED` yang `published_at`-nya lebih tua dari 30 hari. UPDATE
 * tetap ditolak seluruhnya, dan kolom domain tetap append-only. Ambang 30 hari
 * adalah lantai di database — permintaan retensi lebih pendek ditolak trigger,
 * bukan dilayani.
 *
 * Yang TIDAK dihapus, dan kenapa:
 *  - `PENDING`/`FAILED` yang lebih tua dari 30 hari: tanda consumer mati. Itu
 *    harus memicu alarm, bukan dihapus (ADR-0042 §4).
 *  - `DEAD_LETTER`: bukti kegagalan yang belum diselesaikan.
 *  - `PUBLISHED` tanpa `published_at`: fail-closed, tidak pernah dihapus.
 *
 * Batas jujur: test E-12 mencatat retensi tidak dapat dibuktikan di R0. ADR-0042
 * menetapkan kebijakan; fungsi ini menegakkannya, dan
 * `packages/db/tests/0004_outbox_retention.test.mjs` membuktikannya terhadap
 * PostgreSQL nyata. Gate R0 tetap tidak boleh menyatakan retensi terverifikasi
 * hanya atas dasar ADR.
 */
export async function pruneOutbox(
  tx: PoolClient,
  publishedRetentionDays = 30,
  batchSize = 1000,
): Promise<number> {
  // Lantai 30 hari ditegakkan di sini DAN di trigger. Di sini supaya pemanggil
  // mendapat penolakan yang jelas, bukan 0 baris yang tampak seperti "tidak ada
  // yang perlu dipangkas".
  if (!Number.isInteger(publishedRetentionDays) || publishedRetentionDays < 30) {
    throw new AppError(
      'BAD_REQUEST',
      `retensi outbox minimal 30 hari (DEF-12/ADR-0042); diminta ${publishedRetentionDays}`,
      'prune-outbox-retention',
      { publishedRetentionDays },
    );
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new AppError(
      'BAD_REQUEST',
      `batchSize harus bilangan bulat >= 1; diminta ${batchSize}`,
      'prune-outbox-batch',
      { batchSize },
    );
  }

  // Satu statement, satu batch. `status = 'PUBLISHED'` dan `published_at IS NOT
  // NULL` ada di WHERE, bukan hanya di trigger: trigger adalah jaring terakhir,
  // bukan satu-satunya penjaga. `DEAD_LETTER` tidak pernah disebut di sini.
  const { rowCount } = await tx.query(
    `DELETE FROM outbox_events
      WHERE id IN (
        SELECT id
          FROM outbox_events
         WHERE status = 'PUBLISHED'
           AND published_at IS NOT NULL
           AND published_at < now() - make_interval(days => $1)
         ORDER BY published_at
         LIMIT $2
      )`,
    [publishedRetentionDays, batchSize],
  );

  return rowCount ?? 0;
}

/**
 * Retensi `inbox_processed_events` — DEF-12 / ADR-0042 §4.
 *
 * Tabel ini tidak punya trigger append-only, jadi DELETE biasa sah. Dipisah
 * dari `pruneOutbox()` karena tabelnya berbeda dan kegagalannya harus bisa
 * dibedakan: outbox yang gagal dipangkas berarti trigger/izin, inbox yang gagal
 * berarti dedup consumer menumpuk.
 */
export async function pruneInbox(
  tx: PoolClient,
  retentionDays = 30,
  batchSize = 1000,
): Promise<number> {
  if (!Number.isInteger(retentionDays) || retentionDays < 30) {
    throw new AppError(
      'BAD_REQUEST',
      `retensi inbox minimal 30 hari (DEF-12/ADR-0042); diminta ${retentionDays}`,
      'prune-inbox-retention',
      { retentionDays },
    );
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new AppError(
      'BAD_REQUEST',
      `batchSize harus bilangan bulat >= 1; diminta ${batchSize}`,
      'prune-inbox-batch',
      { batchSize },
    );
  }

  const { rowCount } = await tx.query(
    `DELETE FROM inbox_processed_events
      WHERE (consumer, event_id) IN (
        SELECT consumer, event_id
          FROM inbox_processed_events
         WHERE processed_at < now() - make_interval(days => $1)
         ORDER BY processed_at
         LIMIT $2
      )`,
    [retentionDays, batchSize],
  );

  return rowCount ?? 0;
}

/** Sidik jari kanonis envelope — dipakai consumer untuk dedup bila perlu. */
export function envelopeFingerprint(envelope: EventEnvelope): string {
  return canonicalize(envelope);
}

export interface TenantRelayReport extends RelayReport {
  readonly tenants: number;
  /** Tenant yang putarannya gagal (dicatat lewat `onTenantError`, tenant lain lanjut). */
  readonly tenantErrors: number;
}

/**
 * Satu putaran relay lintas tenant (kontrak R1a `08` §5.1, DEC-R1A-17).
 *
 * `outbox_pending_tenants` (SECURITY DEFINER, hanya ID tenant) memberi tenant yang punya
 * event jatuh tempo, urut event tertua; isi event dibaca per tenant sebagai `app_rw`
 * dengan `app.tenant_id` terpasang. Koneksi tidak pernah BYPASSRLS.
 */
export async function runRelayForPendingTenants(
  pool: Pool,
  transport: EventTransport,
  options: {
    readonly tenantLimit?: number;
    readonly batchPerTenant?: number;
    readonly signal?: AbortSignal;
    readonly onTenantError?: (tenantId: string, error: unknown) => void;
  } = {},
): Promise<TenantRelayReport> {
  const { rows } = await pool.query<{ t: string }>(
    `SELECT t FROM outbox_pending_tenants($1) AS t`,
    [options.tenantLimit ?? 100],
  );
  let published = 0;
  let retried = 0;
  let deadLettered = 0;
  let tenantErrors = 0;
  let tenants = 0;
  for (const { t } of rows) {
    if (options.signal?.aborted === true) break;
    tenants += 1;
    try {
      const r = await runRelayOnce(pool, transport, options.batchPerTenant ?? 50, t);
      published += r.published;
      retried += r.retried;
      deadLettered += r.deadLettered;
    } catch (error) {
      // Satu tenant gagal (mis. DB sesaat) tidak boleh menahan tenant lain.
      tenantErrors += 1;
      options.onTenantError?.(t, error);
    }
  }
  return { tenants, tenantErrors, published, retried, deadLettered };
}
