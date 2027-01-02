/**
 * Pengolahan gambar oleh worker — kontrak R1a `20` §2.3 (FR-133).
 *
 * Satu asset diklaim dengan batas waktu dan percobaannya dinaikkan saat klaim, sehingga proses
 * yang mati kehabisan memori tetap terhitung [K]. Pengolah gambar (`sharp`) disuntikkan worker.
 */
import type { Pool, PoolClient } from 'pg';
import { withTenantContext } from '@solva/db';
import { uuidv7 } from '@solva/shared';
import { writeAudit } from '../audit/audit.js';
import { SYSTEM_ACTOR_ID, forEachCompany } from '../jobs/scheduled.js';
import type { CompanyRef, JobReport } from '../jobs/scheduled.js';
import { appendEvents } from '../outbox/outbox.js';
import type { ObjectStore, PublicMediaStore } from '../storage/object-store.js';
import { MEDIA_MAX_BYTES } from './assets.js';

const inCompany = <T>(pool: Pool, c: CompanyRef, fn: (tx: PoolClient) => Promise<T>): Promise<T> =>
  withTenantContext(pool, { tenantId: c.tenantId, companyId: c.companyId }, fn);

export const RENDITION_WIDTHS = [320, 640, 960, 1280, 1920] as const;
export const MEDIA_MAX_ATTEMPTS = 3;
const LEASE_SECONDS = 300;

/** Lebar yang dibuat: tidak pernah memperbesar; gambar kecil mendapat satu selebar aslinya. */
export function renditionWidths(width: number): number[] {
  const widths: number[] = RENDITION_WIDTHS.filter((w) => w <= width);
  return widths.length === 0 ? [width] : widths;
}

export interface Rendition {
  readonly format: 'webp' | 'avif';
  readonly width: number;
  readonly height: number;
  readonly bytes: Buffer;
}

/** Berkas yang tidak dapat didekode: tidak ada gunanya dicoba ulang. */
export class UnreadableImageError extends Error {
  override readonly name = 'UnreadableImageError';
}

export interface MediaProcessingDeps {
  readonly privateStore: ObjectStore;
  readonly publicStore: PublicMediaStore;
  readonly render: (original: Buffer) => Promise<readonly Rendition[]>;
  readonly onError?: (company: CompanyRef, error: unknown) => void;
  readonly signal?: AbortSignal;
}

interface Claimed {
  id: string;
  object_key: string;
}

export async function runMediaProcessingJob(
  pool: Pool,
  deps: MediaProcessingDeps,
): Promise<JobReport> {
  return forEachCompany(
    pool,
    async (company) => {
      // Satu gambar per company per putaran: antrean panjang satu company tidak menahan yang lain.
      if (deps.signal?.aborted ?? false) return 0;
      const claimed = await claim(pool, company);
      if (claimed === null) return 0;
      await processOne(pool, company, claimed, deps);
      return 1;
    },
    deps.onError,
  );
}

async function claim(pool: Pool, c: CompanyRef): Promise<Claimed | null> {
  return inCompany(pool, c, async (tx) => {
    // Jatah habis dan klaimnya sudah lewat: tidak ada yang akan menyelesaikannya.
    await tx.query(
      `UPDATE media_assets SET status = 'FAILED', failure_reason = 'PROCESSING_FAILED',
              claimed_until = NULL, updated_at = now()
        WHERE company_id = $1 AND status = 'PENDING' AND attempts >= $2
          AND (claimed_until IS NULL OR claimed_until < now())`,
      [c.companyId, MEDIA_MAX_ATTEMPTS],
    );
    const { rows } = await tx.query<Claimed>(
      `UPDATE media_assets SET attempts = attempts + 1,
              claimed_until = now() + make_interval(secs => $3), updated_at = now()
        WHERE id = (
          SELECT id FROM media_assets
           WHERE company_id = $1 AND status = 'PENDING' AND attempts < $2
             AND (claimed_until IS NULL OR claimed_until < now())
           ORDER BY created_at, id LIMIT 1
           FOR UPDATE SKIP LOCKED)
        RETURNING id, object_key`,
      [c.companyId, MEDIA_MAX_ATTEMPTS, LEASE_SECONDS],
    );
    return rows[0] ?? null;
  });
}

