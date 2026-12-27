/**
 * Kontrak pembelian S8a dan S8b — `docs/contracts/r1a/13-kontrak-purchasing.md` §3–§8 (bentuk domain
 * `packages/domain/src/purchasing`). Qty dan uang adalah STRING desimal (ADR-011); hitungan
 * pratinjau di sini memakai bigint dan rumus server.
 */
import { parseRupiahInput } from './format.js';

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
  billList: 'purchasing.bill.list',
  billGet: 'purchasing.bill.get',
  billMatchShipments: 'purchasing.bill.matchShipments',
  billPreview: 'purchasing.bill.preview',
  billSaveDraft: 'purchasing.bill.saveDraft',
  billPost: 'purchasing.bill.post',
  billVoid: 'purchasing.bill.void',
  paymentRecord: 'purchasing.payment.record',
  paymentReverse: 'purchasing.payment.reverse',
  waiveBilling: 'purchasing.fulfillment.waiveBilling',
  openPayables: 'purchasing.report.openPayables',
  exportOpenPayables: 'purchasing.report.exportOpenPayables',
  openPassThrough: 'purchasing.report.openPassThrough',
  exportOpenPassThrough: 'purchasing.report.exportOpenPassThrough',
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
    /** Kosong untuk baris saldo awal. */
    readonly poNumber: string;
    readonly supplierName: string;
    readonly documentDate: string;
    readonly ageDays: number;
    readonly value: string;
    /** Dari saldo awal (kontrak R1a `14` §6). */
    readonly opening: boolean;
  }[];
  readonly nextCursor: string | null;
  readonly total: string;
}

// ---------------------------------------------------------------------------
// Tagihan kurir dan pembayaran (S8b, §6)
// ---------------------------------------------------------------------------

export type SupplierBillStatus = 'DRAFT' | 'POSTED' | 'PARTIALLY_PAID' | 'PAID' | 'VOID';
export const BILL_STATUS_LABEL: Readonly<Record<SupplierBillStatus, string>> = {
  DRAFT: 'Draf',
  POSTED: 'Belum dibayar',
  PARTIALLY_PAID: 'Dibayar sebagian',
  PAID: 'Lunas',
  VOID: 'Dibatalkan',
};

export type ChargeKind = 'MAIN' | 'CORRECTION' | 'RETURN';
export const CHARGE_KIND_LABEL: Readonly<Record<ChargeKind, string>> = {
  MAIN: 'Ongkir utama',
  CORRECTION: 'Koreksi berat/tarif',
  RETURN: 'Biaya retur',
};

export type ChargeProblem =
  | 'SHIPMENT_NOT_FOUND'
  | 'SHIPMENT_NOT_BOOKED'
  | 'SELF_DELIVERY'
  | 'SHIPMENT_ALREADY_BILLED'
  | 'MAIN_CHARGE_REQUIRED'
  | 'PASS_THROUGH_MISMATCH';
export const CHARGE_PROBLEM_LABEL: Readonly<Record<ChargeProblem, string>> = {
  SHIPMENT_NOT_FOUND: 'Pengiriman tidak ditemukan',
  SHIPMENT_NOT_BOOKED: 'Resi belum dicatat',
  SELF_DELIVERY: 'Diantar toko, tidak ditagih kurir',
  SHIPMENT_ALREADY_BILLED: 'Ongkir utamanya sudah ditagih',
  MAIN_CHARGE_REQUIRED: 'Ongkir utamanya belum ditagih',
  PASS_THROUGH_MISMATCH: 'Titipan order belum lengkap; hubungi pengelola sistem',
};

export interface SupplierBillSummary {
  readonly id: string;
  readonly billType: 'COURIER' | 'OPENING';
  readonly billNumber: string;
  readonly supplierId: string;
  readonly supplierName: string;
  readonly billDate: string;
  readonly dueDate: string;
  readonly total: string;
  readonly amountPaid: string;
  readonly status: SupplierBillStatus;
}

export interface SupplierBillLine {
  readonly id: string;
  readonly lineNo: number;
  readonly shipmentId: string;
  readonly orderNumber: string;
  readonly trackingNumber: string | null;
  readonly courierName: string;
  readonly chargeKind: ChargeKind;
  readonly amount: string;
  readonly passThroughAmount: string | null;
  readonly sellerAmount: string | null;
}

export interface SupplierPayment {
  readonly id: string;
  readonly paidOn: string;
  readonly amount: string;
  readonly reference: string;
  readonly cashBankAccountName: string;
  readonly supplierBank: { readonly bankName: string; readonly accountNumberLast4: string } | null;
  readonly status: 'POSTED' | 'REVERSED';
  readonly journalNumber: string | null;
  readonly recorded: PersonAt;
  readonly reversal:
    (PersonAt & { readonly reason: string; readonly journalNumber: string | null }) | null;
  readonly updatedAt: string;
}

export interface SupplierBill extends SupplierBillSummary {
  readonly created: PersonAt;
  readonly posted: PersonAt | null;
  readonly voided: (PersonAt & { readonly reason: string }) | null;
  readonly journalNumber: string | null;
  readonly voidJournalNumber: string | null;
  readonly updatedAt: string;
  readonly lines: readonly SupplierBillLine[];
  readonly payments: readonly SupplierPayment[];
}

