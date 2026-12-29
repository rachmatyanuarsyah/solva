/**
 * Refund sebelum handover — kontrak R1a `12` (S9, FR-018, FR-082, FR-086, DEC-R1A-52–61).
 *
 * Urutan lock (`12` §1): order (lewat `order/`) → payment → refund → periode dan kebijakan →
 * mapping → counter jurnal. Nomor rekening customer hanya keluar lewat `refundDestination`; tidak
 * pernah ditulis ke audit, event, outbox, atau `idempotency_records`.
 */
import type { PoolClient } from 'pg';
import { AppError, forbidden, isUuid, uuidv7 } from '@solva/shared';
import { getCashBankAccount, listReceiptBankAccounts } from '../accounting/admin.js';
import type { ReceiptBankAccount } from '../accounting/admin.js';
import { invoicedDepositTotal } from '../accounting/invoices.js';
import { lockJournalMappings, postSystemJournal } from '../accounting/journal.js';
import type { JournalSide, SystemJournalLine } from '../accounting/journal.js';
import { resolvePeriod } from '../accounting/periods.js';
import { writeAudit } from '../audit/audit.js';
import type { AuditSnapshot } from '../audit/audit.js';
import type { AuditAction } from '../audit/audit.js';
import {
  FieldErrors,
  NEXT_VERSION,
  checkInstant,
  checkUuid,
  mapDatabaseError,
  requireCompanyScope,
  requirePermission,
  runMutation,
  runQuery,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall, PendingEvent } from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import type { RequestContext } from '../context/resolve.js';
import { VALUE_SCALE, formatScaled, parseScaled } from '../inventory/decimal.js';
import { companyToday } from '../inventory/doc-common.js';
import {
  findOrderIdsByNumberPrefix,
  getOrderNumbers,
  getOrderRefundState,
  lockOrder,
  recordOrderShippingRefunded,
} from '../order/payment-ops.js';
import type { OrderRefundState } from '../order/payment-ops.js';
import { countActivePermissionHolders, userNames } from '../rbac/enforce.js';
import { insertPaymentEvent, paymentClosed } from './lifecycle.js';
import { readShippingBasis, resolveRefundShares } from './refund-shares.js';
import { maskSenderName } from './review.js';

const READ = 'refund.read';
const APPROVE = 'refund.approve';
const PAY = 'refund.markPaid';
const ONE = 10n ** BigInt(VALUE_SCALE);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER_RE = /^[A-Z0-9-]{1,32}$/;
const ACCOUNT_RE = /^[0-9]{5,34}$/;
const CONTROL_RE = /\p{Cc}/u;
const v4 = (t: string): bigint => parseScaled(t, VALUE_SCALE) ?? 0n;
const money = (n: bigint): string => formatScaled(n, VALUE_SCALE);
const abs = (n: bigint): bigint => (n < 0n ? -n : n);

export const REFUND_STATUSES = ['REQUESTED', 'APPROVED', 'PAID', 'FAILED'] as const;
export type RefundStatus = (typeof REFUND_STATUSES)[number];

interface RefundRow {
  id: string;
  order_id: string;
  payment_id: string;
  amount: string;
  shipping_amount: string | null;
  reason: string;
  status: RefundStatus;
  created_actor_type: string;
  created_by_user_id: string | null;
  created_at: Date;
  destination_id: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  approval_flag: string | null;
  approval_journal_id: string | null;
  transferred_on: string | null;
  proof_id: string | null;
  paid_by: string | null;
  paid_at: Date | null;
  payment_flag: string | null;
  payment_journal_id: string | null;
  failure_reason: string | null;
  updated_at: Date;
}

const COLUMNS = `id, order_id, payment_id, amount::text, shipping_amount::text, reason, status,
  created_actor_type, created_by_user_id, created_at, destination_id, approved_by, approved_at,
  approval_flag, approval_journal_id, to_char(transferred_on, 'YYYY-MM-DD') AS transferred_on,
  proof_id, paid_by, paid_at, payment_flag, payment_journal_id, failure_reason, updated_at`;

interface DestinationRow {
  id: string;
  version: number;
  bank_name: string;
  account_number: string;
  account_holder: string;
  set_by: string;
  created_at: Date;
}

const companyWide = (ctx: RequestContext, key: string): boolean =>
  ctx.permissions.has(`${key}@TENANT`) || ctx.permissions.has(`${key}@COMPANY`);

const notFound = (cid: string): AppError =>
  new AppError('NOT_FOUND', 'Refund tidak ditemukan', cid);

/** Rekening lengkap dan berkas bukti: pembayar atau penyetuju (`12` §3, DEC-R1A-58). */
export function requireRefundOperator(ctx: RequestContext, correlationId: string): void {
  if (!companyWide(ctx, PAY) && !companyWide(ctx, APPROVE))
    throw forbidden(correlationId, 'Tidak berhak melakukan tindakan ini');
}

