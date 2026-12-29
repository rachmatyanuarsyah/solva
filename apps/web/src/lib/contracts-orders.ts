/**
 * Tipe kontrak R1a S4a admin — `docs/contracts/r1a/09-kontrak-checkout.md` §3.2 dan bentuk
 * keluaran handler domain (`packages/domain/src/order/admin.ts`,
 * `.../fulfillment/shipping-methods.ts`). Uang = STRING desimal (ADR-011).
 */
import type { OrderSource } from './contracts-analytics.js';
import type { OrderPaymentProofs, PaymentMethod } from './contracts-payments.js';

export const ORDER_PROCEDURES = {
  orderList: 'order.list',
  orderGet: 'order.get',
  orderCancel: 'order.cancel',
  shippingStorefronts: 'shipping.storefrontList',
  shippingList: 'shipping.method.list',
  shippingCreate: 'shipping.method.create',
  shippingUpdate: 'shipping.method.update',
} as const;

export const ORDER_STATUS_LABEL: Readonly<Record<string, string>> = {
  DRAFT: 'Draf',
  PLACED: 'Menunggu pembayaran',
  CONFIRMED: 'Dikonfirmasi',
  IN_FULFILLMENT: 'Diproses',
  PARTIALLY_FULFILLED: 'Sebagian diserahkan',
  FULFILLED: 'Diserahkan',
  COMPLETED: 'Selesai',
  EXPIRED: 'Kedaluwarsa',
  CANCELLED: 'Dibatalkan',
};

export const PAYMENT_STATUS_LABEL: Readonly<Record<string, string>> = {
  PENDING: 'Belum dibayar',
  UNDER_REVIEW: 'Diperiksa',
  PAID: 'Lunas',
  EXPIRED: 'Kedaluwarsa',
  CANCELLED: 'Dibatalkan',
  PARTIALLY_REFUNDED: 'Refund sebagian',
  REFUNDED: 'Sudah direfund',
};

export const PRICE_SOURCE_LABEL: Readonly<Record<string, string>> = {
  CHANNEL: 'Price list channel',
  DEFAULT: 'Price list default',
  SKU_BASE: 'Harga dasar SKU',
  TYPED: 'Diketik (pesanan lama)',
};

/** Alasan riwayat yang ditulis sistem; alasan ketikan staf tampil apa adanya. */
export const ORDER_REASON_LABEL: Readonly<Record<string, string>> = {
  OPENING_BALANCE: 'Saldo awal diposting',
  OPENING_BALANCE_REVERSED: 'Saldo awal dibalik',
  OPENING_DEPOSIT_VOIDED: 'Dihapus dari saldo awal',
};

export interface OrderListItem {
  readonly id: string;
  readonly orderNumber: string;
  readonly status: string;
  readonly placedAt: string | null;
  readonly paymentDeadlineAt: string | null;
  readonly storefrontId: string;
  readonly customerName: string;
  /** `null` untuk scope gudang. */
  readonly totalAmount: string | null;
  readonly paymentStatus: string | null;
  /** Pesanan lama yang masuk lewat saldo awal (kontrak R1a `14` §8). */
  readonly isOpening: boolean;
}

export interface OrderListResult {
  readonly items: readonly OrderListItem[];
  readonly nextCursor: string | null;
}

export interface OrderDetailLine {
  readonly id: string;
  readonly lineNo: number;
  readonly skuId: string;
  readonly skuCode: string;
  readonly productName: string;
  readonly skuName: string;
  readonly qty: string;
  readonly qtyCancelled: string;
  /** Belum diserahkan dan belum batal. */
  readonly qtyOpen: string;
  readonly unitPrice: string;
  readonly priceSource: string;
  readonly priceListId: string | null;
  readonly lineGrossAmount: string;
  readonly taxAmount: string;
  readonly lineNetAmount: string;
  readonly warehouseId: string | null;
  readonly estimatedUnitCost?: string | null;
}

export interface OrderDetail {
  readonly id: string;
  readonly orderNumber: string;
  readonly status: string;
  readonly storefrontId: string;
  readonly placedAt: string | null;
  readonly paymentDeadlineAt: string | null;
  readonly createdActorType: string;
  readonly isOpening: boolean;
  /** Versi untuk `order.cancelLines`. */
  readonly updatedAt: string;
  readonly customer: {
    readonly fullName: string;
    readonly email: string;
    readonly phone: string;
    readonly unmasked: boolean;
  };
  readonly address: Readonly<Record<string, unknown>> | null;
  readonly shippingMethod: Readonly<Record<string, unknown>> | null;
  /** `null` untuk scope gudang (total memuat line gudang lain). */
  readonly totals: {
    readonly subtotal: string;
    readonly discount: string;
    readonly tax: string;
    readonly shipping: string;
    readonly total: string;
    readonly pricesIncludeTax: boolean;
  } | null;
  readonly lines: readonly OrderDetailLine[];
  readonly hiddenLineCount: number;
  readonly history: readonly {
    readonly id: string;
    readonly fromStatus: string | null;
    readonly toStatus: string;
    readonly actorType: string;
    readonly reason: string | null;
    readonly occurredAt: string;
  }[];
  readonly paymentVisible: boolean;
  readonly payment: {
    readonly id: string;
    readonly method: PaymentMethod;
    readonly status: string;
    readonly amountDue: string;
    readonly uniqueCodeMode: string;
    readonly uniqueCode: number | null;
    readonly deadlineAt: string;
  } | null;
  /** Bukti + receipt (S5a); `null` tanpa `payment.read` atau tanpa payment. */
  readonly paymentProofs: OrderPaymentProofs | null;
  /** `null` tanpa `analytics.read` atau bila tidak tercatat (kontrak R1a `17` §6). */
  readonly source: OrderSource | null;
  readonly trackingConsent: 'GRANTED' | 'WITHDRAWN' | null;
}

export interface StorefrontOption {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  /** `MANUAL_ORDER` = storefront internal order manual (kontrak R1a `10` §7.3). */
  readonly kind: 'PUBLIC' | 'MANUAL_ORDER';
}

export interface ShippingMethod {
  readonly id: string;
  readonly storefrontId: string;
  readonly code: string;
  readonly name: string;
  readonly methodType: 'PICKUP' | 'FLAT_RATE';
  readonly flatFee: string | null;
  readonly pickupNote: string | null;
  readonly status: 'ACTIVE' | 'INACTIVE';
  readonly sortOrder: number;
  readonly updatedAt: string;
}
