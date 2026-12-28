/**
 * Tipe kontrak R1a slice 3a (baca) — salinan
 * `docs/contracts/r1a/05-kontrak-trpc-inventory.md` §2.1 dan bentuk keluaran
 * handler domain `packages/domain/src/inventory/read.ts`.
 *
 * Kuantitas dan nilai adalah STRING desimal (ADR-011).
 */

export type WarehouseType = 'PHYSICAL' | 'IN_TRANSIT';
export type ActiveStatus = 'ACTIVE' | 'INACTIVE';

export interface Warehouse {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly type: WarehouseType;
  readonly branchId: string | null;
  readonly address: unknown;
  readonly isSellable: boolean;
  readonly isDefault: boolean;
  readonly status: ActiveStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface Location {
  readonly id: string;
  readonly warehouseId: string;
  readonly code: string;
  readonly name: string;
  readonly isDefault: boolean;
  readonly isSystem: boolean;
  readonly status: ActiveStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BalanceRow {
  readonly warehouseId: string;
  readonly skuId: string;
  readonly skuCode: string;
  readonly skuName: string;
  readonly onHand: string;
  readonly reserved: string;
  readonly available: string;
  /** Hanya bila pemanggil memegang `inventory.cost.read` atas gudang itu. */
  readonly inventoryValue?: string;
  readonly averageCost?: string;
  readonly updatedAt: string;
}

export interface Movement {
  readonly id: string;
  readonly postingId: string;
  readonly postingType: string;
  readonly warehouseId: string;
  readonly locationId: string;
  readonly skuId: string;
  readonly skuCode: string;
  readonly skuName: string;
  readonly movementType: string;
  readonly quantityDelta: string;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly reversalOfId: string | null;
  readonly documentDate: string;
  readonly postedAt: string;
}

export interface Reservation {
  readonly id: string;
  readonly warehouseId: string;
  readonly skuId: string;
  readonly skuCode: string;
  readonly skuName: string;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly quantity: string;
  readonly quantityConsumed: string;
  readonly quantityReleased: string;
  readonly quantityRemaining: string;
  readonly status: 'ACTIVE' | 'CLOSED';
  readonly expiresAt: string | null;
  readonly createdAt: string;
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export const INVENTORY_PROCEDURES = {
  warehouseList: 'inventory.warehouse.list',
  warehouseCreate: 'inventory.warehouse.create',
  warehouseUpdate: 'inventory.warehouse.update',
  warehouseSetDefault: 'inventory.warehouse.setDefault',
  locationList: 'inventory.location.list',
  locationCreate: 'inventory.location.create',
  locationUpdate: 'inventory.location.update',
  locationSetDefault: 'inventory.location.setDefault',
  balanceList: 'inventory.balance.list',
  movementList: 'inventory.movement.list',
  reservationList: 'inventory.reservation.list',
  // S3b (kontrak 05 §2.3)
  adjustmentList: 'inventory.adjustment.list',
  adjustmentGet: 'inventory.adjustment.get',
  adjustmentCreate: 'inventory.adjustment.create',
  adjustmentUpdate: 'inventory.adjustment.update',
  adjustmentCancel: 'inventory.adjustment.cancel',
  adjustmentSubmit: 'inventory.adjustment.submit',
  adjustmentApprove: 'inventory.adjustment.approve',
  adjustmentReject: 'inventory.adjustment.reject',
  stockCountList: 'inventory.stockCount.list',
  stockCountGet: 'inventory.stockCount.get',
  stockCountCreate: 'inventory.stockCount.create',
  stockCountStart: 'inventory.stockCount.start',
  stockCountRecord: 'inventory.stockCount.recordCounts',
  stockCountSubmit: 'inventory.stockCount.submit',
  stockCountApprove: 'inventory.stockCount.approve',
  stockCountPost: 'inventory.stockCount.post',
  stockCountCancel: 'inventory.stockCount.cancel',
  // S10b (kontrak 15 §6.2)
  valuation: 'inventory.report.valuation',
  exportValuation: 'inventory.report.exportValuation',
} as const;

export const POSTING_TYPE_LABEL: Record<string, string> = {
  ADJUSTMENT: 'Penyesuaian',
  STOCK_COUNT: 'Stock opname',
  ISSUE: 'Pengeluaran',
  RECEIPT: 'Penerimaan',
  OPENING_BALANCE: 'Saldo awal',
  REVERSAL: 'Pembalikan',
  TRANSFER_DISPATCH: 'Kirim transfer',
  TRANSFER_RECEIPT: 'Terima transfer',
  RETURN: 'Retur pelanggan',
  SUPPLIER_RETURN: 'Retur ke supplier',
};

// --- S3b: adjustment dan stock opname (kontrak R1a 05 §2.3) ----------------------

export interface DocumentJournal {
  readonly postingPurpose: string;
  readonly journalEntryId: string | null;
  readonly journalNumber: string | null;
}

export type AdjustmentReason = 'COUNT_DIFFERENCE' | 'DAMAGE' | 'EXPIRED' | 'FOUND' | 'OTHER';
export type AdjustmentStatus = 'DRAFT' | 'PENDING_APPROVAL' | 'POSTED' | 'REJECTED' | 'CANCELLED';

export const ADJUSTMENT_REASON_LABEL: Record<AdjustmentReason, string> = {
  COUNT_DIFFERENCE: 'Selisih hitung',
  DAMAGE: 'Rusak',
  EXPIRED: 'Kedaluwarsa',
  FOUND: 'Ditemukan',
  OTHER: 'Lainnya',
};

export const ADJUSTMENT_STATUS_LABEL: Record<AdjustmentStatus, string> = {
  DRAFT: 'Draf',
  PENDING_APPROVAL: 'Menunggu persetujuan',
  POSTED: 'Diposting',
  REJECTED: 'Ditolak',
  CANCELLED: 'Dibatalkan',
};

export interface AdjustmentLine {
  readonly id: string;
  readonly skuId: string;
  readonly skuCode: string | null;
  readonly skuName: string | null;
  readonly locationId: string;
  readonly locationCode: string | null;
  readonly quantityDelta: string;
  readonly fallbackUnitCost?: string | null;
  readonly valueDelta?: string | null;
  readonly note: string | null;
}

export interface Adjustment {
  readonly id: string;
  readonly adjustmentNumber: string;
  readonly warehouseId: string;
  readonly reason: AdjustmentReason;
  readonly note: string | null;
  readonly documentDate: string;
  readonly status: AdjustmentStatus;
  readonly submittedBy: string | null;
  readonly submittedAt: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionReason: string | null;
  readonly selfApproved: boolean;
  readonly postingId: string | null;
  readonly journals: readonly DocumentJournal[];
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lines: readonly AdjustmentLine[];
}

export type AdjustmentSummary = Omit<Adjustment, 'lines' | 'journals'> & {
  readonly lineCount: number;
};

export type StockCountStatus =
  'DRAFT' | 'COUNTING' | 'SUBMITTED' | 'APPROVED' | 'POSTED' | 'CANCELLED';

export const STOCK_COUNT_STATUS_LABEL: Record<StockCountStatus, string> = {
  DRAFT: 'Draf',
  COUNTING: 'Sedang dihitung',
  SUBMITTED: 'Diajukan',
  APPROVED: 'Disetujui',
  POSTED: 'Diposting',
  CANCELLED: 'Dibatalkan',
};

export interface StockCountLine {
  readonly id: string;
  readonly skuId: string;
  readonly skuCode: string | null;
  readonly skuName: string | null;
  readonly locationId: string;
  readonly locationCode: string | null;
  readonly snapshotQty: string;
  readonly countedQty: string | null;
  readonly systemQtyAtCount: string | null;
  readonly varianceQty: string | null;
  readonly countedBy: string | null;
  readonly countedAt: string | null;
  readonly fallbackUnitCost?: string | null;
  readonly valueDelta?: string | null;
}

export interface StockCount {
  readonly id: string;
  readonly countNumber: string;
  readonly warehouseId: string;
  readonly documentDate: string;
  readonly scopeSkuIds: readonly string[] | null;
  readonly note: string | null;
  readonly status: StockCountStatus;
  readonly countingStartedBy: string | null;
  readonly countingStartedAt: string | null;
  readonly submittedBy: string | null;
  readonly submittedAt: string | null;
  readonly approvedBy: string | null;
  readonly approvedAt: string | null;
  readonly selfApproved: boolean;
  readonly postedBy: string | null;
  readonly postedAt: string | null;
  readonly cancelledBy: string | null;
  readonly cancelledAt: string | null;
  readonly cancelReason: string | null;
  readonly postingId: string | null;
  readonly journals: readonly DocumentJournal[];
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lines: readonly StockCountLine[];
}

export type StockCountSummary = Omit<StockCount, 'lines' | 'journals'> & {
  readonly lineCount: number;
  readonly countedLineCount: number;
};

// --- S10b: valuasi persediaan saat ini (kontrak R1a 15 §6.2) ---------------------

export interface ValuationRow {
  readonly warehouseId: string;
  readonly warehouseCode: string;
  readonly warehouseName: string;
  readonly skuId: string;
  readonly skuCode: string;
  readonly skuName: string;
  readonly quantity: string;
  readonly averageCost: string;
  readonly value: string;
}

export interface ValuationReport {
  readonly items: readonly ValuationRow[];
  readonly nextCursor: string | null;
  readonly warehouses: readonly {
    readonly warehouseId: string;
    readonly code: string;
    readonly name: string;
    readonly value: string;
  }[];
  readonly total: string;
}
