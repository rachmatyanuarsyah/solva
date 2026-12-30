/**
 * Unggah bukti transfer oleh customer (token order) — kontrak R1a `10` §4.1 (S5a).
 *
 * Urutan (10 §4.1):
 *   0. Sebelum body dibaca: token → order read-only (404 seragam), hook batas laju per order
 *      (ADR-0047), lalu pemeriksaan murah (kecuali kunci sudah selesai: kandidat replay).
 *   1. Body dibaca pemanggil (streaming, ≤ 5 MiB).
 *   2. Hash permintaan (storefront, order, SHA-256 isi). Kunci selesai dengan hash sama →
 *      hasil asal; hash beda → IDEMPOTENCY_CONFLICT (api.md 10.4). Operasi idempotency
 *      di-scope per order, jadi kunci order lain tidak pernah menjadi replay.
 *   3. Di luar transaksi: tipe dari magic bytes, `put` ke kunci final.
 *   3. Transaksi: klaim idempotency, lock order → payment, aturan diulang, insert bukti,
 *      payment `PENDING → UNDER_REVIEW`, event.
 *   4. Gagal / replay bersamaan → object baru dihapus.
 */
import { findAccountOrderId } from '../order/account-orders.js';
import type { CustomerSession } from '../auth/customer-session.js';
import type { PoolClient } from 'pg';
import { AppError, isUuid, requestHash, uuidv7 } from '@solva/shared';
import { claimIdempotencyKey, recordIdempotentResult } from '../idempotency/records.js';
import { appendEvent } from '../outbox/outbox.js';
import { findOrderIdByAccessToken, getOrderForPayment, lockOrder } from '../order/payment-ops.js';
import { requireCompanyScope, requirePermission } from '../catalog/mutation.js';
import type { DomainCall } from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import { readPaymentParameters } from '../registry/parameters.js';
import { CLOSING_REFUND_SQL, lateWindowOpen } from './lifecycle.js';
import { ORDER_TOKEN_RE, hashOrderToken } from '../order/secrets.js';
import {
  PROOF_MAX_BYTES,
  detectProofContentType,
  proofObjectKey,
  sha256Hex,
} from '../storage/object-store.js';
import type { ObjectStore } from '../storage/object-store.js';
import { withStorefrontContext, withStorefrontWriteContext } from '../storefront/sites.js';
import type { StorefrontCall } from '../storefront/storefront.js';

export const PROOF_LIMIT = 10;
/** Operasi idempotency per order: `payment.proof.upload:<orderId>`. */
const operationFor = (orderId: string): string => `payment.proof.upload:${orderId}`;
const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000';

export interface ProofUploadResult {
  readonly proofId: string;
  readonly paymentStatus: string;
}

export interface GuestProofUploadCall extends StorefrontCall {
  readonly store: ObjectStore;
}

export interface GuestProofUploadInput {
  readonly orderToken: unknown;
  readonly idempotencyKey: unknown;
  /** Batas laju per order (ADR-0047), dipanggil setelah token sah dan sebelum body dibaca. */
  readonly beforeBody?: (orderId: string) => void;
  /** Membaca body (pemanggil menolak > 5 MiB saat streaming). */
  readonly readBody: () => Promise<Buffer>;
}

interface PaymentRow {
  id: string;
  status: string;
  deadline_at: Date;
  expired_at: Date | null;
  db_now: Date;
  closed: boolean;
  submitted: number;
  total: number;
}

export interface ProofAcceptance {
  readonly accepting: boolean;
  readonly reason: 'PAYMENT_NOT_ACCEPTING_PROOF' | 'PROOF_PENDING_REVIEW' | 'PROOF_LIMIT' | null;
}

/**
 * Apakah payment menerima bukti baru (10 §4.1 butir 3): `PENDING` sebelum batas waktu, atau
 * `EXPIRED` yang masih dalam jendela late payment dan belum tertutup (S5b, §2.5).
 */
