/**
 * Domain custom storefront — modul Storefront, kontrak R1a `19` (FR-021, FR-022).
 *
 * Admin: tambah, periksa DNS, jadikan utama, hapus. Kueri DNS berjalan di luar transaksi;
 * hasilnya diterapkan lewat `applyDomainCheck`, yang memeriksa ulang status (token tidak dapat
 * diubah `app_rw`).
 * Sertifikat, aktivasi, dan verifikasi ulang dikerjakan worker.
 */
import { randomBytes } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import { auditStaff } from '../audit/audit.js';
import {
  checkUuid,
  iso,
  mapDatabaseError,
  requireCompanyScope,
  requirePermission,
  runMutation,
  runQuery,
  type CompanyScope,
  type DomainCall,
  type PendingEvent,
} from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import { listCompanyStorefronts } from './sites.js';

/** Domain platform (subdomain toko dari provisioning). Satu sumber (`19` §2). */
export const PLATFORM_DOMAIN = 'solva.id';

const READ = 'storefront.read';
const MANAGE = 'storefront.domain.manage';
export const DOMAIN_CHECK_INTERVAL_SECONDS = 60;
export const DOMAIN_VERIFICATION_DAYS = 7;

export type DomainStatus = 'PENDING_VERIFICATION' | 'VERIFIED' | 'ACTIVE' | 'FAILED' | 'DISABLED';
export type DomainFailureReason =
  'TXT_MISSING' | 'TXT_MISMATCH' | 'NOT_POINTED' | 'IN_USE' | 'TLS_FAILED';

/** Port DNS. Nama tanpa record → array kosong; resolver tidak menjawab → melempar. */
export interface DnsResolver {
  txt(name: string): Promise<string[]>;
  a(name: string): Promise<string[]>;
  aaaa(name: string): Promise<string[]>;
}

export interface CustomDomainConfig {
  readonly cnameTarget: string | null;
  readonly ipv4: string | null;
  /** Domain custom yang sudah terdaftar di widget Turnstile (`19` §5). */
  readonly turnstileHostnames: readonly string[];
  readonly captchaActive: boolean;
  readonly resolver: DnsResolver;
}

const NO_RECORD = new Set(['ENOTFOUND', 'ENODATA']);

/** Resolver bawaan memakai resolver publik, bukan cache host. */
export function createDnsResolver(
  servers: readonly string[] = ['1.1.1.1', '8.8.8.8'],
): DnsResolver {
  const resolver = new Resolver({ timeout: 3000, tries: 2 });
  resolver.setServers([...servers]);
  const ask = async <T>(query: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await query();
    } catch (error) {
      if (NO_RECORD.has((error as { code?: string }).code ?? '')) return [];
      throw error;
    }
  };
  return {
    txt: async (name) =>
      (await ask(() => resolver.resolveTxt(name))).map((chunks) => chunks.join('')),
    a: (name) => ask(() => resolver.resolve4(name)),
    aaaa: (name) => ask(() => resolver.resolve6(name)),
  };
}

/**
 * `CUSTOM_DOMAIN_CNAME_TARGET`, `CUSTOM_DOMAIN_IPV4`, `TURNSTILE_HOSTNAMES` (`19` §8).
 * Kosong = tambah dan periksa domain ditolak; nilai yang salah = gagal start.
 */
export function readCustomDomainConfig(
  env: Record<string, string | undefined>,
  captchaActive: boolean,
): CustomDomainConfig {
  const ipv4 = (env['CUSTOM_DOMAIN_IPV4'] ?? '').trim();
  const cname = (env['CUSTOM_DOMAIN_CNAME_TARGET'] ?? '').trim().toLowerCase();
  if (ipv4 !== '' && isIP(ipv4) !== 4) {
    throw new Error('CUSTOM_DOMAIN_IPV4 harus alamat IPv4');
  }
  const hostname = (name: string, value: string): string => {
    const host = normalizeHost(value);
    if (host === null) throw new Error(`${name} berisi nama host tidak sah: ${value}`);
    return host;
  };
  return {
    ipv4: ipv4 === '' ? null : ipv4,
    cnameTarget: cname === '' ? null : hostname('CUSTOM_DOMAIN_CNAME_TARGET', cname),
    turnstileHostnames: (env['TURNSTILE_HOSTNAMES'] ?? '')
      .split(',')
      .map((h) => h.trim())
      .filter((h) => h !== '')
      .map((h) => hostname('TURNSTILE_HOSTNAMES', h)),
    captchaActive,
    resolver: createDnsResolver(),
  };
}

