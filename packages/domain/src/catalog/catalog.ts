/**
 * Katalog & UOM — R1a-03 (FR-034, FR-035, FR-036, FR-038).
 *
 * Kontrak: docs/contracts/r1a/02-kontrak-trpc-katalog-pricing.md §2.1;
 * invariant INV-C1…C5 di 01-erd-katalog-pricing.md §4.
 *
 * Belum di slice ini (menyusul): varian dan media produk (`catalog.variant.*`,
 * `catalog.media.*`). Perubahan slug produk ACTIVE/ARCHIVED diizinkan sejak S2a
 * dengan redirect 301 otomatis (kontrak R1a `08` §2.2).
 */
import type { PoolClient } from 'pg';
import { AppError, conflict, isMoneyAmount, uuidv7 } from '@solva/shared';
import {
  checkInstant,
  checkUuid,
  FieldErrors,
  isSlug,
  iso,
  knownKeys,
  mapDatabaseError,
  runMutation,
  runQuery,
  slugify,
  type DomainCall,
  type PendingEvent,
} from './mutation.js';
import { clearRedirectFrom, recordSlugRedirect } from '../seo/redirects.js';

const UOM_CODE_RE = /^[A-Z0-9_]{1,16}$/;
const SKU_CODE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const BARCODE_RE = /^[A-Za-z0-9-]{4,64}$/;
const QTY_RE = /^\d{1,14}(?:\.\d{1,6})?$/;

// ---------------------------------------------------------------------------
// Bentuk keluaran (string desimal, ISO timestamp — aman untuk replay JSON)
// ---------------------------------------------------------------------------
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
  readonly status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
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
  readonly taxCategory: 'STANDARD' | 'EXEMPT';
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

const PRODUCT_COLUMNS = `id, name, slug, description, primary_category_id, brand_id, attributes,
  seo_title, seo_description, status, updated_at`;

function toProduct(row: Record<string, unknown>): Product {
  return {
    id: row['id'] as string,
    name: row['name'] as string,
    slug: row['slug'] as string,
    description: (row['description'] as string | null) ?? null,
    primaryCategoryId: (row['primary_category_id'] as string | null) ?? null,
    brandId: (row['brand_id'] as string | null) ?? null,
    attributes: (row['attributes'] as Record<string, unknown>) ?? {},
    seoTitle: (row['seo_title'] as string | null) ?? null,
    seoDescription: (row['seo_description'] as string | null) ?? null,
    status: row['status'] as Product['status'],
    updatedAt: iso(row['updated_at'] as Date) as string,
  };
}

const SKU_COLUMNS = `s.id, s.product_id, s.variant_id, s.sku_code, s.name, s.base_uom_id,
  s.track_inventory, s.base_price, s.tax_category, s.weight_grams, s.length_mm, s.width_mm,
  s.height_mm, s.status, s.updated_at,
  coalesce((SELECT array_agg(b.barcode ORDER BY b.barcode) FROM sku_barcodes b
             WHERE b.tenant_id = s.tenant_id AND b.company_id = s.company_id AND b.sku_id = s.id),
           '{}') AS barcodes`;

function toSku(row: Record<string, unknown>): Sku {
  return {
    id: row['id'] as string,
    productId: row['product_id'] as string,
    variantId: (row['variant_id'] as string | null) ?? null,
    skuCode: row['sku_code'] as string,
    name: row['name'] as string,
    baseUomId: row['base_uom_id'] as string,
    trackInventory: row['track_inventory'] as boolean,
    basePrice: (row['base_price'] as string | null) ?? null,
    taxCategory: row['tax_category'] as Sku['taxCategory'],
    weightGrams: (row['weight_grams'] as string | null) ?? null,
    lengthMm: (row['length_mm'] as string | null) ?? null,
    widthMm: (row['width_mm'] as string | null) ?? null,
    heightMm: (row['height_mm'] as string | null) ?? null,
    status: row['status'] as Sku['status'],
    barcodes: (row['barcodes'] as string[]) ?? [],
    updatedAt: iso(row['updated_at'] as Date) as string,
  };
}

async function loadSku(tx: PoolClient, skuId: string): Promise<Sku | null> {
  const { rows } = await tx.query(
    `SELECT ${SKU_COLUMNS} FROM skus s WHERE s.id = $1 AND s.deleted_at IS NULL`,
    [skuId],
  );
  return rows[0] === undefined ? null : toSku(rows[0]);
}

