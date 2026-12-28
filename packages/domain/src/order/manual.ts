/**
 * Order manual oleh staf — kontrak R1a `10` §7.3 (FR-063, 3.1.8.5, DEC-R1A-34–35, AT-PAY-15).
 *
 * - Storefront internal "Order manual" (`kind = 'MANUAL_ORDER'`, channel `MANUAL`, tanpa
 *   domain). Harga channel `MANUAL`; parameter pajak/batas waktu dibaca seperti storefront
 *   lain.
 * - `order.createManual` → order `DRAFT` (nomor order dialokasikan; tanpa `placed_at`,
 *   batas waktu, token, hash checkout, reservasi, atau payment). Data draft di `snapshot`.
 * - `order.updateDraft` (cek `expectedUpdatedAt`), `order.discardDraft` (`DRAFT → CANCELLED`).
 * - `order.place`: kunci, reprice (`PRICE_CHANGED` bila total berbeda dari `expectedTotal`),
 *   gerbang kebijakan posting, tulis ulang baris, reservasi, `DRAFT → PLACED`, payment
 *   `PENDING`, event `order.placed`. **Tanpa token akses** (customer tanpa halaman pesanan).
 * - Tidak berlaku: `checkout.guest.*`, batas order belum lunas, captcha, batas laju tamu.
 *
 * Pesanan lama yang sudah dibayar (`opening: true`, `14` §4.1): harga per baris dan ongkir diketik,
 * tidak dihitung ulang, dan hanya posting saldo awal yang menempatkannya.
 *
 * Semua aksi: permission `order.createManual`, idempotency `order.manual.*`, audit.
 */
import type { PoolClient } from 'pg';
import { AppError, isMoneyAmount, isUuid, toScaledInteger, uuidv7 } from '@solva/shared';
import { lockSkusTrackInventoryUnchanged } from '../catalog/inventory-lock.js';
import { assertPolicyApproved } from '../accounting/policy.js';
import { listTransferAccounts } from '../accounting/admin.js';
import type { TransferAccount } from '../accounting/admin.js';
import { writeAudit } from '../audit/audit.js';
import type { AuditSnapshot } from '../audit/audit.js';
import type { AuditAction } from '../audit/audit.js';
import { checkInstant, runMutation, runQuery } from '../catalog/mutation.js';
import type { CompanyScope, DomainCall, FieldErrors, PendingEvent } from '../catalog/mutation.js';
import { getOrCreateGuestCustomer } from '../customer/accounts.js';
import {
  getCheckoutShippingMethod,
  listCheckoutShippingMethods,
} from '../fulfillment/shipping-methods.js';
import type { CheckoutShippingMethod } from '../fulfillment/shipping-methods.js';
import { getEstimatedUnitCosts } from '../inventory/estimates.js';
import { allocateReservations, resolveSellableWarehouses } from '../inventory/reservations.js';
import { readWarehousePriority } from '../registry/parameters.js';
import { ceilRupiah, createPendingManualTransfer } from '../payment/payments.js';
import { readCheckoutParameters, readPaymentParameters } from '../registry/parameters.js';
import { getManualOrderStorefront } from '../storefront/sites.js';
import { companyWide, maskName } from './admin.js';
import { parseContact, snapshotMethod } from './checkout.js';
import type { CheckoutAddress } from './checkout.js';
import { allocateOrderNumber } from './numbers.js';
import { insertOrderLines, priceOrderItems } from './pricing-lines.js';
import type { OrderTotals, PricingOutcome } from './pricing-lines.js';

const MAX_LINES = 100;
const MAX_QTY = 9999;

export interface ManualOrderInput {
  readonly customer: unknown;
  readonly shippingMethodId: unknown;
  readonly address?: unknown;
  /** `{ skuId, qty }`, ditambah `unitPrice` untuk `opening`. */
  readonly lines: unknown;
  /** Pesanan lama yang sudah dibayar (`14` §4.1). */
  readonly opening?: unknown;
  /** Hanya untuk `opening`: ongkir lama, rupiah bulat. */
  readonly shippingFee?: unknown;
  readonly idempotencyKey: string;
}

export interface ManualDraftResult {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly status: 'DRAFT';
  readonly totals: OrderTotals;
  readonly updatedAt: string;
}

export interface ManualPlaceResult {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly status: 'PLACED';
  readonly totals: OrderTotals;
  readonly paymentDeadlineAt: string;
  readonly instructions: {
    readonly method: 'MANUAL_TRANSFER';
    readonly amount: string;
    readonly reference: string;
    readonly deadlineAt: string;
    readonly accounts: readonly TransferAccount[];
  };
}

