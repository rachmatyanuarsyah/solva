/**
 * Purchase order — kontrak R1a `13` §3–§4 (FR-099, DEC-R1A-63, DEC-R1A-64).
 *
 *   DRAFT ─▶ APPROVED ─▶ PARTIALLY_RECEIVED ─▶ RECEIVED ─▶ CLOSED
 *     └────────┴─▶ CANCELLED (tanpa penerimaan)
 *
 * Status penerimaan hanya berubah lewat `receipts.ts`. Penjaga transisi ada di database.
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import { describeUoms, lockSkusForInventory } from '../catalog/inventory-lock.js';
import {
  FieldErrors,
  NEXT_VERSION,
  checkInstant,
  checkUuid,
  requirePermission,
  runMutation,
  runQuery,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import {
  QTY_SCALE,
  VALUE_SCALE,
  averageOf,
  divRoundHalfUp,
  formatScaled,
  parseScaled,
} from '../inventory/decimal.js';
import {
  allocateNumber,
  checkUuidField,
  companyToday,
  describeWarehouses,
  invalidState,
  notFound,
  pageArgs,
  skuLabels,
} from '../inventory/doc-common.js';
import type { Page } from '../inventory/doc-common.js';
import { userNames } from '../rbac/enforce.js';
import {
  MAX_LINES,
  PO_APPROVE,
  PO_MANAGE,
  QUANTITY_PRECISION,
  READ,
  assertFresh,
  audit,
  checkDate,
  checkText,
  event,
  mapPurchasingError,
  requireAnyPermission,
} from './common.js';
import { requireActiveGoodsSupplier, supplierNames } from './suppliers.js';

export const PURCHASE_ORDER_STATUSES = [
  'DRAFT',
  'APPROVED',
  'PARTIALLY_RECEIVED',
  'RECEIVED',
  'CLOSED',
  'CANCELLED',
] as const;
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUSES)[number];

const q6 = (t: string): bigint => parseScaled(t, QTY_SCALE) ?? 0n;
const v4 = (t: string): bigint => parseScaled(t, VALUE_SCALE) ?? 0n;
const TEN6 = 10n ** BigInt(QTY_SCALE);

/** `ROUND(qty × harga, 4)` (3.1.4). */
export const purchaseLineValue = (quantity: string, unitPrice: string): bigint =>
  divRoundHalfUp(q6(quantity) * v4(unitPrice), TEN6);

/** `qty × konversi`; `null` bila tidak tepat 6 desimal (qty tidak dibulatkan, 3.1.14.4). */
export function purchaseBaseQuantity(quantity: string, conversion: string): bigint | null {
  const product = q6(quantity) * q6(conversion);
  return product % TEN6 === 0n ? product / TEN6 : null;
}

