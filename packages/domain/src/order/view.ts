/**
 * Halaman order guest — kontrak R1a `09` §3.3 (`storefront.order.view`).
 *
 * Token order dicari lewat SHA-256 (kecocokan persis). Berlaku sampai status akhir + 30
 * hari; dicabut dengan mengosongkan `access_token_hash`. Email/telepon disamarkan, alamat
 * hanya kota/provinsi; tanpa `companyId`, cost, atau hash identitas.
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';
import { listTransferAccounts } from '../accounting/admin.js';
import type { TransferAccount } from '../accounting/admin.js';
import { orderConsentState, readOrderAttribution } from '../analytics/attribution.js';
import type { OrderConsentState } from '../analytics/attribution.js';
import { withdrawOrderConsent } from '../analytics/consent.js';
import { mapDatabaseError } from '../catalog/mutation.js';
import { courierLabel, listCustomerShipments } from '../fulfillment/shipments.js';
import {
  getPaymentProofSummary,
  getPaymentsForOrders,
  latePaymentOpen,
} from '../payment/payments.js';
import { proofAcceptance } from '../payment/proofs.js';
import { withStorefrontContext, withStorefrontWriteContext } from '../storefront/sites.js';
import type { StorefrontCall } from '../storefront/storefront.js';
import { ORDER_TOKEN_RE, hashOrderToken } from './secrets.js';
import { findAccountOrderId } from './account-orders.js';
import type { CustomerSession } from '../auth/customer-session.js';

const FINAL_STATUSES = new Set(['COMPLETED', 'EXPIRED', 'CANCELLED']);
const TOKEN_GRACE_DAYS = 30;

export interface GuestOrderView {
  /** Untuk event `order_placed`; nomor pesanan tidak dikirim ke platform (DEC-R1A-158). */
  readonly orderId: string;
  readonly orderNumber: string;
  readonly status: string;
  readonly placedAt: string | null;
  readonly paymentDeadlineAt: string | null;
  readonly customer: { readonly email: string; readonly phone: string; readonly fullName: string };
  readonly shipping: {
    readonly name: string;
    readonly methodType: string;
    readonly fee: string;
    readonly pickupNote: string | null;
    readonly city: string | null;
    readonly province: string | null;
  };
  readonly lines: readonly {
    readonly skuCode: string;
    readonly productName: string;
    readonly skuName: string;
    readonly qty: number;
    readonly unitPrice: string;
    readonly lineTotal: string;
  }[];
  readonly totals: {
    readonly subtotal: string;
    readonly shipping: string;
    readonly tax: string;
    readonly total: string;
    readonly pricesIncludeTax: boolean;
  };
  readonly payment: {
    readonly status: string;
    readonly amountDue: string;
    readonly deadlineAt: string;
    readonly reference: string;
    /** Hanya saat payment masih `PENDING`. */
    readonly accounts: readonly TransferAccount[];
    /** Kontrak R1a `10` §4.1: isi bukti tidak pernah ditampilkan ke storefront. */
    readonly proofs: readonly {
      readonly status: string;
      readonly uploadedAt: string;
      readonly rejectReason: string | null;
    }[];
    readonly canUploadProof: boolean;
    readonly partiallyReceived: boolean;
    readonly amountReceived: string;
    /** Payment `EXPIRED` yang masih menerima bukti late payment (10 §6.2). */
    readonly latePaymentOpen: boolean;
    /**
     * Refund order (10 §8 S5b, `12` §6). `PROCESSING` untuk semua status sebelum `PAID`: kegagalan
     * transfer, alasannya, dan rekening tujuan tidak dikirim ke halaman customer.
     */
    readonly refunds: readonly {
      readonly amount: string;
      readonly reason: string;
      readonly status: 'PROCESSING' | 'PAID';
      readonly transferredOn: string | null;
    }[];
  } | null;
  /** Paket order (`11` §8.8): tanpa shipment `CANCELLED`, tanpa alasan. */
  readonly shipments: readonly {
    readonly courier: string;
    readonly trackingNumber: string | null;
    readonly status: string;
    readonly bookedAt: string | null;
    readonly deliveredOn: string | null;
    readonly deliveryBasis: string | null;
  }[];
  /** Customer boleh membatalkan (order `PLACED`, 10 §6.3). */
  readonly canCancel: boolean;
  /** Persetujuan pelacakan order ini (`17` §3.4); `null` bila tidak pernah ada. */
  readonly trackingConsent: OrderConsentState;
}

export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at < 1) return '***';
  return `${email.slice(0, Math.min(2, at))}***${email.slice(at)}`;
}

export function maskPhone(phone: string): string {
  return phone.length <= 4 ? '***' : `${phone.slice(0, 3)}***${phone.slice(-4)}`;
}

function maskName(name: string): string {
  return name
    .split(/\s+/)
    .filter((p) => p !== '')
    .map((p, i) => (i === 0 ? p : `${p.slice(0, 1)}.`))
    .join(' ');
}