interface ParsedDraft {
  readonly customer: { email: string; fullName: string; phone: string };
  readonly address: CheckoutAddress | null;
  readonly shippingMethodId: string;
  readonly items: readonly { skuId: string; qty: number }[];
  /** Harga dan ongkir ketikan; `null` untuk order manual biasa. */
  readonly typed: { readonly prices: ReadonlyMap<string, string>; readonly fee: string } | null;
}

/** Rupiah bulat ≥ 0, paling banyak 12 angka. */
const RUPIAH_RE = /^\d{1,12}(\.0{1,4})?$/;
const MAX_OPENING_TOTAL = toScaledInteger('1000000000000');

function parseDraft(errors: FieldErrors, input: ManualOrderInput): ParsedDraft {
  const { customer, address } = parseContact(errors, input.customer, input.address);
  const methodId = input.shippingMethodId;
  if (typeof methodId !== 'string' || !isUuid(methodId)) errors.add('shippingMethodId', 'UUID');
  const opening = input.opening === true;
  if (input.opening !== undefined && typeof input.opening !== 'boolean')
    errors.add('opening', 'Boolean');
  const prices = new Map<string, string>();
  const fee = input.shippingFee;
  if (opening !== (fee !== undefined) || (opening && !isRupiah(fee)))
    errors.add('shippingFee', opening ? 'Rupiah bulat ≥ 0' : 'Hanya untuk pesanan lama');
  const items: { skuId: string; qty: number }[] = [];
  const raw = input.lines;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LINES) {
    errors.add('lines', `1–${String(MAX_LINES)} baris`);
  } else {
    const seen = new Set<string>();
    raw.forEach((l: unknown, i) => {
      const line = (typeof l === 'object' && l !== null ? l : {}) as Record<string, unknown>;
      const skuId = line['skuId'];
      const qty = line['qty'];
      if (typeof skuId !== 'string' || !isUuid(skuId)) {
        errors.add(`lines.${String(i)}.skuId`, 'UUID');
        return;
      }
      if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) {
        errors.add(`lines.${String(i)}.qty`, `Bilangan bulat 1–${String(MAX_QTY)}`);
        return;
      }
      const id = skuId.toLowerCase();
      if (seen.has(id)) {
        errors.add(`lines.${String(i)}.skuId`, 'Ganda');
        return;
      }
      const price = line['unitPrice'];
      if (opening !== (price !== undefined) || (opening && !isRupiah(price))) {
        errors.add(
          `lines.${String(i)}.unitPrice`,
          opening ? 'Rupiah bulat ≥ 0' : 'Hanya untuk pesanan lama',
        );
        return;
      }
      seen.add(id);
      items.push({ skuId: id, qty });
      if (opening) prices.set(id, price as string);
    });
  }
  return {
    customer,
    address,
    shippingMethodId: typeof methodId === 'string' ? methodId.toLowerCase() : '',
    items,
    typed: opening ? { prices, fee: fee as string } : null,
  };
}

const isRupiah = (v: unknown): v is string => typeof v === 'string' && RUPIAH_RE.test(v);

function fail(
  scope: CompanyScope,
  code: 'VALIDATION_FAILED' | 'INTEGRATION_NOT_CONFIGURED' | 'CONFLICT' | 'NOT_FOUND',
  message: string,
  details?: Record<string, unknown>,
): AppError {
  return new AppError(code, message, scope.correlationId, details);
}

interface ManualContext {
  readonly storefrontId: string;
  readonly channelId: string;
  readonly pricesIncludeTax: boolean;
  readonly paymentDeadlineHours: number;
}

async function manualContext(tx: PoolClient, scope: CompanyScope): Promise<ManualContext> {
  const sf = await getManualOrderStorefront(tx);
  if (sf === null || sf.status !== 'ACTIVE') {
    throw fail(scope, 'INTEGRATION_NOT_CONFIGURED', 'Storefront order manual belum tersedia');
  }
  // Pajak seperti storefront lain; batas waktu = parameter company saja (checkout.guest.*
  // tidak berlaku untuk order staf, `10` §7.3, DEF-R1A-83).
  const params = await readCheckoutParameters(tx, sf.storefrontId);
  const payment = await readPaymentParameters(tx);
  return {
    storefrontId: sf.storefrontId,
    channelId: sf.channelId,
    pricesIncludeTax: params.pricesIncludeTax,
    paymentDeadlineHours: payment.manualTransferDeadlineHours,
  };
}

interface Priced {
  readonly method: CheckoutShippingMethod;
  readonly priced: Extract<PricingOutcome, { kind: 'PRICED' }>;
}

