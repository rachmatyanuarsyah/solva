/**
 * Unggah gambar dan kaitan ke produk — kontrak R1a `20` §2 (FR-133).
 *
 * Byte diterima route api, diperiksa di sini, disimpan di bucket privat; worker membuat rendition
 * publik (`process.ts`). Kunci object tidak pernah diterima dari klien [K].
 */
import type { PoolClient } from 'pg';
import { AppError, requestHash, uuidv7 } from '@solva/shared';
import { writeAudit } from '../audit/audit.js';
import {
  checkUuid,
  requireCompanyScope,
  requirePermission,
  runMutation,
  runQuery,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall, PendingEvent } from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import { claimIdempotencyKey, recordIdempotentResult } from '../idempotency/records.js';
import { parseIdempotencyKey } from '../payment/proofs.js';
import { sha256Hex } from '../storage/object-store.js';
import type { ObjectStore } from '../storage/object-store.js';
import { readImageHeader } from './image-header.js';

export const MEDIA_MAX_BYTES = 5 * 1024 * 1024;
export const MEDIA_MAX_SIDE = 16_383;
export const MEDIA_MAX_PIXELS = 24_000_000;
export const PRODUCT_MEDIA_MAX = 20;

export type MediaPurpose = 'PRODUCT' | 'CONTENT';
export type MediaStatus = 'PENDING' | 'READY' | 'FAILED';

const UPLOAD_PERMISSION: Record<MediaPurpose, string> = {
  PRODUCT: 'catalog.media.manage',
  CONTENT: 'cms.manage',
};

export interface MediaUploadInput {
  readonly purpose: unknown;
  readonly idempotencyKey: unknown;
  /** Dipanggil setelah izin, sebelum body dibaca (batas laju). */
  readonly beforeRead?: (userId: string) => void;
  readonly readBody: () => Promise<Buffer>;
}

export interface MediaUploadResult {
  readonly mediaAssetId: string;
  readonly status: MediaStatus;
}

