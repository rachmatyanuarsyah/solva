/** Bentuk keluaran `storefront.*` (kontrak R1a `08` §3.2), dipakai loader/komponen. */
export type Availability = 'IN_STOCK' | 'OUT_OF_STOCK';

export interface Rendition {
  readonly format: 'webp' | 'avif';
  readonly width: number;
  readonly height: number;
  readonly objectKey: string;
}

export interface Media {
  readonly renditions?: readonly Rendition[] | null;
  readonly objectKey: string;
  readonly altText: string;
  readonly skuId: string | null;
}

export interface CategoryRef {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

export interface Category extends CategoryRef {
  readonly description: string | null;
  readonly parentId: string | null;
  readonly ancestors: readonly CategoryRef[];
}

export interface ProductCard {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly image: Media | null;
  readonly price: string | null;
  /** Kode SKU pemilik harga itu. */
  readonly skuCode: string | null;
  readonly availability: Availability;
}

export interface Offer {
  readonly skuId: string;
  readonly code: string;
  readonly name: string;
  readonly gtin13: string | null;
  readonly price: string;
  readonly availability: Availability;
}

export interface Product {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string | null;
  readonly seoTitle: string | null;
  readonly seoDescription: string | null;
  readonly brandName: string | null;
  readonly primaryCategory: Category | null;
  readonly media: readonly Media[];
  readonly offers: readonly Offer[];
  readonly price: string | null;
  readonly availability: Availability;
  readonly updatedAt: string;
}

export type PageResult<T> =
  | ({ readonly kind: 'FOUND' } & T)
  | { readonly kind: 'REDIRECT'; readonly to: string }
  | { readonly kind: 'GONE' }
  | { readonly kind: 'NOT_FOUND' };

export interface Listing {
  readonly products: readonly ProductCard[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
}

export interface SitemapEntry {
  readonly path: string;
  readonly updatedAt: string | null;
}

export type Sitemap =
  | { readonly kind: 'INDEX'; readonly pages: number }
  | { readonly kind: 'URLS'; readonly entries: readonly SitemapEntry[] }
  | { readonly kind: 'NOT_FOUND' };

export interface PolicyLink {
  readonly role: 'PRIVACY' | 'RETURN' | 'SHIPPING';
  readonly slug: string;
  readonly title: string;
}

export interface ShippingInfo {
  readonly name: string;
  readonly methodType: string;
  readonly fee: string;
}

export interface ContentCard {
  readonly slug: string;
  readonly title: string;
  readonly summary: string | null;
  readonly categoryLabel: string | null;
  readonly authorName: string | null;
  readonly publishedAt: string;
  readonly cover: Media | null;
}

export interface Content extends ContentCard {
  readonly body: string;
  readonly seoTitle: string | null;
  readonly seoDescription: string | null;
  readonly modifiedAt: string;
  readonly images: Readonly<Record<string, Media>>;
}

export interface LiveOffer {
  readonly skuId: string;
  readonly price: string;
  readonly status: Availability;
}

/** Data situs yang diselesaikan server sebelum render (server/server.ts). */
export interface SiteInfo {
  readonly storefrontId: string;
  readonly name: string;
  readonly primaryDomain: string | null;
  readonly isPrimaryHost: boolean;
}

// ---------------------------------------------------------------------------
// S4b — cart, checkout, order (kontrak R1a `09` §3)
// ---------------------------------------------------------------------------

export interface CartLine {
  readonly skuId: string;
  readonly productId: string;
  readonly productName: string;
  readonly productSlug: string;
  readonly skuCode: string;
  readonly skuName: string;
  readonly image: Media | null;
  readonly qty: number;
  readonly unitPrice: string | null;
  readonly lineTotal: string | null;
  readonly sellable: boolean;
  readonly availability: Availability;
}

export interface Cart {
  readonly lines: readonly CartLine[];
  readonly subtotal: string;
  readonly hasUnsellable: boolean;
  readonly expiresAt: string | null;
}

export interface CheckoutShippingMethod {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly methodType: 'PICKUP' | 'FLAT_RATE';
  readonly fee: string;
  readonly pickupNote: string | null;
  readonly requiresAddress: boolean;
}

export interface CheckoutOptions {
  readonly guestCheckoutEnabled: boolean;
  readonly captchaMode: 'OFF' | 'ADAPTIVE' | 'ALWAYS';
  /** Site key Turnstile; `null` bila mode efektif `OFF`. */
  readonly captchaSiteKey: string | null;
  readonly transferReady: boolean;
  readonly shippingMethods: readonly CheckoutShippingMethod[];
  readonly maxQtyPerSku: number;
  readonly paymentDeadlineHours: number;
  readonly cart: Cart;
}

export interface TransferAccount {
  readonly bankName: string;
  readonly accountNumber: string;
  readonly accountHolder: string;
}

export interface CheckoutResult {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly orderToken: string;
  /** `false` = "Simpan alamat ini" gagal karena sudah 10 alamat. */
  readonly addressSaved?: boolean;
}

export interface GuestOrder {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly status: string;
  readonly placedAt: string | null;
  readonly paymentDeadlineAt: string | null;
  readonly customer: { readonly email: string; readonly phone: string; readonly fullName: string };
  readonly shipping: {
    readonly name: string;
    readonly methodType: string;
    readonly fee: string;
    readonly pickupNote: string | null;
    readonly city: string | null;
    readonly province: string | null;
  };
  readonly lines: readonly {
    readonly skuCode: string;
    readonly productName: string;
    readonly skuName: string;
    readonly qty: number;
    readonly unitPrice: string;
    readonly lineTotal: string;
  }[];
  readonly totals: {
    readonly subtotal: string;
    readonly shipping: string;
    readonly tax: string;
    readonly total: string;
    readonly pricesIncludeTax: boolean;
  };
  readonly payment: {
    readonly status: string;
    readonly amountDue: string;
    readonly deadlineAt: string;
    readonly reference: string;
    readonly accounts: readonly TransferAccount[];
    readonly proofs?: readonly {
      readonly status: 'SUBMITTED' | 'ACCEPTED' | 'REJECTED' | string;
      readonly uploadedAt: string;
      readonly rejectReason: string | null;
    }[];
    readonly canUploadProof?: boolean;
    readonly partiallyReceived?: boolean;
    readonly amountReceived?: string;
    /** Payment kedaluwarsa yang masih menerima bukti (late payment, 10 §6.2). */
    readonly latePaymentOpen?: boolean;
    /** Refund order (kontrak R1a 12 §6). */
    readonly refunds?: readonly {
      readonly amount: string;
      readonly reason: string;
      readonly status?: 'PROCESSING' | 'PAID';
      readonly transferredOn?: string | null;
    }[];
  } | null;
  /** Paket yang dikirim (kontrak R1a 11 §8.8). */
  readonly shipments?: readonly {
    readonly courier: string;
    readonly trackingNumber: string | null;
    readonly status: string;
    readonly bookedAt: string | null;
    /** `YYYY-MM-DD`. */
    readonly deliveredOn: string | null;
    readonly deliveryBasis: 'ACTUAL' | 'ASSUMED' | string | null;
  }[];
  /** Customer boleh membatalkan (order `PLACED`, 10 §6.3). */
  readonly canCancel?: boolean;
  /** Persetujuan pelacakan order ini (`17` §3.4); `null` bila tidak pernah ada. */
  readonly trackingConsent?: 'GRANTED' | 'WITHDRAWN' | null;
}

/** `storefront.account.*` (kontrak R1a `18` §8). */
export interface CustomerProfile {
  readonly email: string;
  readonly fullName: string;
  readonly phone: string | null;
}

export interface AccessInfo {
  readonly requestId: string;
  readonly email: string;
  readonly purpose: 'ACTIVATE' | 'RESET';
}

export interface SavedAddress {
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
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

export interface AccountOrderSummary {
  readonly orderNumber: string;
  readonly status: string;
  readonly methodType: string;
  readonly placedAt: string | null;
  readonly total: string;
}
