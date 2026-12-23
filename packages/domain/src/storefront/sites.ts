/**
 * Resolusi host storefront dan transaksi baca publik — kontrak R1a `08` §3.1.
 *
 * Konteks diambil dari baris `storefronts` lewat `resolve_storefront_by_host_v2`
 * (0015, SECURITY DEFINER milik `solva_resolver`, DEC-R1A-18), bukan dari input. Host
 * memang dipilih klien; yang dilindungi adalah bahwa hanya domain ACTIVE dari
 * storefront/company ACTIVE yang dilayani dan isinya publik.
 */
import type { Pool, PoolClient } from 'pg';

export interface StorefrontSite {
  readonly tenantId: string;
  readonly companyId: string;
  readonly storefrontId: string;
  readonly channelId: string;
  /** Host yang diminta adalah domain primer storefront. */
  readonly isPrimaryHost: boolean;
}

export type HostResolution =
  | { readonly kind: 'FOUND'; readonly site: StorefrontSite }
  | { readonly kind: 'SUSPENDED' }
  | { readonly kind: 'NOT_FOUND' };

// RFC 1123: label 1–63 karakter [a-z0-9-], total ≤ 253.
const HOST_RE =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * Normalisasi header Host: huruf kecil, tanpa port, tanpa titik di akhir. Nilai yang
 * bukan nama host (IPv6 literal, karakter asing) → `null`, diperlakukan host tak dikenal.
 */
export function normalizeHost(raw: string | undefined | null): string | null {
  if (raw === undefined || raw === null) return null;
  let host = raw.trim().toLowerCase();
  if (host.startsWith('[')) return null;
  const colon = host.indexOf(':');
  if (colon >= 0) {
    const port = host.slice(colon + 1);
    if (!/^\d{1,5}$/.test(port)) return null;
    host = host.slice(0, colon);
  }
  if (host.endsWith('.')) host = host.slice(0, -1);
  return HOST_RE.test(host) ? host : null;
}

/** Host → storefront. Dijalankan sebagai `app_rw` tanpa konteks tenant. */
export async function resolveStorefrontHost(
  pool: Pool,
  rawHost: string | undefined | null,
): Promise<HostResolution> {
  const host = normalizeHost(rawHost);
  if (host === null) return { kind: 'NOT_FOUND' };
  const { rows } = await pool.query<{
    tenant_id: string;
    company_id: string;
    storefront_id: string;
    channel_id: string;
    is_primary: boolean;
    tenant_status: string;
  }>(`SELECT * FROM resolve_storefront_by_host_v2($1)`, [host]);
  const row = rows[0];
  if (row === undefined) return { kind: 'NOT_FOUND' };
  if (row.tenant_status !== 'ACTIVE') return { kind: 'SUSPENDED' };
  return {
    kind: 'FOUND',
    site: {
      tenantId: row.tenant_id,
      companyId: row.company_id,
      storefrontId: row.storefront_id,
      channelId: row.channel_id,
      isPrimaryHost: row.is_primary,
    },
  };
}

/**
 * Transaksi baca publik: READ ONLY, konteks tenant/company storefront terpasang lewat
 * `SET LOCAL` (RLS aktif), tanpa aktor.
 */
export function withStorefrontContext<T>(
  pool: Pool,
  site: StorefrontSite,
  correlationId: string,
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  return storefrontTx(pool, site, correlationId, 'READ ONLY', fn);
}

/**
 * Transaksi tulis publik (cart, checkout — kontrak R1a `09` §3.1): sama dengan
 * `withStorefrontContext`, tetapi READ WRITE. Pemanggil wajib sudah melewati batas laju
 * (ADR-0046) dan hanya menulis tabel milik modulnya.
 */
export function withStorefrontWriteContext<T>(
  pool: Pool,
  site: StorefrontSite,
  correlationId: string,
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  return storefrontTx(pool, site, correlationId, 'READ WRITE', fn);
}