export async function uploadMedia(
  call: DomainCall & { readonly store: ObjectStore },
  input: MediaUploadInput,
): Promise<MediaUploadResult> {
  const scope = requireCompanyScope(call.ctx);
  const cid = scope.correlationId;
  const invalid = (message: string, reason: string) =>
    new AppError('VALIDATION_FAILED', message, cid, { reason });
  const purpose = input.purpose;
  if (purpose !== 'PRODUCT' && purpose !== 'CONTENT') {
    // Tanpa tujuan yang sah tidak ada izin yang dapat diperiksa.
    throw invalid('Tujuan unggahan tidak dikenal', 'PURPOSE');
  }
  requirePermission(call.ctx, UPLOAD_PERMISSION[purpose]);
  const idempotencyKey = parseIdempotencyKey(input.idempotencyKey, cid);
  input.beforeRead?.(scope.userId);

  const bytes = await input.readBody();
  if (bytes.length === 0 || bytes.length > MEDIA_MAX_BYTES) {
    throw invalid('Ukuran gambar 1 byte – 5 MiB', 'FILE_SIZE');
  }
  const header = readImageHeader(bytes);
  if (header === null) {
    throw invalid('Gambar harus JPG, PNG, atau WebP tanpa animasi', 'FILE_TYPE');
  }
  if (header.width * header.height > MEDIA_MAX_PIXELS) {
    throw invalid('Gambar paling besar 24 megapiksel', 'PIXELS');
  }
  // Di atas batas encoder WebP, rendition tidak dapat dibuat.
  if (Math.max(header.width, header.height) > MEDIA_MAX_SIDE) {
    throw invalid(`Sisi gambar paling panjang ${MEDIA_MAX_SIDE} piksel`, 'PIXELS');
  }
  const sha256 = sha256Hex(bytes);
  const operation = 'catalog.media.upload';
  const claim = {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    operation,
    idempotencyKey,
    requestHash: requestHash({ companyId: scope.companyId, purpose, sha256 }),
  };
  const existing = async (tx: PoolClient): Promise<MediaUploadResult | null> => {
    const { rows } = await tx.query<{ id: string; status: MediaStatus }>(
      `SELECT id, status FROM media_assets
        WHERE company_id = $1 AND purpose = $2 AND sha256 = $3 AND status <> 'FAILED'`,
      [scope.companyId, purpose, sha256],
    );
    const row = rows[0];
    return row === undefined ? null : { mediaAssetId: row.id, status: row.status };
  };

  const id = uuidv7();
  const key = `media-originals/${scope.tenantId}/${scope.companyId}/${id}`;
  const known = await withResolvedContext(call.pool, call.ctx, existing);
  // Panggilan storage di luar transaksi (AGENTS §4).
  if (known === null) await call.store.put(key, bytes, header.contentType);

  let stored = false;
  try {
    const result = await withResolvedContext(call.pool, call.ctx, async (tx) => {
      const outcome = await claimIdempotencyKey(tx, claim, cid);
      if (outcome.kind === 'REPLAY') return outcome.record.responseBody as MediaUploadResult;
      let out: MediaUploadResult | null = null;
      if (known === null) {
        const { rowCount } = await tx.query(
          `INSERT INTO media_assets (id, tenant_id, company_id, purpose, object_key, content_type,
              size_bytes, width, height, sha256, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (tenant_id, company_id, purpose, sha256) WHERE status <> 'FAILED'
           DO NOTHING`,
          [
            id,
            scope.tenantId,
            scope.companyId,
            purpose,
            key,
            header.contentType,
            bytes.length,
            header.width,
            header.height,
            sha256,
            scope.userId,
          ],
        );
        if (rowCount === 1) {
          out = { mediaAssetId: id, status: 'PENDING' };
          await writeAudit(tx, {
            tenantId: scope.tenantId,
            companyId: scope.companyId,
            actorType: 'USER',
            actorId: scope.userId,
            action: 'catalog.media.upload',
            resourceType: 'media_asset',
            resourceId: id,
            after: { mediaPurpose: purpose, status: 'PENDING' },
            correlationId: cid,
          });
        }
      }
      // Diperiksa sesudah INSERT, agar pencabutan yang baru saja selesai ikut terlihat.
      const { rows: takenDown } = await tx.query(
        `SELECT 1 FROM media_assets
          WHERE company_id = $1 AND sha256 = $2 AND failure_reason = 'TAKEDOWN'`,
        [scope.companyId, sha256],
      );
      if (takenDown.length > 0) throw invalid('Gambar ini sudah dicabut dari toko', 'TAKEDOWN');
      // Berkas identik (sudah ada, atau menang di permintaan bersamaan).
      out ??= await existing(tx);
      if (out === null) {
        throw new AppError('CONFLICT', 'Bentrok dengan perubahan lain; ulangi', cid);
      }
      await recordIdempotentResult(tx, claim, 200, out);
      return out;
    });
    stored = result.mediaAssetId === id;
    return result;
  } finally {
    // Object yang tidak menjadi asset dibuang; gagal membuang tidak menggagalkan jawaban.
    // COMMIT yang jawabannya hilang dapat saja berhasil: tanpa kepastian, object dibiarkan.
    if (known === null && !stored) {
      const used = await withResolvedContext(call.pool, call.ctx, async (tx) => {
        const { rows } = await tx.query(
          `SELECT 1 FROM media_assets WHERE company_id = $1 AND id = $2`,
          [scope.companyId, id],
        );
        return rows.length > 0;
      }).catch(() => true);
      if (!used) await call.store.delete(key).catch(() => undefined);
    }
  }
}

export interface ProductMediaItem {
  readonly id: string;
  readonly skuId: string | null;
  readonly altText: string;
  readonly sortOrder: number;
  /** `null` untuk baris lama ber-`object_key` (selalu tampil). */
  readonly mediaAssetId: string | null;
  readonly status: MediaStatus;
  readonly takenDown: boolean;
  /** Rendition WebP terkecil; `null` sampai `READY`. */
  readonly previewKey: string | null;
}

