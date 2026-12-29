/**
 * Order admin — kontrak R1a `09` §3.2 (`order.list`, `order.get`), AT-CHK-10.
 *
 * Scope `order.read` mengikuti matriks R0 `05`: TENANT/COMPANY melihat semua order company;
 * scope gudang (BRANCH/WAREHOUSE, Warehouse Operator) hanya order yang punya line di gudang
 * yang ditugaskan, dan line gudang lain disembunyikan. Payment hanya dengan `payment.read`;
 * email/telepon/alamat customer hanya dengan `customer.read` (selain itu disamarkan); estimasi
 * cost hanya untuk gudang yang dicakup `inventory.cost.read`. Scope gudang tidak melihat total
 * order (memuat line gudang lain). `payment.read`/`customer.read` dihitung hanya bila company-
 * wide (TENANT/COMPANY, matriks R0 `05`); grant sempit gagal tertutup. Filter di query domain.
 */
import type { PoolClient } from 'pg';
import { AppError, forbidden, isUuid } from '@solva/shared';
import {
  openQtyByOrderLine,
  orderInWarehousesSql,
  orderLineIdsInWarehouses,
} from '../fulfillment/fulfillments.js';
import { orderConsentState, readOrderAttribution } from '../analytics/attribution.js';
import type { OrderConsentState, OrderSource } from '../analytics/attribution.js';
import { FieldErrors, iso, mapDatabaseError, requireCompanyScope } from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import type { RequestContext } from '../context/resolve.js';
import { loadActorWarehouseScopes } from '../rbac/enforce.js';
import { getPaymentProofSummary, getPaymentsForOrders } from '../payment/payments.js';
import type { PaymentProofSummary, PaymentSummary } from '../payment/payments.js';
import { maskEmail, maskPhone } from './view.js';

const ORDER_READ = 'order.read';
const PAYMENT_READ = 'payment.read';
const CUSTOMER_READ = 'customer.read';
const COST_READ = 'inventory.cost.read';
const ORDER_STATUSES = [
  'DRAFT',
  'PLACED',
  'CONFIRMED',
  'IN_FULFILLMENT',
  'PARTIALLY_FULFILLED',
  'FULFILLED',
  'COMPLETED',
  'EXPIRED',
  'CANCELLED',
] as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER_RE = /^[A-Z0-9-]{1,32}$/;

/** `null` = semua gudang (scope TENANT/COMPANY); `undefined` = tanpa permission. */
type WarehouseScope = ReadonlySet<string> | null | undefined;

export function companyWide(ctx: RequestContext, key: string): boolean {
  return ctx.permissions.has(`${key}@TENANT`) || ctx.permissions.has(`${key}@COMPANY`);
}

async function warehouseScope(
  tx: PoolClient,
  ctx: RequestContext,
  scope: CompanyScope,
  key: string,
): Promise<WarehouseScope> {
  if (companyWide(ctx, key)) return null;
  return loadActorWarehouseScopes(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    userId: scope.userId,
    permissionKey: key,
  });
}

async function requireOrderRead(
  tx: PoolClient,
  ctx: RequestContext,
  scope: CompanyScope,
): Promise<ReadonlySet<string> | null> {
  const set = await warehouseScope(tx, ctx, scope, ORDER_READ);
  if (set === undefined)
    throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
  return set;
}

export function maskName(name: string): string {
  return name
    .split(/\s+/)
    .filter((p) => p !== '')
    .map((p, i) => (i === 0 ? p : `${p.slice(0, 1)}.`))
    .join(' ');
}

/** Scope gudang: order dengan line atau fulfillment di gudangnya (`11` §4.1). */
const warehouseFilter = (param: string): string =>
  `(EXISTS (SELECT 1 FROM order_lines ol
     WHERE ol.order_id = o.id AND ol.warehouse_id = ANY(${param}::uuid[]))
    OR ${orderInWarehousesSql('o.id', param)})`;

/**
 * Baca berkonteks company (RLS). Permission `order.read` diperiksa di transaksi karena scope
 * gudang butuh query assignment (kontrak R0 `03` §2.1: permission sebelum validasi input).
 */