export interface OrderHeader {
  id: string;
  po_number: string;
  supplier_id: string;
  status: PurchaseOrderStatus;
  order_date: string;
  expected_date: string | null;
  note: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  cancelled_by: string | null;
  cancelled_at: Date | null;
  closed_by: string | null;
  closed_at: Date | null;
  status_reason: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

const HEADER = `id, po_number, supplier_id, status, to_char(order_date, 'YYYY-MM-DD') AS order_date,
  to_char(expected_date, 'YYYY-MM-DD') AS expected_date, note, approved_by, approved_at,
  cancelled_by, cancelled_at, closed_by, closed_at, status_reason, created_by, created_at,
  updated_at`;

export interface OrderLineRow {
  id: string;
  line_no: number;
  sku_id: string;
  warehouse_id: string;
  purchase_uom_id: string;
  base_uom_id: string;
  conversion_to_base: string;
  quantity: string;
  unit_price: string;
  quantity_received: string;
}

export async function readOrder(
  tx: PoolClient,
  scope: CompanyScope,
  id: string,
  lock: boolean,
): Promise<OrderHeader> {
  const { rows } = await tx.query<OrderHeader>(
    `SELECT ${HEADER} FROM purchase_orders
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`,
    [scope.tenantId, scope.companyId, id.toLowerCase()],
  );
  if (rows[0] === undefined) throw notFound(scope.correlationId, 'PO');
  return rows[0];
}

export async function readOrderLines(
  tx: PoolClient,
  scope: CompanyScope,
  orderIds: readonly string[],
): Promise<(OrderLineRow & { purchase_order_id: string })[]> {
  const { rows } = await tx.query<OrderLineRow & { purchase_order_id: string }>(
    `SELECT purchase_order_id, id, line_no, sku_id, warehouse_id, purchase_uom_id, base_uom_id,
            conversion_to_base::text, quantity::text, unit_price::text, quantity_received::text
       FROM purchase_order_lines
      WHERE tenant_id = $1 AND company_id = $2 AND purchase_order_id = ANY($3::uuid[])
      ORDER BY purchase_order_id, line_no`,
    [scope.tenantId, scope.companyId, orderIds],
  );
  return rows;
}

export function groupByOrder<T extends { readonly purchase_order_id: string }>(
  lines: readonly T[],
): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const l of lines) {
    const list = out.get(l.purchase_order_id) ?? [];
    list.push(l);
    out.set(l.purchase_order_id, list);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Baca
// ---------------------------------------------------------------------------

export interface PurchaseOrderSummary {
  readonly id: string;
  readonly poNumber: string;
  readonly supplierId: string;
  readonly supplierName: string;
  readonly status: PurchaseOrderStatus;
  readonly orderDate: string;
  readonly expectedDate: string | null;
  readonly total: string;
}

export interface PurchaseOrderLine {
  readonly id: string;
  readonly lineNo: number;
  readonly skuId: string;
  readonly skuCode: string;
  readonly skuName: string;
  readonly warehouseId: string;
  readonly warehouseName: string;
  readonly purchaseUomId: string;
  readonly purchaseUomCode: string;
  readonly baseUomCode: string;
  readonly conversionToBase: string;
  readonly quantity: string;
  readonly quantityReceived: string;
  readonly unitPrice: string;
  readonly value: string;
}

interface PersonAt {
  readonly name: string;
  readonly at: string;
}

export interface PurchaseOrder extends PurchaseOrderSummary {
  readonly note: string | null;
  readonly statusReason: string | null;
  readonly created: PersonAt;
  readonly approved: PersonAt | null;
  readonly cancelled: PersonAt | null;
  readonly closed: PersonAt | null;
  readonly updatedAt: string;
  readonly lines: readonly PurchaseOrderLine[];
}

const total = (lines: readonly OrderLineRow[]): string =>
  formatScaled(
    lines.reduce((a, l) => a + purchaseLineValue(l.quantity, l.unit_price), 0n),
    VALUE_SCALE,
  );

const summary = (
  h: OrderHeader,
  lines: readonly OrderLineRow[],
  suppliers: ReadonlyMap<string, string>,
): PurchaseOrderSummary => ({
  id: h.id,
  poNumber: h.po_number,
  supplierId: h.supplier_id,
  supplierName: suppliers.get(h.supplier_id) ?? '',
  status: h.status,
  orderDate: h.order_date,
  expectedDate: h.expected_date,
  total: total(lines),
});

export interface PurchaseOrderListInput {
  readonly status?: unknown;
  readonly supplierId?: unknown;
  readonly poNumber?: unknown;
  readonly cursor?: unknown;
  readonly limit?: unknown;
}

/** `purchasing.po.list` — terbaru dulu; `poNumber` = awalan nomor. */
export function listPurchaseOrders(
  call: DomainCall,
  input: PurchaseOrderListInput = {},
): Promise<Page<PurchaseOrderSummary>> {
  let page = { cursor: null as string | null, limit: 50 };
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const { rows } = await tx.query<OrderHeader>(
        `SELECT ${HEADER} FROM purchase_orders
          WHERE tenant_id = $1 AND company_id = $2 AND ($3::text IS NULL OR status = $3)
            AND ($4::uuid IS NULL OR supplier_id = $4)
            AND ($5::text IS NULL OR starts_with(po_number, $5))
            AND ($6::uuid IS NULL OR id < $6)
          ORDER BY id DESC LIMIT $7`,
        [
          scope.tenantId,
          scope.companyId,
          input.status ?? null,
          input.supplierId ?? null,
          input.poNumber ?? null,
          page.cursor,
          page.limit + 1,
        ],
      );
      const headers = rows.slice(0, page.limit);
      const lines = groupByOrder(
        await readOrderLines(
          tx,
          scope,
          headers.map((h) => h.id),
        ),
      );
      const names = await supplierNames(
        tx,
        scope,
        headers.map((h) => h.supplier_id),
      );
      return {
        items: headers.map((h) => summary(h, lines.get(h.id) ?? [], names)),
        nextCursor: rows.length > page.limit ? (headers.at(-1)?.id ?? null) : null,
      };
    },
    (errors) => {
      page = pageArgs(errors, input);
      if (
        input.status !== undefined &&
        input.status !== null &&
        !(PURCHASE_ORDER_STATUSES as readonly unknown[]).includes(input.status)
      )
        errors.add('status', 'Status tidak dikenal');
      checkUuid(errors, 'supplierId', input.supplierId, true);
      if (
        input.poNumber !== undefined &&
        input.poNumber !== null &&
        (typeof input.poNumber !== 'string' || !/^[A-Z0-9-]{1,32}$/.test(input.poNumber))
      )
        errors.add('poNumber', 'Huruf besar/angka/-, maks 32');
    },
  );
}