async function requireProduct(tx: PoolClient, scope: CompanyScope, productId: string) {
  // Urutan gambar dan batas jumlah dijaga dengan mengunci produknya.
  const { rows } = await tx.query<{ name: string }>(
    `SELECT name FROM products WHERE company_id = $1 AND id = $2 AND deleted_at IS NULL
      FOR NO KEY UPDATE`,
    [scope.companyId, productId],
  );
  if (rows[0] === undefined) {
    throw new AppError('NOT_FOUND', 'Produk tidak ditemukan', scope.correlationId);
  }
  return rows[0];
}

const updated = (productId: string): PendingEvent => ({
  eventName: 'product.updated',
  aggregateType: 'product',
  aggregateId: productId,
  payload: { productId, changedFields: ['media'] },
});

export async function listProductMedia(
  call: DomainCall,
  input: { productId: string },
): Promise<ProductMediaItem[]> {
  return runQuery(
    call,
    'catalog.read',
    async (tx, scope) => {
      const { rows } = await tx.query<{
        id: string;
        sku_id: string | null;
        alt_text: string;
        sort_order: number;
        media_asset_id: string | null;
        status: MediaStatus;
        preview_key: string | null;
        taken_down: boolean;
      }>(
        `SELECT m.id, m.sku_id, m.alt_text, m.sort_order, m.media_asset_id,
                coalesce(a.status, 'READY') AS status,
                coalesce(a.failure_reason = 'TAKEDOWN', false) AS taken_down,
                coalesce(m.object_key,
                  (SELECT r.object_key FROM media_renditions r
                    WHERE r.company_id = m.company_id AND r.asset_id = m.media_asset_id
                      AND r.format = 'webp' AND a.status = 'READY'
                    ORDER BY r.width LIMIT 1)) AS preview_key
           FROM product_media m
           LEFT JOIN media_assets a ON a.company_id = m.company_id AND a.id = m.media_asset_id
          WHERE m.company_id = $1 AND m.product_id = $2
          ORDER BY m.sort_order, m.created_at, m.id`,
        [scope.companyId, input.productId],
      );
      return rows.map((r) => ({
        id: r.id,
        skuId: r.sku_id,
        altText: r.alt_text,
        sortOrder: r.sort_order,
        mediaAssetId: r.media_asset_id,
        status: r.status,
        takenDown: r.taken_down,
        previewKey: r.preview_key,
      }));
    },
    (errors) => checkUuid(errors, 'productId', input.productId),
  );
}

export interface AttachMediaInput {
  readonly productId: string;
  readonly skuId?: string | null;
  readonly mediaAssetId: string;
  /** Kosong = `{nama produk} {varian}` (seo 15.3). */
  readonly altText?: string;
  readonly idempotencyKey: string;
}

const ALT_MAX = 300;