/** Metode kirim storefront order manual + harga channel `MANUAL` (galat field `lines`). */
async function priceDraft(
  tx: PoolClient,
  scope: CompanyScope,
  ctx: ManualContext,
  draft: ParsedDraft,
  at: Date,
  label: string,
): Promise<Priced> {
  const found = await getCheckoutShippingMethod(tx, {
    storefrontId: ctx.storefrontId,
    shippingMethodId: draft.shippingMethodId,
  });
  if (found === null) {
    throw fail(scope, 'VALIDATION_FAILED', 'Metode pengiriman tidak tersedia', {
      fieldErrors: { shippingMethodId: ['Metode pengiriman tidak tersedia'] },
    });
  }
  const method = draft.typed === null ? found : { ...found, fee: draft.typed.fee };
  if (draft.typed !== null && found.methodType === 'PICKUP' && toScaledInteger(method.fee) !== 0n) {
    throw fail(scope, 'VALIDATION_FAILED', 'Ambil di tempat tidak punya ongkir', {
      fieldErrors: { shippingFee: ['Wajib 0 untuk ambil di tempat'] },
    });
  }
  if (method.requiresAddress && draft.address === null) {
    throw fail(scope, 'VALIDATION_FAILED', 'Alamat pengiriman wajib diisi', {
      fieldErrors: { address: ['Wajib untuk metode kirim ini'] },
    });
  }
  const priced = await priceOrderItems(tx, {
    companyId: scope.companyId,
    channelId: ctx.channelId,
    at,
    pricesIncludeTax: ctx.pricesIncludeTax,
    items: draft.items,
    ...(draft.typed === null ? {} : { typedPrices: draft.typed.prices }),
    shippingFee: method.fee,
    correlationId: scope.correlationId,
    logLabel: label,
  });
  if (priced.kind === 'UNSELLABLE') {
    throw fail(scope, 'VALIDATION_FAILED', 'Ada produk yang tidak dapat dijual di order manual', {
      fieldErrors: { lines: ['Hapus produk yang tidak tersedia'] },
      unsellableSkuIds: priced.skuIds,
    });
  }
  if (draft.typed !== null && (priced.total <= 0n || priced.total >= MAX_OPENING_TOTAL)) {
    throw fail(scope, 'VALIDATION_FAILED', 'Total pesanan tidak sah', {
      fieldErrors: { lines: ['Total harus lebih dari nol dan di bawah satu triliun rupiah'] },
    });
  }
  return { method, priced };
}

function draftSnapshot(
  ctx: ManualContext,
  draft: ParsedDraft,
  p: Priced,
  at: Date,
): Record<string, unknown> {
  return {
    source: 'MANUAL',
    draft: true,
    customer: draft.customer,
    address: draft.address,
    shippingMethod: snapshotMethod(p.method),
    pricing: {
      channelId: ctx.channelId,
      pricedAt: at.toISOString(),
      priceListIds: [
        ...new Set(p.priced.lines.map((l) => l.priceListId).filter((x) => x !== null)),
      ].sort(),
    },
    tax: {
      pricesIncludeTax: ctx.pricesIncludeTax,
      isZeroTax: p.priced.isZeroTax,
      taxPointDate: p.priced.taxPointDate,
      modules: p.priced.taxModules,
    },
    storefrontId: ctx.storefrontId,
  };
}

/** Kunci order `DRAFT` milik company (RLS); bukan DRAFT → `CONFLICT ORDER_NOT_DRAFT`. */
async function lockDraft(
  tx: PoolClient,
  scope: CompanyScope,
  orderId: string,
): Promise<{
  id: string;
  orderNumber: string;
  updatedAt: Date;
  storefrontId: string;
  snapshot: Record<string, unknown>;
  isOpening: boolean;
}> {
  const { rows } = await tx.query<{
    id: string;
    order_number: string;
    status: string;
    updated_at: Date;
    storefront_id: string;
    snapshot: Record<string, unknown>;
    is_opening: boolean;
    opening_locked: boolean;
  }>(
    `SELECT id, order_number, status, updated_at, storefront_id, snapshot, is_opening, opening_locked
       FROM orders WHERE id = $1 FOR UPDATE`,
    [orderId],
  );
  const r = rows[0];
  if (r === undefined) throw fail(scope, 'NOT_FOUND', 'Pesanan tidak ditemukan');
  if (r.status !== 'DRAFT') {
    throw fail(scope, 'CONFLICT', 'Pesanan bukan draft', { reason: 'ORDER_NOT_DRAFT' });
  }
  if (r.opening_locked) {
    throw fail(scope, 'CONFLICT', 'Pesanan ada di saldo awal yang sudah divalidasi', {
      reason: 'ORDER_IN_OPENING_BALANCE',
    });
  }
  return {
    id: r.id,
    orderNumber: r.order_number,
    updatedAt: r.updated_at,
    storefrontId: r.storefront_id,
    snapshot: r.snapshot,
    isOpening: r.is_opening,
  };
}