async function processOne(
  pool: Pool,
  c: CompanyRef,
  asset: Claimed,
  deps: MediaProcessingDeps,
): Promise<void> {
  let renditions: readonly Rendition[];
  const keyOf = (r: Rendition): string => `media/${asset.id}/${r.width}.${r.format}`;
  try {
    const original = await deps.privateStore.get(asset.object_key, MEDIA_MAX_BYTES);
    renditions = await deps.render(original);
    for (const r of renditions) {
      await deps.publicStore.put(keyOf(r), r.bytes, `image/${r.format}`);
    }
  } catch (error) {
    deps.onError?.(c, error);
    // Selain berkas rusak: klaim dibiarkan habis, lalu dicoba lagi.
    if (error instanceof UnreadableImageError) {
      await inCompany(pool, c, (tx) =>
        tx.query(
          `UPDATE media_assets SET status = 'FAILED', failure_reason = 'UNREADABLE',
                  claimed_until = NULL, updated_at = now()
            WHERE company_id = $1 AND id = $2 AND status = 'PENDING'`,
          [c.companyId, asset.id],
        ),
      );
    }
    return;
  }
  const takenDown = await inCompany(pool, c, async (tx) => {
    const { rowCount } = await tx.query(
      `UPDATE media_assets SET status = 'READY', claimed_until = NULL, updated_at = now()
        WHERE company_id = $1 AND id = $2 AND status = 'PENDING'`,
      [c.companyId, asset.id],
    );
    if (rowCount !== 1) {
      // Dicabut selagi diolah: yang baru diunggah harus dibuang. Bila worker lain yang
      // menyelesaikannya (READY), berkasnya dipakai.
      const { rows } = await tx.query<{ status: string }>(
        `SELECT status FROM media_assets WHERE company_id = $1 AND id = $2`,
        [c.companyId, asset.id],
      );
      return rows[0]?.status === 'FAILED';
    }
    for (const r of renditions) {
      await tx.query(
        `INSERT INTO media_renditions (id, tenant_id, company_id, asset_id, format, width, height,
            size_bytes, object_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          uuidv7(),
          c.tenantId,
          c.companyId,
          asset.id,
          r.format,
          r.width,
          r.height,
          r.bytes.length,
          keyOf(r),
        ],
      );
    }
    await appendEvents(tx, [
      {
        eventId: uuidv7(),
        eventName: 'media.ready',
        occurredAt: new Date(),
        tenantId: c.tenantId,
        companyId: c.companyId,
        aggregateType: 'media_asset',
        aggregateId: asset.id,
        correlationId: uuidv7(),
        actor: { type: 'SYSTEM', id: SYSTEM_ACTOR_ID },
        payload: { mediaAssetId: asset.id },
      },
    ]);
    return false;
  });
  if (takenDown) {
    for (const r of renditions) await deps.publicStore.delete(keyOf(r));
  }
}

/**
 * Semua kunci publik yang mungkin pernah ditulis untuk satu asset, juga yang tidak tercatat di
 * `media_renditions` (pengolahan gagal di tengah atau masih berjalan). Gambar lebih kecil dari
 * lebar terkecil memakai lebar aslinya, atau tingginya bila orientasi EXIF memutarnya.
 */
function publicKeys(assetId: string, width: number, height: number): string[] {
  const widths = new Set<number>(RENDITION_WIDTHS);
  for (const side of [width, height]) if (side < RENDITION_WIDTHS[0]) widths.add(side);
  return [...widths].flatMap((w) => ['webp', 'avif'].map((f) => `media/${assetId}/${w}.${f}`));
}

/**
 * Pencabutan gambar oleh operator platform (kontrak R1a `20` §2.4): seluruh rendition publik
 * dihapus dan asset menjadi `FAILED` alasan `TAKEDOWN`, termasuk asset lain di company itu yang
 * berkasnya identik. Asli di bucket privat disimpan. Mengembalikan kunci publik untuk di-purge
 * dari CDN. Dapat diulang bila penghapusan storage gagal di tengah.
 */
export async function takedownMedia(
  pool: Pool,
  stores: { readonly publicStore: PublicMediaStore },
  company: CompanyRef,
  assetId: string,
): Promise<{ purgeKeys: string[] }> {
  const assets = await inCompany(pool, company, async (tx) => {
    const { rows } = await tx.query<{ id: string; width: number; height: number }>(
      `UPDATE media_assets SET status = 'FAILED', failure_reason = 'TAKEDOWN',
              claimed_until = NULL, updated_at = now()
        WHERE company_id = $1
          AND sha256 = (SELECT sha256 FROM media_assets WHERE company_id = $1 AND id = $2)
        RETURNING id, width, height`,
      [company.companyId, assetId],
    );
    if (rows.length === 0) return rows;
    const { rows: products } = await tx.query<{ product_id: string }>(
      `SELECT DISTINCT product_id FROM product_media
        WHERE company_id = $1 AND media_asset_id = ANY($2::uuid[])`,
      [company.companyId, rows.map((r) => r.id)],
    );
    await appendEvents(
      tx,
      products.map((p) => ({
        eventId: uuidv7(),
        eventName: 'product.updated',
        occurredAt: new Date(),
        tenantId: company.tenantId,
        companyId: company.companyId,
        aggregateType: 'product',
        aggregateId: p.product_id,
        correlationId: uuidv7(),
        actor: { type: 'SYSTEM' as const, id: SYSTEM_ACTOR_ID },
        payload: { productId: p.product_id, changedFields: ['media'] },
      })),
    );
    for (const r of rows) {
      await writeAudit(tx, {
        tenantId: company.tenantId,
        companyId: company.companyId,
        actorType: 'PLATFORM_OPERATOR',
        actorId: null,
        action: 'catalog.media.takedown',
        resourceType: 'media_asset',
        resourceId: r.id,
        after: { status: 'FAILED' },
        correlationId: uuidv7(),
      });
    }
    return rows;
  });
  if (assets.length === 0) throw new Error('Asset tidak ditemukan di company itu');
  const purgeKeys = assets.flatMap((a) => publicKeys(a.id, a.width, a.height));
  for (const key of purgeKeys) await stores.publicStore.delete(key);
  await inCompany(pool, company, (tx) =>
    tx.query(`DELETE FROM media_renditions WHERE company_id = $1 AND asset_id = ANY($2::uuid[])`, [
      company.companyId,
      assets.map((a) => a.id),
    ]),
  );
  return { purgeKeys };
}