export async function attachProductMedia(
  call: DomainCall,
  input: AttachMediaInput,
): Promise<{ id: string }> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'catalog.media.attach',
      permission: 'catalog.media.manage',
      idempotencyKey,
      payload,
      validate: (errors) => {
        checkUuid(errors, 'productId', input.productId);
        checkUuid(errors, 'mediaAssetId', input.mediaAssetId);
        if (input.skuId !== undefined && input.skuId !== null)
          checkUuid(errors, 'skuId', input.skuId);
        if (
          input.altText !== undefined &&
          (typeof input.altText !== 'string' || input.altText.length > ALT_MAX)
        ) {
          errors.add('altText', `Paling banyak ${ALT_MAX} karakter`);
        }
      },
    },
    async (tx, scope) => {
      const product = await requireProduct(tx, scope, input.productId);
      const { rows: assets } = await tx.query(
        `SELECT 1 FROM media_assets
          WHERE company_id = $1 AND id = $2 AND purpose = 'PRODUCT' AND status <> 'FAILED'`,
        [scope.companyId, input.mediaAssetId],
      );
      if (assets.length === 0) {
        throw new AppError('NOT_FOUND', 'Gambar tidak ditemukan', scope.correlationId);
      }
      let variant: string | null = null;
      if (input.skuId !== undefined && input.skuId !== null) {
        const { rows } = await tx.query<{ name: string | null }>(
          `SELECT name FROM skus WHERE company_id = $1 AND product_id = $2 AND id = $3
              AND deleted_at IS NULL`,
          [scope.companyId, input.productId, input.skuId],
        );
        if (rows[0] === undefined) {
          throw new AppError('NOT_FOUND', 'SKU tidak ditemukan', scope.correlationId);
        }
        variant = rows[0].name;
      }
      const { rows: current } = await tx.query<{ n: number; next: number; has: boolean }>(
        `SELECT count(*)::int AS n, coalesce(max(sort_order) + 1, 0)::int AS next,
                coalesce(bool_or(media_asset_id = $3 AND sku_id IS NOT DISTINCT FROM $4), false) AS has
           FROM product_media WHERE company_id = $1 AND product_id = $2`,
        [scope.companyId, input.productId, input.mediaAssetId, input.skuId ?? null],
      );
      const state = current[0] as { n: number; next: number; has: boolean };
      if (state.has) {
        throw new AppError(
          'CONFLICT',
          'Gambar itu sudah dipakai di produk ini',
          scope.correlationId,
        );
      }
      if (state.n >= PRODUCT_MEDIA_MAX) {
        throw new AppError(
          'VALIDATION_FAILED',
          `Paling banyak ${PRODUCT_MEDIA_MAX} gambar per produk`,
          scope.correlationId,
          { reason: 'MEDIA_LIMIT' },
        );
      }
      const alt = (input.altText ?? '').trim() || [product.name, variant].filter(Boolean).join(' ');
      const id = uuidv7();
      await tx.query(
        `INSERT INTO product_media (id, tenant_id, company_id, product_id, sku_id, media_asset_id,
            alt_text, sort_order, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          input.productId,
          input.skuId ?? null,
          input.mediaAssetId,
          alt.slice(0, ALT_MAX),
          state.next,
          scope.userId,
        ],
      );
      await auditProductMedia(tx, scope, 'catalog.media.attach', input.productId, ['media'], input);
      return { result: { id }, events: [updated(input.productId)] };
    },
  );
}

interface MediaRef {
  product_id: string;
  media_asset_id: string | null;
  sku_id: string | null;
}

const refOf = (r: MediaRef | undefined) => ({
  mediaAssetId: r?.media_asset_id ?? null,
  skuId: r?.sku_id ?? null,
});

async function auditProductMedia(
  tx: PoolClient,
  scope: CompanyScope,
  action:
    | 'catalog.media.attach'
    | 'catalog.media.reorder'
    | 'catalog.media.update'
    | 'catalog.media.remove',
  productId: string,
  changed: readonly string[],
  media: { readonly mediaAssetId?: string | null; readonly skuId?: string | null } = {},
): Promise<void> {
  await writeAudit(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    actorType: 'USER',
    actorId: scope.userId,
    action,
    resourceType: 'product',
    resourceId: productId,
    after: {
      changed,
      ...(media.mediaAssetId ? { mediaAssetId: media.mediaAssetId } : {}),
      ...(media.skuId ? { skuId: media.skuId } : {}),
    },
    correlationId: scope.correlationId,
  });
}

/** `mediaIds` = seluruh gambar produk dalam urutan baru. */
export async function reorderProductMedia(
  call: DomainCall,
  input: { productId: string; mediaIds: readonly string[]; idempotencyKey: string },
): Promise<{ productId: string }> {
  return runMutation(
    call,
    {
      operation: 'catalog.media.reorder',
      permission: 'catalog.media.manage',
      idempotencyKey: input.idempotencyKey,
      payload: { productId: input.productId, mediaIds: input.mediaIds },
      validate: (errors) => {
        checkUuid(errors, 'productId', input.productId);
        if (!Array.isArray(input.mediaIds) || input.mediaIds.length > PRODUCT_MEDIA_MAX) {
          errors.add('mediaIds', 'Daftar gambar tidak sah');
          return;
        }
        input.mediaIds.forEach((id, i) => checkUuid(errors, `mediaIds.${i}`, id));
      },
    },
    async (tx, scope) => {
      await requireProduct(tx, scope, input.productId);
      const { rows } = await tx.query<{ id: string }>(
        `SELECT id FROM product_media WHERE company_id = $1 AND product_id = $2`,
        [scope.companyId, input.productId],
      );
      const wanted = input.mediaIds.map((id) => id.toLowerCase());
      const known = new Set(rows.map((r) => r.id));
      if (
        wanted.length !== known.size ||
        new Set(wanted).size !== wanted.length ||
        !wanted.every((id) => known.has(id))
      ) {
        throw new AppError(
          'CONFLICT',
          'Daftar gambar sudah berubah; muat ulang',
          scope.correlationId,
        );
      }
      await tx.query(
        `UPDATE product_media m SET sort_order = o.at - 1, updated_at = now()
           FROM unnest($3::uuid[]) WITH ORDINALITY AS o(id, at)
          WHERE m.company_id = $1 AND m.product_id = $2 AND m.id = o.id`,
        [scope.companyId, input.productId, wanted],
      );
      await auditProductMedia(tx, scope, 'catalog.media.reorder', input.productId, ['sortOrder']);
      return { result: { productId: input.productId }, events: [updated(input.productId)] };
    },
  );
}

export async function updateProductMedia(
  call: DomainCall,
  input: { mediaId: string; altText: string; idempotencyKey: string },
): Promise<{ id: string }> {
  return runMutation(
    call,
    {
      operation: 'catalog.media.update',
      permission: 'catalog.media.manage',
      idempotencyKey: input.idempotencyKey,
      payload: { mediaId: input.mediaId, altText: input.altText },
      validate: (errors) => {
        checkUuid(errors, 'mediaId', input.mediaId);
        const alt = typeof input.altText === 'string' ? input.altText.trim() : '';
        if (alt === '' || alt.length > ALT_MAX) {
          errors.add('altText', `Wajib diisi, paling banyak ${ALT_MAX} karakter`);
        }
      },
    },
    async (tx, scope) => {
      const { rows } = await tx.query<MediaRef>(
        `UPDATE product_media SET alt_text = $3, updated_at = now()
          WHERE company_id = $1 AND id = $2 RETURNING product_id, media_asset_id, sku_id`,
        [scope.companyId, input.mediaId, input.altText.trim()],
      );
      const productId = rows[0]?.product_id;
      if (productId === undefined) {
        throw new AppError('NOT_FOUND', 'Gambar tidak ditemukan', scope.correlationId);
      }
      await auditProductMedia(
        tx,
        scope,
        'catalog.media.update',
        productId,
        ['altText'],
        refOf(rows[0]),
      );
      return { result: { id: input.mediaId }, events: [updated(productId)] };
    },
  );
}

/** Hanya melepas kaitan; berkas tetap ada (kontrak R1a `20` §2.4). */
export async function removeProductMedia(
  call: DomainCall,
  input: { mediaId: string; idempotencyKey: string },
): Promise<{ id: string }> {
  return runMutation(
    call,
    {
      operation: 'catalog.media.remove',
      permission: 'catalog.media.manage',
      idempotencyKey: input.idempotencyKey,
      payload: { mediaId: input.mediaId },
      validate: (errors) => checkUuid(errors, 'mediaId', input.mediaId),
    },
    async (tx, scope) => {
      const { rows } = await tx.query<MediaRef>(
        `DELETE FROM product_media WHERE company_id = $1 AND id = $2
          RETURNING product_id, media_asset_id, sku_id`,
        [scope.companyId, input.mediaId],
      );
      const productId = rows[0]?.product_id;
      if (productId === undefined) {
        throw new AppError('NOT_FOUND', 'Gambar tidak ditemukan', scope.correlationId);
      }
      await auditProductMedia(
        tx,
        scope,
        'catalog.media.remove',
        productId,
        ['media'],
        refOf(rows[0]),
      );
      return { result: { id: input.mediaId }, events: [updated(productId)] };
    },
  );
}