async function writeDraftHeader(
  tx: PoolClient,
  orderId: string,
  customerId: string,
  p: Priced,
  snapshot: Record<string, unknown>,
  userId: string,
): Promise<Date> {
  const t = p.priced.totals;
  const { rows } = await tx.query<{ updated_at: Date }>(
    `UPDATE orders SET customer_account_id = $2, shipping_method_id = $3, subtotal_amount = $4,
            discount_amount = 0, tax_amount = $5, prices_include_tax = $6, shipping_amount = $7,
            unique_code_amount = 0, total_amount = $8, snapshot = $9::jsonb,
            opening_editors = CASE WHEN is_opening AND NOT $10::uuid = ANY(opening_editors)
              THEN array_append(opening_editors, $10::uuid) ELSE opening_editors END,
            updated_at = clock_timestamp()
      WHERE id = $1
     RETURNING updated_at`,
    [
      orderId,
      customerId,
      p.method.id,
      t.subtotal,
      t.tax,
      t.pricesIncludeTax,
      t.shipping,
      t.total,
      JSON.stringify(snapshot),
      userId,
    ],
  );
  return (rows[0] as { updated_at: Date }).updated_at;
}

/** Baris draft tanpa gudang/reservasi: gudang dan cost ditetapkan saat `order.place`. */
async function replaceDraftLines(
  tx: PoolClient,
  scope: CompanyScope,
  orderId: string,
  p: Priced,
  warehouseByLine: ReadonlyMap<string, string>,
  costs: ReadonlyMap<string, string | null>,
): Promise<void> {
  await tx.query(`DELETE FROM order_lines WHERE order_id = $1`, [orderId]);
  await insertOrderLines(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    orderId,
    lines: p.priced.lines,
    taxByLine: p.priced.taxByLine,
    warehouseByLine,
    costs,
  });
}

/** Daftar gudang efektif storefront internal (`11` §2.7); kosong → belum ada gudang jual. */
async function sellableWarehouses(
  tx: PoolClient,
  scope: CompanyScope,
  storefrontId: string,
): Promise<string[]> {
  const priority = await readWarehousePriority(tx, storefrontId);
  const ids = await resolveSellableWarehouses(tx, priority.warehouseIds);
  if (ids.length === 0) {
    throw fail(scope, 'INTEGRATION_NOT_CONFIGURED', 'Gudang jual default belum diatur');
  }
  return ids;
}

/**
 * Gudang baris draft ber-stok: gudang pertama daftar efektif (CHECK `order_lines_warehouse_ck`),
 * tanpa reservasi; `order.place` mengalokasikan ulang (`11` §3).
 */
async function draftWarehouses(
  tx: PoolClient,
  scope: CompanyScope,
  storefrontId: string,
  p: Priced,
): Promise<ReadonlyMap<string, string>> {
  const tracked = p.priced.lines.filter((l) => l.trackInventory);
  if (tracked.length === 0) return new Map();
  const first = (await sellableWarehouses(tx, scope, storefrontId))[0] as string;
  return new Map(tracked.map((l) => [l.id, first]));
}

async function audit(
  tx: PoolClient,
  scope: CompanyScope,
  action: AuditAction,
  orderId: string,
  before: AuditSnapshot | null,
  after: AuditSnapshot,
): Promise<void> {
  await writeAudit(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    actorType: 'USER',
    actorId: scope.userId,
    action,
    resourceType: 'order',
    resourceId: orderId,
    before,
    after,
    correlationId: scope.correlationId,
  });
}

/**
 * `order.createManual` — order `DRAFT` (`10` §7.3). Pesanan lama (`opening`) hanya lewat
 * `createOpeningOrder` modul Saldo awal, yang mengisi `requireOpeningPossible`.
 */
