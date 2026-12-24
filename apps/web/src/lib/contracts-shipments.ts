/**
 * Tipe kontrak R1a S7b admin — `docs/contracts/r1a/11-kontrak-fulfillment.md` §8.3, §8.5 dan bentuk
 * keluaran `packages/domain/src/order/shipment-flow.ts`. Tidak ada data customer di daftar atau
 * detail; alamat hanya lewat `shipment.recipient`.
 */
export const SHIPMENT_PROCEDURES = {
  list: 'shipment.list',
  get: 'shipment.get',
  recipient: 'shipment.recipient',
  book: 'shipment.book',
  cancel: 'shipment.cancel',
  markDelivered: 'shipment.markDelivered',
  markFailed: 'shipment.markFailed',
  markReturned: 'shipment.markReturned',
} as const;

/** Daftar kurir (`11` §9, DEC-R1A-50); sama dengan `COURIERS` di domain. */
export const COURIER_OPTIONS: readonly (readonly [code: string, label: string])[] = [
  ['JNE', 'JNE'],
  ['JNT', 'J&T Express'],
  ['SICEPAT', 'SiCepat'],
  ['ANTERAJA', 'AnterAja'],
  ['POS', 'POS Indonesia'],
  ['TIKI', 'TIKI'],
  ['NINJA', 'Ninja Xpress'],
  ['LION', 'Lion Parcel'],
  ['WAHANA', 'Wahana'],
  ['IDEXPRESS', 'ID Express'],
  ['GOSEND', 'GoSend'],
  ['GRAB', 'GrabExpress'],
  ['SELF', 'Diantar toko'],
  ['OTHER', 'Lainnya'],
];

export interface ShipmentView {
  readonly id: string;
  readonly status: string;
  readonly courierCode: string;
  readonly courier: string;
  readonly trackingNumber: string | null;
  readonly bookedAt: string | null;
  readonly deliveryBasis: string | null;
  /** `YYYY-MM-DD`, zona waktu company. */
  readonly deliveredOn: string | null;
  /** Versi untuk `expectedUpdatedAt`. */
  readonly updatedAt: string;
}

export interface ShipmentListItem {
  readonly fulfillmentId: string;
  readonly fulfillmentNumber: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly warehouseId: string;
  readonly warehouseCode: string;
  readonly warehouseName: string;
  readonly handedOverAt: string;
  /** Shipment berlaku; `null` = belum pernah dicatat resi. */
  readonly shipment: ShipmentView | null;
}

export interface ShipmentListResult {
  readonly items: readonly ShipmentListItem[];
  readonly nextCursor: string | null;
}

export interface ShipmentDetail extends ShipmentView {
  readonly statusReason: string | null;
  readonly fulfillmentId: string;
  readonly fulfillmentNumber: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly orderStatus: string;
  readonly warehouseName: string;
  readonly handedOverAt: string | null;
  readonly isCurrent: boolean;
  readonly lines: readonly {
    readonly skuCode: string;
    readonly productName: string;
    readonly skuName: string;
    readonly qty: string;
  }[];
  readonly history: readonly {
    readonly id: string;
    readonly fromStatus: string | null;
    readonly toStatus: string;
    readonly deliveryBasis: string | null;
    readonly deliveredOn: string | null;
    readonly reason: string | null;
    readonly actorType: string;
    readonly occurredAt: string;
  }[];
  readonly others: readonly ShipmentView[];
}

export interface ShipmentRecipient {
  readonly fulfillmentId: string;
  readonly orderNumber: string;
  readonly recipientName: string;
  readonly phone: string;
  readonly line1: string;
  readonly line2: string | null;
  readonly district: string;
  readonly city: string;
  readonly province: string;
  readonly postalCode: string;
  readonly note: string | null;
}

export const SHIPMENT_STATUS_LABEL: Readonly<Record<string, string>> = {
  BOOKED: 'Dikirim',
  IN_TRANSIT: 'Dalam perjalanan',
  DELIVERED: 'Terkirim',
  FAILED: 'Gagal kirim',
  RETURN_TO_SENDER: 'Kembali ke pengirim',
  CANCELLED: 'Resi dibatalkan',
};

export function shipmentStatusLabel(status: string, basis: string | null): string {
  if (status === 'DELIVERED' && basis === 'ASSUMED') return 'Dianggap terkirim';
  return SHIPMENT_STATUS_LABEL[status] ?? status;
}