export function verificationRecordName(domain: string): string {
  return `_solva-verify.${domain}`;
}

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN_RE = new RegExp(`^(?=.{1,239}$)(?:${LABEL}\\.)+${LABEL}$`);

/** Nama host dalam bentuk simpan (punycode), atau `null` bila bukan nama host. */
function normalizeHost(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase().replace(/\.$/, '');
  // Karakter yang menandai URL, port, path, atau wildcard ditolak sebelum konversi IDN.
  if (raw === '' || /[\s/\\:*@?#%[\]]/.test(raw)) return null;
  const domain = domainToASCII(raw);
  if (!DOMAIN_RE.test(domain) || isIP(domain) !== 0) return null;
  if (/^\d+$/.test(domain.slice(domain.lastIndexOf('.') + 1))) return null;
  return domain;
}

/** Domain custom yang boleh ditambahkan: nama host di luar domain platform. */
export function parseCustomDomain(value: unknown): string | null {
  const domain = normalizeHost(value);
  if (domain === null) return null;
  if (domain === PLATFORM_DOMAIN || domain.endsWith(`.${PLATFORM_DOMAIN}`)) return null;
  return domain;
}

export type DnsCheck =
  | { readonly kind: 'OK' }
  | { readonly kind: 'FAIL'; readonly reason: DomainFailureReason }
  /** Resolver tidak menjawab: tidak boleh dihitung sebagai kegagalan (`19` §6). */
  | { readonly kind: 'NO_ANSWER' };

export async function checkDomainDns(
  resolver: DnsResolver,
  input: { domain: string; token: string; ipv4: string },
): Promise<DnsCheck> {
  try {
    const txt = await resolver.txt(verificationRecordName(input.domain));
    if (txt.length === 0) return { kind: 'FAIL', reason: 'TXT_MISSING' };
    if (!txt.includes(input.token)) return { kind: 'FAIL', reason: 'TXT_MISMATCH' };
    const [a, aaaa] = await Promise.all([resolver.a(input.domain), resolver.aaaa(input.domain)]);
    // Platform belum punya alamat IPv6: record AAAA apa pun menunjuk ke tempat lain.
    if (a.length === 0 || a.some((ip) => ip !== input.ipv4) || aaaa.length > 0) {
      return { kind: 'FAIL', reason: 'NOT_POINTED' };
    }
    return { kind: 'OK' };
  } catch {
    return { kind: 'NO_ANSWER' };
  }
}

export interface DnsRecord {
  readonly type: 'TXT' | 'CNAME' | 'A';
  readonly name: string;
  readonly value: string;
}

export interface StorefrontDomain {
  readonly id: string;
  readonly storefrontId: string;
  readonly domain: string;
  readonly domainType: 'PLATFORM_SUBDOMAIN' | 'CUSTOM';
  readonly status: DomainStatus;
  readonly isPrimary: boolean;
  readonly failureReason: DomainFailureReason | null;
  readonly lastCheckedAt: string | null;
  /** Record DNS yang harus dipasang; kosong untuk subdomain platform. */
  readonly dnsRecords: readonly DnsRecord[];
}

interface Row {
  id: string;
  storefront_id: string;
  domain: string;
  domain_type: 'PLATFORM_SUBDOMAIN' | 'CUSTOM';
  status: DomainStatus;
  is_primary: boolean;
  failure_reason: DomainFailureReason | null;
  last_checked_at: Date | null;
  verification_token: string | null;
}

const COLUMNS = `id, storefront_id, domain, domain_type, status, is_primary, failure_reason,
  last_checked_at, verification_token`;

function toDomain(r: Row, config: CustomDomainConfig): StorefrontDomain {
  const records: DnsRecord[] = [];
  if (r.domain_type === 'CUSTOM' && r.verification_token !== null) {
    records.push({
      type: 'TXT',
      name: verificationRecordName(r.domain),
      value: r.verification_token,
    });
    if (config.cnameTarget !== null) {
      records.push({ type: 'CNAME', name: r.domain, value: config.cnameTarget });
    }
    if (config.ipv4 !== null) records.push({ type: 'A', name: r.domain, value: config.ipv4 });
  }
  return {
    id: r.id,
    storefrontId: r.storefront_id,
    domain: r.domain,
    domainType: r.domain_type,
    status: r.status,
    isPrimary: r.is_primary,
    failureReason: r.failure_reason,
    lastCheckedAt: iso(r.last_checked_at),
    dnsRecords: records,
  };
}

async function load(
  tx: PoolClient,
  scope: CompanyScope,
  id: string,
  lock: '' | 'FOR UPDATE' = '',
): Promise<Row> {
  const { rows } = await tx.query<Row>(
    `SELECT ${COLUMNS} FROM storefront_domains
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3 ${lock}`,
    [scope.tenantId, scope.companyId, id.toLowerCase()],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new AppError('NOT_FOUND', 'Domain tidak ditemukan', scope.correlationId);
  }
  return row;
}

/** Kunci semua domain satu storefront, supaya pergantian domain utama tidak berselang-seling. */
export async function lockStorefrontDomains(tx: PoolClient, storefrontId: string): Promise<void> {
  await tx.query(
    `SELECT 1 FROM storefront_domains WHERE storefront_id = $1 ORDER BY id FOR UPDATE`,
    [storefrontId],
  );
}

const domainAudit = (r: Pick<Row, 'domain' | 'status'>) => ({
  domain: r.domain,
  status: r.status,
});

const changedEvent = (id: string, storefrontId: string): PendingEvent => ({
  eventName: 'storefront_domain.status_changed',
  aggregateType: 'storefront_domain',
  aggregateId: id,
  payload: { domainId: id, storefrontId },
});

/** Storefront publik company (order manual tidak punya domain). */
export function listDomainStorefronts(
  call: DomainCall,
): Promise<{ id: string; name: string; status: string }[]> {
  return runQuery(call, READ, async (tx) =>
    (await listCompanyStorefronts(tx))
      .filter((s) => s.kind === 'PUBLIC')
      .map(({ id, name, status }) => ({ id, name, status })),
  );
}

export function listDomains(
  call: DomainCall,
  config: CustomDomainConfig,
  input: { storefrontId?: string },
): Promise<StorefrontDomain[]> {
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const { rows } = await tx.query<Row>(
        `SELECT ${COLUMNS} FROM storefront_domains
          WHERE tenant_id = $1 AND company_id = $2 AND ($3::uuid IS NULL OR storefront_id = $3)
          ORDER BY storefront_id, domain_type DESC, domain`,
        [scope.tenantId, scope.companyId, input.storefrontId?.toLowerCase() ?? null],
      );
      return rows.map((r) => toDomain(r, config));
    },
    (errors) => checkUuid(errors, 'storefrontId', input.storefrontId, true),
  );
}