export function createManualOrder(
  call: DomainCall,
  input: ManualOrderInput,
  requireOpeningPossible?: (tx: PoolClient, scope: CompanyScope) => Promise<void>,
): Promise<ManualDraftResult> {
  const { idempotencyKey, ...payload } = input;
  let draft: ParsedDraft | null = null;
  return runMutation(
    call,
    {
      operation: 'order.manual.create',
      permission: 'order.createManual',
      idempotencyKey,
      payload,
      validate: (errors) => {
        draft = parseDraft(errors, input);
        if (draft.typed !== null && requireOpeningPossible === undefined)
          errors.add('opening', 'Tidak didukung di sini');
      },
    },
    async (tx, scope) => {
      const d = draft as ParsedDraft;
      const opening = d.typed !== null;
      if (opening) await requireOpeningPossible?.(tx, scope);
      const now = new Date();
      const ctx = await manualContext(tx, scope);
      const p = await priceDraft(tx, scope, ctx, d, now, 'order.manual.create');
      const warehouseByLine = await draftWarehouses(tx, scope, ctx.storefrontId, p);
      const customerId = await getOrCreateGuestCustomer(tx, d.customer);
      const orderNumber = await allocateOrderNumber(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        year: p.priced.taxPointDate.slice(0, 4),
      });
      const orderId = uuidv7();
      const t = p.priced.totals;
      const { rows } = await tx.query<{ updated_at: Date }>(
        `INSERT INTO orders (id, tenant_id, company_id, storefront_id, channel_id, order_number,
            customer_account_id, shipping_method_id, status, currency, subtotal_amount,
            discount_amount, tax_amount, prices_include_tax, shipping_amount, unique_code_amount,
            total_amount, snapshot, created_actor_type, created_by, is_opening, opening_editors)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'DRAFT', 'IDR', $9, 0, $10, $11, $12, 0, $13,
            $14::jsonb, 'STAFF', $15, $16, CASE WHEN $16 THEN ARRAY[$15::uuid] ELSE '{}' END)
         RETURNING updated_at`,
        [
          orderId,
          scope.tenantId,
          scope.companyId,
          ctx.storefrontId,
          ctx.channelId,
          orderNumber,
          customerId,
          p.method.id,
          t.subtotal,
          t.tax,
          t.pricesIncludeTax,
          t.shipping,
          t.total,
          JSON.stringify(draftSnapshot(ctx, d, p, now)),
          scope.userId,
          opening,
        ],
      );
      await insertOrderLines(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        orderId,
        lines: p.priced.lines,
        taxByLine: p.priced.taxByLine,
        warehouseByLine,
        costs: new Map(),
      });
      await audit(tx, scope, 'order.manual.created', orderId, null, {
        status: 'DRAFT',
        orderNumber,
        lineCount: p.priced.lines.length,
        total: t.total,
        ...(opening ? { opening } : {}),
      });
      return {
        result: {
          orderId,
          orderNumber,
          status: 'DRAFT' as const,
          totals: t,
          updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
        },
      };
    },
  );
}

/** `order.updateDraft` — ganti seluruh isi draft; `expectedUpdatedAt` beda → `CONFLICT`. */
export function updateManualOrderDraft(
  call: DomainCall,
  input: ManualOrderInput & { readonly orderId: string; readonly expectedUpdatedAt: string },
): Promise<ManualDraftResult> {
  const { idempotencyKey, ...payload } = input;
  let draft: ParsedDraft | null = null;
  return runMutation(
    call,
    {
      operation: 'order.manual.update',
      permission: 'order.createManual',
      idempotencyKey,
      payload,
      validate: (errors) => {
        if (typeof input.orderId !== 'string' || !isUuid(input.orderId)) {
          errors.add('orderId', 'UUID');
        }
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        draft = parseDraft(errors, input);
      },
    },
    async (tx, scope) => {
      const d = draft as ParsedDraft;
      const order = await lockDraft(tx, scope, input.orderId.toLowerCase());
      if (order.updatedAt.getTime() !== Date.parse(input.expectedUpdatedAt)) {
        throw fail(scope, 'CONFLICT', 'Draft sudah diubah orang lain; muat ulang', {
          reason: 'STALE_DRAFT',
        });
      }
      if (order.isOpening !== (d.typed !== null)) {
        throw fail(scope, 'VALIDATION_FAILED', 'Jenis pesanan tidak dapat diubah', {
          fieldErrors: { opening: ['Buang draft ini lalu buat yang baru'] },
        });
      }
      const now = new Date();
      const ctx = await manualContext(tx, scope);
      const p = await priceDraft(tx, scope, ctx, d, now, 'order.manual.update');
      const warehouseByLine = await draftWarehouses(tx, scope, ctx.storefrontId, p);
      const customerId = await getOrCreateGuestCustomer(tx, d.customer);
      await replaceDraftLines(tx, scope, order.id, p, warehouseByLine, new Map());
      const updatedAt = await writeDraftHeader(
        tx,
        order.id,
        customerId,
        p,
        draftSnapshot(ctx, d, p, now),
        scope.userId,
      );
      await audit(
        tx,
        scope,
        'order.manual.updated',
        order.id,
        { status: 'DRAFT' },
        { status: 'DRAFT', lineCount: p.priced.lines.length, total: p.priced.totals.total },
      );
      return {
        result: {
          orderId: order.id,
          orderNumber: order.orderNumber,
          status: 'DRAFT' as const,
          totals: p.priced.totals,
          updatedAt: updatedAt.toISOString(),
        },
      };
    },
  );
}