async function runRead<T>(
  call: DomainCall,
  fn: (tx: PoolClient, scope: CompanyScope) => Promise<T>,
): Promise<T> {
  const scope = requireCompanyScope(call.ctx);
  try {
    return await withResolvedContext(call.pool, call.ctx, (tx) => fn(tx, scope));
  } catch (error) {
    if (error instanceof AppError) throw error;
    return mapDatabaseError(error, scope.correlationId);
  }
}

// ---------------------------------------------------------------------------
// order.list
// ---------------------------------------------------------------------------

export interface OrderListItem {
  readonly id: string;
  readonly orderNumber: string;
  readonly status: string;
  readonly placedAt: string | null;
  readonly paymentDeadlineAt: string | null;
  readonly storefrontId: string;
  /** Nama dari snapshot; disamarkan tanpa `customer.read`. */
  readonly customerName: string;
  /** `null` untuk scope gudang: total memuat line gudang lain yang disembunyikan. */
  readonly totalAmount: string | null;
  /** Pesanan lama yang masuk lewat saldo awal (`14` §8). */
  readonly isOpening: boolean;
  /** `null` tanpa `payment.read`. */
  readonly paymentStatus: string | null;
}

export interface OrderListResult {
  readonly items: readonly OrderListItem[];
  readonly nextCursor: string | null;
}

export interface OrderListInput {
  status?: string;
  storefrontId?: string;
  /** Tanggal placed_at (zona waktu Asia/Jakarta), inklusif. */
  from?: string;
  to?: string;
  /** Awalan nomor order, mis. `SO-2026-0001`. */
  orderNumber?: string;
  cursor?: string;
  limit?: number;
}

export function listOrders(call: DomainCall, input: OrderListInput): Promise<OrderListResult> {
  return runRead(call, async (tx, scope) => {
    const wh = await requireOrderRead(tx, call.ctx, scope);
    validateList(input, scope.correlationId);
    const limit = input.limit ?? 50;
    const params: unknown[] = [scope.companyId];
    // Order belum ditempatkan (DRAFT, order manual setelah S5) tidak masuk daftar ini.
    const where: string[] = ['o.company_id = $1', 'o.placed_at IS NOT NULL'];
    // Tanggal di zona waktu company (sama dengan layar admin dan dokumen lain).
    const tz = `(SELECT c.timezone FROM companies c WHERE c.id = o.company_id)`;
    const add = (sql: string, value: unknown): void => {
      params.push(value);
      where.push(sql.replace('$?', `$${String(params.length)}`));
    };
    if (input.status !== undefined) add('o.status = $?', input.status);
    if (input.storefrontId !== undefined)
      add('o.storefront_id = $?', input.storefrontId.toLowerCase());
    if (input.from !== undefined)
      add(`o.placed_at >= ($?::date)::timestamp AT TIME ZONE ${tz}`, input.from);
    if (input.to !== undefined)
      add(`o.placed_at < (($?::date) + 1)::timestamp AT TIME ZONE ${tz}`, input.to);
    if (input.orderNumber !== undefined) add(`o.order_number LIKE $? || '%'`, input.orderNumber);
    if (wh !== null) {
      params.push([...wh]);
      where.push(warehouseFilter(`$${String(params.length)}`));
    }
    if (input.cursor !== undefined) {
      params.push(input.cursor.toLowerCase());
      const c = `$${String(params.length)}`;
      where.push(`(o.placed_at, o.id) < (SELECT placed_at, id FROM orders WHERE id = ${c})`);
    }
    params.push(limit + 1);
    const { rows } = await tx.query<{
      id: string;
      order_number: string;
      status: string;
      placed_at: Date | null;
      payment_deadline_at: Date | null;
      storefront_id: string;
      full_name: string | null;
      total_amount: string;
      is_opening: boolean;
    }>(
      `SELECT o.id, o.order_number, o.status, o.placed_at, o.payment_deadline_at,
                o.storefront_id, o.snapshot #>> '{customer,fullName}' AS full_name, o.total_amount,
                o.is_opening
           FROM orders o
          WHERE ${where.join(' AND ')}
          ORDER BY o.placed_at DESC, o.id DESC
          LIMIT $${String(params.length)}`,
      params,
    );
    const page = rows.slice(0, limit);
    const canPay = companyWide(call.ctx, PAYMENT_READ);
    const canCustomer = companyWide(call.ctx, CUSTOMER_READ);
    const payments = canPay
      ? await getPaymentsForOrders(
          tx,
          page.map((r) => r.id),
        )
      : new Map<string, PaymentSummary>();
    return {
      items: page.map((r) => ({
        id: r.id,
        orderNumber: r.order_number,
        status: r.status,
        placedAt: iso(r.placed_at),
        paymentDeadlineAt: iso(r.payment_deadline_at),
        storefrontId: r.storefront_id,
        customerName: canCustomer ? (r.full_name ?? '') : maskName(r.full_name ?? ''),
        totalAmount: wh === null ? r.total_amount : null,
        isOpening: r.is_opening,
        paymentStatus: canPay ? (payments.get(r.id)?.status ?? null) : null,
      })),
      nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    };
  });
}