async function storefrontTx<T>(
  pool: Pool,
  site: StorefrontSite,
  correlationId: string,
  mode: 'READ ONLY' | 'READ WRITE',
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(mode === 'READ ONLY' ? 'BEGIN READ ONLY' : 'BEGIN READ WRITE');
    // Endpoint publik tanpa login: batasi kueri.
    await client.query(`SET LOCAL statement_timeout = '5s'`);
    await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', site.tenantId]);
    await client.query('SELECT set_config($1, $2, true)', ['app.company_id', site.companyId]);
    await client.query('SELECT set_config($1, $2, true)', ['app.actor_id', '']);
    await client.query('SELECT set_config($1, $2, true)', ['app.audience', 'CUSTOMER']);
    await client.query('SELECT set_config($1, $2, true)', ['app.correlation_id', correlationId]);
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
 * Storefront company konteks, termasuk DISABLED (dapat aktif lagi); dipakai port redirect
 * CMS & SEO, cache HTML, dan alert rasio expired. Storefront internal order manual
 * (`kind = 'MANUAL_ORDER'`, kontrak R1a `10` §7.3) tidak ikut kecuali `includeManualOrder`.
 */
export async function listCompanyStorefrontIds(
  tx: PoolClient,
  options: { includeManualOrder?: boolean } = {},
): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM storefronts
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND ($1 OR kind = 'PUBLIC')
      ORDER BY id`,
    [options.includeManualOrder === true],
  );
  return rows.map((r) => r.id);
}

/**
 * Storefront company konteks (id, nama, status, kind), urut nama — layar metode kirim
 * memakai juga storefront internal order manual (`10` §7.3).
 */
export async function listCompanyStorefronts(
  tx: PoolClient,
): Promise<{ id: string; name: string; status: string; kind: 'PUBLIC' | 'MANUAL_ORDER' }[]> {
  const { rows } = await tx.query<{
    id: string;
    name: string;
    status: string;
    kind: 'PUBLIC' | 'MANUAL_ORDER';
  }>(
    `SELECT id, name, status, kind FROM storefronts
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
      ORDER BY kind DESC, name, id`,
  );
  return rows;
}

export interface StorefrontInfo {
  readonly storefrontId: string;
  readonly name: string;
  /** Domain primer ACTIVE; `null` bila belum ada. */
  readonly primaryDomain: string | null;
  readonly isPrimaryHost: boolean;
}

export async function getStorefrontInfo(
  tx: PoolClient,
  site: StorefrontSite,
): Promise<StorefrontInfo> {
  const { rows } = await tx.query<{ name: string; domain: string | null }>(
    `SELECT s.name,
            (SELECT d.domain FROM storefront_domains d
              WHERE d.tenant_id = s.tenant_id AND d.company_id = s.company_id
                AND d.storefront_id = s.id AND d.is_primary AND d.status = 'ACTIVE'
              LIMIT 1) AS domain
       FROM storefronts s WHERE s.id = $1`,
    [site.storefrontId],
  );
  const row = rows[0];
  return {
    storefrontId: site.storefrontId,
    name: row?.name ?? '',
    primaryDomain: row?.domain ?? null,
    isPrimaryHost: site.isPrimaryHost,
  };
}

/**
 * Nama dan host storefront untuk email (kontrak R1a `10` §7.1–§7.2). Konteks company (RLS).
 * Host = domain `ACTIVE` utama, atau domain `ACTIVE` lain bila tidak ada yang utama.
 */
export async function getStorefrontMailInfo(
  tx: PoolClient,
  storefrontId: string,
): Promise<{ name: string; host: string | null } | null> {
  // Order manual dikirim atas nama company, bukan storefront internal (DEF-R1A-84).
  const { rows } = await tx.query<{ name: string; host: string | null }>(
    `SELECT CASE WHEN s.kind = 'MANUAL_ORDER'
                 THEN (SELECT c.display_name FROM companies c WHERE c.id = s.company_id)
                 ELSE s.name END AS name,
            (SELECT d.domain FROM storefront_domains d
              WHERE d.storefront_id = s.id AND d.status = 'ACTIVE'
              ORDER BY d.is_primary DESC, d.domain LIMIT 1) AS host
       FROM storefronts s WHERE s.id = $1`,
    [storefrontId],
  );
  return rows[0] ?? null;
}

/**
 * Storefront internal order manual company konteks (`kind = 'MANUAL_ORDER'`, channel
 * `MANUAL`; kontrak R1a `10` §7.3, DEC-R1A-34). `null` bila belum dibuat (migration 0020 /
 * provisioning).
 */
export async function getManualOrderStorefront(
  tx: PoolClient,
): Promise<{ storefrontId: string; channelId: string; name: string; status: string } | null> {
  const { rows } = await tx.query<{
    id: string;
    channel_id: string;
    name: string;
    status: string;
  }>(
    `SELECT id, channel_id, name, status FROM storefronts
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND kind = 'MANUAL_ORDER'`,
  );
  const r = rows[0];
  return r === undefined
    ? null
    : { storefrontId: r.id, channelId: r.channel_id, name: r.name, status: r.status };
}
