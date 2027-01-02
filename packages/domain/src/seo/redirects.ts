/**
 * Port redirect CMS & SEO — kontrak R1a `08` §2.2 (FR-131, 15.1).
 *
 * Tabel `redirects` milik modul CMS & SEO. Modul lain (katalog) TIDAK menulisnya
 * langsung; ia memanggil port ini di transaksinya sendiri, sehingga redirect lahir
 * atomik dengan perubahan slug. Semua fungsi berjalan di `tx` yang konteks
 * tenant/company-nya sudah terpasang (RLS aktif) dan berlaku untuk SETIAP storefront
 * company itu, kecuali pemanggil menyebut `storefrontId` (konten milik satu
 * storefront).
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';
import { listCompanyStorefrontIds } from '../storefront/sites.js';

export type RedirectSource = 'AUTO_SLUG' | 'AUTO_DELETE' | 'MANUAL';

export type RedirectHit = { readonly status: 301; readonly to: string } | { readonly status: 410 };

const PATH_RE = /^\/(produk|kategori|blog|halaman)\/[a-z0-9]+(-[a-z0-9]+)*$/;

function assertPath(path: string): void {
  if (!PATH_RE.test(path)) throw new Error(`redirect: path tidak sah: ${path}`);
}

async function companyIds(tx: PoolClient): Promise<{ tenantId: string; companyId: string }> {
  const { rows } = await tx.query<{ t: string; c: string }>(
    `SELECT current_setting('app.tenant_id', true) AS t, current_setting('app.company_id', true) AS c`,
  );
  const t = rows[0]?.t ?? '';
  const c = rows[0]?.c ?? '';
  if (t === '' || c === '') throw new Error('redirect: konteks company wajib terpasang');
  return { tenantId: t, companyId: c };
}

async function upsert(
  tx: PoolClient,
  fromPath: string,
  toPath: string | null,
  source: RedirectSource,
  storefrontId?: string,
): Promise<void> {
  const storefronts =
    storefrontId === undefined ? await listCompanyStorefrontIds(tx) : [storefrontId];
  if (storefronts.length === 0) return;
  const { tenantId, companyId } = await companyIds(tx);
  await tx.query(
    `INSERT INTO redirects (id, tenant_id, company_id, storefront_id, from_path, to_path,
        status_code, source)
     SELECT ids.id, $1, $2, ids.storefront_id, $3, $4, $5, $6
       FROM unnest($7::uuid[], $8::uuid[]) AS ids(id, storefront_id)
     ON CONFLICT (tenant_id, company_id, storefront_id, from_path) DO UPDATE
        SET to_path = EXCLUDED.to_path, status_code = EXCLUDED.status_code,
            source = EXCLUDED.source, updated_at = now()`,
    [
      tenantId,
      companyId,
      fromPath,
      toPath,
      toPath === null ? 410 : 301,
      source,
      storefronts.map(() => uuidv7()),
      storefronts,
    ],
  );
}

/**
 * Path kini dilayani objek nyata: redirect yang berasal dari path itu dihapus supaya
 * tidak menutupi halaman (slug dipakai ulang, produk diaktifkan).
 */
export async function clearRedirectFrom(
  tx: PoolClient,
  path: string,
  storefrontId?: string,
): Promise<void> {
  assertPath(path);
  await tx.query(
    `DELETE FROM redirects WHERE from_path = $1 AND ($2::uuid IS NULL OR storefront_id = $2)`,
    [path, storefrontId ?? null],
  );
}

/**
 * `oldPath` pindah ke `newPath` (301). Urutan wajib (08 §2.2): hapus redirect dari
 * `newPath` (mencegah siklus A → B → A), ratakan rantai yang menuju `oldPath`, lalu
 * upsert `oldPath → newPath`.
 */
export async function recordSlugRedirect(
  tx: PoolClient,
  input: {
    readonly oldPath: string;
    readonly newPath: string;
    readonly source: RedirectSource;
    readonly storefrontId?: string;
  },
): Promise<void> {
  assertPath(input.oldPath);
  assertPath(input.newPath);
  if (input.oldPath === input.newPath) return;
  await clearRedirectFrom(tx, input.newPath, input.storefrontId);
  await tx.query(
    `UPDATE redirects SET to_path = $2, status_code = 301, updated_at = now()
      WHERE to_path = $1 AND ($3::uuid IS NULL OR storefront_id = $3)`,
    [input.oldPath, input.newPath, input.storefrontId ?? null],
  );
  await upsert(tx, input.oldPath, input.newPath, input.source, input.storefrontId);
}

/**
 * `path` tidak lagi dilayani. Dengan `fallbackPath` → 301 ke sana; tanpa → 410, dan
 * redirect lain yang menuju `path` ikut menjadi 410 (rantai tetap satu langkah).
 */
export async function recordGoneRedirect(
  tx: PoolClient,
  input: {
    readonly path: string;
    readonly fallbackPath: string | null;
    readonly source: RedirectSource;
    readonly storefrontId?: string;
  },
): Promise<void> {
  if (input.fallbackPath !== null) {
    await recordSlugRedirect(tx, {
      oldPath: input.path,
      newPath: input.fallbackPath,
      source: input.source,
      ...(input.storefrontId === undefined ? {} : { storefrontId: input.storefrontId }),
    });
    return;
  }
  assertPath(input.path);
  await tx.query(
    `UPDATE redirects SET to_path = NULL, status_code = 410, updated_at = now()
      WHERE to_path = $1 AND ($2::uuid IS NULL OR storefront_id = $2)`,
    [input.path, input.storefrontId ?? null],
  );
  await upsert(tx, input.path, null, input.source, input.storefrontId);
}

/** Redirect untuk path di satu storefront, atau `null`. */
export async function findRedirect(
  tx: PoolClient,
  input: { readonly storefrontId: string; readonly path: string },
): Promise<RedirectHit | null> {
  if (!PATH_RE.test(input.path)) return null;
  const { rows } = await tx.query<{ to_path: string | null; status_code: number }>(
    `SELECT to_path, status_code FROM redirects WHERE storefront_id = $1 AND from_path = $2`,
    [input.storefrontId, input.path],
  );
  const row = rows[0];
  if (row === undefined) return null;
  if (row.status_code === 301 && row.to_path !== null) return { status: 301, to: row.to_path };
  return { status: 410 };
}
