/**
 * Review bukti transfer dan receipt — kontrak R1a `10` §4.2, §5 (S5a).
 *
 * - `payment.reviewQueue`, `payment.get`, `payment.proof.viewUrl` (baca).
 * - `payment.recordReceipt`: receipt + jurnal P-01 + alokasi barang/ongkir; lunas → `PAID`,
 *   order `CONFIRMED`; kurang → `PENDING` + `partially_received`; kelebihan → refund
 *   `REQUESTED`.
 * - `payment.rejectProof`: bukti `REJECTED`, payment `UNDER_REVIEW → PENDING`.
 *
 * Urutan lock: order (lewat `order/`) → payment → bukti. Error hanya kode api.md 10.3
 * dengan `details.reason`.
 */
import type { PoolClient } from 'pg';
import { AppError, isUuid, uuidv7 } from '@solva/shared';
import { getCashBankAccount, listReceiptBankAccounts } from '../accounting/admin.js';
import type { ReceiptBankAccount } from '../accounting/admin.js';
import { postSystemJournal } from '../accounting/journal.js';
import type { SystemJournalLine } from '../accounting/journal.js';
import { resolvePeriod } from '../accounting/periods.js';
import { writeAudit } from '../audit/audit.js';
import {
  type FieldErrors,
  checkUuid,
  mapDatabaseError,
  runMutation,
  runQuery,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall, PendingEvent } from '../catalog/mutation.js';
import { companyToday } from '../inventory/doc-common.js';
import { VALUE_SCALE, formatScaled, parseScaled } from '../inventory/decimal.js';
import {
  confirmOrderInTx,
  getOrderNumbers,
  filterOrderIdsByStorefront,
  getOrderSummaries,
  lockOrder,
  orderPlacedDateLocal,
  recordOrderShippingCollected,
} from '../order/payment-ops.js';
import type { OrderForPayment } from '../order/payment-ops.js';
import { assertPolicyApproved } from '../accounting/policy.js';
import { reReserveOrderInTx, restoreLateOrderInTx } from '../order/lifecycle.js';
import { allocateReceipt } from './allocation.js';
import { createClosingRefund, dbNow, lateWindowOpen, paymentClosed } from './lifecycle.js';
import { openingDepositView } from './payments.js';
import type { OpeningDepositView, PaymentMethod } from './payments.js';
import { readPaymentParameters } from '../registry/parameters.js';
import { PROOF_VIEW_TTL_SECONDS } from '../storage/object-store.js';
import type { ObjectStore } from '../storage/object-store.js';

const REVIEW = 'payment.proof.review';
const READ = 'payment.read';
const RECORD = 'payment.recordReceipt';
const REJECT = 'payment.rejectProof';
export { allocateReceipt } from './allocation.js';

const RUPIAH = 10n ** BigInt(VALUE_SCALE);
const MAX_RECEIPT = 1_000_000_000n * RUPIAH;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------------------
// Baca
// ---------------------------------------------------------------------------

export interface ReviewQueueItem {
  readonly paymentId: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly storefrontId: string;
  readonly paymentStatus: string;
  readonly amountDue: string;
  readonly amountReceived: string;
  readonly proofId: string;
  readonly uploadedAt: string;
  readonly reviewStartedAt: string;
  readonly slaBreached: boolean;
  readonly hasDuplicate: boolean;
  readonly isLatePayment: boolean;
}

export interface ReviewQueuePage {
  readonly items: readonly ReviewQueueItem[];
  readonly nextCursor: string | null;
}

function encodeCursor(at: Date, id: string): string {
  return Buffer.from(JSON.stringify([at.toISOString(), id])).toString('base64url');
}

function decodeCursor(raw: string): [string, string] | null {
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (
      Array.isArray(v) &&
      v.length === 2 &&
      typeof v[0] === 'string' &&
      !Number.isNaN(Date.parse(v[0])) &&
      typeof v[1] === 'string' &&
      isUuid(v[1])
    ) {
      return [v[0], v[1]];
    }
  } catch {
    // jatuh ke null
  }
  return null;
}