function validateList(input: OrderListInput, cid: string): void {
  const errors = new FieldErrors();
  if (input.status !== undefined && !(ORDER_STATUSES as readonly string[]).includes(input.status)) {
    errors.add('status', 'Status order tidak dikenal');
  }
  if (
    input.storefrontId !== undefined &&
    !(typeof input.storefrontId === 'string' && isUuid(input.storefrontId))
  ) {
    errors.add('storefrontId', 'UUID');
  }
  for (const k of ['from', 'to'] as const) {
    const v = input[k];
    if (
      v !== undefined &&
      (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(v)))
    ) {
      errors.add(k, 'Tanggal YYYY-MM-DD');
    }
  }
  if (
    input.orderNumber !== undefined &&
    (typeof input.orderNumber !== 'string' || !NUMBER_RE.test(input.orderNumber))
  ) {
    errors.add('orderNumber', 'Huruf besar/angka/-, maks 32');
  }
  if (input.cursor !== undefined && !(typeof input.cursor === 'string' && isUuid(input.cursor))) {
    errors.add('cursor', 'UUID');
  }
  if (
    input.limit !== undefined &&
    (typeof input.limit !== 'number' ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 100)
  ) {
    errors.add('limit', 'Bilangan bulat 1–100');
  }
  errors.throwIfAny(cid);
}

// ---------------------------------------------------------------------------
// order.get
// ---------------------------------------------------------------------------

export interface OrderDetailLine {
  /** Id line, untuk `order.cancelLines`. */
  readonly id: string;
  readonly lineNo: number;
  readonly skuId: string;
  readonly skuCode: string;
  readonly productName: string;
  readonly skuName: string;
  readonly qty: string;
  /** Qty yang sudah dibatalkan (`11` §6). */
  readonly qtyCancelled: string;
  /** Qty yang belum diserahkan dan belum batal; `0` sebelum fulfillment dibuat. */
  readonly qtyOpen: string;
  readonly unitPrice: string;
  readonly priceSource: string;
  readonly priceListId: string | null;
  readonly lineGrossAmount: string;
  readonly taxAmount: string;
  readonly lineNetAmount: string;
  readonly warehouseId: string | null;
  /** `null` bila belum ada cost; `undefined` (tidak ada di objek) tanpa `inventory.cost.read`. */
  readonly estimatedUnitCost?: string | null;
}

