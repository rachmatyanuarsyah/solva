/**
 * Tipe kontrak R1a S7a admin — `docs/contracts/r1a/11-kontrak-fulfillment.md` §2.7, §4.1, §5, §6
 * dan bentuk keluaran handler domain (`packages/domain/src/order/fulfillment-flow.ts`,
 * `.../order/cancel-lines.ts`, `.../fulfillment/warehouse-priority.ts`). Uang dan qty = STRING
 * desimal (ADR-011).
 */
export const FULFILLMENT_PROCEDURES = {
  list: 'fulfillment.list',
  get: 'fulfillment.get',
  allocate: 'fulfillment.allocate',
  split: 'fulfillment.split',
  startPicking: 'fulfillment.startPicking',
  markPacked: 'fulfillment.markPacked',
  markException: 'fulfillment.markException',
  resolveException: 'fulfillment.resolveException',
  handOver: 'fulfillment.handOver',
  priorityGet: 'fulfillment.warehousePriority.get',
  prioritySet: 'fulfillment.warehousePriority.set',
  cancelLines: 'order.cancelLines',
  cancelLinesPreview: 'order.cancelLinesPreview',
} as const;

export const FULFILLMENT_STATUS_LABEL: Readonly<Record<string, string>> = {
  PENDING: 'Menunggu alokasi',
  ALLOCATED: 'Dialokasikan',
  PICKING: 'Diambil dari rak',
  PACKED: 'Dikemas',
  EXCEPTION: 'Bermasalah',
  HANDED_OVER: 'Diserahkan',
  CANCELLED: 'Dibatalkan',
};

export interface FulfillmentListItem {
  readonly id: string;
  readonly fulfillmentNumber: string;
  readonly status: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly warehouseId: string;
  readonly warehouseCode: string;
  readonly warehouseName: string;
  readonly splitFromId: string | null;
  readonly lineCount: number;
  readonly invoiceNumber: string | null;
  /** `null` sebelum handover, untuk scope gudang, atau tanpa `inventory.cost.read`. */
  readonly invoiceTotal: string | null;
  readonly invoiceShipping: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FulfillmentListResult {
  readonly items: readonly FulfillmentListItem[];
  readonly nextCursor: string | null;
}

export interface FulfillmentDetailLine {
  readonly id: string;
  readonly orderLineId: string;
  readonly lineNo: number;
  readonly skuId: string;
  readonly skuCode: string;
  readonly productName: string;
  readonly skuName: string;
  readonly qty: string;
  readonly qtyCancelled: string;
  readonly qtyEffective: string;
  readonly tracked: boolean;
}

export interface FulfillmentDetail {
  readonly id: string;
  readonly fulfillmentNumber: string;
  readonly status: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly orderStatus: string;
  readonly warehouseId: string;
  readonly warehouseCode: string;
  readonly warehouseName: string;
  readonly splitFromId: string | null;
  readonly splitInto: readonly string[];
  readonly exceptionReason: string | null;
  readonly handedOverAt: string | null;
  readonly invoiceNumber: string | null;
  readonly invoiceTotal: string | null;
  readonly invoiceShipping: string | null;
  readonly cogs: string | null;
  readonly createdAt: string;
  /** Versi untuk `expectedUpdatedAt`. */
  readonly updatedAt: string;
  readonly lines: readonly FulfillmentDetailLine[];
  readonly history: readonly {
    readonly id: string;
    readonly eventType: string;
    readonly fromStatus: string | null;
    readonly toStatus: string | null;
    readonly actorType: string;
    readonly reason: string | null;
    readonly occurredAt: string;
  }[];
}

export interface HandOverResult {
  readonly fulfillmentId: string;
  readonly invoiceNumber: string;
  readonly orderStatus: string;
  readonly cogs: string | null;
}

export interface WarehousePriority {
  readonly storefrontId: string;
  /** Kosong = gudang default company. */
  readonly warehouseIds: readonly string[];
  readonly version: number;
}

export interface CancelLineInput {
  readonly orderLineId: string;
  readonly qty: string;
}

export interface CancelLinesPreview {
  readonly orderStatus: string;
  readonly refundAmount: string | null;
  readonly refundsShipping: boolean;
}

export interface CancelLinesResult {
  readonly orderId: string;
  readonly orderStatus: string;
  readonly refundId: string | null;
  readonly refundAmount: string | null;
}