export function proofAcceptance(p: {
  status: string;
  deadlineAt: Date;
  submitted: number;
  total: number;
  now: Date;
  /** Payment `EXPIRED`: jendela late payment masih terbuka dan belum tertutup. */
  lateOpen?: boolean;
}): ProofAcceptance {
  // Bukti yang masih diperiksa diberi pesan sendiri (payment-nya UNDER_REVIEW).
  if (p.submitted > 0) return { accepting: false, reason: 'PROOF_PENDING_REVIEW' };
  const pendingOpen = p.status === 'PENDING' && p.deadlineAt.getTime() > p.now.getTime();
  const lateOk = p.status === 'EXPIRED' && p.lateOpen === true;
  if (!pendingOpen && !lateOk) {
    return { accepting: false, reason: 'PAYMENT_NOT_ACCEPTING_PROOF' };
  }
  if (p.total >= PROOF_LIMIT) return { accepting: false, reason: 'PROOF_LIMIT' };
  return { accepting: true, reason: null };
}

function rejectAcceptance(cid: string, reason: NonNullable<ProofAcceptance['reason']>): never {
  if (reason === 'PAYMENT_NOT_ACCEPTING_PROOF') {
    throw new AppError(
      'INVALID_STATE_TRANSITION',
      'Pesanan ini tidak menerima bukti transfer saat ini',
      cid,
      { reason },
    );
  }
  throw new AppError(
    'VALIDATION_FAILED',
    reason === 'PROOF_LIMIT'
      ? 'Batas jumlah bukti untuk pesanan ini sudah tercapai'
      : 'Bukti sebelumnya masih diperiksa',
    cid,
    { reason },
  );
}

async function readPayment(
  tx: PoolClient,
  orderId: string,
  lock: boolean,
): Promise<PaymentRow | undefined> {
  const { rows } = await tx.query<PaymentRow>(
    `SELECT p.id, p.status, p.deadline_at, p.expired_at, now() AS db_now,
            EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = p.id
                     AND r.reason IN ${CLOSING_REFUND_SQL}) AS closed,
            (SELECT count(*)::int FROM payment_proofs x
              WHERE x.payment_id = p.id AND x.status = 'SUBMITTED') AS submitted,
            (SELECT count(*)::int FROM payment_proofs x WHERE x.payment_id = p.id) AS total
       FROM payments p WHERE p.order_id = $1${lock ? ' FOR UPDATE OF p' : ''}`,
    [orderId],
  );
  return rows[0];
}

/** Rencana unggah: perbedaan varian customer (token) dan staf (session) — 10 §4.1, §7.3. */
interface UploadPlan {
  readonly tenantId: string;
  readonly companyId: string;
  readonly correlationId: string;
  readonly store: ObjectStore;
  readonly at?: Date;
  readonly orderId: string;
  readonly idempotencyKey: string;
  /** Field hash permintaan selain order dan SHA-256 (pembeda varian). */
  readonly hashScope: Record<string, string>;
  readonly uploader:
    { readonly kind: 'CUSTOMER' } | { readonly kind: 'USER'; readonly userId: string };
  readonly read: <T>(fn: (tx: PoolClient) => Promise<T>) => Promise<T>;
  readonly write: <T>(fn: (tx: PoolClient) => Promise<T>) => Promise<T>;
  /** Lock order lewat modul order (10 §1); `false` bila order tidak cocok lagi. */
  readonly lockOrder: (tx: PoolClient) => Promise<boolean>;
  readonly readBody: () => Promise<Buffer>;
}

export async function uploadGuestProof(
  call: GuestProofUploadCall,
  input: GuestProofUploadInput,
): Promise<ProofUploadResult> {
  const cid = call.correlationId;
  const notFound = () => new AppError('NOT_FOUND', 'Pesanan tidak ditemukan', cid);
  const token = input.orderToken;
  if (typeof token !== 'string' || !ORDER_TOKEN_RE.test(token)) throw notFound();
  const tokenHash = hashOrderToken(token);
  return uploadCustomerProof(call, input, (tx, lock) =>
    findOrderIdByAccessToken(tx, tokenHash, call.site.storefrontId, lock),
  );
}