/** Token berlaku sampai status akhir + 30 hari (09 §3.3). */
async function tokenExpired(
  tx: PoolClient,
  call: StorefrontCall,
  o: { readonly id: string; readonly status: string; readonly updated_at: Date },
): Promise<boolean> {
  if (!FINAL_STATUSES.has(o.status)) return false;
  // Masa tenggang dihitung dari transisi ke status akhir (riwayat append-only), bukan
  // `updated_at` yang dapat berubah oleh tulis lain.
  const { rows } = await tx.query<{ at: Date | null }>(
    `SELECT max(occurred_at) AS at FROM order_status_history
      WHERE order_id = $1 AND to_status = $2`,
    [o.id, o.status],
  );
  const since = rows[0]?.at ?? o.updated_at;
  const now = call.at ?? new Date();
  return now.getTime() - since.getTime() > TOKEN_GRACE_DAYS * 86_400_000;
}

/**
 * `storefront.consent.withdrawForOrder` — kontrak R1a `17` §3.4. Dibuktikan oleh akses ordernya,
 * dengan aturan token yang sama dengan `order.view`. Tanpa batas laju, seperti penarikan lain [K].
 */
export async function withdrawGuestOrderConsent(
  call: StorefrontCall,
  input: { orderToken?: unknown },
): Promise<{ withdrawn: boolean }> {
  const cid = call.correlationId;
  const notFound = () => new AppError('NOT_FOUND', 'Pesanan tidak ditemukan', cid);
  const token = input.orderToken;
  if (typeof token !== 'string' || !ORDER_TOKEN_RE.test(token)) throw notFound();
  try {
    return await withStorefrontWriteContext(call.pool, call.site, cid, async (tx) => {
      const { rows } = await tx.query<{ id: string; status: string; updated_at: Date }>(
        `SELECT id, status, updated_at FROM orders
          WHERE access_token_hash = $1 AND storefront_id = $2`,
        [hashOrderToken(token), call.site.storefrontId],
      );
      const o = rows[0];
      if (o === undefined || (await tokenExpired(tx, call, o))) throw notFound();
      const withdrawn = await withdrawOrderConsent(
        tx,
        { tenantId: call.site.tenantId, companyId: call.site.companyId, correlationId: cid },
        {
          orderId: o.id,
          attribution: await readOrderAttribution(tx, o.id),
          actor: { type: 'CUSTOMER' },
        },
      );
      return { withdrawn };
    });
  } catch (error) {
    return mapDatabaseError(error, cid);
  }
}

/** Kolom order yang dibutuhkan halaman customer, untuk jalur token dan akun. */
const VIEW_COLUMNS = `id, order_number, status, placed_at, payment_deadline_at, subtotal_amount,
  tax_amount, shipping_amount, total_amount, prices_include_tax, snapshot, updated_at`;

interface ViewRow {
  id: string;
  order_number: string;
  status: string;
  placed_at: Date | null;
  payment_deadline_at: Date | null;
  subtotal_amount: string;
  tax_amount: string;
  shipping_amount: string;
  total_amount: string;
  prices_include_tax: boolean;
  snapshot: {
    customer?: { email?: string; phone?: string; fullName?: string };
    address?: { city?: string; province?: string } | null;
    shippingMethod?: {
      name?: string;
      methodType?: string;
      fee?: string;
      pickupNote?: string | null;
    };
  };
  updated_at: Date;
}

export function viewGuestOrder(
  call: StorefrontCall,
  input: { orderToken?: unknown },
): Promise<GuestOrderView> {
  const notFound = () => new AppError('NOT_FOUND', 'Pesanan tidak ditemukan', call.correlationId);
  const token = input.orderToken;
  if (typeof token !== 'string' || !ORDER_TOKEN_RE.test(token)) return Promise.reject(notFound());
  return withStorefrontContext(call.pool, call.site, call.correlationId, async (tx) => {
    const { rows } = await tx.query<ViewRow>(
      `SELECT ${VIEW_COLUMNS} FROM orders WHERE access_token_hash = $1 AND storefront_id = $2`,
      [hashOrderToken(token), call.site.storefrontId],
    );
    const o = rows[0];
    if (o === undefined || (await tokenExpired(tx, call, o))) throw notFound();
    return buildView(tx, call, o);
  });
}

/**
 * Rincian order milik akun (`18` §6.2): hanya yang sudah masuk ke akun di storefront ini.
 * Order akun lain, toko lain, dan nomor yang tidak ada mendapat 404 yang sama [K]. Tetap
 * terbuka walau tokennya dicabut atau masa berlakunya habis.
 */
export function viewAccountOrder(
  call: StorefrontCall,
  session: CustomerSession,
  input: { orderNumber?: unknown },
): Promise<GuestOrderView> {
  return withStorefrontContext(call.pool, call.site, call.correlationId, async (tx) => {
    const id = await findAccountOrderId(tx, call, session, input.orderNumber);
    const { rows } = await tx.query<ViewRow>(`SELECT ${VIEW_COLUMNS} FROM orders WHERE id = $1`, [
      id,
    ]);
    return buildView(tx, call, rows[0] as ViewRow);
  });
}