/** `order.discardDraft` — `DRAFT → CANCELLED` (tanpa event: tidak ada reservasi/payment). */
export function discardManualOrderDraft(
  call: DomainCall,
  input: { readonly orderId: string; readonly idempotencyKey: string },
): Promise<{ orderId: string; status: 'CANCELLED' }> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'order.manual.discard',
      permission: 'order.createManual',
      idempotencyKey,
      payload,
      validate: (errors) => {
        if (typeof input.orderId !== 'string' || !isUuid(input.orderId)) {
          errors.add('orderId', 'UUID');
        }
      },
    },
    async (tx, scope) => {
      const order = await lockDraft(tx, scope, input.orderId.toLowerCase());
      await tx.query(`UPDATE orders SET status = 'CANCELLED', updated_at = now() WHERE id = $1`, [
        order.id,
      ]);
      await tx.query(
        `INSERT INTO order_status_history (id, tenant_id, company_id, order_id, from_status,
            to_status, actor_type, actor_id, reason, occurred_at)
         VALUES ($1, $2, $3, $4, 'DRAFT', 'CANCELLED', 'STAFF', $5, 'DRAFT_DISCARDED', now())`,
        [uuidv7(), scope.tenantId, scope.companyId, order.id, scope.userId],
      );
      await audit(
        tx,
        scope,
        'order.manual.discarded',
        order.id,
        { status: 'DRAFT' },
        { status: 'CANCELLED' },
      );
      return { result: { orderId: order.id, status: 'CANCELLED' as const } };
    },
  );
}

