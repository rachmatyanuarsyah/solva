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