/** `purchasing.po.get`. */
export function getPurchaseOrder(
  call: DomainCall,
  input: { readonly purchaseOrderId?: unknown },
): Promise<PurchaseOrder> {
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const h = await readOrder(tx, scope, input.purchaseOrderId as string, false);
      const lines = await readOrderLines(tx, scope, [h.id]);
      const suppliers = await supplierNames(tx, scope, [h.supplier_id]);
      const skus = await skuLabels(
        tx,
        lines.map((l) => l.sku_id),
      );
      const warehouses = await describeWarehouses(
        tx,
        scope,
        lines.map((l) => l.warehouse_id),
      );
      const uoms = await describeUoms(
        tx,
        lines.flatMap((l) => [l.purchase_uom_id, l.base_uom_id]),
      );
      const people = await userNames(tx, [
        h.created_by,
        h.approved_by,
        h.cancelled_by,
        h.closed_by,
      ]);
      const person = (id: string | null, at: Date | null): PersonAt | null =>
        id === null || at === null ? null : { name: people.get(id) ?? '', at: at.toISOString() };
      return {
        ...summary(h, lines, suppliers),
        note: h.note,
        statusReason: h.status_reason,
        created: person(h.created_by, h.created_at) as PersonAt,
        approved: person(h.approved_by, h.approved_at),
        cancelled: person(h.cancelled_by, h.cancelled_at),
        closed: person(h.closed_by, h.closed_at),
        updatedAt: h.updated_at.toISOString(),
        lines: lines.map((l) => ({
          id: l.id,
          lineNo: l.line_no,
          skuId: l.sku_id,
          skuCode: skus.get(l.sku_id)?.skuCode ?? '',
          skuName: skus.get(l.sku_id)?.name ?? '',
          warehouseId: l.warehouse_id,
          warehouseName: warehouses.get(l.warehouse_id)?.name ?? '',
          purchaseUomId: l.purchase_uom_id,
          purchaseUomCode: uoms.get(l.purchase_uom_id)?.code ?? '',
          baseUomCode: uoms.get(l.base_uom_id)?.code ?? '',
          conversionToBase: l.conversion_to_base,
          quantity: l.quantity,
          quantityReceived: l.quantity_received,
          unitPrice: l.unit_price,
          value: formatScaled(purchaseLineValue(l.quantity, l.unit_price), VALUE_SCALE),
        })),
      };
    },
    (errors) => checkUuid(errors, 'purchaseOrderId', input.purchaseOrderId),
  );
}

// ---------------------------------------------------------------------------
// Tulis
// ---------------------------------------------------------------------------

export interface PurchaseOrderLineInput {
  readonly skuId: string;
  readonly warehouseId: string;
  readonly purchaseUomId: string;
  readonly conversionToBase: string;
  readonly quantity: string;
  /** Harga per satuan beli yang benar-benar dibayar, termasuk PPN bila ada (DEC-R1A-63). */
  readonly unitPrice: string;
}

export interface PurchaseOrderFields {
  readonly supplierId: string;
  readonly orderDate: string;
  readonly expectedDate?: string | null;
  readonly note?: string | null;
  readonly lines: readonly PurchaseOrderLineInput[];
}