export function reviewQueue(
  call: DomainCall,
  input: { storefrontId?: unknown; cursor?: unknown; limit?: unknown },
): Promise<ReviewQueuePage> {
  const limit = input.limit === undefined ? 50 : input.limit;
  return runQuery(
    call,
    REVIEW,
    async (tx) => {
      const params = await readPaymentParameters(tx);
      const cursor = typeof input.cursor === 'string' ? decodeCursor(input.cursor) : null;
      const storefrontId =
        typeof input.storefrontId === 'string' ? input.storefrontId.toLowerCase() : null;
      type Row = {
        payment_id: string;
        order_id: string;
        status: string;
        amount_due: string;
        amount_received: string;
        under_review_since: Date | null;
        proof_id: string;
        created_at: Date;
        has_duplicate: boolean;
      };
      // Kandidat dibaca per batch lalu disaring per storefront lewat modul order (ADR-001),
      // sehingga biaya mengikuti antrean SUBMITTED, bukan seluruh order belum lunas.
      const want = (limit as number) + 1;
      const batch = storefrontId === null ? want : Math.max(want * 4, 100);
      const rows: Row[] = [];
      let after: [Date | string, string] | null = cursor;
      for (;;) {
        const { rows: cand } = await tx.query<Row>(
          `SELECT p.id AS payment_id, p.order_id, p.status, p.amount_due::text,
                  p.amount_received::text, p.under_review_since, x.id AS proof_id, x.created_at,
                  EXISTS (
                    SELECT 1 FROM payment_proofs d JOIN payments dp ON dp.id = d.payment_id
                     WHERE d.sha256 = x.sha256 AND d.id <> x.id AND dp.order_id <> p.order_id
                  ) AS has_duplicate
             FROM payment_proofs x JOIN payments p ON p.id = x.payment_id
            WHERE x.status = 'SUBMITTED'
              AND ($1::timestamptz IS NULL OR (x.created_at, x.id) > ($1::timestamptz, $2::uuid))
            ORDER BY x.created_at, x.id
            LIMIT $3`,
          [after?.[0] ?? null, after?.[1] ?? null, batch],
        );
        const keep =
          storefrontId === null
            ? null
            : await filterOrderIdsByStorefront(
                tx,
                [...new Set(cand.map((r) => r.order_id))],
                storefrontId,
              );
        for (const r of cand) {
          if (keep === null || keep.has(r.order_id)) rows.push(r);
          if (rows.length >= want) break;
        }
        const last = cand[cand.length - 1];
        if (rows.length >= want || cand.length < batch || last === undefined) break;
        after = [last.created_at, last.proof_id];
      }
      const page = rows.slice(0, limit as number);
      const orders = await getOrderSummaries(
        tx,
        page.map((r) => r.order_id),
      );
      const now = Date.now();
      const slaMs = params.reviewSlaHours * 3_600_000;
      const items = page.map((r) => {
        const started = r.under_review_since ?? r.created_at;
        const o = orders.get(r.order_id);
        return {
          paymentId: r.payment_id,
          orderId: r.order_id,
          orderNumber: o?.orderNumber ?? '',
          storefrontId: o?.storefrontId ?? '',
          paymentStatus: r.status,
          amountDue: r.amount_due,
          amountReceived: r.amount_received,
          proofId: r.proof_id,
          uploadedAt: r.created_at.toISOString(),
          reviewStartedAt: started.toISOString(),
          slaBreached: now - started.getTime() > slaMs,
          hasDuplicate: r.has_duplicate,
          isLatePayment: r.status === 'EXPIRED',
        };
      });
      const last = page[page.length - 1];
      return {
        items,
        nextCursor:
          rows.length > (limit as number) && last !== undefined
            ? encodeCursor(last.created_at, last.proof_id)
            : null,
      };
    },
    (errors) => {
      if (input.storefrontId !== undefined) checkUuid(errors, 'storefrontId', input.storefrontId);
      if (
        typeof limit !== 'number' ||
        !Number.isInteger(limit) ||
        (limit as number) < 1 ||
        (limit as number) > 100
      ) {
        errors.add('limit', 'Bilangan bulat 1–100');
      }
      if (
        input.cursor !== undefined &&
        (typeof input.cursor !== 'string' || decodeCursor(input.cursor) === null)
      ) {
        errors.add('cursor', 'Kursor tidak sah');
      }
    },
  );
}

export interface PaymentProofView {
  readonly id: string;
  readonly status: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly uploadedBy: string;
  /** `true` bila pemanggil sendiri pengunggahnya: receipt butuh alasan (DEC-R1A-36). */
  readonly uploadedByCaller: boolean;
  readonly uploadedAt: string;
  readonly rejectReason: string | null;
  readonly reviewedAt: string | null;
  readonly duplicateOrderNumbers: readonly string[];
  readonly duplicateOverrideReason: string | null;
  readonly selfVerificationReason: string | null;
}

export interface PaymentDetail {
  readonly id: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly method: PaymentMethod;
  readonly status: string;
  readonly amountDue: string;
  readonly amountReceived: string;
  readonly partiallyReceived: boolean;
  /** Pengganti receipt untuk pesanan saldo awal (`14` §4.3). */
  readonly openingDeposit: OpeningDepositView | null;
  readonly deadlineAt: string;
  readonly underReviewSince: string | null;
  readonly paidAt: string | null;
  readonly proofs: readonly PaymentProofView[];
  readonly receipts: readonly {
    readonly id: string;
    readonly proofId: string;
    readonly amount: string;
    readonly cashBankAccountId: string;
    readonly transferDate: string;
    readonly senderName: string;
    readonly latePayment: boolean;
    readonly journalEntryId: string;
    readonly recordedAt: string;
  }[];
  readonly events: readonly {
    readonly eventType: string;
    readonly fromStatus: string | null;
    readonly toStatus: string | null;
    readonly actorType: string;
    readonly occurredAt: string;
  }[];
  readonly refunds: readonly {
    readonly id: string;
    readonly amount: string;
    readonly reason: string;
    readonly status: string;
    readonly createdAt: string;
  }[];
}

