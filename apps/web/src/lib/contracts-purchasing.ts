/**
 * Kontrak pembelian S8a — `docs/contracts/r1a/13-kontrak-purchasing.md` §3–§5, §8 (bentuk domain
 * `packages/domain/src/purchasing`). Qty dan uang adalah STRING desimal (ADR-011); hitungan
 * pratinjau di sini memakai bigint dan rumus server.
 */

export const PURCHASING_PROCEDURES = {
  supplierList: 'purchasing.supplier.list',
  supplierGet: 'purchasing.supplier.get',
  supplierCreate: 'purchasing.supplier.create',
  supplierUpdate: 'purchasing.supplier.update',
  supplierSetBankAccount: 'purchasing.supplier.setBankAccount',
  poList: 'purchasing.po.list',
  poGet: 'purchasing.po.get',
  poCreate: 'purchasing.po.create',
  poUpdate: 'purchasing.po.update',
  poApprove: 'purchasing.po.approve',
  poCancel: 'purchasing.po.cancel',
  poClose: 'purchasing.po.close',
  receiptOpenOrders: 'purchasing.receipt.openOrders',
  receiptList: 'purchasing.receipt.list',
  receiptGet: 'purchasing.receipt.get',
  receiptPost: 'purchasing.receipt.post',
  receiptReverse: 'purchasing.receipt.reverse',
  openGrni: 'purchasing.report.openGrni',
  exportOpenGrni: 'purchasing.report.exportOpenGrni',
} as const;

export interface CursorPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export type SupplierType = 'GOODS' | 'COURIER';
export type SupplierStatus = 'ACTIVE' | 'INACTIVE';

export const SUPPLIER_TYPE_LABEL: Readonly<Record<SupplierType, string>> = {
  GOODS: 'Supplier barang',
  COURIER: 'Kurir',
};
export const SUPPLIER_STATUS_LABEL: Readonly<Record<SupplierStatus, string>> = {
  ACTIVE: 'Aktif',
  INACTIVE: 'Nonaktif',
};

export interface SupplierSummary {
  readonly id: string;
  readonly supplierType: SupplierType;
  readonly name: string;
  readonly contactName: string | null;
  readonly phone: string | null;
  readonly paymentTermDays: number;
  readonly status: SupplierStatus;
}

export interface Supplier extends SupplierSummary {
  readonly email: string | null;
  readonly address: string | null;
  readonly taxId: string | null;
  readonly bankAccount: {
    readonly bankName: string;
    readonly accountNumberLast4: string;
    /** Hanya untuk pemegang `purchasing.payment.record`. */
    readonly accountNumber?: string;
    readonly accountHolder?: string;
  } | null;
  readonly updatedAt: string;
}

export interface SupplierWriteResult {
  readonly supplierId: string;
  readonly updatedAt: string;
}

export type PurchaseOrderStatus =
  'DRAFT' | 'APPROVED' | 'PARTIALLY_RECEIVED' | 'RECEIVED' | 'CLOSED' | 'CANCELLED';

export const PO_STATUS_LABEL: Readonly<Record<PurchaseOrderStatus, string>> = {
  DRAFT: 'Draf',
  APPROVED: 'Disetujui',
  PARTIALLY_RECEIVED: 'Diterima sebagian',
  RECEIVED: 'Diterima lengkap',
  CLOSED: 'Ditutup',
  CANCELLED: 'Dibatalkan',
};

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

export interface PersonAt {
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

export interface PurchaseOrderWriteResult {
  readonly purchaseOrderId: string;
  readonly poNumber: string;
  readonly status: PurchaseOrderStatus;
  readonly updatedAt: string;
}

/** Baris yang boleh diterima pemanggil; server tidak mengirim harga (DEC-R1A-68). */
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

export type GoodsReceiptStatus = 'POSTED' | 'REVERSED';

export const RECEIPT_STATUS_LABEL: Readonly<Record<GoodsReceiptStatus, string>> = {
  POSTED: 'Diposting',
  REVERSED: 'Dibalik',
};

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
  readonly lines: readonly {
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
  }[];
  readonly journals?: readonly {
    readonly postingPurpose: string;
    readonly journalNumber: string | null;
  }[];
  readonly adjustedSince?: boolean;
}