export interface PurchaseOrderWriteResult {
  readonly purchaseOrderId: string;
  readonly poNumber: string;
  readonly status: PurchaseOrderStatus;
  readonly updatedAt: string;
}

interface NormalOrder {
  supplierId: string;
  orderDate: string;
  expectedDate: string | null;
  note: string | null;
  lines: PurchaseOrderLineInput[];
  /** Ada baris yang qty base-nya tidak tepat 6 desimal. */
  imprecise?: boolean;
}

const EMPTY: NormalOrder = {
  supplierId: '',
  orderDate: '',
  expectedDate: null,
  note: null,
  lines: [],
};

/** Batas kolom `NUMERIC(20,6)` dan `NUMERIC(19,4)`; `null` bila di luar format atau batas. */
function decimal(value: unknown, scale: number, digits: number, min: bigint): string | null {
  const n = typeof value === 'string' ? parseScaled(value, scale) : null;
  return n === null || n < min || n >= 10n ** BigInt(digits) ? null : formatScaled(n, scale);
}

function normalize(errors: FieldErrors, input: PurchaseOrderFields): NormalOrder {
  const supplierId = checkUuidField(errors, 'supplierId', input.supplierId);
  const orderDate = checkDate(errors, 'orderDate', input.orderDate);
  const expectedDate =
    input.expectedDate === undefined || input.expectedDate === null
      ? null
      : checkDate(errors, 'expectedDate', input.expectedDate);
  if (orderDate !== null && expectedDate !== null && expectedDate < orderDate)
    errors.add('expectedDate', 'Tidak boleh sebelum tanggal PO');
  const note = checkText(errors, 'note', input.note, { max: 500 });
  const lines: PurchaseOrderLineInput[] = [];
  let imprecise = false;
  let sum = 0n;
  if (!Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > MAX_LINES) {
    errors.add('lines', `1–${String(MAX_LINES)} baris`);
    return { ...EMPTY };
  }
  (input.lines as readonly unknown[]).forEach((raw, i) => {
    const l = (raw ?? {}) as Record<string, unknown>;
    const f = (name: string): string => `lines.${String(i)}.${name}`;
    const skuId = checkUuidField(errors, f('skuId'), l['skuId']);
    const warehouseId = checkUuidField(errors, f('warehouseId'), l['warehouseId']);
    const purchaseUomId = checkUuidField(errors, f('purchaseUomId'), l['purchaseUomId']);
    const conversionToBase = decimal(l['conversionToBase'], QTY_SCALE, 20, 1n);
    const quantity = decimal(l['quantity'], QTY_SCALE, 20, 1n);
    const unitPrice = decimal(l['unitPrice'], VALUE_SCALE, 19, 0n);
    const positive = 'Desimal > 0, maksimal 6 angka di belakang koma';
    if (conversionToBase === null) errors.add(f('conversionToBase'), positive);
    if (quantity === null) errors.add(f('quantity'), positive);
    if (unitPrice === null)
      errors.add(f('unitPrice'), 'Desimal ≥ 0, maksimal 4 angka di belakang koma');
    if (conversionToBase !== null && quantity !== null) {
      const base = purchaseBaseQuantity(quantity, conversionToBase);
      if (base === null) {
        imprecise = true;
        errors.add(f('quantity'), 'Qty × konversi melebihi 6 angka di belakang koma');
      } else if (base >= 10n ** 20n) errors.add(f('quantity'), 'Qty terlalu besar');
      if (unitPrice !== null) {
        const value = purchaseLineValue(quantity, unitPrice);
        sum += value;
        // Batas kolom biaya NUMERIC(24,8): PO yang disetujui harus dapat diterima.
        if (value >= 10n ** 17n || averageOf(v4(unitPrice), q6(conversionToBase)) >= 10n ** 24n)
          errors.add(f('unitPrice'), 'Harga atau nilai baris terlalu besar');
      }
    }
    if (
      skuId !== null &&
      warehouseId !== null &&
      purchaseUomId !== null &&
      conversionToBase !== null &&
      quantity !== null &&
      unitPrice !== null
    )
      lines.push({ skuId, warehouseId, purchaseUomId, conversionToBase, quantity, unitPrice });
  });
  if (sum >= 10n ** 18n) errors.add('lines', 'Total PO terlalu besar');
  return {
    imprecise,
    supplierId: supplierId ?? '',
    orderDate: orderDate ?? '',
    expectedDate,
    note,
    lines,
  };
}