/** Detail payment (konteks company; RLS). Juga dipakai `order.get` untuk ringkasan. */
export async function loadPaymentDetail(
  tx: PoolClient,
  where: { paymentId?: string; orderId?: string },
  opts: { maskSender: boolean; callerId?: string | null } = { maskSender: true },
): Promise<PaymentDetail | null> {
  const callerId = opts.callerId ?? null;
  const { rows } = await tx.query<{
    id: string;
    order_id: string;
    method: PaymentMethod;
    status: string;
    amount_due: string;
    amount_received: string;
    partially_received: boolean;
    deadline_at: Date;
    under_review_since: Date | null;
    paid_at: Date | null;
  }>(
    `SELECT id, order_id, method, status, amount_due::text, amount_received::text, partially_received,
            deadline_at, under_review_since, paid_at
       FROM payments WHERE ${where.paymentId !== undefined ? 'id' : 'order_id'} = $1`,
    [where.paymentId ?? where.orderId],
  );
  const p = rows[0];
  if (p === undefined) return null;
  const { rows: proofs } = await tx.query<{
    id: string;
    status: string;
    content_type: string;
    size_bytes: number;
    uploaded_by: string;
    uploaded_by_user_id: string | null;
    created_at: Date;
    reject_reason: string | null;
    reviewed_at: Date | null;
    duplicate_override_reason: string | null;
    self_verification_reason: string | null;
    dup_orders: string[];
  }>(
    `SELECT x.id, x.status, x.content_type, x.size_bytes, x.uploaded_by, x.uploaded_by_user_id,
            x.created_at, x.reject_reason, x.reviewed_at, x.duplicate_override_reason,
            x.self_verification_reason,
            coalesce(ARRAY(
              SELECT DISTINCT dp.order_id FROM payment_proofs d JOIN payments dp ON dp.id = d.payment_id
               WHERE d.sha256 = x.sha256 AND d.id <> x.id AND dp.order_id <> $2
            ), '{}') AS dup_orders
       FROM payment_proofs x WHERE x.payment_id = $1 ORDER BY x.created_at, x.id`,
    [p.id, p.order_id],
  );
  const numbers = await getOrderNumbers(tx, [p.order_id, ...proofs.flatMap((x) => x.dup_orders)]);
  const { rows: receipts } = await tx.query<{
    id: string;
    proof_id: string;
    amount: string;
    cash_bank_account_id: string;
    transfer_date: string;
    sender_name: string;
    late_payment: boolean;
    journal_entry_id: string;
    recorded_at: Date;
  }>(
    `SELECT id, proof_id, amount::text, cash_bank_account_id,
            to_char(transfer_date, 'YYYY-MM-DD') AS transfer_date, sender_name, late_payment,
            journal_entry_id, recorded_at
       FROM payment_receipts WHERE payment_id = $1 ORDER BY recorded_at, id`,
    [p.id],
  );
  const { rows: events } = await tx.query<{
    event_type: string;
    from_status: string | null;
    to_status: string | null;
    actor_type: string;
    occurred_at: Date;
  }>(
    `SELECT event_type, from_status, to_status, actor_type, occurred_at
       FROM payment_events WHERE payment_id = $1 ORDER BY occurred_at, id`,
    [p.id],
  );
  const { rows: refunds } = await tx.query<{
    id: string;
    amount: string;
    reason: string;
    status: string;
    created_at: Date;
  }>(
    `SELECT id, amount::text, reason, status, created_at FROM refunds
      WHERE payment_id = $1 ORDER BY created_at, id`,
    [p.id],
  );
  return {
    id: p.id,
    orderId: p.order_id,
    orderNumber: numbers.get(p.order_id) ?? '',
    method: p.method,
    openingDeposit: await openingDepositView(tx, p.id),
    status: p.status,
    amountDue: p.amount_due,
    amountReceived: p.amount_received,
    partiallyReceived: p.partially_received,
    deadlineAt: p.deadline_at.toISOString(),
    underReviewSince: p.under_review_since?.toISOString() ?? null,
    paidAt: p.paid_at?.toISOString() ?? null,
    proofs: proofs.map((x) => ({
      id: x.id,
      status: x.status,
      contentType: x.content_type,
      sizeBytes: x.size_bytes,
      uploadedBy: x.uploaded_by,
      uploadedByCaller: x.uploaded_by_user_id !== null && x.uploaded_by_user_id === callerId,
      uploadedAt: x.created_at.toISOString(),
      rejectReason: x.reject_reason,
      reviewedAt: x.reviewed_at?.toISOString() ?? null,
      duplicateOrderNumbers: x.dup_orders
        .map((id) => numbers.get(id) ?? '')
        .filter((n) => n !== ''),
      duplicateOverrideReason: x.duplicate_override_reason,
      selfVerificationReason: x.self_verification_reason,
    })),
    receipts: receipts.map((r) => ({
      id: r.id,
      proofId: r.proof_id,
      amount: r.amount,
      cashBankAccountId: r.cash_bank_account_id,
      transferDate: r.transfer_date,
      // Nama pengirim = data customer: disamarkan tanpa `customer.read` company-wide.
      senderName: opts.maskSender ? maskSenderName(r.sender_name) : r.sender_name,
      latePayment: r.late_payment,
      journalEntryId: r.journal_entry_id,
      recordedAt: r.recorded_at.toISOString(),
    })),
    events: events.map((e) => ({
      eventType: e.event_type,
      fromStatus: e.from_status,
      toStatus: e.to_status,
      actorType: e.actor_type,
      occurredAt: e.occurred_at.toISOString(),
    })),
    refunds: refunds.map((r) => ({
      id: r.id,
      amount: r.amount,
      reason: r.reason,
      status: r.status,
      createdAt: r.created_at.toISOString(),
    })),
  };
}

export function getPayment(
  call: DomainCall,
  input: { paymentId?: unknown },
): Promise<
  PaymentDetail & {
    /** Pemegang `payment.recordReceipt` company-wide (sama dengan penegakan server). */
    readonly canRecordReceipt: boolean;
    readonly receiptAccounts: readonly ReceiptBankAccount[];
  }
> {
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const d = await loadPaymentDetail(
        tx,
        { paymentId: (input.paymentId as string).toLowerCase() },
        { maskSender: !hasCompanyWide(call, 'customer.read'), callerId: scope.userId },
      );
      if (d === null)
        throw new AppError('NOT_FOUND', 'Pembayaran tidak ditemukan', scope.correlationId);
      // Pilihan rekening tujuan untuk form receipt (tanpa perlu accounting.read).
      const canRecord = hasCompanyWide(call, 'payment.recordReceipt');
      return {
        ...d,
        canRecordReceipt: canRecord,
        receiptAccounts: canRecord ? await listReceiptBankAccounts(tx) : [],
      };
    },
    (errors) => checkUuid(errors, 'paymentId', input.paymentId),
  );
}