export interface OrderDetail {
  readonly id: string;
  readonly orderNumber: string;
  readonly status: string;
  readonly storefrontId: string;
  readonly channelId: string;
  readonly placedAt: string | null;
  readonly paymentDeadlineAt: string | null;
  readonly createdActorType: string;
  /** Pesanan lama yang masuk lewat saldo awal (`14` §8). */
  readonly isOpening: boolean;
  /** Versi baris untuk `order.updateDraft` (`expectedUpdatedAt`, `10` §7.3). */
  readonly updatedAt: string;
  readonly customer: {
    readonly fullName: string;
    readonly email: string;
    readonly phone: string;
    /** Data asli ditampilkan (pemegang `customer.read`). */
    readonly unmasked: boolean;
  };
  readonly address: Record<string, unknown> | null;
  readonly shippingMethod: Record<string, unknown> | null;
  /** `null` untuk scope gudang (total memuat line gudang lain yang disembunyikan). */
  readonly totals: {
    readonly subtotal: string;
    readonly discount: string;
    readonly tax: string;
    readonly shipping: string;
    readonly total: string;
    readonly pricesIncludeTax: boolean;
  } | null;
  readonly lines: readonly OrderDetailLine[];
  /** Line di gudang lain disembunyikan (scope gudang). */
  readonly hiddenLineCount: number;
  readonly history: readonly {
    readonly id: string;
    readonly fromStatus: string | null;
    readonly toStatus: string;
    readonly actorType: string;
    readonly reason: string | null;
    readonly occurredAt: string;
  }[];
  /** Pemanggil memegang `payment.read` company-wide. */
  readonly paymentVisible: boolean;
  /** `null` tanpa `payment.read` atau bila order belum punya payment. */
  readonly payment: PaymentSummary | null;
  /** Ringkasan bukti + receipt (10 §4.2); `null` tanpa `payment.read` atau tanpa payment. */
  readonly paymentProofs: PaymentProofSummary | null;
  /** Sumber kunjungan (`17` §6); `null` tanpa `analytics.read` atau bila tidak tercatat. */
  readonly source: OrderSource | null;
  /** Hanya untuk pemegang `customer.manage` atau `analytics.consent.read`. */
  readonly trackingConsent: OrderConsentState;
}