export function addDomain(
  call: DomainCall,
  config: CustomDomainConfig,
  input: { storefrontId: string; domain: string; idempotencyKey: string },
): Promise<StorefrontDomain> {
  const { idempotencyKey, ...payload } = input;
  const domain = parseCustomDomain(input.domain);
  return runMutation(
    call,
    {
      operation: 'storefront.domain.add',
      permission: MANAGE,
      idempotencyKey,
      payload,
      validate: (errors) => {
        checkUuid(errors, 'storefrontId', input.storefrontId);
        if (domain === null) {
          errors.add('domain', `Nama domain tidak sah; ${PLATFORM_DOMAIN} tidak dapat dipakai`);
        }
      },
    },
    async (tx, scope) => {
      if (config.ipv4 === null || config.cnameTarget === null) {
        throw new AppError(
          'INTEGRATION_NOT_CONFIGURED',
          'Domain custom belum disiapkan oleh pengelola platform',
          scope.correlationId,
        );
      }
      const storefrontId = input.storefrontId.toLowerCase();
      const store = await tx.query(
        `SELECT 1 FROM storefronts
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3 AND kind = 'PUBLIC'
          FOR UPDATE`,
        [scope.tenantId, scope.companyId, storefrontId],
      );
      if (!store.rowCount) {
        throw new AppError('NOT_FOUND', 'Storefront tidak ditemukan', scope.correlationId);
      }
      const custom = await tx.query(
        `SELECT 1 FROM storefront_domains WHERE storefront_id = $1 AND domain_type = 'CUSTOM'`,
        [storefrontId],
      );
      if (custom.rowCount) {
        throw new AppError('CONFLICT', 'Toko ini sudah punya domain custom', scope.correlationId);
      }
      const id = uuidv7();
      await tx.query(
        `INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain,
            domain_type, status, verification_token, verification_started_at, created_by)
         VALUES ($1, $2, $3, $4, $5, 'CUSTOM', 'PENDING_VERIFICATION', $6, now(), $7)`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          storefrontId,
          domain,
          randomBytes(32).toString('base64url'),
          scope.userId,
        ],
      );
      const row = await load(tx, scope, id);
      await auditStaff(
        tx,
        scope,
        'storefront.domain.add',
        { type: 'storefront_domain', id },
        { after: domainAudit(row) },
      );
      return { result: toDomain(row, config) };
    },
  );
}

