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

export interface PublicRendition {
  readonly format: 'webp' | 'avif';
  readonly width: number;
  readonly height: number;
  readonly objectKey: string;
}

export interface PublicMedia {
  /** Tidak ada untuk baris lama ber-`object_key`: hanya ada satu berkas. */
  readonly renditions?: readonly PublicRendition[];
  readonly objectKey: string;
  readonly altText: string;
  readonly skuId: string | null;
}

export interface PublicSkuRef {
  readonly id: string;
  readonly code: string;
  readonly trackInventory: boolean;
}

export interface PublicProductCard {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly image: PublicMedia | null;
  /** SKU dapat dijual (harga/stok dirakit storefront lewat pricing/inventory). */
  readonly skus: readonly PublicSkuRef[];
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

/** Digit periksa EAN-13 (GS1): bobot 1/3 bergantian dari kiri. */
export function isValidEan13(code: string): boolean {
  if (!/^[0-9]{13}$/.test(code)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(code[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10 === Number(code[12]);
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

/**
 * Kunci publik gambar `m`: baris lama memakai `object_key`, gambar unggahan memakai rendition WebP
 * terlebar sesudah `READY` (kontrak R1a `20` §2.4). `NULL` = belum boleh tampil.
 */
const MEDIA_KEY = `coalesce(m.object_key,
  (SELECT r.object_key FROM media_assets a
     JOIN media_renditions r ON r.tenant_id = a.tenant_id AND r.company_id = a.company_id
                            AND r.asset_id = a.id AND r.format = 'webp'
    WHERE a.tenant_id = m.tenant_id AND a.company_id = m.company_id AND a.id = m.media_asset_id
      AND a.status = 'READY'
    ORDER BY r.width DESC LIMIT 1))`;

/** Semua rendition gambar `m` yang sudah `READY`, untuk `srcset` (kontrak R1a `20` §4). */
const MEDIA_RENDITIONS = `(SELECT json_agg(json_build_object('format', r.format, 'width', r.width,
            'height', r.height, 'objectKey', r.object_key) ORDER BY r.format, r.width)
     FROM media_assets a
     JOIN media_renditions r ON r.tenant_id = a.tenant_id AND r.company_id = a.company_id
                            AND r.asset_id = a.id
    WHERE a.tenant_id = m.tenant_id AND a.company_id = m.company_id AND a.id = m.media_asset_id
      AND a.status = 'READY')`;

const CARD_COLUMNS = (ch: string, at: string): string => `
  p.id, p.name, p.slug,
  (SELECT json_build_object('objectKey', ${MEDIA_KEY}, 'altText', m.alt_text, 'skuId', m.sku_id,
            'renditions', ${MEDIA_RENDITIONS})
     FROM product_media m
    WHERE m.tenant_id = p.tenant_id AND m.company_id = p.company_id AND m.product_id = p.id
      AND ${MEDIA_KEY} IS NOT NULL
    ORDER BY m.sort_order, m.created_at, m.id LIMIT 1) AS image,
  coalesce((SELECT json_agg(json_build_object('id', s.id, 'code', s.sku_code, 'trackInventory', s.track_inventory)
                            ORDER BY s.sku_code)
               FROM skus s
              WHERE s.tenant_id = p.tenant_id AND s.company_id = p.company_id AND s.product_id = p.id
                AND ${SKU_SELLABLE(ch, at)}), '[]'::json) AS skus`;

interface CardRow {
  id: string;
  name: string;
  slug: string;
  image: PublicMedia | null;
  skus: PublicSkuRef[];
}

/** Kunci `renditions` hanya ada bila rendition-nya ada (bentuk `08` §3.2 tetap). */
const toMedia = ({
  renditions,
  ...media
}: Omit<PublicMedia, 'renditions'> & {
  renditions?: readonly PublicRendition[] | null;
}): PublicMedia => (renditions ? { ...media, renditions } : media);

const toCard = (r: CardRow): PublicProductCard => ({
  id: r.id,
  name: r.name,
  slug: r.slug,
  image: r.image === null ? null : toMedia(r.image),
  skus: r.skus,
});

const CATEGORY_FILTER = (param: string): string =>
  `AND (p.primary_category_id = ${param} OR EXISTS (
         SELECT 1 FROM product_categories pc
          WHERE pc.tenant_id = p.tenant_id AND pc.company_id = p.company_id
            AND pc.product_id = p.id AND pc.category_id = ${param}))`;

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

/**
 * Produk dapat dijual, opsional per kategori (utama atau tambahan). `total` dihitung
 * terpisah dari halaman (tetap benar di luar halaman terakhir); `withTotal: false`
 * melewatinya (beranda).
 */
export async function listPublicProducts(
  tx: PoolClient,
  input: PricingAt & {
    readonly categoryId?: string;
    readonly sort: Exclude<PublicSort, 'relevansi'>;
    readonly offset: number;
    readonly limit: number;
    readonly withTotal?: boolean;
  },
): Promise<PublicPage<PublicProductCard>> {
  const base: unknown[] = [input.channelId, input.at];
  const category = input.categoryId === undefined ? '' : CATEGORY_FILTER('$3');
  if (input.categoryId !== undefined) base.push(input.categoryId);
  const n = base.length;
  const { rows } = await tx.query<CardRow>(
    `SELECT ${CARD_COLUMNS('$1', '$2')}
       FROM products p
      WHERE ${PRODUCT_SELLABLE('$1', '$2')} ${category}
      ORDER BY ${ORDER_BY[input.sort]}
      LIMIT $${String(n + 1)} OFFSET $${String(n + 2)}`,
    [...base, input.limit, input.offset],
  );
  let total = rows.length;
  if (input.withTotal !== false) {
    const { rows: c } = await tx.query<{ n: string }>(
      `SELECT count(*) AS n FROM products p WHERE ${PRODUCT_SELLABLE('$1', '$2')} ${category}`,
      base,
    );
    total = Number(c[0]?.n ?? 0);
  }
  return { items: rows.map(toCard), total };
}

/**
 * Pencarian FTS + toleransi salah ketik (08 §7, ADR-023). `q` sudah divalidasi
 * pemanggil (1–100 karakter).
 *
 * Normalisasi dulu (`storefront_unaccent(lower(q))`), baru dipecah menjadi token
 * huruf/angka: unaccent dapat menghasilkan karakter sintaks tsquery (mis. `ʼ` → `'`),
 * jadi token tidak boleh dibentuk sebelum normalisasi. Setiap token dikutip; token
 * terakhir prefiks. Jalur salah ketik dipilih bila FTS tidak cocok sama sekali (bukan
 * berdasarkan isi halaman), sehingga semua halaman konsisten.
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
  const { rows: norm } = await tx.query<{ qn: string }>(
    `SELECT storefront_unaccent(lower($1)) AS qn`,
    [input.q],
  );
  const tokens = ((norm[0]?.qn ?? '').match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 10);
  if (tokens.length === 0) return { items: [], total: 0 };
  const tsquery = tokens
    .map((t, i) => (i === tokens.length - 1 ? `'${t}':*` : `'${t}'`))
    .join(' & ');
  const qn = tokens.join(' ');
  const base: unknown[] = [input.channelId, input.at, tsquery, qn];
  const category = input.categoryId === undefined ? '' : CATEGORY_FILTER('$5');
  if (input.categoryId !== undefined) base.push(input.categoryId);
  const n = base.length;
  const q = `q AS (SELECT to_tsquery('simple', $3) AS ts, $4::text AS qn)`;

  const { rows: hit } = await tx.query<{ fts: boolean }>(
    `WITH ${q}
     SELECT EXISTS (SELECT 1 FROM products p CROSS JOIN q
                     WHERE p.search_document @@ q.ts AND ${PRODUCT_SELLABLE('$1', '$2')}
                       ${category}) AS fts`,
    base,
  );
  const fts = hit[0]?.fts === true;
  const match = fts ? 'p.search_document @@ q.ts' : 'storefront_unaccent(lower(p.name)) % q.qn';
  const order =
    input.sort !== 'relevansi'
      ? ORDER_BY[input.sort]
      : fts
        ? `ts_rank(p.search_document, q.ts) DESC,
           similarity(storefront_unaccent(lower(p.name)), q.qn) DESC, p.id`
        : 'similarity(storefront_unaccent(lower(p.name)), q.qn) DESC, p.id';
  const where = `${match} AND ${PRODUCT_SELLABLE('$1', '$2')} ${category}`;
  const { rows } = await tx.query<CardRow>(
    `WITH ${q}
     SELECT ${CARD_COLUMNS('$1', '$2')}
       FROM products p CROSS JOIN q
      WHERE ${where}
      ORDER BY ${order}
      LIMIT $${String(n + 1)} OFFSET $${String(n + 2)}`,
    [...base, input.limit, input.offset],
  );
  const { rows: c } = await tx.query<{ n: string }>(
    `WITH ${q} SELECT count(*) AS n FROM products p CROSS JOIN q WHERE ${where}`,
    base,
  );
  return { items: rows.map(toCard), total: Number(c[0]?.n ?? 0) };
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
    renditions: PublicRendition[] | null;
  }>(
    `SELECT ${MEDIA_KEY} AS object_key, m.alt_text, m.sku_id, ${MEDIA_RENDITIONS} AS renditions
       FROM product_media m
      WHERE m.product_id = $1 AND ${MEDIA_KEY} IS NOT NULL
      ORDER BY m.sort_order, m.created_at, m.id LIMIT 20`,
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
      media: media.map((m) =>
        toMedia({
          objectKey: m.object_key,
          altText: m.alt_text,
          skuId: m.sku_id,
          renditions: m.renditions,
        }),
      ),
      skus: skus.map((s) => ({
        id: s.id,
        code: s.sku_code,
        name: s.name,
        trackInventory: s.track_inventory,
        gtin13: s.gtin13 !== null && isValidEan13(s.gtin13) ? s.gtin13 : null,
      })),
      updatedAt: p.updated_at.toISOString(),
    },
  };
}

export interface SitemapEntry {
  readonly path: string;
  /** `null` untuk beranda (tanpa `lastmod`). */
  readonly updatedAt: string | null;
}

/** Kategori ACTIVE lalu produk dapat dijual, urutan stabil (08 §6). */
export async function listPublicSitemapEntries(
  tx: PoolClient,
  input: PricingAt & { readonly offset: number; readonly limit: number },
): Promise<PublicPage<SitemapEntry>> {
  const entries = `
    SELECT 0 AS kind, '/kategori/' || c.slug AS path, c.updated_at
      FROM categories c WHERE c.status = 'ACTIVE' AND c.deleted_at IS NULL
    UNION ALL
    SELECT 1, '/produk/' || p.slug, p.updated_at
      FROM products p WHERE ${PRODUCT_SELLABLE('$1', '$2')}`;
  const { rows } = await tx.query<{ path: string; updated_at: Date }>(
    `WITH entries AS (${entries})
     SELECT path, updated_at FROM entries ORDER BY kind, path LIMIT $3 OFFSET $4`,
    [input.channelId, input.at, input.limit, input.offset],
  );
  const { rows: c } = await tx.query<{ n: string }>(
    `WITH entries AS (${entries}) SELECT count(*) AS n FROM entries`,
    [input.channelId, input.at],
  );
  return {
    items: rows.map((r) => ({ path: r.path, updatedAt: r.updated_at.toISOString() })),
    total: Number(c[0]?.n ?? 0),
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

/** SKU di cart/checkout (kontrak R1a `09` §3.1): termasuk yang tidak lagi dapat dijual. */
export interface CartSku {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly productId: string;
  readonly productName: string;
  readonly productSlug: string;
  readonly image: PublicMedia | null;
  readonly trackInventory: boolean;
  readonly taxCategory: 'STANDARD' | 'EXEMPT';
  /** SKU dan produk ACTIVE, tidak dihapus, dan punya harga di channel pada waktu `at`. */
  readonly sellable: boolean;
}

/**
 * Detail SKU untuk cart dan checkout. SKU company lain tersembunyi lewat RLS dan tidak
 * dikembalikan. Harga tidak dikembalikan: pemanggil memakai `resolvePricesInTx`.
 */
export async function describeCartSkus(
  tx: PoolClient,
  input: PricingAt & { readonly skuIds: readonly string[] },
): Promise<CartSku[]> {
  if (input.skuIds.length === 0) return [];
  const { rows } = await tx.query<{
    id: string;
    sku_code: string;
    name: string;
    product_id: string;
    product_name: string;
    product_slug: string;
    image: PublicMedia | null;
    track_inventory: boolean;
    tax_category: 'STANDARD' | 'EXEMPT';
    sellable: boolean;
  }>(
    `SELECT s.id, s.sku_code, s.name, p.id AS product_id, p.name AS product_name,
            p.slug AS product_slug, s.track_inventory, s.tax_category,
            (SELECT json_build_object('objectKey', ${MEDIA_KEY}, 'altText', m.alt_text,
                                      'skuId', m.sku_id,
                      'renditions', ${MEDIA_RENDITIONS})
               FROM product_media m
              WHERE m.tenant_id = p.tenant_id AND m.company_id = p.company_id
                AND m.product_id = p.id AND (m.sku_id IS NULL OR m.sku_id = s.id)
                AND ${MEDIA_KEY} IS NOT NULL
              ORDER BY (m.sku_id IS NULL), m.sort_order, m.created_at, m.id LIMIT 1) AS image,
            (p.status = 'ACTIVE' AND p.deleted_at IS NULL AND ${SKU_SELLABLE('$1', '$2')})
              AS sellable
       FROM skus s
       JOIN products p ON p.tenant_id = s.tenant_id AND p.company_id = s.company_id
                      AND p.id = s.product_id
      WHERE s.id = ANY($3::uuid[])`,
    [input.channelId, input.at, input.skuIds],
  );
  return rows.map((r) => ({
    id: r.id,
    code: r.sku_code,
    name: r.name,
    productId: r.product_id,
    productName: r.product_name,
    productSlug: r.product_slug,
    image: r.image === null ? null : toMedia(r.image),
    trackInventory: r.track_inventory,
    taxCategory: r.tax_category,
    sellable: r.sellable === true,
  }));
}