async function loadProduct(
  tx: PoolClient,
  productId: string,
  lock = false,
): Promise<Product | null> {
  const { rows } = await tx.query(
    `SELECT ${PRODUCT_COLUMNS} FROM products WHERE id = $1 AND deleted_at IS NULL${lock ? ' FOR UPDATE' : ''}`,
    [productId],
  );
  return rows[0] === undefined ? null : toProduct(rows[0]);
}

function notFound(correlationId: string, what: string): AppError {
  return new AppError('NOT_FOUND', `${what} tidak ditemukan`, correlationId);
}

function checkMoney(errors: FieldErrors, field: string, value: string | null | undefined): void {
  if (value === undefined || value === null) return;
  if (!isMoneyAmount(value) || value.startsWith('-')) {
    errors.add(field, 'Nominal desimal ≥ 0, maksimal 4 angka di belakang koma');
  }
}

function checkQty(errors: FieldErrors, field: string, value: string | null | undefined): void {
  if (value === undefined || value === null) return;
  if (!QTY_RE.test(value)) errors.add(field, 'Desimal ≥ 0, maksimal 6 angka di belakang koma');
}

// ---------------------------------------------------------------------------
// UOM
// ---------------------------------------------------------------------------
export function listUoms(call: DomainCall): Promise<Uom[]> {
  return runQuery(call, 'catalog.read', async (tx) => {
    const { rows } = await tx.query(`SELECT id, code, name, status FROM uoms ORDER BY code`);
    return rows as Uom[];
  });
}

export function createUom(
  call: DomainCall,
  input: { code: string; name: string; idempotencyKey: string },
): Promise<Uom> {
  return runMutation(
    call,
    {
      operation: 'catalog.uom.create',
      permission: 'catalog.manage',
      idempotencyKey: input.idempotencyKey,
      payload: { code: input.code, name: input.name },
      validate: (errors) => {
        if (!UOM_CODE_RE.test(input.code)) {
          errors.add('code', 'Huruf besar, angka, garis bawah (1–16)');
        }
        if (input.name.trim() === '') errors.add('name', 'Wajib diisi');
      },
    },
    async (tx, scope) => {
      const { rows } = await tx.query(
        `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, code, name, status`,
        [uuidv7(), scope.tenantId, scope.companyId, input.code, input.name.trim(), scope.userId],
      );
      return { result: rows[0] as Uom };
    },
  );
}

// ---------------------------------------------------------------------------
// Kategori & brand
// ---------------------------------------------------------------------------
const CATEGORY_COLUMNS = `id, parent_id AS "parentId", name, slug, sort_order AS "sortOrder", status`;

export function listCategories(call: DomainCall): Promise<Category[]> {
  return runQuery(call, 'catalog.read', async (tx) => {
    const { rows } = await tx.query(
      `SELECT ${CATEGORY_COLUMNS} FROM categories WHERE deleted_at IS NULL ORDER BY sort_order, name`,
    );
    return rows as Category[];
  });
}

export function createCategory(
  call: DomainCall,
  input: {
    name: string;
    slug?: string;
    parentId?: string | null;
    sortOrder?: number;
    idempotencyKey: string;
  },
): Promise<Category> {
  const slug = input.slug ?? slugify(input.name);
  return runMutation(
    call,
    {
      operation: 'catalog.category.create',
      validate: (errors) => {
        if (input.name.trim() === '') errors.add('name', 'Wajib diisi');
        if (!isSlug(slug)) errors.add('slug', 'Huruf kecil, angka, tanda hubung');
        checkUuid(errors, 'parentId', input.parentId, true);
      },
      permission: 'catalog.manage',
      idempotencyKey: input.idempotencyKey,
      payload: {
        name: input.name,
        slug,
        parentId: input.parentId ?? null,
        sortOrder: input.sortOrder ?? 0,
      },
    },
    async (tx, scope) => {
      const { rows } = await tx.query(
        `INSERT INTO categories (id, tenant_id, company_id, parent_id, name, slug, sort_order, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING ${CATEGORY_COLUMNS}`,
        [
          uuidv7(),
          scope.tenantId,
          scope.companyId,
          input.parentId ?? null,
          input.name.trim(),
          slug,
          input.sortOrder ?? 0,
          scope.userId,
        ],
      );
      return { result: rows[0] as Category };
    },
  );
}

/**
 * INV-C5: pindah induk kategori tanpa membuat siklus. Database hanya menolak
 * induk = diri sendiri; siklus lebih panjang dicek dengan menelusuri leluhur
 * calon induk di bawah lock baris kategori yang dipindah.
 */