/**
 * Terapkan hasil cek DNS pada domain `PENDING_VERIFICATION` (baris sudah dikunci). Lolos →
 * `VERIFIED`; domain sudah dipegang toko lain → `IN_USE`; 7 hari tanpa lolos → `FAILED`.
 * Mengembalikan status baru.
 */
export async function applyDomainCheck(
  tx: PoolClient,
  domainId: string,
  check: DnsCheck,
): Promise<DomainStatus> {
  let reason: DomainFailureReason | null = check.kind === 'FAIL' ? check.reason : null;
  if (check.kind === 'OK') {
    // Index unik parsial menolak domain yang sudah VERIFIED/ACTIVE di toko lain (termasuk
    // tenant lain, yang tidak terlihat lewat RLS).
    await tx.query('SAVEPOINT claim_domain');
    try {
      await tx.query(
        `UPDATE storefront_domains
            SET status = 'VERIFIED', verified_at = now(), last_verified_at = now(),
                failure_reason = NULL, consecutive_verification_failures = 0, updated_at = now()
          WHERE id = $1`,
        [domainId],
      );
      await tx.query('RELEASE SAVEPOINT claim_domain');
      return 'VERIFIED';
    } catch (error) {
      if ((error as { code?: string }).code !== '23505') throw error;
      await tx.query('ROLLBACK TO SAVEPOINT claim_domain');
      reason = 'IN_USE';
    }
  }
  const { rows } = await tx.query<{ status: DomainStatus }>(
    `UPDATE storefront_domains
        SET failure_reason = coalesce($2, failure_reason),
            status = CASE WHEN verification_started_at <= now() - make_interval(days => $3)
                          THEN 'FAILED' ELSE status END,
            updated_at = now()
      WHERE id = $1 RETURNING status`,
    [domainId, reason, DOMAIN_VERIFICATION_DAYS],
  );
  return (rows[0] as { status: DomainStatus }).status;
}

/** "Periksa sekarang": paling sering sekali per menit per domain (`19` §3, §3.1). */
export async function verifyDomain(
  call: DomainCall,
  config: CustomDomainConfig,
  input: { domainId: string },
): Promise<StorefrontDomain> {
  const scope = requireCompanyScope(call.ctx);
  requirePermission(call.ctx, MANAGE);
  if (typeof input.domainId !== 'string' || !/^[0-9a-f-]{36}$/i.test(input.domainId)) {
    throw new AppError('NOT_FOUND', 'Domain tidak ditemukan', scope.correlationId);
  }
  const ipv4 = config.ipv4;
  if (ipv4 === null) {
    throw new AppError(
      'INTEGRATION_NOT_CONFIGURED',
      'Domain custom belum disiapkan oleh pengelola platform',
      scope.correlationId,
    );
  }
  try {
    const claimed = await withResolvedContext(call.pool, call.ctx, async (tx) => {
      const row = await load(tx, scope, input.domainId, 'FOR UPDATE');
      if (row.status === 'VERIFIED' || row.status === 'ACTIVE' || row.domain_type !== 'CUSTOM') {
        throw new AppError(
          'INVALID_STATE_TRANSITION',
          'Domain ini sudah terverifikasi',
          scope.correlationId,
        );
      }
      const recent = await tx.query(
        `SELECT 1 FROM storefront_domains
          WHERE id = $1 AND last_checked_at > now() - make_interval(secs => $2)`,
        [row.id, DOMAIN_CHECK_INTERVAL_SECONDS],
      );
      if (recent.rowCount) {
        throw new AppError(
          'RATE_LIMITED',
          'Tunggu satu menit sebelum memeriksa lagi',
          scope.correlationId,
        );
      }
      const retry = row.status !== 'PENDING_VERIFICATION';
      await tx.query(
        `UPDATE storefront_domains
            SET last_checked_at = now(), updated_at = now(),
                status = 'PENDING_VERIFICATION',
                verification_started_at = CASE WHEN $2 THEN now()
                                               ELSE coalesce(verification_started_at, now()) END,
                verified_at = NULL, activated_at = NULL, last_failure_counted_on = NULL,
                consecutive_verification_failures = 0,
                failure_reason = CASE WHEN $2 THEN NULL ELSE failure_reason END
          WHERE id = $1`,
        [row.id, retry],
      );
      return row;
    });
    const check = await checkDomainDns(config.resolver, {
      domain: claimed.domain,
      token: claimed.verification_token ?? '',
      ipv4,
    });
    return await withResolvedContext(call.pool, call.ctx, async (tx) => {
      const row = await load(tx, scope, claimed.id, 'FOR UPDATE');
      // Sudah dipindahkan proses lain (job) selagi DNS ditanya: biarkan.
      if (row.status !== 'PENDING_VERIFICATION') return toDomain(row, config);
      await applyDomainCheck(tx, row.id, check);
      const after = await load(tx, scope, row.id);
      await auditStaff(
        tx,
        scope,
        'storefront.domain.verify',
        { type: 'storefront_domain', id: row.id },
        { before: domainAudit(claimed), after: domainAudit(after) },
      );
      return toDomain(after, config);
    });
  } catch (error) {
    return mapDatabaseError(error, scope.correlationId);
  }
}

