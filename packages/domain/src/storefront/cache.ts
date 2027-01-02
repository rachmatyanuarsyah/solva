/**
 * Cache HTML storefront — kunci dan consumer invalidasi (kontrak R1a `08` §5, §5.1;
 * architecture 7.8, ADR-015).
 *
 * Kunci cache milik `apps/storefront`; modul ini hanya menetapkan bentuknya supaya
 * penulis (storefront) dan penghapus (worker) memakai format yang sama.
 *
 * Consumer `storefront.cache.invalidate` (at-least-once, idempoten lewat
 * `inbox_processed_events`): event katalog/harga company → hapus cache semua storefront
 * company itu (K-S2-4). Pasangan tenant/company diperiksa ulang di transaksi berkonteks
 * tenant event; tidak cocok → `PoisonEventError` (DEAD_LETTER, AT-SF-10).
 */
import type { Pool, PoolClient } from 'pg';
import { isUuid } from '@solva/shared';
import { PoisonEventError } from '../outbox/outbox.js';
import type { EventEnvelope } from '../outbox/outbox.js';
import { listCompanyStorefrontIds } from './sites.js';

export const HTML_CACHE_CONSUMER = 'storefront.cache.invalidate';

/** Event yang mengubah HTML katalog (08 §5). */
export const HTML_CACHE_EVENTS: ReadonlySet<string> = new Set([
  'product.updated',
  'product.slug_changed',
  'price_list.activated',
  // Gambar produk baru tampil sesudah rendition-nya ada (kontrak R1a `20` §2.4).
  'media.ready',
  'content.published',
  'content.archived',
  'storefront.seo_updated',
  // Ongkir di halaman produk (seo.md 15.4).
  'shipping_method.changed',
  // Prioritas gudang storefront mengubah ketersediaan (kontrak R1a `11` §2.7, §3).
  'config.parameter_changed',
  // Domain utama menentukan canonical, sitemap, dan robots (kontrak R1a `19` §5).
  'storefront_domain.status_changed',
]);

/** Prefiks kunci cache HTML satu storefront: `html:{storefrontId}:`. */
export function htmlCachePrefix(storefrontId: string): string {
  return `html:${storefrontId}:`;
}

/** Port penghapus cache (implementasi Redis di `apps/worker`). */
export interface HtmlCacheInvalidator {
  invalidateStorefronts(storefrontIds: readonly string[]): Promise<void>;
}

export type CacheEventOutcome = 'SKIPPED' | 'DUPLICATE' | 'INVALIDATED';

async function inTenant<T>(
  pool: Pool,
  tenantId: string,
  companyId: string | null,
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    if (companyId !== null) {
      await client.query(`SELECT set_config('app.company_id', $1, true)`, [companyId]);
    }
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Proses satu event untuk consumer cache. Urutan: periksa dedup + pasangan
 * tenant/company → hapus cache (di luar transaksi) → catat `inbox_processed_events`.
 *
 * Menyimpang dari pola R0 `04` §4 (catat inbox sebelum efek samping) dengan sengaja:
 * efeknya (hapus cache) idempoten, dan mencatat dulu berarti cache basi tidak pernah
 * dihapus bila penghapusan gagal setelah pencatatan. Bila proses mati sebelum
 * pencatatan, event diproses ulang; menghapus cache dua kali tidak berbahaya (kontrak
 * R1a `08` §5.1).
 */
export async function handleHtmlCacheEvent(
  pool: Pool,
  invalidator: HtmlCacheInvalidator,
  envelope: EventEnvelope,
): Promise<CacheEventOutcome> {
  if (!HTML_CACHE_EVENTS.has(envelope.event_name)) return 'SKIPPED';
  const companyId = envelope.company_id;
  if (companyId === null) {
    throw new PoisonEventError(`${envelope.event_name} tanpa company_id`);
  }
  if (!isUuid(envelope.tenant_id) || !isUuid(companyId) || !isUuid(envelope.event_id)) {
    throw new PoisonEventError(`${envelope.event_name}: id envelope bukan UUID`);
  }

  const plan = await inTenant(pool, envelope.tenant_id, null, async (tx) => {
    const { rows: done } = await tx.query(
      `SELECT 1 FROM inbox_processed_events WHERE consumer = $1 AND event_id = $2`,
      [HTML_CACHE_CONSUMER, envelope.event_id],
    );
    if (done.length > 0) return null;
    // RLS tenant aktif: company tenant lain tidak terlihat → tidak cocok.
    const { rows: owner } = await tx.query(
      `SELECT 1 FROM companies WHERE id = $1 AND tenant_id = $2`,
      [companyId, envelope.tenant_id],
    );
    if (owner.length === 0) {
      throw new PoisonEventError(
        `company ${companyId} bukan milik tenant ${envelope.tenant_id} (${envelope.event_id})`,
      );
    }
    await tx.query(`SELECT set_config('app.company_id', $1, true)`, [companyId]);
    return listCompanyStorefrontIds(tx);
  });
  if (plan === null) return 'DUPLICATE';

  if (plan.length > 0) await invalidator.invalidateStorefronts(plan);

  await inTenant(pool, envelope.tenant_id, null, (tx) =>
    tx.query(
      `INSERT INTO inbox_processed_events (consumer, event_id, tenant_id)
       VALUES ($1, $2, $3) ON CONFLICT (consumer, event_id) DO NOTHING`,
      [HTML_CACHE_CONSUMER, envelope.event_id, envelope.tenant_id],
    ),
  );
  return 'INVALIDATED';
}

/** Transport relay: setiap event diteruskan ke semua consumer, berurutan. */
export function consumersTransport(
  consumers: readonly ((envelope: EventEnvelope) => Promise<unknown>)[],
): (envelope: EventEnvelope) => Promise<void> {
  return async (envelope) => {
    for (const consume of consumers) await consume(envelope);
  };
}

/**
 * Bungkus penghapus untuk SATU putaran relay: storefront yang sudah dihapus cache-nya
 * di putaran ini dilewati. Aman karena semua event satu tenant diklaim (sudah commit)
 * sebelum diproses, sehingga halaman yang dirender setelah penghapusan pertama sudah
 * memuat perubahan event berikutnya di putaran yang sama. Buat baru setiap putaran.
 */
export function perTickInvalidator(base: HtmlCacheInvalidator): HtmlCacheInvalidator {
  const done = new Set<string>();
  return {
    async invalidateStorefronts(ids) {
      const fresh = ids.filter((id) => !done.has(id));
      if (fresh.length === 0) return;
      await base.invalidateStorefronts(fresh);
      for (const id of fresh) done.add(id);
    },
  };
}