async function buildView(
  tx: PoolClient,
  call: StorefrontCall,
  o: ViewRow,
): Promise<GuestOrderView> {
  const { rows: lines } = await tx.query<{
    sku_code: string;
    product_name: string;
    sku_name: string;
    qty: string;
    unit_price: string;
    line_gross_amount: string;
  }>(
    `SELECT sku_code, product_name, sku_name, qty, unit_price, line_gross_amount
         FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
    [o.id],
  );
  const payment = (await getPaymentsForOrders(tx, [o.id])).get(o.id);
  const accounts = payment?.status === 'PENDING' ? await listTransferAccounts(tx) : [];
  // Bukti & receipt lewat modul payment (ADR-001).
  const summary = payment === undefined ? undefined : await getPaymentProofSummary(tx, payment.id);
  const proofs = summary?.proofs ?? [];
  const lateOpen =
    payment !== undefined &&
    payment.status === 'EXPIRED' &&
    (await latePaymentOpen(tx, payment.id));
  const canUploadProof =
    payment !== undefined &&
    proofAcceptance({
      status: payment.status,
      deadlineAt: new Date(payment.deadlineAt),
      submitted: proofs.filter((x) => x.status === 'SUBMITTED').length,
      total: proofs.length,
      now: call.at ?? new Date(),
      lateOpen,
    }).accepting;
  const snap = o.snapshot;
  const shipments = await listCustomerShipments(tx, call.site, o.id);
  return {
    orderId: o.id,
    orderNumber: o.order_number,
    status: o.status,
    placedAt: o.placed_at?.toISOString() ?? null,
    paymentDeadlineAt: o.payment_deadline_at?.toISOString() ?? null,
    customer: {
      email: maskEmail(snap.customer?.email ?? ''),
      phone: maskPhone(snap.customer?.phone ?? ''),
      fullName: maskName(snap.customer?.fullName ?? ''),
    },
    shipping: {
      name: snap.shippingMethod?.name ?? '',
      methodType: snap.shippingMethod?.methodType ?? '',
      fee: snap.shippingMethod?.fee ?? o.shipping_amount,
      pickupNote: snap.shippingMethod?.pickupNote ?? null,
      city: snap.address?.city ?? null,
      province: snap.address?.province ?? null,
    },
    lines: lines.map((l) => ({
      skuCode: l.sku_code,
      productName: l.product_name,
      skuName: l.sku_name,
      qty: Number(l.qty),
      unitPrice: l.unit_price,
      lineTotal: l.line_gross_amount,
    })),
    totals: {
      subtotal: o.subtotal_amount,
      shipping: o.shipping_amount,
      tax: o.tax_amount,
      total: o.total_amount,
      pricesIncludeTax: o.prices_include_tax,
    },
    payment:
      payment === undefined
        ? null
        : {
            status: payment.status,
            amountDue: payment.amountDue,
            deadlineAt: payment.deadlineAt,
            reference: o.order_number,
            accounts,
            proofs: proofs.map((x) => ({
              status: x.status,
              uploadedAt: x.uploadedAt,
              // Alasan sistem tidak ditampilkan mentah.
              rejectReason:
                x.rejectReason === 'ORDER_CANCELLED' || x.rejectReason === 'PAYMENT_CLOSED'
                  ? null
                  : x.rejectReason,
            })),
            canUploadProof,
            partiallyReceived: summary?.partiallyReceived ?? false,
            amountReceived: summary?.amountReceived ?? '0.0000',
            latePaymentOpen: lateOpen,
            refunds: (summary?.refunds ?? []).map((r) => ({
              amount: r.amount,
              reason: r.reason,
              status: r.status === 'PAID' ? ('PAID' as const) : ('PROCESSING' as const),
              transferredOn: r.transferredOn,
            })),
          },
    shipments: shipments.map((s) => ({
      courier: courierLabel(s.courierCode, s.courierName),
      trackingNumber: s.trackingNumber,
      status: s.status,
      bookedAt: s.bookedAt?.toISOString() ?? null,
      deliveredOn: s.deliveredOn,
      deliveryBasis: s.deliveryBasis,
    })),
    canCancel: o.status === 'PLACED',
    trackingConsent: orderConsentState(await readOrderAttribution(tx, o.id)),
  };
}

/**
 * Tukar tautan email `/pesanan/akses/<token>` — kontrak R1a `10` §7.2 (DEC-R1A-31).
 *
 * Hanya mengembalikan sah/tidak, dengan aturan yang sama dengan `order.view` (token
 * storefront ini, belum dicabut, masa tenggang status akhir). Tidak ada data order.
 */
export async function redeemOrderLink(
  call: StorefrontCall,
  input: { orderToken?: unknown },
): Promise<{ valid: boolean }> {
  try {
    await viewGuestOrder(call, input);
    return { valid: true };
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') return { valid: false };
    throw error;
  }
}
