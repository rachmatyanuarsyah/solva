/**
 * Tipe kontrak R1a slice 1 — salinan `docs/contracts/r1a/02-kontrak-trpc-katalog-pricing.md` §2
 * dan bentuk keluaran handler domain (`packages/domain/src/catalog`, `.../pricing`).
 *
 * Angka uang dan kuantitas adalah STRING desimal (ADR-011): UI tidak pernah
 * mengubahnya menjadi `number`.
 */

export type ProductStatus = 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
export type PriceListStatus = 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
export type RoundingRule = 'NONE' | 'CEIL_100' | 'CEIL_500' | 'CEIL_1000' | 'CHARM_900';
export type TaxCategory = 'STANDARD' | 'EXEMPT';

export interface Uom {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly status: string;
}

export interface Category {
  readonly id: string;
  readonly parentId: string | null;
  readonly name: string;
  readonly slug: string;
  readonly sortOrder: number;
  readonly status: string;
}

export interface Brand {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly status: string;
}

export interface Product {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string | null;
  readonly primaryCategoryId: string | null;
  readonly brandId: string | null;
  readonly attributes: Record<string, unknown>;
  readonly seoTitle: string | null;
  readonly seoDescription: string | null;
  readonly status: ProductStatus;
  readonly updatedAt: string;
}

export interface Sku {
  readonly id: string;
  readonly productId: string;
  readonly variantId: string | null;
  readonly skuCode: string;
  readonly name: string;
  readonly baseUomId: string;
  readonly trackInventory: boolean;
  readonly basePrice: string | null;
  readonly taxCategory: TaxCategory;
  readonly weightGrams: string | null;
  readonly lengthMm: string | null;
  readonly widthMm: string | null;
  readonly heightMm: string | null;
  readonly status: 'ACTIVE' | 'INACTIVE';
  readonly barcodes: readonly string[];
  readonly updatedAt: string;
}

export interface ProductDetail extends Product {
  readonly skus: readonly Sku[];
  readonly categoryIds: readonly string[];
}

export interface ProductPage {
  readonly items: readonly Product[];
  readonly nextCursor: string | null;
}

export interface PriceList {
  readonly id: string;
  readonly channelId: string | null;
  readonly name: string;
  readonly currency: string;
  readonly roundingRule: RoundingRule;
  readonly status: PriceListStatus;
  readonly activatedAt: string | null;
}

export interface PriceListItem {
  readonly id: string;
  readonly skuId: string;
  readonly price: string;
  readonly effectiveFrom: string;
  readonly effectiveUntil: string | null;
}

export interface PriceListDetail extends PriceList {
  readonly items: readonly PriceListItem[];
}

export type ResolvedPrice =
  | {
      readonly skuId: string;
      readonly sellable: true;
      readonly price: string;
      readonly source: 'CHANNEL' | 'DEFAULT' | 'SKU_BASE';
      readonly priceListId: string | null;
      readonly priceListItemId: string | null;
    }
  | {
      readonly skuId: string;
      readonly sellable: false;
      readonly reason: 'SKU_INACTIVE' | 'PRODUCT_INACTIVE' | 'NO_PRICE';
    };

export const R1A_PROCEDURES = {
  uomList: 'catalog.uom.list',
  uomCreate: 'catalog.uom.create',
  categoryList: 'catalog.category.list',
  categoryCreate: 'catalog.category.create',
  brandList: 'catalog.brand.list',
  brandCreate: 'catalog.brand.create',
  productList: 'catalog.product.list',
  productGet: 'catalog.product.get',
  productCreate: 'catalog.product.create',
  productActivate: 'catalog.product.activate',
  productArchive: 'catalog.product.archive',
  skuCreate: 'catalog.sku.create',
  skuUomConversions: 'catalog.sku.uomConversions',
  skuSetUomConversion: 'catalog.sku.setUomConversion',
  priceListList: 'pricing.priceList.list',
  priceListGet: 'pricing.priceList.get',
  priceListCreate: 'pricing.priceList.create',
  priceListSetItems: 'pricing.priceList.setItems',
  priceListActivate: 'pricing.priceList.activate',
  priceListArchive: 'pricing.priceList.archive',
  resolve: 'pricing.resolve',
} as const;

export const ROUNDING_LABEL: Record<RoundingRule, string> = {
  NONE: 'Tanpa pembulatan',
  CEIL_100: 'Naik ke Rp100',
  CEIL_500: 'Naik ke Rp500',
  CEIL_1000: 'Naik ke Rp1.000',
  CHARM_900: 'Akhiran 900',
};

export const PRICE_SOURCE_LABEL: Record<'CHANNEL' | 'DEFAULT' | 'SKU_BASE', string> = {
  CHANNEL: 'Price list channel',
  DEFAULT: 'Price list default',
  SKU_BASE: 'Harga dasar SKU',
};

export const UNSELLABLE_LABEL: Record<'SKU_INACTIVE' | 'PRODUCT_INACTIVE' | 'NO_PRICE', string> = {
  SKU_INACTIVE: 'SKU tidak aktif',
  PRODUCT_INACTIVE: 'Produk belum/tidak aktif',
  NO_PRICE: 'Tidak ada harga',
};