/** Signed GET ≤ 5 menit untuk pratinjau bukti; dicatat di audit (10 §3, §8). */
export async function proofViewUrl(
  call: DomainCall & { store: ObjectStore },
  input: { proofId?: unknown },
): Promise<{ url: string; expiresAt: string; contentType: string }> {
  const proof = await runQuery(
    call,
    REVIEW,
    async (tx, scope) => {
      const { rows } = await tx.query<{
        object_key: string;
        content_type: string;
        payment_id: string;
      }>(`SELECT object_key, content_type, payment_id FROM payment_proofs WHERE id = $1`, [
        (input.proofId as string).toLowerCase(),
      ]);
      const r = rows[0];
      if (r === undefined)
        throw new AppError('NOT_FOUND', 'Bukti tidak ditemukan', scope.correlationId);
      return r;
    },
    (errors) => checkUuid(errors, 'proofId', input.proofId),
  );
  const url = await call.store.presignGet(proof.object_key, PROOF_VIEW_TTL_SECONDS, {
    contentType: proof.content_type,
    contentDisposition: proof.content_type === 'application/pdf' ? 'attachment' : 'inline',
  });
  // Audit di transaksi tulis terpisah: URL baru diberikan setelah tercatat.
  await runMutation(
    call,
    {
      operation: 'payment.proof.view',
      permission: REVIEW,
      idempotencyKey: uuidv7(),
      payload: { proofId: input.proofId },
    },
    async (tx, scope) => {
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'payment.proof.viewed',
        resourceType: 'payment_proof',
        resourceId: (input.proofId as string).toLowerCase(),
        after: { paymentId: proof.payment_id },
        correlationId: scope.correlationId,
      });
      return { result: null };
    },
  );
  return {
    url,
    expiresAt: new Date(Date.now() + PROOF_VIEW_TTL_SECONDS * 1000).toISOString(),
    contentType: proof.content_type,
  };
}

// ---------------------------------------------------------------------------
// Tulis
// ---------------------------------------------------------------------------

interface LockedPayment {
  id: string;
  order_id: string;
  status: string;
  amount_due: string;
  amount_received: string;
  expired_at: Date | null;
}

/** `payment/` membaca order_id tanpa lock, mengunci order lewat `order/`, lalu payment. */
async function lockPaymentAndOrder(tx: PoolClient, scope: CompanyScope, paymentId: string) {
  const cid = scope.correlationId;
  const { rows: pre } = await tx.query<{ order_id: string }>(
    `SELECT order_id FROM payments WHERE id = $1`,
    [paymentId],
  );
  if (pre[0] === undefined) throw new AppError('NOT_FOUND', 'Pembayaran tidak ditemukan', cid);
  const order = await lockOrder(tx, pre[0].order_id, cid);
  const { rows } = await tx.query<LockedPayment>(
    `SELECT id, order_id, status, amount_due::text, amount_received::text, expired_at
       FROM payments WHERE id = $1 FOR UPDATE`,
    [paymentId],
  );
  const payment = rows[0] as LockedPayment;
  return { order, payment };
}

/** 10–500 karakter dihitung per code point, sama dengan `char_length(btrim(...))` di DB. */
function reasonLengthOk(value: string): boolean {
  const n = [...value.trim()].length;
  return n >= 10 && n <= 500;
}

async function lockSubmittedProof(
  tx: PoolClient,
  scope: CompanyScope,
  paymentId: string,
  proofId: string,
): Promise<{ id: string; sha256: string; uploaded_by_user_id: string | null }> {
  const { rows } = await tx.query<{
    id: string;
    sha256: string;
    status: string;
    uploaded_by_user_id: string | null;
  }>(
    `SELECT id, sha256, status, uploaded_by_user_id FROM payment_proofs
      WHERE id = $1 AND payment_id = $2 FOR UPDATE`,
    [proofId, paymentId],
  );
  const p = rows[0];
  if (p === undefined)
    throw new AppError('NOT_FOUND', 'Bukti tidak ditemukan', scope.correlationId);
  if (p.status !== 'SUBMITTED') {
    throw new AppError('INVALID_STATE_TRANSITION', 'Bukti sudah direview', scope.correlationId, {
      reason: 'PROOF_ALREADY_REVIEWED',
    });
  }
  return p;
}

function mapPaymentError(error: unknown, correlationId: string): never {
  if (error instanceof AppError) throw error;
  const e = error as { code?: string; constraint?: string };
  if (e.code === '55P03' || e.code === '57014' || e.code === '40P01') {
    throw new AppError('CONFLICT', 'Pembayaran sedang diproses; coba lagi', correlationId);
  }
  if (e.constraint === 'payment_receipts_proof_uq' || e.constraint === 'payment_receipts_guard') {
    throw new AppError('INVALID_STATE_TRANSITION', 'Bukti sudah direview', correlationId, {
      reason: 'PROOF_ALREADY_REVIEWED',
    });
  }
  return mapDatabaseError(error, correlationId);
}

export interface RecordReceiptInput {
  readonly paymentId: string;
  readonly proofId: string;
  readonly amount: string;
  readonly cashBankAccountId: string;
  readonly transferDate: string;
  readonly senderName: string;
  readonly checklist: {
    readonly amount: boolean;
    readonly date: boolean;
    readonly account: boolean;
    readonly sender: boolean;
  };
  readonly duplicateOverrideReason?: string | null;
  /** Wajib bila bukti diunggah pemanggil sendiri (DEC-R1A-36, `10` §7.3), 10–500 karakter. */
  readonly selfVerificationReason?: string | null;
  readonly idempotencyKey: string;
}

export interface RecordReceiptResult {
  readonly receiptId: string;
  readonly paymentStatus: string;
  readonly amountReceived: string;
  readonly orderStatus: string;
  readonly journalEntryId: string;
  readonly refundId: string | null;
}

/**
 * Reservasi ulang untuk late payment lunas dalam jendela (10 §6.2). Dipanggil SEBELUM P-01:
 * stok dikunci sebelum mapping dan counter jurnal, sama dengan handover dan adjustment
 * (`06` §5.3, `11` §1.2). Urutan sebaliknya dapat deadlock (#179).
 */
async function reserveLatePayment(
  tx: PoolClient,
  scope: CompanyScope,
  input: { readonly orderId: string; readonly paid: boolean; readonly expiredAt: Date | null },
): Promise<{ readonly open: boolean; readonly reserved: boolean }> {
  const params = await readPaymentParameters(tx);
  // Jam database, sama dengan job penutupan jendela (10 §6.1).
  const open = lateWindowOpen(input.expiredAt, params.latePaymentWindowDays, await dbNow(tx));
  if (!open || !input.paid) return { open, reserved: false };
  await assertPolicyApproved(tx, scope);
  const reserved = await reReserveOrderInTx(
    tx,
    {
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      userId: scope.userId,
      correlationId: scope.correlationId,
    },
    input.orderId,
  );
  return { open, reserved };
}