/** `order.place` — `DRAFT → PLACED` (`10` §7.3 urutan 1–6). */
export function placeManualOrder(
  call: DomainCall,
  input: {
    readonly orderId: string;
    readonly expectedTotal: string;
    /** Opsional: versi draft yang ditinjau staf (`10` §7.3). */
    readonly expectedUpdatedAt?: string;
    readonly idempotencyKey: string;
  },
): Promise<ManualPlaceResult> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'order.manual.place',
      permission: 'order.createManual',
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      validate: (errors) => {
        if (typeof input.orderId !== 'string' || !isUuid(input.orderId)) {
          errors.add('orderId', 'UUID');
        }
        if (
          typeof input.expectedTotal !== 'string' ||
          !isMoneyAmount(input.expectedTotal) ||
          input.expectedTotal.startsWith('-')
        ) {
          errors.add('expectedTotal', 'String desimal ≥ 0');
        }
        if (input.expectedUpdatedAt !== undefined) {
          checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        }
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      // 1. Kunci draft.
      const order = await lockDraft(tx, scope, input.orderId.toLowerCase());
      if (order.isOpening) {
        throw fail(scope, 'CONFLICT', 'Pesanan lama ditempatkan lewat saldo awal', {
          reason: 'OPENING_ORDER',
        });
      }
      if (
        input.expectedUpdatedAt !== undefined &&
        order.updatedAt.getTime() !== Date.parse(input.expectedUpdatedAt)
      ) {
        throw fail(scope, 'CONFLICT', 'Draft sudah diubah orang lain; muat ulang', {
          reason: 'STALE_DRAFT',
        });
      }
      const snap = order.snapshot as {
        customer?: { email: string; fullName: string; phone: string };
        address?: CheckoutAddress | null;
        shippingMethod?: { id?: string };
      };
      const { rows: lineRows } = await tx.query<{ sku_id: string; qty: number }>(
        `SELECT sku_id, qty FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
        [order.id],
      );
      if (snap.customer === undefined || snap.customer.email === '') {
        throw new AppError('INTERNAL_ERROR', 'Terjadi kesalahan', cid);
      }
      const d: ParsedDraft = {
        customer: snap.customer,
        address: snap.address ?? null,
        shippingMethodId: snap.shippingMethod?.id ?? '',
        items: lineRows.map((l) => ({ skuId: l.sku_id, qty: Number(l.qty) })),
        typed: null,
      };
      if (d.items.length === 0) {
        throw fail(scope, 'VALIDATION_FAILED', 'Draft tanpa baris', {
          fieldErrors: { lines: ['Tambahkan minimal satu produk'] },
        });
      }
      // 2. Reprice di channel MANUAL.
      const now = new Date();
      const ctx = await manualContext(tx, scope);
      const p = await priceDraft(tx, scope, ctx, d, now, 'order.manual.place');
      const t = p.priced.totals;
      if (p.priced.total !== toScaledInteger(input.expectedTotal)) {
        throw new AppError('PRICE_CHANGED', 'Harga berubah. Periksa kembali pesanan.', cid, {
          lines: p.priced.lines.map((l) => ({
            skuId: l.skuId,
            unitPrice: l.unitPrice,
            qty: l.qty,
          })),
          ...t,
        });
      }
      // 3. Total, rekening, kebijakan posting.
      if (p.priced.total <= 0n) {
        throw fail(scope, 'VALIDATION_FAILED', 'Total pesanan harus lebih dari nol', {
          fieldErrors: { lines: ['Total pesanan harus lebih dari nol'] },
        });
      }
      const accounts = await listTransferAccounts(tx);
      if (accounts.length === 0) {
        throw fail(scope, 'INTEGRATION_NOT_CONFIGURED', 'Rekening transfer belum diatur');
      }
      const policy = await assertPolicyApproved(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        correlationId: cid,
      });
      // 4. Alokasi gudang berprioritas + reservasi (`11` §3), sebelum baris ditulis ulang
      // (baris baru memakai id hasil pricing; baris draft lama tanpa reservasi dihapus).
      const deadline = new Date(now.getTime() + ctx.paymentDeadlineHours * 3_600_000);
      const tracked = p.priced.lines.filter((l) => l.trackInventory);
      let warehouseByLine: ReadonlyMap<string, string> = new Map();
      if (tracked.length > 0) {
        const warehouses = await sellableWarehouses(tx, scope, ctx.storefrontId);
        try {
          const allocation = await allocateReservations(
            tx,
            {
              tenantId: scope.tenantId,
              companyId: scope.companyId,
              userId: scope.userId,
              correlationId: cid,
            },
            {
              sourceType: 'ORDER_LINE',
              warehouseIds: warehouses,
              expiresAt: deadline.toISOString(),
              lines: tracked.map((l) => ({ sourceId: l.id, skuId: l.skuId, qty: String(l.qty) })),
            },
          );
          warehouseByLine = allocation.firstWarehouse;
        } catch (error) {
          if (error instanceof AppError && error.code === 'INSUFFICIENT_STOCK') {
            const skuId = (error.details as { skuId?: string } | undefined)?.skuId;
            throw new AppError('INSUFFICIENT_STOCK', 'Stok tidak mencukupi', cid, { skuId });
          }
          throw error;
        }
      }
      // Flag stok SKU dikunci sampai commit (DEC-R1A-45).
      if (!(await lockSkusTrackInventoryUnchanged(tx, p.priced.lines))) {
        throw new AppError('CONFLICT', 'Produk berubah; muat ulang pesanan', cid, {
          reason: 'SKU_CHANGED',
        });
      }
      // 5. Tulis ulang baris dengan harga final (gudang pertama + estimasi cost).
      const costs = await getEstimatedUnitCosts(
        tx,
        tracked.map((l) => ({ warehouseId: warehouseByLine.get(l.id) as string, skuId: l.skuId })),
      );
      await replaceDraftLines(tx, scope, order.id, p, warehouseByLine, costs);
      // 6. DRAFT → PLACED (tanpa token akses), payment, riwayat, event.
      const customerId = await getOrCreateGuestCustomer(tx, d.customer);
      const snapshot = {
        source: 'MANUAL',
        customer: d.customer,
        address: d.address,
        shippingMethod: snapshotMethod(p.method),
        paymentMethod: 'MANUAL_TRANSFER',
        uniqueCodeMode: 'NONE',
        paymentDeadlineAt: deadline.toISOString(),
        policy: { postingPolicyVersionId: policy.id },
        pricing: {
          channelId: ctx.channelId,
          pricedAt: now.toISOString(),
          priceListIds: [
            ...new Set(p.priced.lines.map((l) => l.priceListId).filter((x) => x !== null)),
          ].sort(),
        },
        tax: {
          pricesIncludeTax: ctx.pricesIncludeTax,
          isZeroTax: p.priced.isZeroTax,
          taxPointDate: p.priced.taxPointDate,
          modules: p.priced.taxModules,
        },
        storefrontId: ctx.storefrontId,
      };
      await writeDraftHeader(tx, order.id, customerId, p, snapshot, scope.userId);
      await tx.query(
        `UPDATE orders SET status = 'PLACED', placed_at = $2, payment_deadline_at = $3,
                updated_at = now()
          WHERE id = $1`,
        [order.id, now, deadline],
      );
      await tx.query(
        `INSERT INTO order_status_history (id, tenant_id, company_id, order_id, from_status,
            to_status, actor_type, actor_id, occurred_at)
         VALUES ($1, $2, $3, $4, 'DRAFT', 'PLACED', 'STAFF', $5, $6)`,
        [uuidv7(), scope.tenantId, scope.companyId, order.id, scope.userId, now],
      );
      const amount = ceilRupiah(t.total);
      await createPendingManualTransfer(tx, {
        orderId: order.id,
        amountDue: amount,
        deadlineAt: deadline,
      });
      await audit(
        tx,
        scope,
        'order.manual.placed',
        order.id,
        { status: 'DRAFT' },
        { status: 'PLACED', total: t.total, paymentDeadlineAt: deadline.toISOString() },
      );
      const events: PendingEvent[] = [
        {
          eventName: 'order.placed',
          aggregateType: 'order',
          aggregateId: order.id,
          payload: {
            orderId: order.id,
            orderNumber: order.orderNumber,
            storefrontId: ctx.storefrontId,
            totalAmount: t.total,
            paymentDeadlineAt: deadline.toISOString(),
            source: 'MANUAL',
          },
        },
      ];
      return {
        result: {
          orderId: order.id,
          orderNumber: order.orderNumber,
          status: 'PLACED' as const,
          totals: t,
          paymentDeadlineAt: deadline.toISOString(),
          instructions: {
            method: 'MANUAL_TRANSFER' as const,
            amount,
            reference: order.orderNumber,
            deadlineAt: deadline.toISOString(),
            accounts,
          },
        },
        events,
      };
    },
  );
}

export interface ManualOrderContext {
  /** `null` bila storefront internal belum ada atau tidak aktif. */
  readonly storefrontId: string | null;
  readonly shippingMethods: readonly CheckoutShippingMethod[];
  readonly drafts: readonly {
    readonly id: string;
    readonly orderNumber: string;
    readonly customerName: string;
    readonly totalAmount: string;
    /** Pesanan lama untuk saldo awal; `openingLocked` = ada di dokumen yang sudah divalidasi. */
    readonly isOpening: boolean;
    readonly openingLocked: boolean;
    readonly createdAt: string;
    readonly updatedAt: string;
  }[];
}

/**
 * `order.manualContext` — storefront internal, metode kirim aktifnya, dan draft terbuka
 * (terbaru dulu, maks. 100, ditambah maks. 200 pesanan lama) untuk layar order manual (`10` §7.3). Permission
 * `order.createManual`.
 */
export function getManualOrderContext(call: DomainCall): Promise<ManualOrderContext> {
  // Nama customer disamarkan tanpa `customer.read` company-wide (sama dengan order.list).
  const canCustomer = companyWide(call.ctx, 'customer.read');
  return runQuery(call, 'order.createManual', async (tx) => {
    const sf = await getManualOrderStorefront(tx);
    if (sf === null || sf.status !== 'ACTIVE') {
      return { storefrontId: null, shippingMethods: [], drafts: [] };
    }
    const shippingMethods = await listCheckoutShippingMethods(tx, sf.storefrontId);
    const { rows } = await tx.query<{
      id: string;
      order_number: string;
      full_name: string | null;
      total_amount: string;
      is_opening: boolean;
      opening_locked: boolean;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, order_number, snapshot #>> '{customer,fullName}' AS full_name, total_amount,
              is_opening, opening_locked, created_at, updated_at
         FROM (SELECT o.*, row_number() OVER (PARTITION BY is_opening
                                              ORDER BY created_at DESC, id DESC) AS n
                 FROM orders o
                WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
                  AND storefront_id = $1 AND status = 'DRAFT') d
        WHERE n <= CASE WHEN is_opening THEN 200 ELSE 100 END
        ORDER BY created_at DESC, id DESC`,
      [sf.storefrontId],
    );
    return {
      storefrontId: sf.storefrontId,
      shippingMethods,
      drafts: rows.map((r) => ({
        id: r.id,
        orderNumber: r.order_number,
        customerName: canCustomer ? (r.full_name ?? '') : maskName(r.full_name ?? ''),
        totalAmount: r.total_amount,
        isOpening: r.is_opening,
        openingLocked: r.opening_locked,
        createdAt: r.created_at.toISOString(),
        updatedAt: r.updated_at.toISOString(),
      })),
    };
  });
}
