/** Bentuk keluaran `storefront.*` (kontrak R1a `08` §3.2), dipakai loader/komponen. */
export type Availability = 'IN_STOCK' | 'OUT_OF_STOCK';

export interface Media {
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