/**
 * Late payment (10 §6.2, DEC-R1A-32): receipt untuk payment `EXPIRED` sudah dicatat
 * (P-01, `late_payment = true`) dan reservasi ulangnya sudah dicoba (`reserveLatePayment`).
 * Payment tetap terkunci; order terkunci.
 * - lunas + jendela terbuka: reservasi ulang semua line tracked di gudang snapshot. Berhasil
 *   → payment `PAID`, order `CONFIRMED` (`LATE_PAYMENT`), kelebihan → refund `OVERPAYMENT`.
 *   Gagal → order tetap `EXPIRED`, refund penutup `LATE_PAYMENT_UNRESERVABLE`.
 * - parsial + jendela terbuka: tetap `EXPIRED`, `partially_received`.
 * - jendela tutup (lunas/parsial): refund penutup `LATE_PAYMENT_OUT_OF_WINDOW`.
 */
async function settleLatePayment(
  tx: PoolClient,
  scope: CompanyScope,
  input: {
    readonly order: OrderForPayment;
    readonly paymentId: string;
    readonly received: bigint;
    readonly paid: boolean;
    readonly excess: bigint;
    readonly receiptId: string;
    readonly open: boolean;
    readonly reserved: boolean;
  },
): Promise<{
  readonly paymentStatus: string;
  readonly orderStatus: string;
  readonly refundId: string | null;
  readonly events: PendingEvent[];
  readonly paymentEvents: { type: string; from: string | null; to: string | null }[];
}> {
  const { order, paymentId, receiptId } = input;
  const receivedText = formatScaled(input.received, VALUE_SCALE);
  const events: PendingEvent[] = [];
  const paymentEvents: { type: string; from: string | null; to: string | null }[] = [];
  const actor = { type: 'USER' as const, id: scope.userId };

  const closeWithRefund = async (
    reason: 'LATE_PAYMENT_UNRESERVABLE' | 'LATE_PAYMENT_OUT_OF_WINDOW',
  ) => {
    await tx.query(
      `UPDATE payments SET amount_received = $2,
          partially_received = partially_received OR $3, updated_at = now()
        WHERE id = $1`,
      [paymentId, receivedText, !input.paid],
    );
    const refund = await createClosingRefund(tx, {
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      orderId: order.id,
      paymentId,
      reason,
      actor,
    });
    paymentEvents.push({ type: 'LATE_PAYMENT_REFUND', from: null, to: null });
    if (refund !== null) {
      events.push({
        eventName: 'refund.requested',
        aggregateType: 'refund',
        aggregateId: refund.refundId,
        payload: {
          refundId: refund.refundId,
          orderId: order.id,
          paymentId,
          amount: refund.amount,
          reason,
        },
      });
    }
    return {
      paymentStatus: 'EXPIRED',
      orderStatus: order.status,
      refundId: refund?.refundId ?? null,
      events,
      paymentEvents,
    };
  };

  if (!input.open) return closeWithRefund('LATE_PAYMENT_OUT_OF_WINDOW');
  if (!input.paid) {
    await tx.query(
      `UPDATE payments SET amount_received = $2, partially_received = true, updated_at = now()
        WHERE id = $1`,
      [paymentId, receivedText],
    );
    paymentEvents.push({ type: 'PARTIALLY_RECEIVED', from: 'EXPIRED', to: 'EXPIRED' });
    return {
      paymentStatus: 'EXPIRED',
      orderStatus: order.status,
      refundId: null,
      events,
      paymentEvents,
    };
  }
  if (!input.reserved) return closeWithRefund('LATE_PAYMENT_UNRESERVABLE');

  await tx.query(
    `UPDATE payments SET amount_received = $2, status = 'PAID', paid_at = now(), updated_at = now()
      WHERE id = $1`,
    [paymentId, receivedText],
  );
  await restoreLateOrderInTx(tx, { order, actor: { type: 'STAFF', id: scope.userId } });
  paymentEvents.push({ type: 'LATE_PAYMENT_RECOVERED', from: 'EXPIRED', to: 'PAID' });
  events.push(
    {
      eventName: 'payment.paid',
      aggregateType: 'payment',
      aggregateId: paymentId,
      payload: { paymentId, orderId: order.id, amountReceived: receivedText, latePayment: true },
    },
    {
      eventName: 'order.confirmed',
      aggregateType: 'order',
      aggregateId: order.id,
      payload: { orderId: order.id, reason: 'LATE_PAYMENT' },
    },
    {
      eventName: 'order.late_payment_restored',
      aggregateType: 'order',
      aggregateId: order.id,
      payload: { orderId: order.id, paymentId },
    },
  );
  let refundId: string | null = null;
  if (input.excess > 0n) {
    refundId = uuidv7();
    await tx.query(
      `INSERT INTO refunds (id, tenant_id, company_id, order_id, payment_id, amount, reason,
          source_receipt_id, created_actor_type, created_by_user_id, shipping_amount)
       VALUES ($1, $2, $3, $4, $5, $6, 'OVERPAYMENT', $7, 'USER', $8, 0)`,
      [
        refundId,
        scope.tenantId,
        scope.companyId,
        order.id,
        paymentId,
        formatScaled(input.excess, VALUE_SCALE),
        receiptId,
        scope.userId,
      ],
    );
    events.push({
      eventName: 'refund.requested',
      aggregateType: 'refund',
      aggregateId: refundId,
      payload: {
        refundId,
        orderId: order.id,
        paymentId,
        amount: formatScaled(input.excess, VALUE_SCALE),
        reason: 'OVERPAYMENT',
      },
    });
  }
  return { paymentStatus: 'PAID', orderStatus: 'CONFIRMED', refundId, events, paymentEvents };
}

const CHECKLIST_KEYS = ['amount', 'date', 'account', 'sender'] as const;