/** Rujukan aktif; SKU dikunci `FOR SHARE` supaya base UOM tidak berubah selama PO ditulis. */
async function checkReferences(
  tx: PoolClient,
  scope: CompanyScope,
  order: {
    readonly supplierId: string;
    readonly lines: readonly {
      readonly skuId: string;
      readonly warehouseId: string;
      readonly purchaseUomId: string;
      readonly conversionToBase: string;
    }[];
  },
): Promise<Map<string, string>> {
  await requireActiveGoodsSupplier(tx, scope, order.supplierId);
  const errors = new FieldErrors();
  const skus = await lockSkusForInventory(
    tx,
    order.lines.map((l) => l.skuId),
  );
  const warehouses = await describeWarehouses(
    tx,
    scope,
    order.lines.map((l) => l.warehouseId),
  );
  const uoms = await describeUoms(
    tx,
    order.lines.map((l) => l.purchaseUomId),
  );
  const base = new Map<string, string>();
  order.lines.forEach((l, i) => {
    const f = (name: string): string => `lines.${String(i)}.${name}`;
    const sku = skus.get(l.skuId);
    if (sku === undefined || sku.deleted) errors.add(f('skuId'), 'SKU tidak ditemukan');
    else if (!sku.trackInventory) errors.add(f('skuId'), 'SKU tidak dilacak stoknya');
    else if (sku.status !== 'ACTIVE') errors.add(f('skuId'), 'SKU tidak aktif');
    else {
      base.set(l.skuId, sku.baseUomId);
      if (l.purchaseUomId === sku.baseUomId && q6(l.conversionToBase) !== TEN6)
        errors.add(f('conversionToBase'), 'Wajib 1 untuk satuan dasar');
    }
    const w = warehouses.get(l.warehouseId);
    if (w === undefined) errors.add(f('warehouseId'), 'Gudang tidak ditemukan');
    else if (!w.receivable) errors.add(f('warehouseId'), 'Gudang wajib fisik dan aktif');
    const u = uoms.get(l.purchaseUomId);
    if (u === undefined) errors.add(f('purchaseUomId'), 'Satuan tidak ditemukan');
    else if (!u.active) errors.add(f('purchaseUomId'), 'Satuan tidak aktif');
  });
  errors.throwIfAny(scope.correlationId);
  return base;
}

async function assertOrderDate(tx: PoolClient, scope: CompanyScope, date: string): Promise<void> {
  if (date <= (await companyToday(tx, scope))) return;
  const errors = new FieldErrors();
  errors.add('orderDate', 'Tidak boleh di masa depan');
  errors.throwIfAny(scope.correlationId);
}

async function insertLines(
  tx: PoolClient,
  scope: CompanyScope,
  orderId: string,
  lines: readonly PurchaseOrderLineInput[],
  base: ReadonlyMap<string, string>,
): Promise<void> {
  await tx.query(
    `INSERT INTO purchase_order_lines (id, tenant_id, company_id, purchase_order_id, line_no, sku_id,
        warehouse_id, purchase_uom_id, base_uom_id, conversion_to_base, quantity, unit_price)
     SELECT x.id, $1, $2, $3, x.line_no, x.sku_id, x.warehouse_id, x.uom_id, x.base_id,
            x.conversion, x.quantity, x.price
       FROM unnest($4::uuid[], $5::int[], $6::uuid[], $7::uuid[], $8::uuid[], $9::uuid[],
                   $10::numeric[], $11::numeric[], $12::numeric[])
         AS x(id, line_no, sku_id, warehouse_id, uom_id, base_id, conversion, quantity, price)`,
    [
      scope.tenantId,
      scope.companyId,
      orderId,
      lines.map(() => uuidv7()),
      lines.map((_, i) => i + 1),
      lines.map((l) => l.skuId),
      lines.map((l) => l.warehouseId),
      lines.map((l) => l.purchaseUomId),
      lines.map((l) => base.get(l.skuId)),
      lines.map((l) => l.conversionToBase),
      lines.map((l) => l.quantity),
      lines.map((l) => l.unitPrice),
    ],
  );
}