export interface SupplierBillWriteResult {
  readonly supplierBillId: string;
  readonly billNumber: string;
  readonly status: SupplierBillStatus;
  readonly updatedAt: string;
}

export interface SaveBillDraftResult extends SupplierBillWriteResult {
  readonly alsoInDrafts: readonly { readonly shipmentId: string; readonly billNumber: string }[];
}

export interface BillableShipment {
  readonly shipmentId: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly trackingNumber: string | null;
  readonly courierName: string;
  readonly status: string;
  readonly billedIn: string | null;
}

export interface MatchedTracking {
  readonly trackingNumber: string;
  readonly result: 'MATCHED' | 'UNKNOWN' | 'AMBIGUOUS';
  readonly repeated: boolean;
  readonly shipments: readonly BillableShipment[];
}

export interface BillPreview {
  readonly lines: readonly {
    readonly shipmentId: string;
    readonly chargeKind: ChargeKind;
    readonly amount: string;
    readonly orderNumber: string | null;
    readonly problem: ChargeProblem | null;
    readonly billedIn: string | null;
    readonly passThroughAmount: string;
    readonly sellerAmount: string;
  }[];
  readonly lineTotal: string;
  readonly passThroughTotal: string;
  readonly sellerTotal: string;
}

export interface SupplierPaymentWriteResult {
  readonly supplierPaymentId: string;
  readonly supplierBillId: string;
  readonly billStatus: SupplierBillStatus;
  readonly amountPaid: string;
  readonly updatedAt: string;
}

export interface OpenPayablesReport {
  readonly items: readonly {
    readonly supplierBillId: string;
    readonly billNumber: string;
    readonly supplierName: string;
    readonly billDate: string;
    readonly dueDate: string;
    readonly daysOverdue: number;
    readonly total: string;
    readonly remaining: string;
    readonly opening: boolean;
  }[];
  readonly nextCursor: string | null;
  readonly total: string;
}

export type PassThroughWait = 'TRACKING' | 'DELIVERY' | 'BILL' | 'HANDOVER' | 'REFUND' | 'CLOSING';
export const PASS_THROUGH_WAIT_LABEL: Readonly<Record<PassThroughWait, string>> = {
  TRACKING: 'Resi',
  DELIVERY: 'Pengiriman selesai',
  BILL: 'Tagihan kurir',
  HANDOVER: 'Serah terima barang',
  REFUND: 'Refund',
  CLOSING: 'Penutupan otomatis',
};

export interface OpenPassThroughReport {
  readonly items: readonly {
    readonly orderId: string;
    readonly orderNumber: string;
    readonly collectedOn: string;
    readonly ageDays: number;
    readonly collected: string;
    readonly used: string;
    readonly balance: string;
    readonly waitingFor: readonly PassThroughWait[];
    readonly fulfillments: readonly {
      readonly fulfillmentId: string;
      readonly fulfillmentNumber: string;
      readonly waitingFor: PassThroughWait | null;
      readonly canWaive: boolean;
    }[];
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

/** `a − b` untuk uang; hasil negatif → `0`. */
export function remainingAmount(a: string, b: string): string {
  const left = (scaled(a, 4) ?? 0n) - (scaled(b, 4) ?? 0n);
  return unscale(left > 0n ? left : 0n, 4);
}

export const sameAmount = (a: string, b: string): boolean => scaled(a, 4) === scaled(b, 4);

export interface PastedCharge {
  readonly raw: string;
  readonly trackingNumber: string;
  /** String kontrak; `null` bila jumlahnya tidak terbaca. */
  readonly amount: string | null;
}

/**
 * Tempelan "resi, lalu jumlah" per baris, dipisah tab, spasi, atau titik koma. Jumlah gaya
 * Indonesia; `9000.00` dan `9,000` (gaya Inggris) ditolak, tidak ditebak;
 * begitu juga kolom tambahan (mis. berat), yang kalau digabung menjadi jumlah salah. Baris kosong
 * dilewati.
 */
export function parsePastedCharges(pasted: string): PastedCharge[] {
  return pasted
    .split(/\r?\n/)
    .map((raw) => raw.trim())
    .filter((raw) => raw !== '')
    .map((raw) => {
      const m = /^([^\s;]+)[\s;]+(.+)$/.exec(raw);
      const text = (m?.[2] ?? '').replace(/^rp\s*/i, '');
      const amount = /\s|^\d{1,3},\d{3}$/.test(text) ? null : parseRupiahInput(text);
      return {
        raw,
        trackingNumber: m?.[1] ?? raw,
        amount: amount === null || isZero(amount) ? null : amount,
      };
    });
}

const nameWords = (name: string): string[] =>
  name
    .toLowerCase()
    .replace(/&/g, 'n') // J&T = JNT
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '' && !['pt', 'cv', 'ud', 'tbk'].includes(w));

/** Nama kurir di baris yang tidak tersirat dari nama supplier (`13` §6.1: peringatan saja). */
export function otherCouriers(supplierName: string, couriers: readonly string[]): string[] {
  const supplier = nameWords(supplierName);
  const joined = supplier.join('');
  return [...new Set(couriers)].filter((c) => {
    const courier = nameWords(c);
    const compact = courier.join('');
    return (
      compact !== '' &&
      !supplier.includes(courier[0] ?? '') &&
      !joined.includes(compact) &&
      !supplier.some((w) => w.length >= 3 && compact.startsWith(w))
    );
  });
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