/** Subdomain platform menjadi utama lagi (domain custom utama dicabut). */
export async function promotePlatformDomain(tx: PoolClient, storefrontId: string): Promise<void> {
  await tx.query(
    `UPDATE storefront_domains SET is_primary = true, updated_at = now()
      WHERE id = (SELECT id FROM storefront_domains
                   WHERE storefront_id = $1 AND domain_type = 'PLATFORM_SUBDOMAIN'
                     AND status = 'ACTIVE'
                   ORDER BY domain LIMIT 1)`,
    [storefrontId],
  );
}

export function setPrimaryDomain(
  call: DomainCall,
  config: CustomDomainConfig,
  input: { domainId: string; idempotencyKey: string },
): Promise<StorefrontDomain> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'storefront.domain.setPrimary',
      permission: MANAGE,
      idempotencyKey,
      payload,
      validate: (errors) => checkUuid(errors, 'domainId', input.domainId),
    },
    async (tx, scope) => {
      const target = await load(tx, scope, input.domainId);
      await lockStorefrontDomains(tx, target.storefront_id);
      const row = await load(tx, scope, target.id);
      if (row.status !== 'ACTIVE') {
        throw new AppError(
          'INVALID_STATE_TRANSITION',
          'Hanya domain aktif yang dapat menjadi domain utama',
          scope.correlationId,
        );
      }
      if (row.is_primary) return { result: toDomain(row, config) };
      if (
        row.domain_type === 'CUSTOM' &&
        config.captchaActive &&
        !config.turnstileHostnames.includes(row.domain)
      ) {
        throw new AppError(
          'CONFLICT',
          'Domain belum terdaftar untuk captcha; hubungi pengelola platform',
          scope.correlationId,
        );
      }
      await tx.query(
        `UPDATE storefront_domains SET is_primary = false, updated_at = now()
          WHERE storefront_id = $1 AND is_primary`,
        [row.storefront_id],
      );
      await tx.query(
        `UPDATE storefront_domains SET is_primary = true, updated_at = now() WHERE id = $1`,
        [row.id],
      );
      const after = await load(tx, scope, row.id);
      await auditStaff(
        tx,
        scope,
        'storefront.domain.set_primary',
        { type: 'storefront_domain', id: row.id },
        { after: domainAudit(after) },
      );
      return {
        result: toDomain(after, config),
        events: [changedEvent(row.id, row.storefront_id)],
      };
    },
  );
}

export function removeDomain(
  call: DomainCall,
  input: { domainId: string; idempotencyKey: string },
): Promise<{ removed: true }> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'storefront.domain.remove',
      permission: MANAGE,
      idempotencyKey,
      payload,
      validate: (errors) => checkUuid(errors, 'domainId', input.domainId),
    },
    async (tx, scope) => {
      const target = await load(tx, scope, input.domainId);
      await lockStorefrontDomains(tx, target.storefront_id);
      const row = await load(tx, scope, target.id);
      if (row.domain_type !== 'CUSTOM') {
        throw new AppError(
          'INVALID_STATE_TRANSITION',
          'Subdomain platform tidak dapat dihapus',
          scope.correlationId,
        );
      }
      await tx.query(`DELETE FROM storefront_domains WHERE id = $1`, [row.id]);
      if (row.is_primary) await promotePlatformDomain(tx, row.storefront_id);
      await auditStaff(
        tx,
        scope,
        'storefront.domain.remove',
        { type: 'storefront_domain', id: row.id },
        { before: domainAudit(row) },
      );
      return {
        result: { removed: true as const },
        events: [changedEvent(row.id, row.storefront_id)],
      };
    },
  );
}