/** Unggah bukti dari akun (`18` §6.2): sesi dan nomor order menggantikan token. */
export async function uploadAccountProof(
  call: GuestProofUploadCall,
  session: CustomerSession,
  input: Omit<GuestProofUploadInput, 'orderToken'> & { readonly orderNumber: unknown },
): Promise<ProofUploadResult> {
  return uploadCustomerProof(call, input, (tx, lock) =>
    findAccountOrderId(tx, call, session, input.orderNumber, lock),
  );
}

async function uploadCustomerProof(
  call: GuestProofUploadCall,
  input: Omit<GuestProofUploadInput, 'orderToken'>,
  findOrder: (tx: PoolClient, lock: boolean) => Promise<string | null>,
): Promise<ProofUploadResult> {
  const cid = call.correlationId;
  const idempotencyKey = parseIdempotencyKey(input.idempotencyKey, cid);

  // 0. Read-only: bukti akses → order (sebelum body dibaca).
  const orderId = await withStorefrontContext(call.pool, call.site, cid, (tx) =>
    findOrder(tx, false),
  );
  if (orderId === null) throw new AppError('NOT_FOUND', 'Pesanan tidak ditemukan', cid);
  input.beforeBody?.(orderId);
  return uploadProof({
    tenantId: call.site.tenantId,
    companyId: call.site.companyId,
    correlationId: cid,
    store: call.store,
    ...(call.at === undefined ? {} : { at: call.at }),
    orderId,
    idempotencyKey,
    hashScope: { storefrontId: call.site.storefrontId },
    uploader: { kind: 'CUSTOMER' },
    read: (fn) => withStorefrontContext(call.pool, call.site, cid, fn),
    write: (fn) => withStorefrontWriteContext(call.pool, call.site, cid, fn),
    lockOrder: async (tx) => (await findOrder(tx, true)) === orderId,
    readBody: input.readBody,
  });
}

export interface StaffProofUploadCall extends DomainCall {
  readonly store: ObjectStore;
  readonly at?: Date;
}

export interface StaffProofUploadInput {
  readonly orderId: unknown;
  readonly idempotencyKey: unknown;
  /**
   * Batas laju per pengguna (ADR-0048), dipanggil setelah konteks dan permission sah, sebelum
   * order dicari dan body dibaca.
   */
  readonly beforeLookup?: (userId: string) => void;
  readonly readBody: () => Promise<Buffer>;
}

/**
 * Unggah bukti oleh staf (session admin, `10` §7.3): permission `payment.proof.review`, order
 * dicari di bawah RLS company konteks (company lain → NOT_FOUND), `uploaded_by = 'USER'`.
 * Operasi idempotency sama dengan varian customer; aturan isi, ukuran, dan batas sama (§4.1).
 */
export async function uploadStaffProof(
  call: StaffProofUploadCall,
  input: StaffProofUploadInput,
): Promise<ProofUploadResult> {
  const scope = requireCompanyScope(call.ctx);
  requirePermission(call.ctx, 'payment.proof.review');
  const cid = scope.correlationId;
  const notFound = () => new AppError('NOT_FOUND', 'Pesanan tidak ditemukan', cid);
  if (typeof input.orderId !== 'string' || !isUuid(input.orderId)) throw notFound();
  const idempotencyKey = parseIdempotencyKey(input.idempotencyKey, cid);
  const orderId = input.orderId.toLowerCase();
  input.beforeLookup?.(scope.userId);
  const run = <T>(fn: (tx: PoolClient) => Promise<T>) =>
    withResolvedContext(call.pool, call.ctx, fn);
  const found = await run((tx) => getOrderForPayment(tx, orderId));
  if (found === null) throw notFound();
  return uploadProof({
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    correlationId: cid,
    store: call.store,
    ...(call.at === undefined ? {} : { at: call.at }),
    orderId,
    idempotencyKey,
    hashScope: { companyId: scope.companyId, userId: scope.userId },
    uploader: { kind: 'USER', userId: scope.userId },
    read: run,
    write: run,
    lockOrder: async (tx) => {
      await lockOrder(tx, orderId, cid);
      return true;
    },
    readBody: input.readBody,
  });
}