export function moveCategory(
  call: DomainCall,
  input: { categoryId: string; parentId: string | null; idempotencyKey: string },
): Promise<Category> {
  return runMutation(
    call,
    {
      operation: 'catalog.category.move',
      permission: 'catalog.manage',
      idempotencyKey: input.idempotencyKey,
      payload: { categoryId: input.categoryId, parentId: input.parentId },
      validate: (errors) => {
        checkUuid(errors, 'categoryId', input.categoryId);
        checkUuid(errors, 'parentId', input.parentId, true);
      },
    },
    async (tx, scope) => {
      // INV-C5 di bawah konkurensi: penelusuran leluhur hanya benar bila tidak
      // ada pemindahan lain yang berjalan bersamaan di pohon yang sama. Lock
      // advisory per company menyerialkan semua pemindahan kategori company ini
      // (pemindahan jarang; pembuatan kategori baru tidak perlu lock karena
      // node baru tidak dapat membentuk siklus).
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('category-tree:' || $1, 0))`, [
        scope.companyId,
      ]);
      const locked = await tx.query(
        `SELECT id FROM categories WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [input.categoryId],
      );
      if (locked.rowCount === 0) throw notFound(scope.correlationId, 'Kategori');
      if (input.parentId !== null) {
        const parent = await tx.query(
          `SELECT 1 FROM categories WHERE id = $1 AND deleted_at IS NULL`,
          [input.parentId],
        );
        if (parent.rowCount === 0) throw notFound(scope.correlationId, 'Kategori induk');
        const { rows } = await tx.query<{ cyclic: boolean }>(
          `WITH RECURSIVE ancestors(id, parent_id) AS (
             SELECT id, parent_id FROM categories WHERE id = $1
             UNION
             SELECT c.id, c.parent_id FROM categories c JOIN ancestors a ON c.id = a.parent_id
           )
           SELECT EXISTS (SELECT 1 FROM ancestors WHERE id = $2) AS cyclic`,
          [input.parentId, input.categoryId],
        );
        if (rows[0]?.cyclic === true) {
          const errors = new FieldErrors();
          errors.add('parentId', 'Membuat siklus pada pohon kategori');
          errors.throwIfAny(scope.correlationId);
        }
      }
      const { rows } = await tx.query(
        `UPDATE categories SET parent_id = $2, updated_at = now() WHERE id = $1
         RETURNING ${CATEGORY_COLUMNS}`,
        [input.categoryId, input.parentId],
      );
      return { result: rows[0] as Category };
    },
  );
}

export function listBrands(call: DomainCall): Promise<Brand[]> {
  return runQuery(call, 'catalog.read', async (tx) => {
    const { rows } = await tx.query(
      `SELECT id, name, slug, status FROM brands WHERE deleted_at IS NULL ORDER BY name`,
    );
    return rows as Brand[];
  });
}

export function createBrand(
  call: DomainCall,
  input: { name: string; slug?: string; idempotencyKey: string },
): Promise<Brand> {
  const slug = input.slug ?? slugify(input.name);
  return runMutation(
    call,
    {
      operation: 'catalog.brand.create',
      validate: (errors) => {
        if (input.name.trim() === '') errors.add('name', 'Wajib diisi');
        if (!isSlug(slug)) errors.add('slug', 'Huruf kecil, angka, tanda hubung');
      },
      permission: 'catalog.manage',
      idempotencyKey: input.idempotencyKey,
      payload: { name: input.name, slug },
    },
    async (tx, scope) => {
      const { rows } = await tx.query(
        `INSERT INTO brands (id, tenant_id, company_id, name, slug, created_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, slug, status`,
        [uuidv7(), scope.tenantId, scope.companyId, input.name.trim(), slug, scope.userId],
      );
      return { result: rows[0] as Brand };
    },
  );
}

// ---------------------------------------------------------------------------
// Produk
// ---------------------------------------------------------------------------
export interface ProductFields {
  name?: string;
  slug?: string;
  description?: string | null;
  primaryCategoryId?: string | null;
  brandId?: string | null;
  attributes?: Record<string, unknown>;
  seoTitle?: string | null;
  seoDescription?: string | null;
}

