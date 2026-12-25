/**
 * Penerimaan barang — kontrak R1a `13` §4–§5 (FR-099, DEC-R1A-67, DEC-R1A-68, DEC-R1A-70).
 *
 * Urutan lock (§1): PO → penerimaan → urutan `postInventory`. Harga dan nilai hanya untuk pemegang
 * `purchasing.read`: operator gudang tidak menerimanya di respons maupun pesan error (§5.2).
 */
import type { PoolClient } from 'pg';
import { AppError, forbidden, isUuid, uuidv7 } from '@solva/shared';
import { describeUoms } from '../catalog/inventory-lock.js';
import {
  FieldErrors,
  NEXT_VERSION,
  checkInstant,
  checkUuid,
  runMutation,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import {
  COST_SCALE,
  QTY_SCALE,
  VALUE_SCALE,
  averageOf,
  formatScaled,
  parseScaled,
} from '../inventory/decimal.js';
import {
  allocateNumber,
  checkDocumentDate,
  checkUuidField,
  companyToday,
  covers,
  describeWarehouses,
  hasInboundAdjustmentSince,
  invalidState,
  notFound,
  pageArgs,
  postingJournals,
  runDocumentRead,
  skuLabels,
  warehouseLocations,
} from '../inventory/doc-common.js';
import type { Page, WarehouseSet } from '../inventory/doc-common.js';
import { postInventory } from '../inventory/posting.js';
import { warehouseSet } from '../inventory/read.js';
import { userNames } from '../rbac/enforce.js';
import { readOverReceiptTolerance } from '../registry/parameters.js';
import {
  MAX_LINES,
  PO_APPROVE,
  QUANTITY_PRECISION,
  READ,
  RECEIPT_POST,
  assertFresh,
  audit,
  checkText,
  companyWide,
  event,
  mapPurchasingError,
} from './common.js';
import {
  groupByOrder,
  lockOrderForWrite,
  overReceipt,
  purchaseBaseQuantity,
  purchaseLineValue,
  readOrder,
  readOrderLines,
  refreshReceivedStatus,
} from './orders.js';
import type { PurchaseOrderStatus } from './orders.js';
import { supplierNames } from './suppliers.js';

const q6 = (t: string): bigint => parseScaled(t, QTY_SCALE) ?? 0n;
const HUNDRED = 100n * 10n ** BigInt(QTY_SCALE);

export type GoodsReceiptStatus = 'POSTED' | 'REVERSED';

// ---------------------------------------------------------------------------
// Antrean penerimaan
// ---------------------------------------------------------------------------

export interface ReceivableLine {
  readonly purchaseOrderLineId: string;
  readonly lineNo: number;
  readonly warehouseId: string;
  readonly warehouseName: string;
  readonly skuCode: string;
  readonly skuName: string;
  readonly purchaseUomCode: string;
  readonly baseUomCode: string;
  readonly conversionToBase: string;
  readonly remaining: string;
}

export interface ReceivableOrder {
  readonly purchaseOrderId: string;
  readonly poNumber: string;
  readonly supplierName: string;
  readonly orderDate: string;
  readonly expectedDate: string | null;
  readonly updatedAt: string;
  readonly lines: readonly ReceivableLine[];
}

/** Himpunan gudang pemanggil untuk `purchasing.receipt.post`; tanpa hak → FORBIDDEN. */
async function receiptWarehouses(
  tx: PoolClient,
  call: DomainCall,
  scope: CompanyScope,
): Promise<WarehouseSet> {
  const set = await warehouseSet(tx, call.ctx, scope, RECEIPT_POST);
  if (set === undefined)
    throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
  return set;
}

/** `purchasing.receipt.openOrders` — PO terlama dulu, hanya baris gudang pemanggil, tanpa harga. */
export function listReceivableOrders(
  call: DomainCall,
  input: { readonly cursor?: unknown; readonly limit?: unknown } = {},
): Promise<Page<ReceivableOrder>> {
  return runDocumentRead(call, async (tx, scope) => {
    const set = await receiptWarehouses(tx, call, scope);
    const errors = new FieldErrors();
    const page = pageArgs(errors, input);
    errors.throwIfAny(scope.correlationId);
    const { rows } = await tx.query<{
      id: string;
      po_number: string;
      supplier_id: string;
      order_date: string;
      expected_date: string | null;
      updated_at: Date;
    }>(
      `SELECT o.id, o.po_number, o.supplier_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
              to_char(o.expected_date, 'YYYY-MM-DD') AS expected_date, o.updated_at
         FROM purchase_orders o
        WHERE o.tenant_id = $1 AND o.company_id = $2
          AND o.status IN ('APPROVED', 'PARTIALLY_RECEIVED') AND ($3::uuid IS NULL OR o.id > $3)
          AND EXISTS (SELECT 1 FROM purchase_order_lines l
                       WHERE l.tenant_id = o.tenant_id AND l.company_id = o.company_id
                         AND l.purchase_order_id = o.id AND l.quantity_received < l.quantity
                         AND ($4::uuid[] IS NULL OR l.warehouse_id = ANY($4)))
        ORDER BY o.id LIMIT $5`,
      [
        scope.tenantId,
        scope.companyId,
        page.cursor,
        set === null ? null : [...set],
        page.limit + 1,
      ],
    );
    const orders = rows.slice(0, page.limit);
    const lines = (
      await readOrderLines(
        tx,
        scope,
        orders.map((o) => o.id),
      )
    ).filter((l) => covers(set, l.warehouse_id) && q6(l.quantity_received) < q6(l.quantity));
    const suppliers = await supplierNames(
      tx,
      scope,
      orders.map((o) => o.supplier_id),
    );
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
    const byOrder = groupByOrder(lines);
    return {
      items: orders.map((o) => ({
        purchaseOrderId: o.id,
        poNumber: o.po_number,
        supplierName: suppliers.get(o.supplier_id) ?? '',
        orderDate: o.order_date,
        expectedDate: o.expected_date,
        updatedAt: o.updated_at.toISOString(),
        lines: (byOrder.get(o.id) ?? []).map((l) => ({
          purchaseOrderLineId: l.id,
          lineNo: l.line_no,
          warehouseId: l.warehouse_id,
          warehouseName: warehouses.get(l.warehouse_id)?.name ?? '',
          skuCode: skus.get(l.sku_id)?.skuCode ?? '',
          skuName: skus.get(l.sku_id)?.name ?? '',
          purchaseUomCode: uoms.get(l.purchase_uom_id)?.code ?? '',
          baseUomCode: uoms.get(l.base_uom_id)?.code ?? '',
          conversionToBase: l.conversion_to_base,
          remaining: formatScaled(q6(l.quantity) - q6(l.quantity_received), QTY_SCALE),
        })),
      })),
      nextCursor: rows.length > page.limit ? (orders.at(-1)?.id ?? null) : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Posting
// ---------------------------------------------------------------------------

export interface GoodsReceiptLineInput {
  readonly purchaseOrderLineId: string;
  /** Dalam satuan beli PO. */
  readonly quantity: string;
  /** Default: lokasi default gudang. */
  readonly locationId?: string | null;
}

export interface PostGoodsReceiptInput {
  readonly purchaseOrderId: string;
  readonly warehouseId: string;
  /** Versi PO yang dilihat pemanggil. */
  readonly expectedUpdatedAt: string;
  readonly documentDate?: string | null;
  readonly deliveryNote?: string | null;
  readonly note?: string | null;
  readonly lines: readonly GoodsReceiptLineInput[];
  readonly idempotencyKey: string;
}

/** Tanpa harga dan nilai: bentuknya sama untuk semua pemanggil (§5.2). */
export interface GoodsReceiptWriteResult {
  readonly goodsReceiptId: string;
  readonly receiptNumber: string;
  readonly status: GoodsReceiptStatus;
  readonly updatedAt: string;
  readonly purchaseOrderId: string;
  readonly purchaseOrderStatus: PurchaseOrderStatus;
}

interface NormalReceiptLine {
  readonly lineId: string;
  readonly quantity: string;
  readonly locationId: string | null;
}

function normalizeLines(errors: FieldErrors, raw: unknown): NormalReceiptLine[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_LINES) {
    errors.add('lines', `1–${String(MAX_LINES)} baris`);
    return [];
  }
  const seen = new Set<string>();
  const out: NormalReceiptLine[] = [];
  (raw as unknown[]).forEach((value, i) => {
    const l = (value ?? {}) as Record<string, unknown>;
    const f = (name: string): string => `lines.${String(i)}.${name}`;
    const lineId = checkUuidField(errors, f('purchaseOrderLineId'), l['purchaseOrderLineId']);
    const qty = typeof l['quantity'] === 'string' ? parseScaled(l['quantity'], QTY_SCALE) : null;
    if (qty === null || qty <= 0n || qty >= 10n ** 20n)
      errors.add(f('quantity'), 'Desimal > 0, maksimal 6 angka di belakang koma');
    const locationId =
      l['locationId'] === undefined || l['locationId'] === null
        ? null
        : checkUuidField(errors, f('locationId'), l['locationId']);
    if (lineId !== null && seen.has(lineId))
      errors.add(f('purchaseOrderLineId'), 'Baris PO ganda di penerimaan ini');
    if (lineId !== null) seen.add(lineId);
    if (lineId !== null && qty !== null)
      out.push({ lineId, quantity: formatScaled(qty, QTY_SCALE), locationId });
  });
  return out;
}

/** `purchasing.receipt.post` (`13` §5.1). */
export function postGoodsReceipt(
  call: DomainCall,
  input: PostGoodsReceiptInput,
): Promise<GoodsReceiptWriteResult> {
  const { idempotencyKey, ...payload } = input;
  let lines: NormalReceiptLine[] = [];
  let deliveryNote: string | null = null;
  let note: string | null = null;
  const warehouseId = typeof input.warehouseId === 'string' ? input.warehouseId.toLowerCase() : '';
  return runMutation(
    call,
    {
      operation: 'purchasing.receipt.post',
      permission: null,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPurchasingError,
      // Gudang di luar scope tidak dibedakan dari PO yang tidak ada (`13` §4).
      authorize: async (tx, scope) => {
        const set = await receiptWarehouses(tx, call, scope);
        const cid = scope.correlationId;
        if (typeof input.purchaseOrderId !== 'string' || !isUuid(input.purchaseOrderId))
          throw notFound(cid, 'PO');
        if (!isUuid(warehouseId) || !covers(set, warehouseId)) throw notFound(cid, 'PO');
        const h = await readOrder(tx, scope, input.purchaseOrderId, false);
        const own = await readOrderLines(tx, scope, [h.id]);
        if (!own.some((l) => l.warehouse_id === warehouseId)) throw notFound(cid, 'PO');
      },
      validate: (errors) => {
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        lines = normalizeLines(errors, input.lines);
        deliveryNote = checkText(errors, 'deliveryNote', input.deliveryNote, { max: 60 });
        note = checkText(errors, 'note', input.note, { max: 500 });
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const h = await lockOrderForWrite(tx, scope, input);
      if (h.status !== 'APPROVED' && h.status !== 'PARTIALLY_RECEIVED')
        throw invalidState(cid, 'PO ini tidak menerima barang');

      const errors = new FieldErrors();
      const documentDate = checkDocumentDate(
        errors,
        input.documentDate,
        await companyToday(tx, scope),
      );
      if (documentDate !== null && documentDate < h.order_date)
        errors.add('documentDate', 'Tidak boleh sebelum tanggal PO');
      const orderLines = new Map(
        (await readOrderLines(tx, scope, [h.id]))
          .filter((l) => l.warehouse_id === warehouseId)
          .map((l) => [l.id, l]),
      );
      const locations = await warehouseLocations(tx, scope, warehouseId);
      lines.forEach((l, i) => {
        if (!orderLines.has(l.lineId))
          errors.add(`lines.${String(i)}.purchaseOrderLineId`, 'Bukan baris PO ini di gudang ini');
        if (l.locationId !== null && locations.byId.get(l.locationId)?.active !== true)
          errors.add(`lines.${String(i)}.locationId`, 'Lokasi tidak aktif di gudang ini');
      });
      errors.throwIfAny(cid);

      // Batas dari SISA qty: sisa × (1 + toleransi) (3.1.13.1).
      const tolerance = HUNDRED + q6(await readOverReceiptTolerance(tx));
      const over: { purchaseOrderLineId: string; maximum: string }[] = [];
      const items = lines.map((l) => {
        const po = orderLines.get(l.lineId) as NonNullable<ReturnType<typeof orderLines.get>>;
        const remaining = q6(po.quantity) - q6(po.quantity_received);
        const maximum = remaining <= 0n ? 0n : (remaining * tolerance) / HUNDRED;
        if (q6(l.quantity) > maximum)
          over.push({ purchaseOrderLineId: po.id, maximum: formatScaled(maximum, QTY_SCALE) });
        return {
          po,
          quantity: l.quantity,
          locationId: l.locationId ?? locations.defaultId,
          base: purchaseBaseQuantity(l.quantity, po.conversion_to_base),
          value: purchaseLineValue(l.quantity, po.unit_price),
          unitCost: averageOf(
            parseScaled(po.unit_price, VALUE_SCALE) ?? 0n,
            q6(po.conversion_to_base),
          ),
        };
      });
      if (over.length > 0) throw overReceipt(cid, over);
      items.forEach((l, i) => {
        if (l.base === null)
          errors.add(
            `lines.${String(i)}.quantity`,
            'Qty × konversi melebihi 6 angka di belakang koma',
          );
      });
      errors.throwIfAny(cid, QUANTITY_PRECISION);

      // Satu movement per (lokasi, SKU): mesin menolak movement ganda (`13` §5.1 butir 4).
      const pools = new Map<
        string,
        { skuId: string; locationId: string; qty: bigint; value: bigint }
      >();
      for (const l of items) {
        const key = `${l.locationId}|${l.po.sku_id}`;
        const p = pools.get(key) ?? {
          skuId: l.po.sku_id,
          locationId: l.locationId,
          qty: 0n,
          value: 0n,
        };
        p.qty += l.base ?? 0n;
        p.value += l.value;
        pools.set(key, p);
      }
      const id = uuidv7();
      const posting = await postInventory(tx, scope, {
        postingType: 'RECEIPT',
        sourceType: 'GOODS_RECEIPT',
        sourceId: id,
        idempotencyKey: `GOODS_RECEIPT:${id}`,
        documentDate: documentDate as string,
        occurredAt: new Date().toISOString(),
        lines: [...pools.values()].map((p) => ({
          warehouseId,
          locationId: p.locationId,
          skuId: p.skuId,
          movementType: 'RECEIPT_IN' as const,
          quantity: formatScaled(p.qty, QTY_SCALE),
          inValue: formatScaled(p.value, VALUE_SCALE),
        })),
      });

      const number = await allocateNumber(tx, scope, 'GOODS_RECEIPT', documentDate as string);
      const totalValue = formatScaled(
        items.reduce((a, l) => a + l.value, 0n),
        VALUE_SCALE,
      );
      const { rows } = await tx.query<{ updated_at: Date }>(
        `INSERT INTO goods_receipts (id, tenant_id, company_id, receipt_number, purchase_order_id,
            warehouse_id, document_date, delivery_note, note, total_value, inventory_posting_id,
            created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING updated_at`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          number,
          h.id,
          warehouseId,
          documentDate,
          deliveryNote,
          note,
          totalValue,
          posting.postingId,
          scope.userId,
        ],
      );
      await tx.query(
        `INSERT INTO goods_receipt_lines (id, tenant_id, company_id, goods_receipt_id,
            purchase_order_id, warehouse_id, purchase_order_line_id, location_id, line_no, quantity,
            quantity_base, unit_cost_base, value)
         SELECT x.id, $1, $2, $3, $4, $5, x.line_id, x.location_id, x.line_no, x.quantity, x.base,
                x.cost, x.value
           FROM unnest($6::uuid[], $7::uuid[], $8::uuid[], $9::int[], $10::numeric[],
                       $11::numeric[], $12::numeric[], $13::numeric[])
             AS x(id, line_id, location_id, line_no, quantity, base, cost, value)`,
        [
          scope.tenantId,
          scope.companyId,
          id,
          h.id,
          warehouseId,
          items.map(() => uuidv7()),
          items.map((l) => l.po.id),
          items.map((l) => l.locationId),
          items.map((_, i) => i + 1),
          items.map((l) => l.quantity),
          items.map((l) => formatScaled(l.base ?? 0n, QTY_SCALE)),
          items.map((l) => formatScaled(l.unitCost, COST_SCALE)),
          items.map((l) => formatScaled(l.value, VALUE_SCALE)),
        ],
      );
      await addReceived(tx, scope, id, 1);
      const order = await refreshReceivedStatus(tx, scope, h);
      await audit(tx, scope, 'goods_receipt.posted', { type: 'goods_receipt', id }, null, {
        status: 'POSTED',
        purchaseOrderId: h.id,
        warehouseId,
        postingId: posting.postingId,
        lineCount: items.length,
      });
      return {
        result: {
          goodsReceiptId: id,
          receiptNumber: number,
          status: 'POSTED' as const,
          updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
          purchaseOrderId: h.id,
          purchaseOrderStatus: order.status,
        },
        events: [receiptEvent('goods_receipt.posted', id, h.id, warehouseId)],
      };
    },
  );
}

const receiptEvent = (
  name: string,
  receiptId: string,
  purchaseOrderId: string,
  warehouseId: string,
) => event(name, 'goods_receipt', receiptId, { receiptId, purchaseOrderId, warehouseId });

/** Tambah (1) atau kurangi (−1) `quantity_received` baris PO sebesar penerimaan ini. */
async function addReceived(
  tx: PoolClient,
  scope: CompanyScope,
  receiptId: string,
  sign: 1 | -1,
): Promise<void> {
  await tx.query(
    `UPDATE purchase_order_lines l SET quantity_received = l.quantity_received + $4::int * g.quantity
       FROM goods_receipt_lines g
      WHERE g.tenant_id = $1 AND g.company_id = $2 AND g.goods_receipt_id = $3
        AND l.tenant_id = g.tenant_id AND l.company_id = g.company_id
        AND l.id = g.purchase_order_line_id`,
    [scope.tenantId, scope.companyId, receiptId, sign],
  );
}

// ---------------------------------------------------------------------------
// Pembalikan (`13` §5.3)
// ---------------------------------------------------------------------------

interface ReceiptRow {
  id: string;
  receipt_number: string;
  purchase_order_id: string;
  warehouse_id: string;
  status: GoodsReceiptStatus;
  document_date: string;
  delivery_note: string | null;
  note: string | null;
  total_value: string;
  inventory_posting_id: string;
  reversal_posting_id: string | null;
  reversed_by: string | null;
  reversed_at: Date | null;
  reversal_reason: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = `id, receipt_number, purchase_order_id, warehouse_id, status,
  to_char(document_date, 'YYYY-MM-DD') AS document_date, delivery_note, note, total_value::text,
  inventory_posting_id, reversal_posting_id, reversed_by, reversed_at, reversal_reason, created_by,
  created_at, updated_at`;

async function readReceipt(
  tx: PoolClient,
  scope: CompanyScope,
  id: string,
  lock: boolean,
): Promise<ReceiptRow> {
  const { rows } = await tx.query<ReceiptRow>(
    `SELECT ${COLUMNS} FROM goods_receipts
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`,
    [scope.tenantId, scope.companyId, id.toLowerCase()],
  );
  if (rows[0] === undefined) throw notFound(scope.correlationId, 'Penerimaan');
  return rows[0];
}

export interface ReverseGoodsReceiptInput {
  readonly goodsReceiptId: string;
  readonly reason: string;
  readonly expectedUpdatedAt: string;
  readonly idempotencyKey: string;
}

/** `purchasing.receipt.reverse` — seluruh dokumen; syarat stok ditegakkan mesin (3.1.14.6). */
export function reverseGoodsReceipt(
  call: DomainCall,
  input: ReverseGoodsReceiptInput,
): Promise<GoodsReceiptWriteResult> {
  const { idempotencyKey, ...payload } = input;
  let reason: string | null = null;
  return runMutation(
    call,
    {
      operation: 'purchasing.receipt.reverse',
      permission: PO_APPROVE,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPurchasingError,
      validate: (errors) => {
        checkUuid(errors, 'goodsReceiptId', input.goodsReceiptId);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        reason = checkText(errors, 'reason', input.reason, { min: 3, max: 500, required: true });
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      // PO dan gudang penerimaan tidak pernah berubah, jadi aman dibaca sebelum dikunci.
      const { purchase_order_id: orderId } = await readReceipt(
        tx,
        scope,
        input.goodsReceiptId,
        false,
      );
      const h = await readOrder(tx, scope, orderId, true);
      const r = await readReceipt(tx, scope, input.goodsReceiptId, true);
      if (r.status !== 'POSTED') throw invalidState(cid, 'Penerimaan sudah dibalik');
      assertFresh(r.updated_at, input.expectedUpdatedAt, 'STALE_RECEIPT', cid);
      const posting = await postInventory(tx, scope, {
        postingType: 'REVERSAL',
        sourceType: 'GOODS_RECEIPT',
        sourceId: r.id,
        idempotencyKey: `GOODS_RECEIPT_REVERSAL:${r.id}`,
        documentDate: await companyToday(tx, scope),
        occurredAt: new Date().toISOString(),
        lines: [],
        reversalOfPostingId: r.inventory_posting_id,
      });
      const { rows } = await tx.query<{ updated_at: Date }>(
        `UPDATE goods_receipts SET status = 'REVERSED', reversal_posting_id = $4, reversed_by = $5,
            reversed_at = now(), reversal_reason = $6, updated_at = ${NEXT_VERSION}
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3 RETURNING updated_at`,
        [scope.tenantId, scope.companyId, r.id, posting.postingId, scope.userId, reason],
      );
      await addReceived(tx, scope, r.id, -1);
      const order = await refreshReceivedStatus(tx, scope, h);
      await audit(
        tx,
        scope,
        'goods_receipt.reversed',
        { type: 'goods_receipt', id: r.id },
        { status: 'POSTED' },
        {
          status: 'REVERSED',
          purchaseOrderId: h.id,
          postingId: posting.postingId,
          reasonLength: (reason as string).length,
        },
      );
      return {
        result: {
          goodsReceiptId: r.id,
          receiptNumber: r.receipt_number,
          status: 'REVERSED' as const,
          updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
          purchaseOrderId: h.id,
          purchaseOrderStatus: order.status,
        },
        events: [receiptEvent('goods_receipt.reversed', r.id, h.id, r.warehouse_id)],
      };
    },
  );
}

// ---------------------------------------------------------------------------
// Baca
// ---------------------------------------------------------------------------

export interface GoodsReceiptSummary {
  readonly id: string;
  readonly receiptNumber: string;
  readonly purchaseOrderId: string;
  readonly poNumber: string;
  readonly supplierName: string;
  readonly warehouseId: string;
  readonly warehouseName: string;
  readonly status: GoodsReceiptStatus;
  readonly documentDate: string;
  /** Hanya untuk pemegang `purchasing.read`. */
  readonly totalValue?: string;
}

export interface GoodsReceiptLine {
  readonly id: string;
  readonly skuCode: string;
  readonly skuName: string;
  readonly locationCode: string;
  readonly quantity: string;
  readonly purchaseUomCode: string;
  readonly quantityBase: string;
  readonly baseUomCode: string;
  readonly unitCostBase?: string;
  readonly value?: string;
}

export interface GoodsReceipt extends GoodsReceiptSummary {
  readonly deliveryNote: string | null;
  readonly note: string | null;
  readonly createdByName: string;
  readonly createdAt: string;
  readonly reversal: {
    readonly byName: string;
    readonly at: string;
    readonly reason: string;
  } | null;
  readonly updatedAt: string;
  readonly lines: readonly GoodsReceiptLine[];
  readonly journals?: readonly {
    readonly postingPurpose: string;
    readonly journalNumber: string | null;
  }[];
  /** Ada adjustment masuk sesudahnya yang nilainya ikut average saat itu (`13` §5.3). */
  readonly adjustedSince?: boolean;
}

/** `null` = semua gudang (pemegang `purchasing.read`); selain itu gudang `receipt.post`. */
async function visibility(
  tx: PoolClient,
  call: DomainCall,
  scope: CompanyScope,
): Promise<{ readonly set: WarehouseSet; readonly values: boolean }> {
  if (companyWide(call.ctx, READ)) return { set: null, values: true };
  return { set: await receiptWarehouses(tx, call, scope), values: false };
}

async function summaries(
  tx: PoolClient,
  scope: CompanyScope,
  rows: readonly ReceiptRow[],
  values: boolean,
): Promise<GoodsReceiptSummary[]> {
  const { rows: orders } = await tx.query<{ id: string; po_number: string; supplier_id: string }>(
    `SELECT id, po_number, supplier_id FROM purchase_orders
      WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($3::uuid[])`,
    [scope.tenantId, scope.companyId, [...new Set(rows.map((r) => r.purchase_order_id))]],
  );
  const byId = new Map(orders.map((o) => [o.id, o]));
  const names = await supplierNames(
    tx,
    scope,
    orders.map((o) => o.supplier_id),
  );
  const warehouses = await describeWarehouses(
    tx,
    scope,
    rows.map((r) => r.warehouse_id),
  );
  return rows.map((r) => {
    const o = byId.get(r.purchase_order_id);
    return {
      id: r.id,
      receiptNumber: r.receipt_number,
      purchaseOrderId: r.purchase_order_id,
      poNumber: o?.po_number ?? '',
      supplierName: o === undefined ? '' : (names.get(o.supplier_id) ?? ''),
      warehouseId: r.warehouse_id,
      warehouseName: warehouses.get(r.warehouse_id)?.name ?? '',
      status: r.status,
      documentDate: r.document_date,
      ...(values ? { totalValue: r.total_value } : {}),
    };
  });
}

/** `purchasing.receipt.list` — terbaru dulu. */
export function listGoodsReceipts(
  call: DomainCall,
  input: {
    readonly purchaseOrderId?: unknown;
    readonly status?: unknown;
    readonly cursor?: unknown;
    readonly limit?: unknown;
  } = {},
): Promise<Page<GoodsReceiptSummary>> {
  return runDocumentRead(call, async (tx, scope) => {
    const { set, values } = await visibility(tx, call, scope);
    const errors = new FieldErrors();
    const page = pageArgs(errors, input);
    checkUuid(errors, 'purchaseOrderId', input.purchaseOrderId, true);
    if (
      input.status !== undefined &&
      input.status !== null &&
      input.status !== 'POSTED' &&
      input.status !== 'REVERSED'
    )
      errors.add('status', 'POSTED atau REVERSED');
    errors.throwIfAny(scope.correlationId);
    const { rows } = await tx.query<ReceiptRow>(
      `SELECT ${COLUMNS} FROM goods_receipts
        WHERE tenant_id = $1 AND company_id = $2 AND ($3::uuid IS NULL OR purchase_order_id = $3)
          AND ($4::text IS NULL OR status = $4) AND ($5::uuid[] IS NULL OR warehouse_id = ANY($5))
          AND ($6::uuid IS NULL OR id < $6)
        ORDER BY id DESC LIMIT $7`,
      [
        scope.tenantId,
        scope.companyId,
        input.purchaseOrderId ?? null,
        input.status ?? null,
        set === null ? null : [...set],
        page.cursor,
        page.limit + 1,
      ],
    );
    const items = await summaries(tx, scope, rows.slice(0, page.limit), values);
    return { items, nextCursor: rows.length > page.limit ? (items.at(-1)?.id ?? null) : null };
  });
}

/** `purchasing.receipt.get`. */
export function getGoodsReceipt(
  call: DomainCall,
  input: { readonly goodsReceiptId?: unknown },
): Promise<GoodsReceipt> {
  return runDocumentRead(call, async (tx, scope) => {
    const cid = scope.correlationId;
    const { set, values } = await visibility(tx, call, scope);
    if (typeof input.goodsReceiptId !== 'string' || !isUuid(input.goodsReceiptId))
      throw notFound(cid, 'Penerimaan');
    const r = await readReceipt(tx, scope, input.goodsReceiptId, false);
    if (!covers(set, r.warehouse_id)) throw notFound(cid, 'Penerimaan');
    const [head] = await summaries(tx, scope, [r], values);
    if (head === undefined) throw new AppError('INTERNAL_ERROR', 'Penerimaan tidak terbaca', cid);
    const { rows } = await tx.query<{
      id: string;
      location_id: string;
      quantity: string;
      quantity_base: string;
      unit_cost_base: string;
      value: string;
      sku_id: string;
      purchase_uom_id: string;
      base_uom_id: string;
    }>(
      `SELECT g.id, g.location_id, g.quantity::text, g.quantity_base::text, g.unit_cost_base::text,
              g.value::text, l.sku_id, l.purchase_uom_id, l.base_uom_id
         FROM goods_receipt_lines g
         JOIN purchase_order_lines l ON l.tenant_id = g.tenant_id AND l.company_id = g.company_id
                                    AND l.id = g.purchase_order_line_id
        WHERE g.tenant_id = $1 AND g.company_id = $2 AND g.goods_receipt_id = $3
        ORDER BY g.line_no`,
      [scope.tenantId, scope.companyId, r.id],
    );
    const skus = await skuLabels(
      tx,
      rows.map((l) => l.sku_id),
    );
    const uoms = await describeUoms(
      tx,
      rows.flatMap((l) => [l.purchase_uom_id, l.base_uom_id]),
    );
    const locations = await warehouseLocations(tx, scope, r.warehouse_id);
    const people = await userNames(tx, [r.created_by, r.reversed_by]);
    const journals = values
      ? [
          ...(await postingJournals(tx, scope, r.inventory_posting_id)),
          ...(await postingJournals(tx, scope, r.reversal_posting_id)),
        ].map((j) => ({ postingPurpose: j.postingPurpose, journalNumber: j.journalNumber }))
      : [];
    return {
      ...head,
      deliveryNote: r.delivery_note,
      note: r.note,
      createdByName: people.get(r.created_by) ?? '',
      createdAt: r.created_at.toISOString(),
      reversal:
        r.reversed_by === null
          ? null
          : {
              byName: people.get(r.reversed_by) ?? '',
              at: (r.reversed_at as Date).toISOString(),
              reason: r.reversal_reason ?? '',
            },
      updatedAt: r.updated_at.toISOString(),
      lines: rows.map((l) => ({
        id: l.id,
        skuCode: skus.get(l.sku_id)?.skuCode ?? '',
        skuName: skus.get(l.sku_id)?.name ?? '',
        locationCode: locations.byId.get(l.location_id)?.code ?? '',
        quantity: l.quantity,
        purchaseUomCode: uoms.get(l.purchase_uom_id)?.code ?? '',
        quantityBase: l.quantity_base,
        baseUomCode: uoms.get(l.base_uom_id)?.code ?? '',
        ...(values ? { unitCostBase: l.unit_cost_base, value: l.value } : {}),
      })),
      ...(values
        ? {
            journals,
            adjustedSince:
              r.status === 'POSTED' &&
              (await hasInboundAdjustmentSince(tx, scope, r.inventory_posting_id)),
          }
        : {}),
    };
  });
}