export interface GoodsReceiptWriteResult {
  readonly goodsReceiptId: string;
  readonly receiptNumber: string;
  readonly status: GoodsReceiptStatus;
  readonly updatedAt: string;
  readonly purchaseOrderId: string;
  readonly purchaseOrderStatus: PurchaseOrderStatus;
}

export interface OpenGrniReport {
  readonly items: readonly {
    readonly goodsReceiptId: string;
    readonly receiptNumber: string;
    readonly poNumber: string;
    readonly supplierName: string;
    readonly documentDate: string;
    readonly ageDays: number;
    readonly value: string;
  }[];
  readonly nextCursor: string | null;
  readonly total: string;
}

export interface PurchasingExport {
  readonly filename: string;
  readonly rowCount: number;
  readonly content: string;
}

/** Alasan `CONFLICT` yang berarti data di layar basi. */
export const PURCHASING_STALE_REASONS: ReadonlySet<unknown> = new Set([
  'STALE_SUPPLIER',
  'STALE_PURCHASE_ORDER',
  'STALE_RECEIPT',
  'STALE_BILL',
  'STALE_PAYMENT',
]);

/** Batas server (DEC-R1A-75). */
export const PURCHASING_MAX_LINES = 200;

// ---------------------------------------------------------------------------
// Hitungan pratinjau
// ---------------------------------------------------------------------------

/** String desimal kontrak (`12.5`) → bilangan berskala; `null` bila tidak sah. */
function scaled(text: string, scale: number): bigint | null {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  const fraction = m?.[2] ?? '';
  if (m === null || fraction.length > scale) return null;
  return BigInt(`${m[1] ?? '0'}${fraction.padEnd(scale, '0')}`);
}

function unscale(value: bigint, scale: number): string {
  const digits = value.toString().padStart(scale + 1, '0');
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

const TEN6 = 1_000_000n;

/** `qty × konversi`; `null` bila tidak tepat 6 desimal (server menolaknya). */
export function baseQuantity(quantity: string, conversion: string): string | null {
  const q = scaled(quantity, 6);
  const c = scaled(conversion, 6);
  if (q === null || c === null || (q * c) % TEN6 !== 0n) return null;
  return unscale((q * c) / TEN6, 6);
}

/** `ROUND(qty × harga, 4)`. */
export function lineValue(quantity: string, unitPrice: string): string | null {
  const q = scaled(quantity, 6);
  const p = scaled(unitPrice, 4);
  return q === null || p === null ? null : unscale((q * p + TEN6 / 2n) / TEN6, 4);
}

export const sumValues = (values: readonly string[]): string =>
  unscale(
    values.reduce((a, v) => a + (scaled(v, 4) ?? 0n), 0n),
    4,
  );

/** Sisa qty yang belum diterima; penerimaan berlebih → `0`. */
export function remainingQuantity(ordered: string, received: string): string {
  const left = (scaled(ordered, 6) ?? 0n) - (scaled(received, 6) ?? 0n);
  return unscale(left > 0n ? left : 0n, 6);
}

export const isZero = (value: string): boolean => !/[1-9]/.test(value);

/** `OVER_RECEIPT`: batas per baris PO dari `details.lines`. */
export function overReceiptLimits(
  details: Readonly<Record<string, unknown>> | undefined,
): Map<string, string> {
  const out = new Map<string, string>();
  const lines = details?.['lines'];
  if (!Array.isArray(lines)) return out;
  for (const l of lines as readonly unknown[]) {
    const { purchaseOrderLineId: id, maximum } = (l ?? {}) as Record<string, unknown>;
    if (typeof id === 'string' && typeof maximum === 'string') out.set(id, maximum);
  }
  return out;
}