export function recordReceipt(
  call: DomainCall,
  input: RecordReceiptInput,
): Promise<RecordReceiptResult> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'payment.recordReceipt',
      permission: RECORD,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPaymentError,
      validate: (errors: FieldErrors) => {
        checkUuid(errors, 'paymentId', input.paymentId);
        checkUuid(errors, 'proofId', input.proofId);
        checkUuid(errors, 'cashBankAccountId', input.cashBankAccountId);
        const amt =
          typeof input.amount === 'string' && /^\d{1,10}$/.test(input.amount)
            ? BigInt(input.amount) * RUPIAH
            : null;
        if (amt === null || amt <= 0n || amt > MAX_RECEIPT) {
          errors.add('amount', 'Rupiah bulat 1 – 1.000.000.000');
        }
        if (typeof input.transferDate !== 'string' || !DATE_RE.test(input.transferDate)) {
          errors.add('transferDate', 'Wajib YYYY-MM-DD');
        }
        const sender = typeof input.senderName === 'string' ? input.senderName.trim() : '';
        if (sender.length < 1 || sender.length > 120) errors.add('senderName', '1–120 karakter');
        const c = input.checklist as Record<string, unknown> | undefined;
        if (
          typeof c !== 'object' ||
          c === null ||
          Object.keys(c).length !== CHECKLIST_KEYS.length ||
          CHECKLIST_KEYS.some((k) => c[k] !== true)
        ) {
          errors.add('checklist', 'Semua butir pemeriksaan wajib dicentang');
        }
        const o = input.duplicateOverrideReason;
        if (o !== undefined && o !== null) {
          if (typeof o !== 'string' || !reasonLengthOk(o)) {
            errors.add('duplicateOverrideReason', '10–500 karakter');
          }
        }
        const sv = input.selfVerificationReason;
        if (sv !== undefined && sv !== null) {
          if (typeof sv !== 'string' || !reasonLengthOk(sv)) {
            errors.add('selfVerificationReason', '10–500 karakter');
          }
        }
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const paymentId = input.paymentId.toLowerCase();
      const { order, payment } = await lockPaymentAndOrder(tx, scope, paymentId);
      // Late payment (10 §6.2): payment EXPIRED yang belum tertutup.
      const late = payment.status === 'EXPIRED';
      if (late && (await paymentClosed(tx, paymentId))) {
        throw new AppError('INVALID_STATE_TRANSITION', 'Pembayaran sudah ditutup', cid, {
          reason: 'PAYMENT_CLOSED',
        });
      }
      if (!late && payment.status !== 'UNDER_REVIEW') {
        throw new AppError('INVALID_STATE_TRANSITION', 'Pembayaran tidak sedang direview', cid, {
          reason: 'PAYMENT_NOT_UNDER_REVIEW',
        });
      }
      const proof = await lockSubmittedProof(tx, scope, paymentId, input.proofId.toLowerCase());
      // Verifikasi atas bukti unggahan sendiri: alasan wajib (DEC-R1A-36).
      const selfVerified = proof.uploaded_by_user_id === scope.userId;
      const selfReason = input.selfVerificationReason?.trim() ?? '';
      if (selfVerified && selfReason === '') {
        throw new AppError(
          'VALIDATION_FAILED',
          'Bukti ini Anda unggah sendiri; isi alasan verifikasi',
          cid,
          { fieldErrors: { selfVerificationReason: ['Wajib 10–500 karakter'] } },
        );
      }

      // Duplikat dua arah (10 §5 butir 2): hash sama di order lain, status apa pun.
      const { rows: dups } = await tx.query<{ order_id: string }>(
        `SELECT DISTINCT p.order_id FROM payment_proofs x JOIN payments p ON p.id = x.payment_id
          WHERE x.sha256 = $1 AND x.id <> $2 AND p.order_id <> $3`,
        [proof.sha256, proof.id, order.id],
      );
      const override = input.duplicateOverrideReason?.trim() ?? null;
      if (dups.length > 0 && (override === null || override === '')) {
        const numbers = await getOrderNumbers(
          tx,
          dups.map((d) => d.order_id),
        );
        throw new AppError(
          'VALIDATION_FAILED',
          'Bukti yang sama sudah dipakai di pesanan lain; isi alasan untuk melanjutkan',
          cid,
          { reason: 'DUPLICATE_PROOF', orderNumbers: [...numbers.values()].sort() },
        );
      }

      const bank = await getCashBankAccount(tx, input.cashBankAccountId.toLowerCase());
      if (bank === null || bank.kind !== 'BANK' || bank.status !== 'ACTIVE') {
        throw new AppError('VALIDATION_FAILED', 'Rekening tujuan tidak sah', cid, {
          fieldErrors: { cashBankAccountId: ['Rekening bank aktif milik company'] },
        });
      }
      const today = await companyToday(tx, scope);
      // Batas bawah: tanggal pesanan (zona waktu company) − 1 hari.
      const placedLocal = await orderPlacedDateLocal(tx, order.id);
      const minDate =
        placedLocal === null
          ? null
          : new Date(Date.parse(`${placedLocal}T00:00:00Z`) - 86_400_000)
              .toISOString()
              .slice(0, 10);
      if (input.transferDate > today || (minDate !== null && input.transferDate < minDate)) {
        throw new AppError('VALIDATION_FAILED', 'Tanggal transfer tidak sah', cid, {
          fieldErrors: { transferDate: ['Antara tanggal pesanan − 1 hari dan hari ini'] },
        });
      }

      // Alokasi dari receipt sebelumnya (urutan dicatat).
      const { rows: prev } = await tx.query<{ amount: string }>(
        `SELECT amount::text FROM payment_receipts WHERE payment_id = $1 ORDER BY recorded_at, id`,
        [paymentId],
      );
      const amount = BigInt(input.amount) * RUPIAH;
      const due = parseScaled(payment.amount_due, VALUE_SCALE) ?? 0n;
      const alloc = allocateReceipt({
        amountDue: due,
        shippingAmount: parseScaled(order.shippingAmount, VALUE_SCALE) ?? 0n,
        previous: prev.map((r) => parseScaled(r.amount, VALUE_SCALE) ?? 0n),
        amount,
      });

      const receiptId = uuidv7();
      const received = (parseScaled(payment.amount_received, VALUE_SCALE) ?? 0n) + amount;
      const paid = received >= due;
      const period = await resolvePeriod(tx, scope, { mode: 'CURRENT' });
      const lateState = late
        ? await reserveLatePayment(tx, scope, {
            orderId: order.id,
            paid,
            expiredAt: payment.expired_at,
          })
        : null;
      const lines: SystemJournalLine[] = [
        {
          purpose: 'BANK',
          side: 'DEBIT',
          amount: formatScaled(amount, VALUE_SCALE),
          cashBankAccountId: bank.id,
        },
        {
          purpose: 'CUSTOMER_DEPOSIT',
          side: 'CREDIT',
          amount: formatScaled(alloc.goods + alloc.excess, VALUE_SCALE),
        },
      ];
      if (alloc.shipping > 0n) {
        lines.push({
          purpose: 'SHIPPING_PASS_THROUGH',
          side: 'CREDIT',
          amount: formatScaled(alloc.shipping, VALUE_SCALE),
        });
      }
      const journal = await postSystemJournal(tx, scope, {
        sourceType: 'PAYMENT_RECEIPT',
        sourceId: receiptId,
        postingPurpose: 'P-01',
        documentDate: today,
        effectivePeriodId: period.periodId,
        description: `Penerimaan pembayaran ${order.orderNumber}`,
        documentTotal: formatScaled(amount, VALUE_SCALE),
        anchorSide: 'DEBIT',
        lines,
      });
      if (journal.status === 'SKIPPED') {
        throw new AppError('INTERNAL_ERROR', 'Jurnal P-01 tidak terbentuk', cid);
      }

      await tx.query(
        `INSERT INTO payment_receipts (id, tenant_id, company_id, payment_id, proof_id, amount,
            cash_bank_account_id, transfer_date, sender_name, checklist, journal_entry_id,
            recorded_by_user_id, late_payment)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9,
            '{"amount": true, "date": true, "account": true, "sender": true}'::jsonb, $10, $11,
            $12)`,
        [
          receiptId,
          scope.tenantId,
          scope.companyId,
          paymentId,
          proof.id,
          formatScaled(amount, VALUE_SCALE),
          bank.id,
          input.transferDate,
          input.senderName.trim(),
          journal.journalEntryId,
          scope.userId,
          late,
        ],
      );
      // Entri titipan = baris SHIPPING_PASS_THROUGH P-01, di transaksi yang sama (`11` §8.7).
      if (alloc.shipping > 0n) {
        await recordOrderShippingCollected(tx, scope, {
          orderId: order.id,
          receiptId,
          amount: formatScaled(alloc.shipping, VALUE_SCALE),
        });
      }
      await tx.query(
        `UPDATE payment_proofs SET status = 'ACCEPTED', reviewed_by_user_id = $2,
            reviewed_at = now(), duplicate_override_reason = $3, self_verification_reason = $4,
            updated_at = now()
          WHERE id = $1`,
        [
          proof.id,
          scope.userId,
          dups.length > 0 ? override : null,
          selfVerified ? selfReason : null,
        ],
      );
      const events: PendingEvent[] = [
        {
          eventName: 'payment.receipt_recorded',
          aggregateType: 'payment',
          aggregateId: paymentId,
          payload: {
            paymentId,
            orderId: order.id,
            receiptId,
            amount: formatScaled(amount, VALUE_SCALE),
            journalEntryId: journal.journalEntryId,
          },
        },
      ];
      const paymentEvents: { type: string; from: string | null; to: string | null }[] = [
        { type: 'RECEIPT_RECORDED', from: null, to: null },
      ];
      let refundId: string | null = null;
      let orderStatus = order.status;
      let paymentStatus = paid ? 'PAID' : 'PENDING';
      const lateOutcome = lateState
        ? await settleLatePayment(tx, scope, {
            order,
            paymentId,
            received,
            paid,
            excess: alloc.excess,
            receiptId,
            ...lateState,
          })
        : null;
      if (lateOutcome !== null) {
        refundId = lateOutcome.refundId;
        orderStatus = lateOutcome.orderStatus;
        paymentStatus = lateOutcome.paymentStatus;
        events.push(...lateOutcome.events);
        paymentEvents.push(...lateOutcome.paymentEvents);
      } else if (paid) {
        await tx.query(
          `UPDATE payments SET amount_received = $2, status = 'PAID', paid_at = now(),
              under_review_since = NULL, updated_at = now()
            WHERE id = $1`,
          [paymentId, formatScaled(received, VALUE_SCALE)],
        );
        await confirmOrderInTx(tx, {
          order,
          reason: 'PAYMENT_CONFIRMED',
          actor: { type: 'STAFF', id: scope.userId },
        });
        orderStatus = 'CONFIRMED';
        paymentEvents.push({ type: 'PAID', from: 'UNDER_REVIEW', to: 'PAID' });
        events.push(
          {
            eventName: 'payment.paid',
            aggregateType: 'payment',
            aggregateId: paymentId,
            payload: {
              paymentId,
              orderId: order.id,
              amountReceived: formatScaled(received, VALUE_SCALE),
            },
          },
          {
            eventName: 'order.confirmed',
            aggregateType: 'order',
            aggregateId: order.id,
            payload: { orderId: order.id, reason: 'PAYMENT_CONFIRMED' },
          },
        );
        if (alloc.excess > 0n) {
          refundId = uuidv7();
          await tx.query(
            `INSERT INTO refunds (id, tenant_id, company_id, order_id, payment_id, amount, reason,
                source_receipt_id, created_actor_type, created_by_user_id, shipping_amount)
             VALUES ($1, $2, $3, $4, $5, $6, 'OVERPAYMENT', $7, 'USER', $8, 0)`,
            [
              refundId,
              scope.tenantId,
              scope.companyId,
              order.id,
              paymentId,
              formatScaled(alloc.excess, VALUE_SCALE),
              receiptId,
              scope.userId,
            ],
          );
        }
      } else {
        await tx.query(
          `UPDATE payments SET amount_received = $2, status = 'PENDING', partially_received = true,
              under_review_since = NULL, updated_at = now()
            WHERE id = $1`,
          [paymentId, formatScaled(received, VALUE_SCALE)],
        );
        paymentEvents.push({ type: 'PARTIALLY_RECEIVED', from: 'UNDER_REVIEW', to: 'PENDING' });
      }
      for (const e of paymentEvents) {
        await tx.query(
          `INSERT INTO payment_events (id, tenant_id, company_id, payment_id, event_type,
              from_status, to_status, actor_type, actor_id, data)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'USER', $8, $9)`,
          [
            uuidv7(),
            scope.tenantId,
            scope.companyId,
            paymentId,
            e.type,
            e.from,
            e.to,
            scope.userId,
            JSON.stringify({ receiptId }),
          ],
        );
      }
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'payment.receipt.recorded',
        resourceType: 'payment',
        resourceId: paymentId,
        before: { status: payment.status, amountReceived: payment.amount_received },
        after: {
          status: paymentStatus,
          latePayment: late,
          amountReceived: formatScaled(received, VALUE_SCALE),
          receiptId,
          proofId: proof.id,
          journalEntryId: journal.journalEntryId,
        },
        correlationId: cid,
      });
      if (selfVerified) {
        await writeAudit(tx, {
          tenantId: scope.tenantId,
          companyId: scope.companyId,
          actorType: 'USER',
          actorId: scope.userId,
          action: 'payment.receipt.self_verified',
          resourceType: 'payment_proof',
          resourceId: proof.id,
          // Isi alasan tidak diaudit, hanya panjangnya (`10` §8).
          after: { paymentId, receiptId, reasonLength: [...selfReason].length },
          correlationId: cid,
        });
      }
      if (dups.length > 0) {
        await writeAudit(tx, {
          tenantId: scope.tenantId,
          companyId: scope.companyId,
          actorType: 'USER',
          actorId: scope.userId,
          action: 'payment.proof.duplicate_override',
          resourceType: 'payment_proof',
          resourceId: proof.id,
          after: { paymentId, duplicateOrderIds: dups.map((d) => d.order_id) },
          flags: ['DUPLICATE_PROOF'],
          correlationId: cid,
        });
      }
      return {
        result: {
          receiptId,
          paymentStatus,
          amountReceived: formatScaled(received, VALUE_SCALE),
          orderStatus,
          journalEntryId: journal.journalEntryId,
          refundId,
        },
        events,
      };
    },
  );
}