const resource = (id: string) => ({ type: 'purchase_order', id });

const linesTotal = (lines: readonly PurchaseOrderLineInput[]): string =>
  formatScaled(
    lines.reduce((a, l) => a + purchaseLineValue(l.quantity, l.unitPrice), 0n),
    VALUE_SCALE,
  );

export interface CreatePurchaseOrderInput extends PurchaseOrderFields {
  readonly idempotencyKey: string;
}

/** `purchasing.po.create` — `DRAFT` dengan nomor `PO-YYYY-`. */
export function createPurchaseOrder(
  call: DomainCall,
  input: CreatePurchaseOrderInput,
): Promise<PurchaseOrderWriteResult> {
  const { idempotencyKey, ...payload } = input;
  let o = EMPTY;
  return runMutation(
    call,
    {
      operation: 'purchasing.po.create',
      permission: PO_MANAGE,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPurchasingError,
      validate: (errors) => {
        o = normalize(errors, input);
        if (o.imprecise === true) errors.throwIfAny(call.ctx.correlationId, QUANTITY_PRECISION);
      },
    },
    async (tx, scope) => {
      await assertOrderDate(tx, scope, o.orderDate);
      const base = await checkReferences(tx, scope, o);
      const id = uuidv7();
      const number = await allocateNumber(tx, scope, 'PURCHASE_ORDER', o.orderDate);
      const { rows } = await tx.query<{ updated_at: Date }>(
        `INSERT INTO purchase_orders (id, tenant_id, company_id, po_number, supplier_id, order_date,
            expected_date, note, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING updated_at`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          number,
          o.supplierId,
          o.orderDate,
          o.expectedDate,
          o.note,
          scope.userId,
        ],
      );
      await insertLines(tx, scope, id, o.lines, base);
      await audit(tx, scope, 'purchase_order.created', resource(id), null, {
        status: 'DRAFT',
        supplierId: o.supplierId,
        lineCount: o.lines.length,
        total: linesTotal(o.lines),
      });
      return {
        result: {
          purchaseOrderId: id,
          poNumber: number,
          status: 'DRAFT' as const,
          updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
        },
      };
    },
  );
}

export interface PurchaseOrderActionInput {
  readonly purchaseOrderId: string;
  readonly expectedUpdatedAt: string;
  readonly idempotencyKey: string;
}

const checkAction = (errors: FieldErrors, input: PurchaseOrderActionInput): void => {
  checkUuid(errors, 'purchaseOrderId', input.purchaseOrderId);
  checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
};

/** Kunci PO, lalu versi. */
export async function lockOrderForWrite(
  tx: PoolClient,
  scope: CompanyScope,
  input: { readonly purchaseOrderId: string; readonly expectedUpdatedAt: string },
): Promise<OrderHeader> {
  const h = await readOrder(tx, scope, input.purchaseOrderId, true);
  assertFresh(h.updated_at, input.expectedUpdatedAt, 'STALE_PURCHASE_ORDER', scope.correlationId);
  return h;
}

/** `purchasing.po.update` — mengganti seluruh isi `DRAFT`. */
export function updatePurchaseOrder(
  call: DomainCall,
  input: PurchaseOrderFields & PurchaseOrderActionInput,
): Promise<PurchaseOrderWriteResult> {
  const { idempotencyKey, ...payload } = input;
  let o = EMPTY;
  return runMutation(
    call,
    {
      operation: 'purchasing.po.update',
      permission: PO_MANAGE,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPurchasingError,
      validate: (errors) => {
        checkAction(errors, input);
        o = normalize(errors, input);
        if (o.imprecise === true) errors.throwIfAny(call.ctx.correlationId, QUANTITY_PRECISION);
      },
    },
    async (tx, scope) => {
      const h = await lockOrderForWrite(tx, scope, input);
      if (h.status !== 'DRAFT')
        throw invalidState(scope.correlationId, 'Hanya PO draf yang dapat diubah');
      await assertOrderDate(tx, scope, o.orderDate);
      const base = await checkReferences(tx, scope, o);
      await tx.query(
        `DELETE FROM purchase_order_lines
          WHERE tenant_id = $1 AND company_id = $2 AND purchase_order_id = $3`,
        [scope.tenantId, scope.companyId, h.id],
      );
      await insertLines(tx, scope, h.id, o.lines, base);
      const { rows } = await tx.query<{ updated_at: Date }>(
        `UPDATE purchase_orders SET supplier_id = $4, order_date = $5, expected_date = $6, note = $7,
            updated_at = ${NEXT_VERSION}
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3 RETURNING updated_at`,
        [scope.tenantId, scope.companyId, h.id, o.supplierId, o.orderDate, o.expectedDate, o.note],
      );
      await audit(
        tx,
        scope,
        'purchase_order.updated',
        resource(h.id),
        { supplierId: h.supplier_id },
        { supplierId: o.supplierId, lineCount: o.lines.length, total: linesTotal(o.lines) },
      );
      return {
        result: {
          purchaseOrderId: h.id,
          poNumber: h.po_number,
          status: h.status,
          updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
        },
      };
    },
  );
}