function validateProductFields(fields: ProductFields, errors: FieldErrors): void {
  if (fields.name !== undefined && fields.name.trim() === '') errors.add('name', 'Wajib diisi');
  if (fields.slug !== undefined && !isSlug(fields.slug)) {
    errors.add('slug', 'Huruf kecil, angka, tanda hubung');
  }
  if (
    fields.attributes !== undefined &&
    (fields.attributes === null ||
      typeof fields.attributes !== 'object' ||
      Array.isArray(fields.attributes))
  ) {
    errors.add('attributes', 'Harus objek');
  }
  checkUuid(errors, 'primaryCategoryId', fields.primaryCategoryId, true);
  checkUuid(errors, 'brandId', fields.brandId, true);
}

export function listProducts(
  call: DomainCall,
  input: {
    status?: Product['status'];
    categoryId?: string;
    search?: string;
    cursor?: string;
    limit?: number;
  } = {},
): Promise<{ items: Product[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  // Kontrak §2.1: `search` mencocokkan nama, slug, atau kode SKU (tanpa beda
  // huruf besar). Karakter wildcard LIKE di-escape: masukan adalah teks biasa.
  const search =
    typeof input.search === 'string' && input.search.trim() !== ''
      ? `%${input.search
          .trim()
          .slice(0, 100)
          .replace(/[\\%_]/g, (c) => `\\${c}`)}%`
      : null;
  return runQuery(
    call,
    'catalog.read',
    async (tx) => {
      const { rows } = await tx.query(
        `SELECT ${PRODUCT_COLUMNS} FROM products
        WHERE deleted_at IS NULL
          AND ($1::text IS NULL OR status = $1)
          AND ($2::uuid IS NULL OR primary_category_id = $2
               OR id IN (SELECT product_id FROM product_categories WHERE category_id = $2))
          AND ($3::uuid IS NULL OR id > $3)
          AND ($5::text IS NULL OR name ILIKE $5 OR slug ILIKE $5
               OR id IN (SELECT product_id FROM skus
                          WHERE deleted_at IS NULL AND sku_code ILIKE $5))
        ORDER BY id
        LIMIT $4`,
        [input.status ?? null, input.categoryId ?? null, input.cursor ?? null, limit + 1, search],
      );
      const items = rows.slice(0, limit).map(toProduct);
      return {
        items,
        nextCursor: rows.length > limit ? (items[items.length - 1]?.id ?? null) : null,
      };
    },
    (errors) => {
      checkUuid(errors, 'categoryId', input.categoryId, true);
      checkUuid(errors, 'cursor', input.cursor, true);
    },
  );
}

export function getProduct(call: DomainCall, input: { productId: string }): Promise<ProductDetail> {
  return runQuery(
    call,
    'catalog.read',
    async (tx, scope) => {
      const product = await loadProduct(tx, input.productId);
      if (product === null) throw notFound(scope.correlationId, 'Produk');
      const skus = await tx.query(
        `SELECT ${SKU_COLUMNS} FROM skus s
        WHERE s.product_id = $1 AND s.deleted_at IS NULL ORDER BY s.sku_code`,
        [input.productId],
      );
      const cats = await tx.query<{ category_id: string }>(
        `SELECT category_id FROM product_categories WHERE product_id = $1 ORDER BY category_id`,
        [input.productId],
      );
      return {
        ...product,
        skus: skus.rows.map(toSku),
        categoryIds: cats.rows.map((r) => r.category_id),
      };
    },
    (errors) => checkUuid(errors, 'productId', input.productId),
  );
}

export function createProduct(
  call: DomainCall,
  input: ProductFields & { name: string; idempotencyKey: string },
): Promise<Product> {
  const slug = input.slug ?? slugify(input.name);
  const { idempotencyKey, ...rest } = input;
  // Hanya field yang dikenal masuk hash dan SQL (S5).
  const fields: ProductFields = {};
  for (const k of knownKeys(rest, PRODUCT_FIELD_COLUMNS)) {
    (fields as Record<string, unknown>)[k] = rest[k];
  }

  return runMutation(
    call,
    {
      operation: 'catalog.product.create',
      permission: 'catalog.manage',
      idempotencyKey,
      payload: { ...fields, slug },
      validate: (errors) => {
        if (typeof input.name !== 'string') errors.add('name', 'Wajib diisi');
        else validateProductFields({ ...fields, slug }, errors);
      },
    },
    async (tx, scope) => {
      const { rows } = await tx.query(
        `INSERT INTO products (id, tenant_id, company_id, name, slug, description,
           primary_category_id, brand_id, attributes, seo_title, seo_description, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING ${PRODUCT_COLUMNS}`,
        [
          uuidv7(),
          scope.tenantId,
          scope.companyId,
          input.name.trim(),
          slug,
          input.description ?? null,
          input.primaryCategoryId ?? null,
          input.brandId ?? null,
          JSON.stringify(input.attributes ?? {}),
          input.seoTitle ?? null,
          input.seoDescription ?? null,
          scope.userId,
        ],
      );
      const product = toProduct(rows[0]);
      return {
        result: product,
        events: [
          {
            eventName: 'product.created',
            aggregateType: 'product',
            aggregateId: product.id,
            payload: { productId: product.id, slug: product.slug, status: product.status },
          },
        ],
      };
    },
  );
}

const PRODUCT_FIELD_COLUMNS: Readonly<Record<keyof ProductFields, string>> = {
  name: 'name',
  slug: 'slug',
  description: 'description',
  primaryCategoryId: 'primary_category_id',
  brandId: 'brand_id',
  attributes: 'attributes',
  seoTitle: 'seo_title',
  seoDescription: 'seo_description',
};

/**
 * Optimistic check `expectedUpdatedAt` → CONFLICT bila produk sudah berubah.
 * Slug produk ACTIVE/ARCHIVED yang berubah → redirect 301 path lama + event
 * `product.slug_changed` (kontrak R1a `08` §2.2; INV-C3 sejak S2a).
 */
export function updateProduct(
  call: DomainCall,
  input: ProductFields & { productId: string; expectedUpdatedAt: string; idempotencyKey: string },
): Promise<Product> {
  const { idempotencyKey, productId, expectedUpdatedAt, ...rest } = input;
  const changed = knownKeys<keyof ProductFields>(rest, PRODUCT_FIELD_COLUMNS);
  const fields: ProductFields = {};
  for (const k of changed) (fields as Record<string, unknown>)[k] = rest[k];

  return runMutation(
    call,
    {
      operation: 'catalog.product.update',
      permission: 'catalog.manage',
      idempotencyKey,
      payload: { productId, expectedUpdatedAt, ...fields },
      validate: (errors) => {
        checkUuid(errors, 'productId', productId);
        checkInstant(errors, 'expectedUpdatedAt', expectedUpdatedAt);
        validateProductFields(fields, errors);
      },
    },
    async (tx, scope) => {
      const current = await loadProduct(tx, productId, true);
      if (current === null) throw notFound(scope.correlationId, 'Produk');
      if (current.updatedAt !== new Date(expectedUpdatedAt).toISOString()) {
        throw conflict(scope.correlationId, 'Produk sudah diubah pengguna lain; muat ulang');
      }
      // Sejak S2a (kontrak R1a 08 §2.2, mencabut penolakan sementara INV-C3): slug produk
      // yang pernah publik (ACTIVE/ARCHIVED) boleh diubah; path lama di-redirect 301.
      const slugChanged = fields.slug !== undefined && fields.slug !== current.slug;
      const wasPublic = current.status === 'ACTIVE' || current.status === 'ARCHIVED';
      if (changed.length === 0) return { result: current };

      const sets: string[] = [];
      const params: unknown[] = [productId];
      for (const key of changed) {
        const value = key === 'attributes' ? JSON.stringify(fields[key]) : fields[key];
        params.push(typeof value === 'string' && key === 'name' ? value.trim() : value);
        sets.push(`${PRODUCT_FIELD_COLUMNS[key]} = $${params.length}`);
      }
      const { rows } = await tx.query(
        `UPDATE products SET ${sets.join(', ')}, updated_at = now() WHERE id = $1
         RETURNING ${PRODUCT_COLUMNS}`,
        params,
      );
      const product = toProduct(rows[0]);
      const events: PendingEvent[] = [
        {
          eventName: 'product.updated',
          aggregateType: 'product',
          aggregateId: product.id,
          payload: { productId: product.id, changedFields: changed },
        },
      ];
      if (slugChanged && wasPublic) {
        await recordSlugRedirect(tx, {
          oldPath: `/produk/${current.slug}`,
          newPath: `/produk/${product.slug}`,
          source: 'AUTO_SLUG',
        });
        events.push({
          eventName: 'product.slug_changed',
          aggregateType: 'product',
          aggregateId: product.id,
          payload: { productId: product.id, oldSlug: current.slug, newSlug: product.slug },
        });
      }
      return { result: product, events };
    },
  );
}

async function transitionProduct(
  call: DomainCall,
  input: { productId: string; idempotencyKey: string },
  operation: string,
  from: Product['status'],
  to: Product['status'],
): Promise<Product> {
  return runMutation(
    call,
    {
      operation,
      permission: 'catalog.manage',
      idempotencyKey: input.idempotencyKey,
      payload: { productId: input.productId },
      validate: (errors) => checkUuid(errors, 'productId', input.productId),
    },
    async (tx, scope) => {
      const current = await loadProduct(tx, input.productId, true);
      if (current === null) throw notFound(scope.correlationId, 'Produk');
      if (current.status !== from) {
        throw new AppError(
          'INVALID_STATE_TRANSITION',
          `Produk berstatus ${current.status}, bukan ${from}`,
          scope.correlationId,
        );
      }
      if (to === 'ACTIVE') {
        // INV-C4: minimal satu SKU ACTIVE.
        const { rowCount } = await tx.query(
          `SELECT 1 FROM skus WHERE product_id = $1 AND status = 'ACTIVE' AND deleted_at IS NULL LIMIT 1`,
          [input.productId],
        );
        if (rowCount === 0) {
          throw new AppError(
            'INVALID_STATE_TRANSITION',
            'Produk belum punya SKU aktif',
            scope.correlationId,
          );
        }
      }
      const { rows } = await tx.query(
        `UPDATE products SET status = $2, updated_at = now() WHERE id = $1
         RETURNING ${PRODUCT_COLUMNS}`,
        [input.productId, to],
      );
      const product = toProduct(rows[0]);
      // Path kini dilayani produk nyata: redirect lama dari path itu tidak boleh
      // menutupinya (kontrak R1a 08 §2.2, slug dipakai ulang).
      if (to === 'ACTIVE') await clearRedirectFrom(tx, `/produk/${product.slug}`);
      return {
        result: product,
        events: [
          {
            eventName: 'product.updated',
            aggregateType: 'product',
            aggregateId: product.id,
            payload: { productId: product.id, changedFields: ['status'] },
          },
        ],
      };
    },
  );
}

export function activateProduct(
  call: DomainCall,
  input: { productId: string; idempotencyKey: string },
): Promise<Product> {
  return transitionProduct(call, input, 'catalog.product.activate', 'DRAFT', 'ACTIVE');
}

export function archiveProduct(
  call: DomainCall,
  input: { productId: string; idempotencyKey: string },
): Promise<Product> {
  return transitionProduct(call, input, 'catalog.product.archive', 'ACTIVE', 'ARCHIVED');
}

// ---------------------------------------------------------------------------
// SKU
// ---------------------------------------------------------------------------
export interface SkuFields {
  name?: string;
  trackInventory?: boolean;
  basePrice?: string | null;
  taxCategory?: 'STANDARD' | 'EXEMPT';
  weightGrams?: string | null;
  lengthMm?: string | null;
  widthMm?: string | null;
  heightMm?: string | null;
  status?: 'ACTIVE' | 'INACTIVE';
}

function validateSkuFields(fields: SkuFields, errors: FieldErrors): void {
  if (fields.name !== undefined && fields.name.trim() === '') errors.add('name', 'Wajib diisi');
  checkMoney(errors, 'basePrice', fields.basePrice);
  checkQty(errors, 'weightGrams', fields.weightGrams);
  checkQty(errors, 'lengthMm', fields.lengthMm);
  checkQty(errors, 'widthMm', fields.widthMm);
  checkQty(errors, 'heightMm', fields.heightMm);
  if (fields.taxCategory !== undefined && !['STANDARD', 'EXEMPT'].includes(fields.taxCategory)) {
    errors.add('taxCategory', 'STANDARD atau EXEMPT');
  }
  if (fields.status !== undefined && !['ACTIVE', 'INACTIVE'].includes(fields.status)) {
    errors.add('status', 'ACTIVE atau INACTIVE');
  }
}

export function createSku(
  call: DomainCall,
  input: SkuFields & {
    productId: string;
    variantId?: string | null;
    skuCode: string;
    name: string;
    baseUomId: string;
    barcodes?: string[];
    idempotencyKey: string;
  },
): Promise<Sku> {
  const { idempotencyKey, ...payload } = input;

  return runMutation(
    call,
    {
      operation: 'catalog.sku.create',
      permission: 'catalog.manage',
      idempotencyKey,
      payload,
      validate: (errors) => {
        if (typeof input.skuCode !== 'string' || !SKU_CODE_RE.test(input.skuCode)) {
          errors.add('skuCode', 'Huruf, angka, . _ - (1–64)');
        }
        if (typeof input.name !== 'string') errors.add('name', 'Wajib diisi');
        checkUuid(errors, 'productId', input.productId);
        checkUuid(errors, 'variantId', input.variantId, true);
        checkUuid(errors, 'baseUomId', input.baseUomId);
        validateSkuFields(input, errors);
        (input.barcodes ?? []).forEach((barcode, i) => {
          if (!BARCODE_RE.test(barcode)) errors.add(`barcodes.${i}`, 'Barcode tidak sah');
        });
      },
    },
    async (tx, scope) => {
      const product = await loadProduct(tx, input.productId, true);
      if (product === null) throw notFound(scope.correlationId, 'Produk');
      const skuId = uuidv7();
      await tx.query(
        `INSERT INTO skus (id, tenant_id, company_id, product_id, variant_id, sku_code, name,
           base_uom_id, track_inventory, base_price, tax_category, weight_grams, length_mm,
           width_mm, height_mm, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
        [
          skuId,
          scope.tenantId,
          scope.companyId,
          input.productId,
          input.variantId ?? null,
          input.skuCode,
          input.name.trim(),
          input.baseUomId,
          input.trackInventory ?? true, // K-6
          input.basePrice ?? null,
          input.taxCategory ?? 'STANDARD',
          input.weightGrams ?? null,
          input.lengthMm ?? null,
          input.widthMm ?? null,
          input.heightMm ?? null,
          input.status ?? 'ACTIVE',
          scope.userId,
        ],
      );
      for (const barcode of input.barcodes ?? []) {
        await tx.query(
          `INSERT INTO sku_barcodes (id, tenant_id, company_id, sku_id, barcode, created_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [uuidv7(), scope.tenantId, scope.companyId, skuId, barcode, scope.userId],
        );
      }
      const sku = (await loadSku(tx, skuId)) as Sku;
      return {
        result: sku,
        events: [
          {
            eventName: 'product.updated',
            aggregateType: 'product',
            aggregateId: input.productId,
            payload: { productId: input.productId, changedFields: ['skus'] },
          },
        ],
      };
    },
  );
}

const SKU_FIELD_COLUMNS: Readonly<Record<keyof SkuFields, string>> = {
  name: 'name',
  trackInventory: 'track_inventory',
  basePrice: 'base_price',
  taxCategory: 'tax_category',
  weightGrams: 'weight_grams',
  lengthMm: 'length_mm',
  widthMm: 'width_mm',
  heightMm: 'height_mm',
  status: 'status',
};

/**
 * `skuCode` tidak dapat diubah (kode tidak dipakai ulang, FR-035).
 * INV-C1: `trackInventory` dikunci trigger database setelah ada movement (S3), dan selama SKU
 * ada di order yang belum selesai (`SKU_IN_OPEN_ORDER`, DEC-R1A-45).
 */
export function updateSku(
  call: DomainCall,
  input: SkuFields & { skuId: string; expectedUpdatedAt: string; idempotencyKey: string },
): Promise<Sku> {
  const { idempotencyKey, skuId, expectedUpdatedAt, ...rest } = input;
  const changed = knownKeys<keyof SkuFields>(rest, SKU_FIELD_COLUMNS);
  const fields: SkuFields = {};
  for (const k of changed) (fields as Record<string, unknown>)[k] = rest[k];

  return runMutation(
    call,
    {
      operation: 'catalog.sku.update',
      permission: 'catalog.manage',
      mapError: (error, cid) => {
        const e = error as { constraint?: string };
        if (e.constraint === 'sku_track_inventory_open_order') {
          throw new AppError('CONFLICT', 'SKU masih ada di pesanan yang belum selesai', cid, {
            reason: 'SKU_IN_OPEN_ORDER',
          });
        }
        if (e.constraint === 'sku_inventory_fields_locked') {
          throw new AppError(
            'INVALID_STATE_TRANSITION',
            'SKU sudah punya pergerakan stok; pelacakan stok tidak dapat diubah',
            cid,
          );
        }
        return mapDatabaseError(error, cid);
      },
      idempotencyKey,
      payload: { skuId, expectedUpdatedAt, ...fields },
      validate: (errors) => {
        checkUuid(errors, 'skuId', skuId);
        checkInstant(errors, 'expectedUpdatedAt', expectedUpdatedAt);
        validateSkuFields(fields, errors);
      },
    },
    async (tx, scope) => {
      const locked = await tx.query(
        `SELECT updated_at, product_id FROM skus WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
        [skuId],
      );
      const row = locked.rows[0] as { updated_at: Date; product_id: string } | undefined;
      if (row === undefined) throw notFound(scope.correlationId, 'SKU');
      if (row.updated_at.toISOString() !== new Date(expectedUpdatedAt).toISOString()) {
        throw conflict(scope.correlationId, 'SKU sudah diubah pengguna lain; muat ulang');
      }
      if (changed.length > 0) {
        const sets: string[] = [];
        const params: unknown[] = [skuId];
        for (const key of changed) {
          params.push(fields[key]);
          sets.push(`${SKU_FIELD_COLUMNS[key]} = $${params.length}`);
        }
        await tx.query(
          `UPDATE skus SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`,
          params,
        );
      }
      return {
        result: (await loadSku(tx, skuId)) as Sku,
        events:
          changed.length === 0
            ? []
            : [
                {
                  eventName: 'product.updated',
                  aggregateType: 'product',
                  aggregateId: row.product_id,
                  payload: {
                    productId: row.product_id,
                    changedFields: changed.map((c) => `sku.${c}`),
                  },
                },
              ],
      };
    },
  );
}

/** `catalog.sku.uomConversions`: konversi default SKU, dipakai form PO (`13` §3.2). */
export function listUomConversions(
  call: DomainCall,
  input: { skuId: string },
): Promise<{ uomId: string; conversionToBase: string }[]> {
  return runQuery(
    call,
    'catalog.read',
    async (tx, scope) => {
      if ((await loadSku(tx, input.skuId)) === null) throw notFound(scope.correlationId, 'SKU');
      const { rows } = await tx.query<{ uomId: string; conversionToBase: string }>(
        `SELECT uom_id AS "uomId", conversion_to_base::text AS "conversionToBase"
           FROM sku_uom_conversions
          WHERE tenant_id = $1 AND company_id = $2 AND sku_id = $3 ORDER BY uom_id`,
        [scope.tenantId, scope.companyId, input.skuId],
      );
      return rows;
    },
    (errors) => checkUuid(errors, 'skuId', input.skuId),
  );
}

/** Konversi UOM pembelian default (FR-038, K-5). Upsert per (SKU, UOM). */
export function setUomConversion(
  call: DomainCall,
  input: { skuId: string; uomId: string; conversionToBase: string; idempotencyKey: string },
): Promise<{ skuId: string; uomId: string; conversionToBase: string }> {
  return runMutation(
    call,
    {
      operation: 'catalog.sku.setUomConversion',
      permission: 'catalog.manage',
      idempotencyKey: input.idempotencyKey,
      payload: { skuId: input.skuId, uomId: input.uomId, conversionToBase: input.conversionToBase },
      validate: (errors) => {
        checkUuid(errors, 'skuId', input.skuId);
        checkUuid(errors, 'uomId', input.uomId);
        // Tanpa konversi ke number (ADR-011): nol dikenali dari teksnya.
        if (!QTY_RE.test(input.conversionToBase) || /^0+(?:\.0+)?$/.test(input.conversionToBase)) {
          errors.add('conversionToBase', 'Desimal > 0, maksimal 6 angka di belakang koma');
        }
      },
    },
    async (tx, scope) => {
      const sku = await loadSku(tx, input.skuId);
      if (sku === null) throw notFound(scope.correlationId, 'SKU');
      if (sku.baseUomId === input.uomId) {
        const fe = new FieldErrors();
        fe.add('uomId', 'Tidak boleh sama dengan base UOM SKU');
        fe.throwIfAny(scope.correlationId);
      }
      const { rows } = await tx.query(
        `INSERT INTO sku_uom_conversions
           (id, tenant_id, company_id, sku_id, base_uom_id, uom_id, conversion_to_base, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (tenant_id, company_id, sku_id, uom_id)
         DO UPDATE SET conversion_to_base = EXCLUDED.conversion_to_base, updated_at = now()
         RETURNING sku_id AS "skuId", uom_id AS "uomId", conversion_to_base AS "conversionToBase"`,
        [
          uuidv7(),
          scope.tenantId,
          scope.companyId,
          input.skuId,
          sku.baseUomId,
          input.uomId,
          input.conversionToBase,
          scope.userId,
        ],
      );
      return { result: rows[0] as { skuId: string; uomId: string; conversionToBase: string } };
    },
  );
}