async function readRefund(tx: PoolClient, id: string, lock: boolean): Promise<RefundRow | null> {
  const { rows } = await tx.query<RefundRow>(
    `SELECT ${COLUMNS} FROM refunds WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [id],
  );
  return rows[0] ?? null;
}

/** Rekening terbaru (`version` tertinggi, `12` §2.2). */
async function latestDestination(tx: PoolClient, refundId: string): Promise<DestinationRow | null> {
  const { rows } = await tx.query<DestinationRow>(
    `SELECT id, version, bank_name, account_number, account_holder, set_by, created_at
       FROM refund_destinations WHERE refund_id = $1 ORDER BY version DESC LIMIT 1`,
    [refundId],
  );
  return rows[0] ?? null;
}

function assertVersion(row: RefundRow, expected: string, cid: string): void {
  if (row.updated_at.toISOString() !== new Date(expected).toISOString()) {
    throw new AppError('CONFLICT', 'Refund sudah diubah; muat ulang', cid, {
      reason: 'STALE_REFUND',
    });
  }
}

function assertStatus(row: RefundRow, allowed: readonly RefundStatus[], cid: string): void {
  if (allowed.includes(row.status)) return;
  throw new AppError('INVALID_STATE_TRANSITION', 'Status refund tidak mengizinkan aksi ini', cid, {
    reason: 'REFUND_STATE',
  });
}

function samePerson(cid: string, message: string): AppError {
  return new AppError('FORBIDDEN', message, cid, { reason: 'SAME_PERSON' });
}

// ---------------------------------------------------------------------------
// Aturan dua orang (`12` §4.1, DEC-R1A-52, DEC-R1A-55)
// ---------------------------------------------------------------------------

type PersonCheck = 'OK' | 'SELF_APPROVED' | 'SAME_PERSON';

async function checkApprover(
  tx: PoolClient,
  scope: CompanyScope,
  input: { readonly createdBy: string | null; readonly setBy: string },
): Promise<PersonCheck> {
  const me = scope.userId;
  if (me !== input.createdBy && me !== input.setBy) return 'OK';
  // Pembuat: hanya bila satu-satunya pemegang. Pengisi: pemegang lain hanya pembuat.
  const exclude = me === input.createdBy || input.createdBy === null ? [me] : [me, input.createdBy];
  const others = await countActivePermissionHolders(
    tx,
    scope.tenantId,
    scope.companyId,
    APPROVE,
    exclude,
  );
  return others === 0 ? 'SELF_APPROVED' : 'SAME_PERSON';
}

async function checkPayer(
  tx: PoolClient,
  scope: CompanyScope,
  input: {
    readonly createdBy: string | null;
    readonly approvedBy: string | null;
    readonly setBy: string | null;
  },
): Promise<PersonCheck> {
  const me = scope.userId;
  if (me !== input.approvedBy) return 'OK';
  if (input.createdBy !== null && input.approvedBy !== input.setBy) return 'OK';
  const others = await countActivePermissionHolders(tx, scope.tenantId, scope.companyId, PAY, [me]);
  return others === 0 ? 'SELF_APPROVED' : 'SAME_PERSON';
}

// ---------------------------------------------------------------------------
// Porsi ongkir dan sisa pembulatan (`12` §2.4, §4)
// ---------------------------------------------------------------------------

interface ApprovalAmounts {
  readonly amount: bigint;
  readonly shipping: bigint;
  /** Sisa pembulatan deposit order, bertanda (|sisa| < Rp1). */
  readonly rounding: bigint;
  /** Porsi yang belum tersimpan (refund lama atau titipan yang tadinya belum lengkap). */
  readonly missing: ReadonlyMap<string, bigint>;
}

/** Nilai P-04 refund ini; dipakai persetujuan (di bawah lock) dan pratinjaunya. */
async function approvalAmounts(
  tx: PoolClient,
  scope: CompanyScope,
  input: { readonly refund: RefundRow; readonly order: OrderRefundState },
): Promise<ApprovalAmounts> {
  const { refund, order } = input;
  const cid = scope.correlationId;
  const basis = await readShippingBasis(tx, scope, {
    orderId: refund.order_id,
    paymentId: refund.payment_id,
  });
  if (basis.collected !== basis.allocated) {
    throw new AppError('INTERNAL_ERROR', 'Titipan ongkir pesanan belum lengkap', cid, {
      reason: 'PASS_THROUGH_MISMATCH',
    });
  }
  const { rows } = await tx.query<{
    id: string;
    reason: string;
    amount: string;
    shipping_amount: string | null;
    approval_journal_id: string | null;
  }>(
    `SELECT id, reason, amount::text, shipping_amount::text, approval_journal_id FROM refunds
      WHERE order_id = $1 AND status <> 'CANCELLED' ORDER BY created_at, id`,
    [refund.order_id],
  );
  const all = rows.map((r) => ({
    id: r.id,
    reason: r.reason,
    amount: v4(r.amount),
    shipping: r.shipping_amount === null ? null : v4(r.shipping_amount),
  }));
  const shares = resolveRefundShares(all, {
    collected: basis.collected,
    allLinesCancelled: order.allLinesCancelled,
  });
  const share = (id: string): bigint => shares.get(id) as bigint;
  if (all.some((r) => share(r.id) < 0n || share(r.id) > r.amount)) {
    throw new AppError('INTERNAL_ERROR', 'Porsi ongkir refund tidak sah', cid, {
      reason: 'PASS_THROUGH_MISMATCH',
    });
  }

  // Sisa pembulatan: order ditutup dan tidak ada refund lain yang menunggu persetujuan pertama.
  const closed =
    order.goodsClosed ||
    (order.status === 'EXPIRED' && (await paymentClosed(tx, refund.payment_id)));
  const waiting = rows.some((r) => r.id !== refund.id && r.approval_journal_id === null);
  let rounding = 0n;
  if (closed && !waiting) {
    const deposit = basis.received - basis.allocated;
    const refunded = all.reduce((a, r) => a + r.amount - share(r.id), 0n);
    rounding = deposit - (await invoicedDepositTotal(tx, refund.order_id)) - refunded;
    if (abs(rounding) >= ONE) {
      throw new AppError('INTERNAL_ERROR', 'Sisa deposit order melebihi pembulatan', cid, {
        reason: 'ROUNDING_EXCEEDED',
      });
    }
  }
  return {
    amount: v4(refund.amount),
    shipping: share(refund.id),
    rounding,
    missing: new Map(all.filter((r) => r.shipping === null).map((r) => [r.id, share(r.id)])),
  };
}

/** Porsi `CUSTOMER_DEPOSIT` di P-04, bertanda (`15` §2 `refunds.deposit_amount`). */
const refundedDeposit = (a: ApprovalAmounts): bigint => a.amount - a.shipping + a.rounding;

function approvalLines(a: ApprovalAmounts): SystemJournalLine[] {
  const side = (n: bigint, positive: JournalSide): JournalSide =>
    n >= 0n ? positive : positive === 'DEBIT' ? 'CREDIT' : 'DEBIT';
  const deposit = refundedDeposit(a);
  return [
    { purpose: 'CUSTOMER_DEPOSIT', side: side(deposit, 'DEBIT'), amount: money(abs(deposit)) },
    { purpose: 'SHIPPING_PASS_THROUGH', side: 'DEBIT', amount: money(a.shipping) },
    { purpose: 'REFUND_PAYABLE', side: 'CREDIT', amount: money(a.amount) },
    {
      purpose: 'ROUNDING_DIFFERENCE',
      side: side(a.rounding, 'CREDIT'),
      amount: money(abs(a.rounding)),
    },
  ].filter((l) => v4(l.amount) > 0n) as SystemJournalLine[];
}

// ---------------------------------------------------------------------------
// Baca
// ---------------------------------------------------------------------------

export interface RefundListItem {
  readonly id: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly amount: string;
  readonly reason: string;
  readonly status: RefundStatus;
  readonly hasDestination: boolean;
  readonly createdAt: string;
}

export interface RefundListPage {
  readonly items: readonly RefundListItem[];
  readonly nextCursor: string | null;
}

export interface RefundListInput {
  /** `OPEN` (default) = belum `PAID`, terlama dulu. `ALL`/`PAID` terbaru dulu. */
  readonly status?: unknown;
  readonly orderNumber?: unknown;
  readonly orderId?: unknown;
  readonly cursor?: unknown;
  readonly limit?: unknown;
}

const LIST_STATUSES: ReadonlySet<unknown> = new Set(['OPEN', 'ALL', ...REFUND_STATUSES]);

function decodeCursor(raw: unknown): [string, string] | null {
  if (typeof raw !== 'string' || raw.length > 200) return null;
  const [at, id, ...rest] = Buffer.from(raw, 'base64url').toString('utf8').split('|');
  if (at === undefined || id === undefined || rest.length > 0) return null;
  return /^\d{4}-\d{2}-\d{2}T[\d:.]{8,15}Z$/.test(at) && !Number.isNaN(Date.parse(at)) && isUuid(id)
    ? [at, id]
    : null;
}

export function listRefunds(call: DomainCall, input: RefundListInput): Promise<RefundListPage> {
  const limit = input.limit === undefined ? 50 : (input.limit as number);
  const status = (input.status ?? 'OPEN') as 'OPEN' | 'ALL' | RefundStatus;
  const cursor = input.cursor === undefined ? null : decodeCursor(input.cursor);
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      let orderIds: string[] | null =
        input.orderNumber === undefined
          ? null
          : await findOrderIdsByNumberPrefix(tx, input.orderNumber as string, scope.correlationId);
      if (typeof input.orderId === 'string') {
        const id = input.orderId.toLowerCase();
        orderIds = orderIds === null || orderIds.includes(id) ? [id] : [];
      }
      if (orderIds?.length === 0) return { items: [], nextCursor: null };
      // Antrean kerja terlama dulu; riwayat terbaru dulu.
      const asc = status !== 'ALL' && status !== 'PAID';
      const { rows } = await tx.query<{
        id: string;
        order_id: string;
        amount: string;
        reason: string;
        status: RefundStatus;
        has_destination: boolean;
        created_at: Date;
        at: string;
      }>(
        `SELECT r.id, r.order_id, r.amount::text, r.reason, r.status, r.created_at,
                to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
                EXISTS (SELECT 1 FROM refund_destinations d
                         WHERE d.tenant_id = r.tenant_id AND d.company_id = r.company_id
                           AND d.refund_id = r.id) AS has_destination
           FROM refunds r
          WHERE r.tenant_id = $1 AND r.company_id = $2
            AND ${status === 'OPEN' ? `r.status <> 'PAID'` : status === 'ALL' ? 'true' : 'r.status = $6'}
            AND ($3::uuid[] IS NULL OR r.order_id = ANY($3))
            AND ($4::timestamptz IS NULL
                 OR (r.created_at, r.id) ${asc ? '>' : '<'} ($4::timestamptz, $5::uuid))
          ORDER BY r.created_at ${asc ? 'ASC' : 'DESC'}, r.id ${asc ? 'ASC' : 'DESC'}
          LIMIT ${String(limit + 1)}`,
        [
          scope.tenantId,
          scope.companyId,
          orderIds,
          cursor?.[0] ?? null,
          cursor?.[1] ?? null,
          ...(status === 'OPEN' || status === 'ALL' ? [] : [status]),
        ],
      );
      const page = rows.slice(0, limit);
      const numbers = await getOrderNumbers(tx, [...new Set(page.map((r) => r.order_id))]);
      const last = page.at(-1);
      return {
        items: page.map((r) => ({
          id: r.id,
          orderId: r.order_id,
          orderNumber: numbers.get(r.order_id) ?? '',
          amount: r.amount,
          reason: r.reason,
          status: r.status,
          hasDestination: r.has_destination,
          createdAt: r.created_at.toISOString(),
        })),
        nextCursor:
          rows.length > limit && last !== undefined
            ? Buffer.from(`${last.at}|${last.id}`).toString('base64url')
            : null,
      };
    },
    (errors) => {
      if (!LIST_STATUSES.has(status)) errors.add('status', 'Status tidak dikenal');
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        errors.add('limit', 'Bilangan bulat 1–100');
      if (
        input.orderNumber !== undefined &&
        (typeof input.orderNumber !== 'string' || !NUMBER_RE.test(input.orderNumber))
      )
        errors.add('orderNumber', 'Huruf besar/angka/-, maks 32');
      checkUuid(errors, 'orderId', input.orderId, true);
      if (input.cursor !== undefined && cursor === null) errors.add('cursor', 'Kursor tidak sah');
    },
  );
}

/** Aksi yang tersedia bagi pemanggil; `reason` untuk teks di layar (`12` §7). */
export interface RefundActionState {
  readonly allowed: boolean;
  readonly reason:
    | 'STATE'
    | 'PERMISSION'
    | 'DESTINATION_REQUIRED'
    | 'SAME_PERSON'
    /** Titipan ongkir order belum lengkap (`12` §2.4). */
    | 'PASS_THROUGH_MISMATCH'
    | null;
  /** Diizinkan sebagai satu-satunya pemegang hak; dicatat `SELF_APPROVED`. */
  readonly selfApproved: boolean;
}

export interface MaskedDestination {
  readonly id: string;
  readonly bankName: string;
  readonly accountNumberLast4: string;
  readonly accountHolderMasked: string;
  readonly setBy: string;
  readonly setByName: string;
  readonly setAt: string;
}

export interface RefundDetail {
  readonly id: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly paymentId: string;
  readonly amount: string;
  /** `null` bila titipan order belum lengkap (`12` §2.4). */
  readonly shippingAmount: string | null;
  readonly reason: string;
  readonly status: RefundStatus;
  readonly createdActorType: string;
  readonly createdByName: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Rekening terbaru, disamarkan. */
  readonly destination: MaskedDestination | null;
  readonly approvedByName: string | null;
  readonly approvedAt: string | null;
  readonly paidByName: string | null;
  readonly paidAt: string | null;
  readonly transferredOn: string | null;
  readonly failureReason: string | null;
  /** Dampak jurnal P-04 bila disetujui sekarang; `null` setelah persetujuan pertama. */
  readonly approvalImpact: {
    readonly deposit: string;
    readonly shipping: string;
    readonly payable: string;
    readonly rounding: string;
  } | null;
  readonly proofs: readonly {
    readonly id: string;
    readonly contentType: string;
    readonly sizeBytes: number;
    readonly uploadedAt: string;
    /** Diunggah sejak persetujuan terakhir, jadi dapat dipakai membayar. */
    readonly current: boolean;
    readonly used: boolean;
  }[];
  readonly events: readonly {
    readonly type: string;
    readonly fromStatus: string | null;
    readonly toStatus: string | null;
    readonly actorName: string | null;
    readonly reason: string | null;
    readonly occurredAt: string;
  }[];
  readonly actions: {
    readonly setDestination: RefundActionState;
    readonly approve: RefundActionState;
    readonly markPaid: RefundActionState;
    readonly markFailed: RefundActionState;
    /** Membuka rekening lengkap dan berkas bukti. */
    readonly viewSensitive: boolean;
  };
  /** Rekening sumber untuk form bayar; kosong tanpa hak bayar. */
  readonly bankAccounts: readonly ReceiptBankAccount[];
}

function maskDestination(d: DestinationRow, setByName: string): MaskedDestination {
  return {
    id: d.id,
    bankName: d.bank_name,
    accountNumberLast4: d.account_number.slice(-4),
    accountHolderMasked: maskSenderName(d.account_holder),
    setBy: d.set_by,
    setByName,
    setAt: d.created_at.toISOString(),
  };
}

const action = (reason: RefundActionState['reason'], selfApproved = false): RefundActionState => ({
  allowed: reason === null,
  reason,
  selfApproved,
});

export function getRefund(call: DomainCall, input: { refundId?: unknown }): Promise<RefundDetail> {
  return runQuery(
    call,
    READ,
    (tx, scope) => loadDetail(tx, scope, call.ctx, (input.refundId as string).toLowerCase()),
    (errors) => checkUuid(errors, 'refundId', input.refundId),
  );
}

async function loadDetail(
  tx: PoolClient,
  scope: CompanyScope,
  ctx: RequestContext,
  id: string,
): Promise<RefundDetail> {
  const cid = scope.correlationId;
  const r = await readRefund(tx, id, false);
  if (r === null) throw notFound(cid);
  const order = await getOrderRefundState(tx, r.order_id);
  if (order === null) throw notFound(cid);
  const d = await latestDestination(tx, id);
  const { rows: proofs } = await tx.query<{
    id: string;
    content_type: string;
    size_bytes: number;
    created_at: Date;
    current: boolean;
  }>(
    `SELECT p.id, p.content_type, p.size_bytes, p.created_at,
            (r.approved_at IS NOT NULL AND p.created_at >= r.approved_at) AS current
       FROM refund_proofs p JOIN refunds r ON r.id = p.refund_id
      WHERE p.refund_id = $1 ORDER BY p.created_at, p.id`,
    [id],
  );
  const { rows: events } = await tx.query<{
    event_type: string;
    from_status: string | null;
    to_status: string | null;
    actor_id: string | null;
    reason: string | null;
    occurred_at: Date;
  }>(
    `SELECT event_type, from_status, to_status, actor_id, reason, occurred_at
       FROM refund_events WHERE refund_id = $1 ORDER BY occurred_at, id`,
    [id],
  );
  const names = await userNames(tx, [
    r.created_by_user_id,
    r.approved_by,
    r.paid_by,
    d?.set_by ?? null,
    ...events.map((e) => e.actor_id),
  ]);
  const name = (u: string | null): string | null => (u === null ? null : (names.get(u) ?? ''));

  let shipping = r.shipping_amount;
  let impact: RefundDetail['approvalImpact'] = null;
  if (r.approval_journal_id === null) {
    try {
      const a = await approvalAmounts(tx, scope, { refund: r, order });
      shipping = money(a.shipping);
      impact = {
        deposit: money(a.amount - a.shipping + a.rounding),
        shipping: money(a.shipping),
        payable: money(a.amount),
        rounding: money(a.rounding),
      };
    } catch (e) {
      // Titipan belum lengkap: halaman tetap terbuka, persetujuan menolak dengan alasannya.
      if (!(e instanceof AppError)) throw e;
    }
  }

  const canPay = companyWide(ctx, PAY);
  const canApprove = companyWide(ctx, APPROVE);
  const beforeApproval = r.status === 'REQUESTED' || r.status === 'FAILED';
  let approve: RefundActionState;
  if (!beforeApproval) approve = action('STATE');
  else if (!canApprove) approve = action('PERMISSION');
  else if (d === null) approve = action('DESTINATION_REQUIRED');
  else if (r.approval_journal_id === null && impact === null)
    approve = action('PASS_THROUGH_MISMATCH');
  else {
    const c = await checkApprover(tx, scope, { createdBy: r.created_by_user_id, setBy: d.set_by });
    approve = action(c === 'SAME_PERSON' ? c : null, c === 'SELF_APPROVED');
  }
  let markPaid: RefundActionState;
  if (r.status !== 'APPROVED') markPaid = action('STATE');
  else if (!canPay) markPaid = action('PERMISSION');
  else {
    const c = await checkPayer(tx, scope, {
      createdBy: r.created_by_user_id,
      approvedBy: r.approved_by,
      setBy: d?.set_by ?? null,
    });
    markPaid = action(c === 'SAME_PERSON' ? c : null, c === 'SELF_APPROVED');
  }

  return {
    id: r.id,
    orderId: r.order_id,
    orderNumber: (await getOrderNumbers(tx, [r.order_id])).get(r.order_id) ?? '',
    paymentId: r.payment_id,
    amount: r.amount,
    shippingAmount: shipping,
    reason: r.reason,
    status: r.status,
    createdActorType: r.created_actor_type,
    createdByName: name(r.created_by_user_id),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    destination: d === null ? null : maskDestination(d, name(d.set_by) ?? ''),
    approvedByName: name(r.approved_by),
    approvedAt: r.approved_at?.toISOString() ?? null,
    paidByName: name(r.paid_by),
    paidAt: r.paid_at?.toISOString() ?? null,
    transferredOn: r.transferred_on,
    failureReason: r.failure_reason,
    approvalImpact: impact,
    proofs: proofs.map((p) => ({
      id: p.id,
      contentType: p.content_type,
      sizeBytes: p.size_bytes,
      uploadedAt: p.created_at.toISOString(),
      current: p.current,
      used: p.id === r.proof_id,
    })),
    events: events.map((e) => ({
      type: e.event_type,
      fromStatus: e.from_status,
      toStatus: e.to_status,
      actorName: name(e.actor_id),
      reason: e.reason,
      occurredAt: e.occurred_at.toISOString(),
    })),
    actions: {
      setDestination: action(!beforeApproval ? 'STATE' : canPay ? null : 'PERMISSION'),
      approve,
      markPaid,
      markFailed: action(r.status !== 'APPROVED' ? 'STATE' : canPay ? null : 'PERMISSION'),
      viewSensitive: canPay || canApprove,
    },
    bankAccounts: canPay && r.status === 'APPROVED' ? await listReceiptBankAccounts(tx) : [],
  };
}

// ---------------------------------------------------------------------------
// Tulis
// ---------------------------------------------------------------------------

async function audit(
  tx: PoolClient,
  scope: CompanyScope,
  name: AuditAction,
  refundId: string,
  before: AuditSnapshot | null,
  after: AuditSnapshot,
  flags: readonly string[] = [],
): Promise<void> {
  await writeAudit(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    actorType: 'USER',
    actorId: scope.userId,
    action: name,
    resourceType: 'refund',
    resourceId: refundId,
    before,
    after,
    flags,
    correlationId: scope.correlationId,
  });
}

async function insertRefundEvent(
  tx: PoolClient,
  scope: CompanyScope,
  input: {
    readonly refundId: string;
    readonly type: 'DESTINATION_SET' | 'STATUS';
    readonly from?: RefundStatus;
    readonly to?: RefundStatus;
    readonly reason?: string;
    readonly data?: Readonly<Record<string, unknown>>;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO refund_events (id, tenant_id, company_id, refund_id, event_type, from_status,
        to_status, actor_type, actor_id, reason, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'USER', $8, $9, $10)`,
    [
      uuidv7(),
      scope.tenantId,
      scope.companyId,
      input.refundId,
      input.type,
      input.from ?? null,
      input.to ?? null,
      scope.userId,
      input.reason ?? null,
      JSON.stringify(input.data ?? {}),
    ],
  );
}