async function transition(
  tx: PoolClient,
  scope: CompanyScope,
  h: OrderHeader,
  to: 'APPROVED' | 'CANCELLED' | 'CLOSED',
  reason: string | null,
): Promise<PurchaseOrderWriteResult> {
  // Awalan kolom dari himpunan tetap, bukan input.
  const col = to.toLowerCase();
  const { rows } = await tx.query<{ updated_at: Date }>(
    `UPDATE purchase_orders SET status = $4, ${col}_by = $5, ${col}_at = now(), status_reason = $6,
        updated_at = ${NEXT_VERSION}
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3 RETURNING updated_at`,
    [scope.tenantId, scope.companyId, h.id, to, scope.userId, reason],
  );
  return {
    purchaseOrderId: h.id,
    poNumber: h.po_number,
    status: to,
    updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
  };
}

/** `purchasing.po.approve` — pembuat boleh menyetujui (DEC-R1A-64); rujukan diperiksa ulang. */
export function approvePurchaseOrder(
  call: DomainCall,
  input: PurchaseOrderActionInput,
): Promise<PurchaseOrderWriteResult> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'purchasing.po.approve',
      permission: PO_APPROVE,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPurchasingError,
      validate: (errors) => checkAction(errors, input),
    },
    async (tx, scope) => {
      const h = await lockOrderForWrite(tx, scope, input);
      if (h.status !== 'DRAFT')
        throw invalidState(scope.correlationId, 'Hanya PO draf yang dapat disetujui');
      const lines = await readOrderLines(tx, scope, [h.id]);
      await checkReferences(tx, scope, {
        supplierId: h.supplier_id,
        lines: lines.map((l) => ({
          skuId: l.sku_id,
          warehouseId: l.warehouse_id,
          purchaseUomId: l.purchase_uom_id,
          conversionToBase: l.conversion_to_base,
        })),
      });
      const result = await transition(tx, scope, h, 'APPROVED', null);
      await audit(
        tx,
        scope,
        'purchase_order.approved',
        resource(h.id),
        { status: h.status },
        { status: 'APPROVED', total: total(lines), selfApproved: h.created_by === scope.userId },
      );
      return {
        result,
        events: [
          event('purchase_order.approved', 'purchase_order', h.id, {
            purchaseOrderId: h.id,
            supplierId: h.supplier_id,
          }),
        ],
      };
    },
  );
}

export interface PurchaseOrderReasonInput extends PurchaseOrderActionInput {
  readonly reason?: string | null;
}

const checkReason = (errors: FieldErrors, value: unknown): string | null =>
  checkText(errors, 'reason', value, { min: 3, max: 500 });

function requireReason(reason: string | null, cid: string): void {
  if (reason !== null) return;
  const errors = new FieldErrors();
  errors.add('reason', 'Wajib diisi');
  errors.throwIfAny(cid);
}