export interface RejectProofInput {
  readonly proofId: string;
  readonly reason: string;
  readonly idempotencyKey: string;
}

export function rejectProof(
  call: DomainCall,
  input: RejectProofInput,
): Promise<{ proofId: string; paymentStatus: string }> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'payment.rejectProof',
      permission: REJECT,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPaymentError,
      validate: (errors) => {
        checkUuid(errors, 'proofId', input.proofId);
        const r = typeof input.reason === 'string' ? input.reason.trim() : '';
        if (r.length < 3 || r.length > 500) errors.add('reason', '3–500 karakter');
        if (r === 'ORDER_CANCELLED' || r === 'PAYMENT_CLOSED')
          errors.add('reason', 'Alasan sistem');
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const proofId = input.proofId.toLowerCase();
      const { rows } = await tx.query<{ payment_id: string }>(
        `SELECT payment_id FROM payment_proofs WHERE id = $1`,
        [proofId],
      );
      if (rows[0] === undefined) throw new AppError('NOT_FOUND', 'Bukti tidak ditemukan', cid);
      const paymentId = rows[0].payment_id;
      const { order, payment } = await lockPaymentAndOrder(tx, scope, paymentId);
      await lockSubmittedProof(tx, scope, paymentId, proofId);
      await tx.query(
        `UPDATE payment_proofs SET status = 'REJECTED', reject_reason = $2,
            reviewed_by_user_id = $3, reviewed_at = now(), updated_at = now()
          WHERE id = $1`,
        [proofId, input.reason.trim(), scope.userId],
      );
      let status = payment.status;
      if (payment.status === 'UNDER_REVIEW') {
        await tx.query(
          `UPDATE payments SET status = 'PENDING', under_review_since = NULL, updated_at = now()
            WHERE id = $1`,
          [paymentId],
        );
        status = 'PENDING';
      }
      await tx.query(
        `INSERT INTO payment_events (id, tenant_id, company_id, payment_id, event_type,
            from_status, to_status, actor_type, actor_id, data)
         VALUES ($1, $2, $3, $4, 'PROOF_REJECTED', $5, $6, 'USER', $7, $8)`,
        [
          uuidv7(),
          scope.tenantId,
          scope.companyId,
          paymentId,
          payment.status,
          status,
          scope.userId,
          JSON.stringify({ proofId }),
        ],
      );
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'payment.proof.rejected',
        resourceType: 'payment_proof',
        resourceId: proofId,
        before: { status: 'SUBMITTED', paymentStatus: payment.status },
        after: { status: 'REJECTED', paymentStatus: status },
        correlationId: cid,
      });
      return {
        result: { proofId, paymentStatus: status },
        events: [
          {
            eventName: 'payment.proof_rejected',
            aggregateType: 'payment',
            aggregateId: paymentId,
            payload: { paymentId, orderId: order.id, proofId },
          },
        ],
      };
    },
  );
}

function hasCompanyWide(call: DomainCall, key: string): boolean {
  return call.ctx.permissions.has(`${key}@TENANT`) || call.ctx.permissions.has(`${key}@COMPANY`);
}

export function maskSenderName(name: string): string {
  return name
    .split(/\s+/)
    .filter((p) => p !== '')
    .map((p, i) => (i === 0 ? p : `${p.slice(0, 1)}.`))
    .join(' ');
}