export interface SetRefundDestinationInput {
  readonly refundId: string;
  readonly bankName: string;
  readonly accountNumber: string;
  readonly accountHolder: string;
  readonly expectedUpdatedAt: string;
}

export interface SetRefundDestinationResult {
  readonly refundId: string;
  readonly destinationId: string;
  readonly accountNumberLast4: string;
  readonly updatedAt: string;
}

const cleanText = (value: unknown): string =>
  typeof value === 'string' ? value.trim().replace(/ +/g, ' ') : '';

/**
 * `refund.setDestination` (`12` §3). Tanpa `idempotencyKey`: hash payload di
 * `idempotency_records` membuat nomor rekening dapat ditebak (DEC-R1A-61). `expectedUpdatedAt` di
 * bawah lock mencegah versi ganda. Hanya refund yang dikunci; tidak ada lock lain sesudahnya.
 */
export async function setRefundDestination(
  call: DomainCall,
  input: SetRefundDestinationInput,
): Promise<SetRefundDestinationResult> {
  const scope = requireCompanyScope(call.ctx);
  requirePermission(call.ctx, PAY);
  const cid = scope.correlationId;
  const errors = new FieldErrors();
  const bank = cleanText(input.bankName);
  const holder = cleanText(input.accountHolder);
  const number =
    typeof input.accountNumber === 'string' ? input.accountNumber.replace(/[ .-]/g, '') : '';
  checkUuid(errors, 'refundId', input.refundId);
  checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
  if ([...bank].length < 2 || [...bank].length > 60 || CONTROL_RE.test(bank))
    errors.add('bankName', '2–60 karakter');
  if (!ACCOUNT_RE.test(number)) errors.add('accountNumber', '5–34 angka');
  if ([...holder].length < 2 || [...holder].length > 120 || CONTROL_RE.test(holder))
    errors.add('accountHolder', '2–120 karakter');
  errors.throwIfAny(cid);
  try {
    return await withResolvedContext(call.pool, call.ctx, async (tx) => {
      await tx.query(`SET LOCAL lock_timeout = '5s'`);
      const r = await readRefund(tx, input.refundId.toLowerCase(), true);
      if (r === null) throw notFound(cid);
      assertStatus(r, ['REQUESTED', 'FAILED'], cid);
      assertVersion(r, input.expectedUpdatedAt, cid);
      const version = ((await latestDestination(tx, r.id))?.version ?? 0) + 1;
      const destinationId = uuidv7();
      await tx.query(
        `INSERT INTO refund_destinations (id, tenant_id, company_id, refund_id, version, bank_name,
            account_number, account_holder, set_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          destinationId,
          scope.tenantId,
          scope.companyId,
          r.id,
          version,
          bank,
          number,
          holder,
          scope.userId,
        ],
      );
      const { rows } = await tx.query<{ updated_at: Date }>(
        `UPDATE refunds SET updated_at = ${NEXT_VERSION} WHERE id = $1 RETURNING updated_at`,
        [r.id],
      );
      await insertRefundEvent(tx, scope, {
        refundId: r.id,
        type: 'DESTINATION_SET',
        data: { destinationId, version },
      });
      await audit(tx, scope, 'refund.destination_set', r.id, null, { destinationId, version });
      return {
        refundId: r.id,
        destinationId,
        accountNumberLast4: number.slice(-4),
        updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
      };
    });
  } catch (error) {
    return mapDatabaseError(error, cid);
  }
}

export interface RefundDestination {
  readonly destinationId: string;
  readonly bankName: string;
  readonly accountNumber: string;
  readonly accountHolder: string;
}

/** `refund.destination` — rekening lengkap terbaru; setiap panggilan diaudit (`12` §3). */
export async function refundDestination(
  call: DomainCall,
  input: { refundId?: unknown },
): Promise<RefundDestination> {
  const scope = requireCompanyScope(call.ctx);
  const cid = scope.correlationId;
  requireRefundOperator(call.ctx, cid);
  const errors = new FieldErrors();
  checkUuid(errors, 'refundId', input.refundId);
  errors.throwIfAny(cid);
  try {
    return await withResolvedContext(call.pool, call.ctx, async (tx) => {
      const r = await readRefund(tx, (input.refundId as string).toLowerCase(), false);
      if (r === null) throw notFound(cid);
      const d = await latestDestination(tx, r.id);
      if (d === null) throw new AppError('NOT_FOUND', 'Rekening tujuan belum diisi', cid);
      await audit(tx, scope, 'refund.destination_viewed', r.id, null, { destinationId: d.id });
      return {
        destinationId: d.id,
        bankName: d.bank_name,
        accountNumber: d.account_number,
        accountHolder: d.account_holder,
      };
    });
  } catch (error) {
    return mapDatabaseError(error, cid);
  }
}

/** Kunci order → payment → refund (`12` §1). */
async function lockForWrite(tx: PoolClient, scope: CompanyScope, refundId: string) {
  const cid = scope.correlationId;
  const pre = await readRefund(tx, refundId, false);
  if (pre === null) throw notFound(cid);
  const order = await lockOrder(tx, pre.order_id, cid);
  const { rows } = await tx.query<{ id: string; status: string; amount_received: string }>(
    `SELECT id, status, amount_received::text FROM payments WHERE id = $1 FOR UPDATE`,
    [pre.payment_id],
  );
  const refund = await readRefund(tx, refundId, true);
  if (refund === null) throw notFound(cid);
  return {
    order,
    payment: rows[0] as { id: string; status: string; amount_received: string },
    refund,
  };
}

const refundEvent = (name: 'refund.approved' | 'refund.paid', r: RefundRow): PendingEvent => ({
  eventName: name,
  aggregateType: 'refund',
  aggregateId: r.id,
  payload: { refundId: r.id, orderId: r.order_id, paymentId: r.payment_id, amount: r.amount },
});

export interface RefundWriteResult {
  readonly refundId: string;
  readonly status: RefundStatus;
  readonly updatedAt: string;
}

export interface ApproveRefundInput {
  readonly refundId: string;
  /** Rekening yang dilihat penyetuju. */
  readonly destinationId: string;
  readonly expectedUpdatedAt: string;
  readonly idempotencyKey: string;
}

/** `refund.approve` (`12` §4): dua orang, P-04 sekali, titipan `REFUNDED`. */
export function approveRefund(
  call: DomainCall,
  input: ApproveRefundInput,
): Promise<RefundWriteResult> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'refund.approve',
      permission: APPROVE,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      validate: (errors) => {
        checkUuid(errors, 'refundId', input.refundId);
        checkUuid(errors, 'destinationId', input.destinationId);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const { order, refund } = await lockForWrite(tx, scope, input.refundId.toLowerCase());
      assertStatus(refund, ['REQUESTED', 'FAILED'], cid);
      const destination = await latestDestination(tx, refund.id);
      if (destination === null) {
        throw new AppError('VALIDATION_FAILED', 'Isi rekening tujuan lebih dulu', cid, {
          reason: 'DESTINATION_REQUIRED',
        });
      }
      if (destination.id !== input.destinationId.toLowerCase()) {
        throw new AppError('CONFLICT', 'Rekening tujuan sudah diganti; periksa ulang', cid, {
          reason: 'DESTINATION_CHANGED',
        });
      }
      assertVersion(refund, input.expectedUpdatedAt, cid);
      const person = await checkApprover(tx, scope, {
        createdBy: refund.created_by_user_id,
        setBy: destination.set_by,
      });
      if (person === 'SAME_PERSON') {
        throw samePerson(
          cid,
          'Refund harus disetujui orang selain pembuatnya dan pengisi rekeningnya',
        );
      }
      const flag = person === 'SELF_APPROVED' ? person : null;

      let journalId = refund.approval_journal_id;
      let deposit: string | null = null;
      if (journalId === null) {
        const state = await getOrderRefundState(tx, refund.order_id);
        const a = await approvalAmounts(tx, scope, {
          refund,
          order: state as OrderRefundState,
        });
        deposit = money(refundedDeposit(a));
        for (const [id, share] of a.missing) {
          await tx.query(`UPDATE refunds SET shipping_amount = $2 WHERE id = $1`, [
            id,
            money(share),
          ]);
        }
        journalId = await postRefundJournal(tx, scope, {
          refundId: refund.id,
          purpose: 'P-04',
          description: `Refund disetujui ${order.orderNumber}`,
          lines: approvalLines(a),
        });
        if (a.shipping > 0n) {
          await recordOrderShippingRefunded(tx, scope, {
            orderId: refund.order_id,
            refundId: refund.id,
            amount: money(a.shipping),
          });
        }
      }
      // clock_timestamp: bukti yang diunggah sesudahnya selalu ≥ approved_at (`12` §5).
      const { rows } = await tx.query<{ updated_at: Date }>(
        `UPDATE refunds SET status = 'APPROVED', destination_id = $2, approved_by = $3,
            approved_at = clock_timestamp(), approval_flag = $4, approval_journal_id = $5,
            deposit_amount = coalesce(deposit_amount, $6),
            failure_reason = NULL, updated_at = ${NEXT_VERSION}
          WHERE id = $1 RETURNING updated_at`,
        [refund.id, destination.id, scope.userId, flag, journalId, deposit],
      );
      await insertRefundEvent(tx, scope, {
        refundId: refund.id,
        type: 'STATUS',
        from: refund.status,
        to: 'APPROVED',
        data: { destinationId: destination.id, selfApproved: flag !== null },
      });
      await audit(
        tx,
        scope,
        'refund.approved',
        refund.id,
        { status: refund.status },
        {
          status: 'APPROVED',
          amount: refund.amount,
          destinationId: destination.id,
          journalEntryId: journalId,
        },
        flag === null ? [] : [flag],
      );
      return {
        result: {
          refundId: refund.id,
          status: 'APPROVED' as const,
          updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
        },
        events: [refundEvent('refund.approved', refund)],
      };
    },
  );
}

async function postRefundJournal(
  tx: PoolClient,
  scope: CompanyScope,
  input: {
    readonly refundId: string;
    readonly purpose: 'P-04' | 'P-07';
    readonly description: string;
    readonly lines: readonly SystemJournalLine[];
  },
): Promise<string> {
  const period = await resolvePeriod(tx, scope, { mode: 'CURRENT' });
  await lockJournalMappings(
    tx,
    scope,
    input.lines.map((l) => ({
      purpose: l.purpose,
      ...(l.cashBankAccountId === undefined ? {} : { cashBankAccountId: l.cashBankAccountId }),
    })),
  );
  const journal = await postSystemJournal(tx, scope, {
    sourceType: 'REFUND',
    sourceId: input.refundId,
    postingPurpose: input.purpose,
    documentDate: await companyToday(tx, scope),
    effectivePeriodId: period.periodId,
    description: input.description,
    documentTotal: money(
      input.lines.filter((l) => l.side === 'DEBIT').reduce((a, l) => a + v4(l.amount), 0n),
    ),
    anchorSide: 'DEBIT',
    lines: input.lines,
  });
  if (journal.status === 'SKIPPED') {
    throw new AppError('INTERNAL_ERROR', 'Jurnal refund tidak terbentuk', scope.correlationId);
  }
  return journal.journalEntryId;
}

export interface MarkRefundPaidInput {
  readonly refundId: string;
  readonly cashBankAccountId: string;
  /** Tanggal transfer (zona waktu company), YYYY-MM-DD. */
  readonly transferredOn: string;
  readonly proofId: string;
  readonly duplicateReason?: string | null;
  readonly expectedUpdatedAt: string;
  readonly idempotencyKey: string;
}

export interface MarkRefundPaidResult extends RefundWriteResult {
  readonly paymentStatus: string;
}

const reasonOk = (value: unknown): boolean => {
  const n = typeof value === 'string' ? [...value.trim()].length : 0;
  return n >= 3 && n <= 500;
};

/** `refund.markPaid` (`12` §5): dua orang, bukti percobaan ini, P-07, status payment. */
export function markRefundPaid(
  call: DomainCall,
  input: MarkRefundPaidInput,
): Promise<MarkRefundPaidResult> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'refund.markPaid',
      permission: PAY,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      validate: (errors) => {
        checkUuid(errors, 'refundId', input.refundId);
        checkUuid(errors, 'cashBankAccountId', input.cashBankAccountId);
        checkUuid(errors, 'proofId', input.proofId);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        if (
          typeof input.transferredOn !== 'string' ||
          !DATE_RE.test(input.transferredOn) ||
          Number.isNaN(Date.parse(`${input.transferredOn}T00:00:00Z`))
        )
          errors.add('transferredOn', 'Wajib YYYY-MM-DD');
        if (
          input.duplicateReason !== undefined &&
          input.duplicateReason !== null &&
          !reasonOk(input.duplicateReason)
        )
          errors.add('duplicateReason', '3–500 karakter');
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const { order, payment, refund } = await lockForWrite(
        tx,
        scope,
        input.refundId.toLowerCase(),
      );
      assertStatus(refund, ['APPROVED'], cid);
      assertVersion(refund, input.expectedUpdatedAt, cid);
      // Rekening yang disetujui = versi terbaru: rekening tidak dapat diganti saat APPROVED.
      const destination = await latestDestination(tx, refund.id);
      const person = await checkPayer(tx, scope, {
        createdBy: refund.created_by_user_id,
        approvedBy: refund.approved_by,
        setBy: destination?.set_by ?? null,
      });
      if (person === 'SAME_PERSON')
        throw samePerson(cid, 'Refund ini harus dibayar orang selain penyetujunya');
      const flag = person === 'SELF_APPROVED' ? person : null;

      const bank = await getCashBankAccount(tx, input.cashBankAccountId.toLowerCase());
      if (bank === null || bank.kind !== 'BANK' || bank.status !== 'ACTIVE') {
        throw new AppError('VALIDATION_FAILED', 'Rekening sumber tidak sah', cid, {
          fieldErrors: { cashBankAccountId: ['Rekening bank aktif milik company'] },
        });
      }
      const { rows: first } = await tx.query<{ d: string }>(
        `SELECT to_char((min(e.occurred_at) AT TIME ZONE c.timezone)::date, 'YYYY-MM-DD') AS d
           FROM refund_events e JOIN companies c ON c.id = e.company_id
          WHERE e.refund_id = $1 AND e.to_status = 'APPROVED' GROUP BY c.timezone`,
        [refund.id],
      );
      const today = await companyToday(tx, scope);
      if (input.transferredOn > today || input.transferredOn < (first[0] as { d: string }).d) {
        throw new AppError('VALIDATION_FAILED', 'Tanggal transfer tidak sah', cid, {
          fieldErrors: { transferredOn: ['Antara tanggal persetujuan pertama dan hari ini'] },
        });
      }

      const { rows: proofs } = await tx.query<{ id: string; sha256: string; current: boolean }>(
        `SELECT p.id, p.sha256, p.created_at >= r.approved_at AS current
           FROM refund_proofs p JOIN refunds r ON r.id = p.refund_id
          WHERE p.id = $1 AND p.refund_id = $2`,
        [input.proofId.toLowerCase(), refund.id],
      );
      const proof = proofs[0];
      if (proof === undefined) throw new AppError('NOT_FOUND', 'Bukti tidak ditemukan', cid);
      if (!proof.current) {
        throw new AppError('VALIDATION_FAILED', 'Unggah bukti transfer yang baru', cid, {
          reason: 'PROOF_OUTDATED',
        });
      }
      // Refund lain dengan berkas yang sama menunggu di sini, lalu melihat pembayaran ini.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `refund.proof:${scope.companyId}:${proof.sha256}`,
      ]);
      const { rows: dups } = await tx.query<{ order_id: string }>(
        `SELECT DISTINCT r.order_id FROM refund_proofs x
           JOIN refunds r ON r.tenant_id = x.tenant_id AND r.company_id = x.company_id
                         AND r.id = x.refund_id AND r.proof_id = x.id
          WHERE x.tenant_id = $1 AND x.company_id = $2 AND x.sha256 = $3 AND r.id <> $4`,
        [scope.tenantId, scope.companyId, proof.sha256, refund.id],
      );
      const override = dups.length > 0 ? (input.duplicateReason?.trim() ?? null) : null;
      if (dups.length > 0 && override === null) {
        const numbers = await getOrderNumbers(
          tx,
          dups.map((d) => d.order_id),
        );
        throw new AppError(
          'VALIDATION_FAILED',
          'Bukti yang sama sudah dipakai refund lain; isi alasan untuk melanjutkan',
          cid,
          { reason: 'DUPLICATE_PROOF', orderNumbers: [...numbers.values()].sort() },
        );
      }

      const journalId = await postRefundJournal(tx, scope, {
        refundId: refund.id,
        purpose: 'P-07',
        description: `Refund dibayar ${order.orderNumber}`,
        lines: [
          { purpose: 'REFUND_PAYABLE', side: 'DEBIT', amount: refund.amount },
          { purpose: 'BANK', side: 'CREDIT', amount: refund.amount, cashBankAccountId: bank.id },
        ],
      });
      const { rows } = await tx.query<{ updated_at: Date }>(
        `UPDATE refunds SET status = 'PAID', cash_bank_account_id = $2, transferred_on = $3::date,
            proof_id = $4, duplicate_override_reason = $5, paid_by = $6,
            paid_at = clock_timestamp(), payment_flag = $7, payment_journal_id = $8,
            updated_at = ${NEXT_VERSION}
          WHERE id = $1 RETURNING updated_at`,
        [
          refund.id,
          bank.id,
          input.transferredOn,
          proof.id,
          override,
          scope.userId,
          flag,
          journalId,
        ],
      );
      const paymentStatus = await settlePaymentStatus(tx, payment);
      await insertPaymentEvent(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        paymentId: payment.id,
        type: 'REFUND_PAID',
        from: payment.status,
        to: paymentStatus,
        actor: { type: 'USER', id: scope.userId },
        data: { refundId: refund.id, amount: refund.amount },
      });
      await insertRefundEvent(tx, scope, {
        refundId: refund.id,
        type: 'STATUS',
        from: 'APPROVED',
        to: 'PAID',
        data: { proofId: proof.id, selfApproved: flag !== null, duplicateProof: override !== null },
      });
      await audit(
        tx,
        scope,
        'refund.paid',
        refund.id,
        { status: 'APPROVED', paymentStatus: payment.status },
        {
          status: 'PAID',
          paymentStatus,
          amount: refund.amount,
          transferredOn: input.transferredOn,
          cashBankAccountId: bank.id,
          proofId: proof.id,
          journalEntryId: journalId,
          ...(override === null ? {} : { duplicateReasonLength: [...override].length }),
        },
        [...(flag === null ? [] : [flag]), ...(override === null ? [] : ['DUPLICATE_PROOF'])],
      );
      return {
        result: {
          refundId: refund.id,
          status: 'PAID' as const,
          paymentStatus,
          updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
        },
        events: [refundEvent('refund.paid', refund)],
      };
    },
  );
}

/** Status payment setelah satu refund `PAID` (`12` §2.5). */
async function settlePaymentStatus(
  tx: PoolClient,
  payment: { readonly id: string; readonly status: string; readonly amount_received: string },
): Promise<string> {
  const { rows } = await tx.query<{ s: string }>(
    `SELECT coalesce(sum(amount), 0)::text AS s FROM refunds
      WHERE payment_id = $1 AND status = 'PAID'`,
    [payment.id],
  );
  const full = v4((rows[0] as { s: string }).s) >= v4(payment.amount_received);
  const paid = payment.status === 'PAID' || payment.status === 'PARTIALLY_REFUNDED';
  const next = paid
    ? full
      ? 'REFUNDED'
      : 'PARTIALLY_REFUNDED'
    : payment.status === 'EXPIRED' && full
      ? 'REFUNDED'
      : payment.status;
  if (next !== payment.status) {
    await tx.query(`UPDATE payments SET status = $2, updated_at = now() WHERE id = $1`, [
      payment.id,
      next,
    ]);
  }
  return next;
}

export interface MarkRefundFailedInput {
  readonly refundId: string;
  readonly reason: string;
  readonly expectedUpdatedAt: string;
  readonly idempotencyKey: string;
}

/** `refund.markFailed` (`12` §5): transfer gagal sebelum ditandai dibayar; tanpa jurnal. */
export function markRefundFailed(
  call: DomainCall,
  input: MarkRefundFailedInput,
): Promise<RefundWriteResult> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'refund.markFailed',
      permission: PAY,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      validate: (errors) => {
        checkUuid(errors, 'refundId', input.refundId);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        if (!reasonOk(input.reason)) errors.add('reason', '3–500 karakter');
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const refund = await readRefund(tx, input.refundId.toLowerCase(), true);
      if (refund === null) throw notFound(cid);
      assertStatus(refund, ['APPROVED'], cid);
      assertVersion(refund, input.expectedUpdatedAt, cid);
      const reason = input.reason.trim();
      const { rows } = await tx.query<{ updated_at: Date }>(
        `UPDATE refunds SET status = 'FAILED', failure_reason = $2, updated_at = ${NEXT_VERSION}
          WHERE id = $1 RETURNING updated_at`,
        [refund.id, reason],
      );
      await insertRefundEvent(tx, scope, {
        refundId: refund.id,
        type: 'STATUS',
        from: 'APPROVED',
        to: 'FAILED',
        reason,
      });
      await audit(
        tx,
        scope,
        'refund.failed',
        refund.id,
        { status: 'APPROVED' },
        { status: 'FAILED', amount: refund.amount, reasonLength: [...reason].length },
      );
      return {
        result: {
          refundId: refund.id,
          status: 'FAILED' as const,
          updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
        },
      };
    },
  );
}

/** Isi email `refund_paid` (`12` §6): tanpa data rekening. `null` bila refund belum `PAID`. */
export async function getRefundNotificationContext(
  tx: PoolClient,
  refundId: string,
): Promise<{ readonly amount: string; readonly transferredOn: string } | null> {
  const r = await readRefund(tx, refundId, false);
  if (r === null || r.status !== 'PAID' || r.transferred_on === null) return null;
  return { amount: r.amount, transferredOn: r.transferred_on };
}

/** Refund yang sudah dibayar, untuk analytics (kontrak R1a `17` §5.4). */
export async function getPaidRefundContext(
  tx: PoolClient,
  refundId: string,
): Promise<{
  readonly reason: string;
  readonly paidAt: Date;
  /** Jumlah refund tanpa porsi ongkirnya. */
  readonly goodsAmount: string;
} | null> {
  const { rows } = await tx.query<{ reason: string; paid_at: Date; goods: string }>(
    `SELECT reason, paid_at, round(amount - coalesce(shipping_amount, 0), 2)::text AS goods
       FROM refunds WHERE id = $1 AND status = 'PAID'`,
    [refundId],
  );
  const r = rows[0];
  return r === undefined ? null : { reason: r.reason, paidAt: r.paid_at, goodsAmount: r.goods };
}
