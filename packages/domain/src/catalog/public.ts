/**
 * Baca publik katalog untuk storefront — kontrak R1a `08` §1, §4, §7.
 *
 * Fungsi publik modul katalog: modul storefront tidak mengquery tabel katalog sendiri.
 * Semua fungsi berjalan di `tx` berkonteks tenant/company (RLS aktif) dan hanya
 * mengembalikan kolom publik (tanpa cost, `created_by`, atau kolom internal).
 *
 * "Dapat dijual" = produk ACTIVE tidak dihapus dengan ≥ 1 SKU ACTIVE tidak dihapus yang
 * punya harga (`pricing_sku_has_price`, fungsi publik pricing di 0015).
 */
import type { PoolClient } from 'pg';

export type PublicSort = 'relevansi' | 'terbaru' | 'nama';

export interface PublicCategoryRef {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

export interface PublicCategory extends PublicCategoryRef {
  readonly description: string | null;
  readonly parentId: string | null;
  /** Leluhur dari akar ke parent langsung (untuk breadcrumb). */
  readonly ancestors: readonly PublicCategoryRef[];
}

export interface PublicMedia {
  readonly objectKey: string;
  readonly altText: string;
  readonly skuId: string | null;
}

export interface PublicProductCard {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly image: PublicMedia | null;
  /** SKU dapat dijual (harga/stok dirakit storefront lewat pricing/inventory). */
  readonly skuIds: readonly string[];
}

export interface PublicSku {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly trackInventory: boolean;
  /** Barcode 13 digit pertama (EAN-13) bila ada. */
  readonly gtin13: string | null;
}

export interface PublicProduct {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string | null;
  readonly seoTitle: string | null;
  readonly seoDescription: string | null;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly brandName: string | null;
  readonly primaryCategory: PublicCategory | null;
  readonly media: readonly PublicMedia[];
  readonly skus: readonly PublicSku[];
  readonly updatedAt: string;
}

export type PublicProductLookup =
  | { readonly kind: 'SELLABLE'; readonly product: PublicProduct }
  /** ARCHIVED, atau ACTIVE tanpa SKU berharga (15.1). */
  | { readonly kind: 'NOT_SELLABLE'; readonly primaryCategorySlug: string | null }
  /** Tidak ada, dihapus, atau DRAFT (tidak pernah publik). */
  | { readonly kind: 'NOT_FOUND' };

export type PublicCategoryLookup =
  | { readonly kind: 'FOUND'; readonly category: PublicCategory }
  | { readonly kind: 'INACTIVE' }
  | { readonly kind: 'NOT_FOUND' };

export interface PricingAt {
  readonly channelId: string;
  readonly at: Date;
}

export interface PublicPage<T> {
  readonly items: readonly T[];
  readonly total: number;
}

/** Predikat SQL: SKU `s` dapat dijual pada channel `$ch` waktu `$at`. */
const SKU_SELLABLE = (ch: string, at: string): string =>
  `s.status = 'ACTIVE' AND s.deleted_at IS NULL
   AND pricing_sku_has_price(s.tenant_id, s.company_id, s.id, ${ch}::uuid, ${at}::timestamptz)`;

/** Predikat SQL: produk `p` dapat dijual. */
const PRODUCT_SELLABLE = (ch: string, at: string): string =>
  `p.status = 'ACTIVE' AND p.deleted_at IS NULL
   AND EXISTS (SELECT 1 FROM skus s
                WHERE s.tenant_id = p.tenant_id AND s.company_id = p.company_id
                  AND s.product_id = p.id AND ${SKU_SELLABLE(ch, at)})`;

const CARD_COLUMNS = (ch: string, at: string): string => `
  p.id, p.name, p.slug,
  (SELECT json_build_object('objectKey', m.object_key, 'altText', m.alt_text, 'skuId', m.sku_id)
     FROM product_media m
    WHERE m.tenant_id = p.tenant_id AND m.company_id = p.company_id AND m.product_id = p.id
    ORDER BY m.sort_order, m.created_at, m.id LIMIT 1) AS image,
  ARRAY(SELECT s.id FROM skus s
         WHERE s.tenant_id = p.tenant_id AND s.company_id = p.company_id AND s.product_id = p.id
           AND ${SKU_SELLABLE(ch, at)}
         ORDER BY s.sku_code) AS sku_ids`;

interface CardRow {
  id: string;
  name: string;
  slug: string;
  image: PublicMedia | null;
  sku_ids: string[];
  total?: string;
}

const toCard = (r: CardRow): PublicProductCard => ({
  id: r.id,
  name: r.name,
  slug: r.slug,
  image: r.image,
  skuIds: r.sku_ids,
});

const ORDER_BY: Readonly<Record<Exclude<PublicSort, 'relevansi'>, string>> = {
  terbaru: 'p.created_at DESC, p.id',
  nama: 'lower(p.name), p.id',
};

async function ancestorsOf(tx: PoolClient, parentId: string | null): Promise<PublicCategoryRef[]> {
  if (parentId === null) return [];
  const { rows } = await tx.query<PublicCategoryRef & { depth: number }>(
    `WITH RECURSIVE up AS (
       SELECT c.id, c.name, c.slug, c.parent_id, 1 AS depth
         FROM categories c WHERE c.id = $1 AND c.status = 'ACTIVE' AND c.deleted_at IS NULL
       UNION ALL
       SELECT c.id, c.name, c.slug, c.parent_id, up.depth + 1
         FROM categories c JOIN up ON c.id = up.parent_id
        WHERE c.status = 'ACTIVE' AND c.deleted_at IS NULL AND up.depth < 10
     )
     SELECT id, name, slug, depth FROM up ORDER BY depth DESC`,
    [parentId],
  );
  return rows.map(({ id, name, slug }) => ({ id, name, slug }));
}

async function loadCategory(
  tx: PoolClient,
  where: string,
  value: string,
): Promise<(PublicCategory & { status: string }) | null> {
  const { rows } = await tx.query<{
    id: string;
    name: string;
    slug: string;
    description: string | null;
    parent_id: string | null;
    status: string;
  }>(
    `SELECT id, name, slug, description, parent_id, status FROM categories
      WHERE ${where} = $1 AND deleted_at IS NULL`,
    [value],
  );
  const r = rows[0];
  if (r === undefined) return null;
  return {
    id: r.id,
    name: r.name,
    slug: r.slug,
    description: r.description,
    parentId: r.parent_id,
    status: r.status,
    ancestors: r.status === 'ACTIVE' ? await ancestorsOf(tx, r.parent_id) : [],
  };
}

/** Kategori akar ACTIVE (beranda, navigasi). */
export async function listPublicCategories(tx: PoolClient): Promise<PublicCategoryRef[]> {
  const { rows } = await tx.query<PublicCategoryRef>(
    `SELECT c.id, c.name, c.slug FROM categories c
      WHERE c.status = 'ACTIVE' AND c.deleted_at IS NULL
        AND (c.parent_id IS NULL OR NOT EXISTS (
              SELECT 1 FROM categories p
               WHERE p.id = c.parent_id AND p.status = 'ACTIVE' AND p.deleted_at IS NULL))
      ORDER BY c.sort_order, lower(c.name), c.id
      LIMIT 100`,
  );
  return rows;
}

export async function findPublicCategoryBySlug(
  tx: PoolClient,
  slug: string,
): Promise<PublicCategoryLookup> {
  const c = await loadCategory(tx, 'slug', slug);
  if (c === null) return { kind: 'NOT_FOUND' };
  if (c.status !== 'ACTIVE') return { kind: 'INACTIVE' };
  const { status: _status, ...category } = c;
  return { kind: 'FOUND', category };
}

/** Produk dapat dijual, opsional per kategori (utama atau tambahan). */
export async function listPublicProducts(
  tx: PoolClient,
  input: PricingAt & {
    readonly categoryId?: string;
    readonly sort: Exclude<PublicSort, 'relevansi'>;
    readonly offset: number;
    readonly limit: number;
  },
): Promise<PublicPage<PublicProductCard>> {
  const params: unknown[] = [input.channelId, input.at, input.limit, input.offset];
  let category = '';
  if (input.categoryId !== undefined) {
    params.push(input.categoryId);
    category = `AND (p.primary_category_id = $5 OR EXISTS (
                  SELECT 1 FROM product_categories pc
                   WHERE pc.tenant_id = p.tenant_id AND pc.company_id = p.company_id
                     AND pc.product_id = p.id AND pc.category_id = $5))`;
  }
  const { rows } = await tx.query<CardRow>(
    `SELECT ${CARD_COLUMNS('$1', '$2')}, count(*) OVER () AS total
       FROM products p
      WHERE ${PRODUCT_SELLABLE('$1', '$2')} ${category}
      ORDER BY ${ORDER_BY[input.sort]}
      LIMIT $3 OFFSET $4`,
    params,
  );
  return { items: rows.map(toCard), total: Number(rows[0]?.total ?? 0) };
}

/**
 * Pencarian FTS + toleransi salah ketik (08 §7, ADR-023). `q` sudah divalidasi
 * pemanggil (1–100 karakter). Token: huruf/angka saja; token terakhir prefiks.
 */
export async function searchPublicProducts(
  tx: PoolClient,
  input: PricingAt & {
    readonly q: string;
    readonly categoryId?: string;
    readonly sort: PublicSort;
    readonly offset: number;
    readonly limit: number;
  },
): Promise<PublicPage<PublicProductCard>> {
  const tokens = (input.q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 10);
  if (tokens.length === 0) return { items: [], total: 0 };
  const tsquery = tokens.map((t, i) => (i === tokens.length - 1 ? `${t}:*` : t)).join(' & ');
  const raw = tokens.join(' ');
  const params: unknown[] = [input.channelId, input.at, input.limit, input.offset, tsquery, raw];
  let category = '';
  if (input.categoryId !== undefined) {
    params.push(input.categoryId);
    category = `AND (p.primary_category_id = $7 OR EXISTS (
                  SELECT 1 FROM product_categories pc
                   WHERE pc.tenant_id = p.tenant_id AND pc.company_id = p.company_id
                     AND pc.product_id = p.id AND pc.category_id = $7))`;
  }
  const order =
    input.sort === 'relevansi'
      ? `ts_rank(p.search_document, q.ts) DESC,
         similarity(storefront_unaccent(lower(p.name)), q.qn) DESC, p.id`
      : ORDER_BY[input.sort];
  const run = async (match: string, ord: string): Promise<PublicPage<PublicProductCard>> => {
    const { rows } = await tx.query<CardRow>(
      `WITH q AS (SELECT to_tsquery('simple', storefront_unaccent($5)) AS ts,
                         storefront_unaccent($6) AS qn)
       SELECT ${CARD_COLUMNS('$1', '$2')}, count(*) OVER () AS total
         FROM products p CROSS JOIN q
        WHERE ${match} AND ${PRODUCT_SELLABLE('$1', '$2')} ${category}
        ORDER BY ${ord}
        LIMIT $3 OFFSET $4`,
      params,
    );
    return { items: rows.map(toCard), total: Number(rows[0]?.total ?? 0) };
  };
  const fts = await run('p.search_document @@ q.ts', order);
  if (fts.total > 0) return fts;
  // Fallback salah ketik: kemiripan trigram nama (ambang default pg_trgm).
  return run(
    'storefront_unaccent(lower(p.name)) % q.qn',
    input.sort === 'relevansi'
      ? 'similarity(storefront_unaccent(lower(p.name)), q.qn) DESC, p.id'
      : ORDER_BY[input.sort],
  );
}

export async function findPublicProductBySlug(
  tx: PoolClient,
  input: PricingAt & { readonly slug: string },
): Promise<PublicProductLookup> {
  const { rows } = await tx.query<{
    id: string;
    name: string;
    slug: string;
    description: string | null;
    seo_title: string | null;
    seo_description: string | null;
    attributes: Record<string, unknown>;
    status: string;
    primary_category_id: string | null;
    brand_name: string | null;
    updated_at: Date;
  }>(
    `SELECT p.id, p.name, p.slug, p.description, p.seo_title, p.seo_description, p.attributes,
            p.status, p.primary_category_id, p.updated_at,
            (SELECT b.name FROM brands b
              WHERE b.tenant_id = p.tenant_id AND b.company_id = p.company_id AND b.id = p.brand_id
                AND b.status = 'ACTIVE' AND b.deleted_at IS NULL) AS brand_name
       FROM products p WHERE p.slug = $1 AND p.deleted_at IS NULL`,
    [input.slug],
  );
  const p = rows[0];
  if (p === undefined || p.status === 'DRAFT') return { kind: 'NOT_FOUND' };

  const category =
    p.primary_category_id === null ? null : await loadCategory(tx, 'id', p.primary_category_id);
  const activeCategory = category !== null && category.status === 'ACTIVE' ? category : null;

  const { rows: skus } = await tx.query<{
    id: string;
    sku_code: string;
    name: string;
    track_inventory: boolean;
    gtin13: string | null;
  }>(
    `SELECT s.id, s.sku_code, s.name, s.track_inventory,
            (SELECT b.barcode FROM sku_barcodes b
              WHERE b.tenant_id = s.tenant_id AND b.company_id = s.company_id AND b.sku_id = s.id
                AND b.barcode ~ '^[0-9]{13}$'
              ORDER BY b.created_at, b.id LIMIT 1) AS gtin13
       FROM skus s
      WHERE s.product_id = $3 AND ${SKU_SELLABLE('$1', '$2')}
      ORDER BY s.sku_code`,
    [input.channelId, input.at, p.id],
  );
  if (p.status !== 'ACTIVE' || skus.length === 0) {
    return { kind: 'NOT_SELLABLE', primaryCategorySlug: activeCategory?.slug ?? null };
  }

  const { rows: media } = await tx.query<{
    object_key: string;
    alt_text: string;
    sku_id: string | null;
  }>(
    `SELECT object_key, alt_text, sku_id FROM product_media
      WHERE product_id = $1 ORDER BY sort_order, created_at, id LIMIT 20`,
    [p.id],
  );
  const primaryCategory =
    activeCategory === null ? null : (({ status: _s, ...rest }) => rest)(activeCategory);
  return {
    kind: 'SELLABLE',
    product: {
      id: p.id,
      name: p.name,
      slug: p.slug,
      description: p.description,
      seoTitle: p.seo_title,
      seoDescription: p.seo_description,
      attributes: p.attributes,
      brandName: p.brand_name,
      primaryCategory,
      media: media.map((m) => ({ objectKey: m.object_key, altText: m.alt_text, skuId: m.sku_id })),
      skus: skus.map((s) => ({
        id: s.id,
        code: s.sku_code,
        name: s.name,
        trackInventory: s.track_inventory,
        gtin13: s.gtin13,
      })),
      updatedAt: p.updated_at.toISOString(),
    },
  };
}

export interface SitemapEntry {
  readonly path: string;
  readonly updatedAt: string;
}

/** Kategori ACTIVE lalu produk dapat dijual, urutan stabil (08 §6). */
export async function listPublicSitemapEntries(
  tx: PoolClient,
  input: PricingAt & { readonly offset: number; readonly limit: number },
): Promise<PublicPage<SitemapEntry>> {
  const { rows } = await tx.query<{ path: string; updated_at: Date; total: string }>(
    `WITH entries AS (
       SELECT 0 AS kind, '/kategori/' || c.slug AS path, c.updated_at
         FROM categories c WHERE c.status = 'ACTIVE' AND c.deleted_at IS NULL
       UNION ALL
       SELECT 1, '/produk/' || p.slug, p.updated_at
         FROM products p WHERE ${PRODUCT_SELLABLE('$1', '$2')}
     )
     SELECT path, updated_at, count(*) OVER () AS total FROM entries
      ORDER BY kind, path LIMIT $3 OFFSET $4`,
    [input.channelId, input.at, input.limit, input.offset],
  );
  return {
    items: rows.map((r) => ({ path: r.path, updatedAt: r.updated_at.toISOString() })),
    total: Number(rows[0]?.total ?? 0),
  };
}

/**
 * Subset `skuIds` yang dapat dijual (company konteks). SKU company lain tidak terlihat
 * lewat RLS dan tidak dikembalikan.
 */
export async function filterSellableSkus(
  tx: PoolClient,
  input: PricingAt & { readonly skuIds: readonly string[] },
): Promise<PublicSku[]> {
  if (input.skuIds.length === 0) return [];
  const { rows } = await tx.query<{
    id: string;
    sku_code: string;
    name: string;
    track_inventory: boolean;
  }>(
    `SELECT s.id, s.sku_code, s.name, s.track_inventory
       FROM skus s
       JOIN products p ON p.tenant_id = s.tenant_id AND p.company_id = s.company_id
                      AND p.id = s.product_id
      WHERE s.id = ANY($3::uuid[]) AND p.status = 'ACTIVE' AND p.deleted_at IS NULL
        AND ${SKU_SELLABLE('$1', '$2')}`,
    [input.channelId, input.at, input.skuIds],
  );
  return rows.map((s) => ({
    id: s.id,
    code: s.sku_code,
    name: s.name,
    trackInventory: s.track_inventory,
    gtin13: null,
  }));
}