export function getOrder(call: DomainCall, input: { orderId?: unknown }): Promise<OrderDetail> {
  return runRead(call, async (tx, scope) => {
    const wh = await requireOrderRead(tx, call.ctx, scope);
    const notFound = () => new AppError('NOT_FOUND', 'Order tidak ditemukan', scope.correlationId);
    if (typeof input.orderId !== 'string' || !isUuid(input.orderId)) throw notFound();
    const id = input.orderId.toLowerCase();
    const { rows } = await tx.query<{
      id: string;
      order_number: string;
      status: string;
      storefront_id: string;
      channel_id: string;
      placed_at: Date | null;
      payment_deadline_at: Date | null;
      created_actor_type: string;
      is_opening: boolean;
      subtotal_amount: string;
      discount_amount: string;
      tax_amount: string;
      shipping_amount: string;
      total_amount: string;
      prices_include_tax: boolean;
      updated_at: Date;
      snapshot: {
        customer?: { fullName?: string; email?: string; phone?: string };
        address?: Record<string, unknown> | null;
        shippingMethod?: Record<string, unknown>;
      };
    }>(
      `SELECT id, order_number, status, storefront_id, channel_id, placed_at, payment_deadline_at,
              created_actor_type, is_opening, subtotal_amount, discount_amount, tax_amount, shipping_amount,
              total_amount, prices_include_tax, snapshot, updated_at
         FROM orders WHERE company_id = $1 AND id = $2`,
      [scope.companyId, id],
    );
    const o = rows[0];
    if (o === undefined) throw notFound();
    const { rows: lines } = await tx.query<{
      id: string;
      line_no: number;
      sku_id: string;
      sku_code: string;
      product_name: string;
      sku_name: string;
      qty: string;
      qty_cancelled: string;
      unit_price: string;
      price_source: string;
      price_list_id: string | null;
      line_gross_amount: string;
      tax_amount: string;
      line_net_amount: string;
      warehouse_id: string | null;
      estimated_unit_cost: string | null;
    }>(
      `SELECT id, line_no, sku_id, sku_code, product_name, sku_name, qty::text,
              qty_cancelled::text, unit_price, price_source, price_list_id, line_gross_amount, tax_amount, line_net_amount, warehouse_id,
              estimated_unit_cost::text
         FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
      [id],
    );
    const inWarehouse =
      wh === null ? new Set<string>() : await orderLineIdsInWarehouses(tx, id, [...wh]);
    const visible =
      wh === null
        ? lines
        : lines.filter(
            (l) => inWarehouse.has(l.id) || (l.warehouse_id !== null && wh.has(l.warehouse_id)),
          );
    // Scope gudang tanpa line di gudangnya: order tidak terlihat (sama dengan order.list).
    if (wh !== null && visible.length === 0) throw notFound();
    const openQty = await openQtyByOrderLine(tx, id);
    const cost = await warehouseScope(tx, call.ctx, scope, COST_READ);
    const canSeeCost = (w: string | null): boolean =>
      cost !== undefined && w !== null && (cost === null || cost.has(w));
    const { rows: history } = await tx.query<{
      id: string;
      from_status: string | null;
      to_status: string;
      actor_type: string;
      reason: string | null;
      occurred_at: Date;
    }>(
      `SELECT id, from_status, to_status, actor_type, reason, occurred_at
         FROM order_status_history WHERE order_id = $1 ORDER BY occurred_at, id`,
      [id],
    );
    const canPay = companyWide(call.ctx, PAYMENT_READ);
    const canCustomer = companyWide(call.ctx, CUSTOMER_READ);
    const c = o.snapshot.customer ?? {};
    const address = o.snapshot.address ?? null;
    const attribution = await readOrderAttribution(tx, id);
    const canConsent =
      companyWide(call.ctx, 'customer.manage') || companyWide(call.ctx, 'analytics.consent.read');
    const payment = canPay ? ((await getPaymentsForOrders(tx, [id])).get(id) ?? null) : null;
    return {
      id: o.id,
      orderNumber: o.order_number,
      status: o.status,
      storefrontId: o.storefront_id,
      channelId: o.channel_id,
      placedAt: iso(o.placed_at),
      paymentDeadlineAt: iso(o.payment_deadline_at),
      createdActorType: o.created_actor_type,
      isOpening: o.is_opening,
      updatedAt: o.updated_at.toISOString(),
      customer: canCustomer
        ? { fullName: c.fullName ?? '', email: c.email ?? '', phone: c.phone ?? '', unmasked: true }
        : {
            fullName: maskName(c.fullName ?? ''),
            email: maskEmail(c.email ?? ''),
            phone: maskPhone(c.phone ?? ''),
            unmasked: false,
          },
      address:
        address === null
          ? null
          : canCustomer
            ? address
            : { city: address['city'] ?? null, province: address['province'] ?? null },
      shippingMethod: o.snapshot.shippingMethod ?? null,
      totals:
        wh !== null
          ? null
          : {
              subtotal: o.subtotal_amount,
              discount: o.discount_amount,
              tax: o.tax_amount,
              shipping: o.shipping_amount,
              total: o.total_amount,
              pricesIncludeTax: o.prices_include_tax,
            },
      lines: visible.map((l) => ({
        id: l.id,
        lineNo: l.line_no,
        skuId: l.sku_id,
        skuCode: l.sku_code,
        productName: l.product_name,
        skuName: l.sku_name,
        qty: l.qty,
        qtyCancelled: l.qty_cancelled,
        qtyOpen: openQty.get(l.id) ?? '0.000000',
        unitPrice: l.unit_price,
        priceSource: l.price_source,
        priceListId: l.price_list_id,
        lineGrossAmount: l.line_gross_amount,
        taxAmount: l.tax_amount,
        lineNetAmount: l.line_net_amount,
        warehouseId: l.warehouse_id,
        ...(canSeeCost(l.warehouse_id) ? { estimatedUnitCost: l.estimated_unit_cost } : {}),
      })),
      hiddenLineCount: lines.length - visible.length,
      history: history.map((h) => ({
        id: h.id,
        fromStatus: h.from_status,
        toStatus: h.to_status,
        actorType: h.actor_type,
        reason: h.reason,
        occurredAt: iso(h.occurred_at) as string,
      })),
      paymentVisible: canPay,
      payment,
      paymentProofs: payment === null ? null : await getPaymentProofSummary(tx, payment.id),
      source:
        companyWide(call.ctx, 'analytics.read') &&
        attribution !== null &&
        Object.values(attribution.source).some((v) => v !== null)
          ? attribution.source
          : null,
      trackingConsent: canConsent ? orderConsentState(attribution) : null,
    };
  });
}