export function parseIdempotencyKey(value: unknown, cid: string): string {
  if (typeof value !== 'string' || !isUuid(value)) {
    throw new AppError('VALIDATION_FAILED', 'Idempotency-Key harus berupa UUID', cid, {
      field: 'Idempotency-Key',
    });
  }
  return value.toLowerCase();
}

async function uploadProof(plan: UploadPlan): Promise<ProofUploadResult> {
  const cid = plan.correlationId;
  const notFound = () => new AppError('NOT_FOUND', 'Pesanan tidak ditemukan', cid);
  const now = () => plan.at ?? new Date();
  const { orderId, idempotencyKey } = plan;
  const operation = operationFor(orderId);
  const pre = await plan.read(async (tx) => {
    const { rows: done } = await tx.query<{
      request_hash: string;
      response_body: ProofUploadResult;
    }>(
      `SELECT request_hash, response_body FROM idempotency_records
        WHERE tenant_id = $1 AND operation = $2 AND idempotency_key = $3
          AND status = 'COMPLETED' AND expires_at > now()`,
      [plan.tenantId, operation, idempotencyKey],
    );
    const p = await readPayment(tx, orderId, false);
    if (p === undefined) throw notFound();
    if (done[0] !== undefined) return { paymentId: p.id, done: done[0] };
    const windowDays = (await readPaymentParameters(tx)).latePaymentWindowDays;
    const acc = proofAcceptance({
      status: p.status,
      deadlineAt: p.deadline_at,
      submitted: p.submitted,
      total: p.total,
      now: now(),
      lateOpen: !p.closed && lateWindowOpen(p.expired_at, windowDays, p.db_now),
    });
    if (!acc.accepting) rejectAcceptance(cid, acc.reason ?? 'PAYMENT_NOT_ACCEPTING_PROOF');
    return { paymentId: p.id, done: null };
  });

  // 1–2. Body, hash permintaan, replay.
  const bytes = await plan.readBody();
  const sha256 = sha256Hex(bytes);
  const hash = requestHash({ ...plan.hashScope, orderId, sha256 });
  if (pre.done !== null) {
    if (pre.done.request_hash === hash) return pre.done.response_body;
    throw new AppError(
      'IDEMPOTENCY_CONFLICT',
      'Kunci idempotency dipakai ulang dengan file berbeda',
      cid,
      { operation: 'payment.proof.upload' },
    );
  }
  if (bytes.length === 0 || bytes.length > PROOF_MAX_BYTES) {
    throw new AppError('VALIDATION_FAILED', 'Ukuran file 1 byte – 5 MiB', cid, {
      reason: 'FILE_SIZE',
    });
  }
  const contentType = detectProofContentType(bytes);
  if (contentType === null) {
    throw new AppError('VALIDATION_FAILED', 'File harus JPG, PNG, atau PDF', cid, {
      reason: 'FILE_TYPE',
    });
  }
  const proofId = uuidv7();
  const paymentId = pre.paymentId;
  const key = proofObjectKey({
    tenantId: plan.tenantId,
    companyId: plan.companyId,
    paymentId,
    proofId,
  });
  await plan.store.put(key, bytes, contentType);
  const userId = plan.uploader.kind === 'USER' ? plan.uploader.userId : null;

  // 3. Transaksi.
  let stored = false;
  try {
    const result = await plan.write(async (tx) => {
      await tx.query(`SET LOCAL lock_timeout = '3s'`);
      const claim = {
        tenantId: plan.tenantId,
        companyId: plan.companyId,
        operation,
        idempotencyKey,
        requestHash: hash,
      };
      const outcome = await claimIdempotencyKey(tx, claim, cid);
      if (outcome.kind === 'REPLAY') {
        return outcome.record.responseBody as ProofUploadResult;
      }
      // Lock order lewat modul order (10 §1), lalu payment.
      if (!(await plan.lockOrder(tx))) throw notFound();
      const p = await readPayment(tx, orderId, true);
      if (p === undefined || p.id !== paymentId) throw notFound();
      const windowDays = (await readPaymentParameters(tx)).latePaymentWindowDays;
      const acc = proofAcceptance({
        status: p.status,
        deadlineAt: p.deadline_at,
        submitted: p.submitted,
        total: p.total,
        now: now(),
        lateOpen: !p.closed && lateWindowOpen(p.expired_at, windowDays, p.db_now),
      });
      if (!acc.accepting) rejectAcceptance(cid, acc.reason ?? 'PAYMENT_NOT_ACCEPTING_PROOF');
      await tx.query(
        `INSERT INTO payment_proofs (id, tenant_id, company_id, payment_id, object_key, sha256,
            content_type, size_bytes, uploaded_by, uploaded_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          proofId,
          plan.tenantId,
          plan.companyId,
          paymentId,
          key,
          sha256,
          contentType,
          bytes.length,
          plan.uploader.kind,
          userId,
        ],
      );
      // Payment EXPIRED (late payment) tetap EXPIRED; PENDING → UNDER_REVIEW (10 §4.1).
      const nextStatus = p.status === 'EXPIRED' ? 'EXPIRED' : 'UNDER_REVIEW';
      if (nextStatus === 'UNDER_REVIEW') {
        await tx.query(
          `UPDATE payments SET status = 'UNDER_REVIEW', under_review_since = now(),
              updated_at = now()
            WHERE id = $1`,
          [paymentId],
        );
      }
      await tx.query(
        `INSERT INTO payment_events (id, tenant_id, company_id, payment_id, event_type,
            from_status, to_status, actor_type, actor_id, data)
         VALUES ($1, $2, $3, $4, 'PROOF_SUBMITTED', $5, $6, $7, $8, $9)`,
        [
          uuidv7(),
          plan.tenantId,
          plan.companyId,
          paymentId,
          p.status,
          nextStatus,
          userId === null ? 'CUSTOMER' : 'USER',
          userId,
          JSON.stringify({ proofId }),
        ],
      );
      await appendEvent(tx, {
        eventId: uuidv7(),
        eventName: 'payment.proof_uploaded',
        occurredAt: new Date(),
        tenantId: plan.tenantId,
        companyId: plan.companyId,
        aggregateType: 'payment',
        aggregateId: paymentId,
        correlationId: cid,
        idempotencyKey,
        actor:
          userId === null ? { type: 'SYSTEM', id: SYSTEM_ACTOR_ID } : { type: 'USER', id: userId },
        // Pengunggah staf tidak menerima `payment_proof_new` atas unggahannya sendiri (§7.1).
        payload: {
          paymentId,
          orderId,
          proofId,
          ...(userId === null ? {} : { uploadedByUserId: userId }),
        },
      });
      const out: ProofUploadResult = { proofId, paymentStatus: nextStatus };
      await recordIdempotentResult(tx, claim, 200, out);
      stored = true;
      return out;
    });
    if (!stored) await deleteQuietly(plan.store, key, cid);
    return result;
  } catch (error) {
    await deleteQuietly(plan.store, key, cid);
    throw mapProofError(error, cid);
  }
}

export async function deleteQuietly(store: ObjectStore, key: string, cid: string): Promise<void> {
  try {
    await store.delete(key);
  } catch {
    // 10 §3: dicatat untuk dibersihkan manual (rekonsiliasi object yatim S10).
    process.stderr.write(
      `${JSON.stringify({ level: 'warn', msg: 'storage.orphan', key, correlationId: cid })}\n`,
    );
  }
}

export function mapProofError(error: unknown, cid: string): unknown {
  if (error instanceof AppError) return error;
  const e = error as { code?: string; constraint?: string };
  if (e.constraint === 'payment_proofs_one_submitted_uq') {
    return new AppError('VALIDATION_FAILED', 'Bukti sebelumnya masih diperiksa', cid, {
      reason: 'PROOF_PENDING_REVIEW',
    });
  }
  if (e.constraint === 'payment_proofs_limit') {
    return new AppError('VALIDATION_FAILED', 'Batas jumlah bukti tercapai', cid, {
      reason: 'PROOF_LIMIT',
    });
  }
  if (e.code === '55P03' || e.code === '57014' || e.code === '40P01') {
    return new AppError('CONFLICT', 'Pesanan sedang diproses; coba lagi', cid);
  }
  return error;
}