/** `purchasing.po.cancel` — `DRAFT` oleh pengelola PO; `APPROVED` oleh penyetuju, beralasan. */
export function cancelPurchaseOrder(
  call: DomainCall,
  input: PurchaseOrderReasonInput,
): Promise<PurchaseOrderWriteResult> {
  const { idempotencyKey, ...payload } = input;
  let reason: string | null = null;
  return runMutation(
    call,
    {
      operation: 'purchasing.po.cancel',
      permission: null,
      authorize: (_tx, scope) => {
        requireAnyPermission(call.ctx, [PO_MANAGE, PO_APPROVE], scope.correlationId);
        return Promise.resolve();
      },
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPurchasingError,
      validate: (errors) => {
        checkAction(errors, input);
        reason = checkReason(errors, input.reason);
      },
    },
    async (tx, scope) => {
      const h = await lockOrderForWrite(tx, scope, input);
      if (h.status === 'DRAFT') requirePermission(call.ctx, PO_MANAGE);
      else if (h.status === 'APPROVED') {
        requirePermission(call.ctx, PO_APPROVE);
        requireReason(reason, scope.correlationId);
      } else
        throw invalidState(
          scope.correlationId,
          'PO yang sudah punya penerimaan tidak dapat dibatalkan',
        );
      const result = await transition(tx, scope, h, 'CANCELLED', reason);
      await audit(
        tx,
        scope,
        'purchase_order.cancelled',
        resource(h.id),
        { status: h.status },
        { status: 'CANCELLED', reasonLength: reason?.length ?? 0 },
      );
      return { result };
    },
  );
}

/** `purchasing.po.close` — alasan wajib bila ada sisa qty; sisa per baris masuk audit. */
export function closePurchaseOrder(
  call: DomainCall,
  input: PurchaseOrderReasonInput,
): Promise<PurchaseOrderWriteResult> {
  const { idempotencyKey, ...payload } = input;
  let reason: string | null = null;
  return runMutation(
    call,
    {
      operation: 'purchasing.po.close',
      permission: PO_APPROVE,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPurchasingError,
      validate: (errors) => {
        checkAction(errors, input);
        reason = checkReason(errors, input.reason);
      },
    },
    async (tx, scope) => {
      const h = await lockOrderForWrite(tx, scope, input);
      if (h.status !== 'PARTIALLY_RECEIVED' && h.status !== 'RECEIVED')
        throw invalidState(
          scope.correlationId,
          'Hanya PO yang sudah punya penerimaan yang dapat ditutup',
        );
      const open = (await readOrderLines(tx, scope, [h.id]))
        .map((l) => ({
          lineId: l.id,
          remaining: q6(l.quantity) - q6(l.quantity_received),
        }))
        .filter((l) => l.remaining > 0n);
      if (open.length > 0) requireReason(reason, scope.correlationId);
      const result = await transition(tx, scope, h, 'CLOSED', reason);
      await audit(
        tx,
        scope,
        'purchase_order.closed',
        resource(h.id),
        { status: h.status },
        {
          status: 'CLOSED',
          remaining: open.map((l) => ({
            lineId: l.lineId,
            quantity: formatScaled(l.remaining, QTY_SCALE),
          })),
        },
      );
      return { result };
    },
  );
}

/** Status PO dari qty diterima (`13` §3.1); `CLOSED` tidak dibuka kembali. */
export async function refreshReceivedStatus(
  tx: PoolClient,
  scope: CompanyScope,
  h: OrderHeader,
): Promise<{ readonly status: PurchaseOrderStatus; readonly updatedAt: string }> {
  const lines = await readOrderLines(tx, scope, [h.id]);
  const received = lines.map((l) => q6(l.quantity_received));
  const status: PurchaseOrderStatus =
    h.status === 'CLOSED'
      ? 'CLOSED'
      : lines.every((l, i) => (received[i] ?? 0n) >= q6(l.quantity))
        ? 'RECEIVED'
        : received.some((r) => r > 0n)
          ? 'PARTIALLY_RECEIVED'
          : 'APPROVED';
  const { rows } = await tx.query<{ updated_at: Date }>(
    `UPDATE purchase_orders SET status = $4, updated_at = ${NEXT_VERSION}
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3 RETURNING updated_at`,
    [scope.tenantId, scope.companyId, h.id, status],
  );
  return { status, updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString() };
}

/** Kode bersama untuk qty lebih dari sisa PO (`13` §5.1 butir 2). */
export const overReceipt = (
  cid: string,
  lines: readonly { readonly purchaseOrderLineId: string; readonly maximum: string }[],
): AppError =>
  new AppError('OVER_RECEIPT', 'Qty melebihi sisa PO yang boleh diterima', cid, { lines });
