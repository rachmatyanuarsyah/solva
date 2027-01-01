/**
 * Job domain custom di worker — kontrak R1a `19` §3, §4, §6 (FR-022).
 *
 * Verifikasi (domain menunggu), aktivasi (probe sertifikat), dan verifikasi ulang harian.
 * Panggilan DNS dan TLS berjalan di luar transaksi; hasilnya diterapkan dengan `UPDATE`
 * bersyarat, sehingga beberapa worker boleh berjalan bersamaan.
 */
import { connect } from 'node:tls';
import type { Pool, PoolClient } from 'pg';
import { withTenantContext } from '@solva/db';
import { uuidv7 } from '@solva/shared';
import { writeAudit } from '../audit/audit.js';
import { SYSTEM_ACTOR_ID, forEachCompany } from '../jobs/scheduled.js';
import type { CompanyRef, JobReport } from '../jobs/scheduled.js';
import { appendEvent } from '../outbox/outbox.js';
import type { EventName } from '../outbox/outbox.js';
import {
  applyDomainCheck,
  checkDomainDns,
  lockStorefrontDomains,
  promotePlatformDomain,
} from './domains.js';
import type { CustomDomainConfig, DomainStatus } from './domains.js';

/** Jeda antar percobaan sertifikat per domain (batas kegagalan validasi Let's Encrypt). */
export const TLS_RETRY_SECONDS = 60 * 60;
/** Kegagalan harian berturut-turut sebelum domain dinonaktifkan (`19` §6). */
export const DOMAIN_DISABLE_FAILURES = 7;
const TLS_TIMEOUT_MS = 30_000;

/**
 * Probe sertifikat: `ip` selalu alamat platform, `servername` domain tenant. Domain tidak
 * pernah diresolusi, sehingga tidak dapat mengarahkan koneksi ke jaringan internal [K].
 */
export type TlsProbe = (target: { ip: string; servername: string }) => Promise<boolean>;

export function createTlsProbe(
  options: { port?: number; ca?: string; timeoutMs?: number } = {},
): TlsProbe {
  return ({ ip, servername }) =>
    new Promise<boolean>((resolve) => {
      // `rejectUnauthorized` memeriksa rantai dan kecocokan nama terhadap `servername`.
      const socket = connect({
        host: ip,
        port: options.port ?? 443,
        servername,
        rejectUnauthorized: true,
        ...(options.ca === undefined ? {} : { ca: options.ca }),
      });
      const done = (ok: boolean): void => {
        clearTimeout(timer);
        socket.destroy();
        resolve(ok);
      };
      // Batas waktu keseluruhan, bukan batas diam soket.
      const timer = setTimeout(() => done(false), options.timeoutMs ?? TLS_TIMEOUT_MS);
      socket.once('secureConnect', () => done(socket.authorized));
      socket.on('error', () => done(false));
    });
}

interface JobDomain {
  readonly id: string;
  readonly storefront_id: string;
  readonly domain: string;
  readonly verification_token: string | null;
}

const JOB_COLUMNS = 'id, storefront_id, domain, verification_token';

export interface DomainJobOptions {
  readonly onError?: (company: CompanyRef, error: unknown) => void;
  readonly signal?: AbortSignal;
}

const inCompany = <T>(pool: Pool, c: CompanyRef, fn: (tx: PoolClient) => Promise<T>): Promise<T> =>
  withTenantContext(pool, { tenantId: c.tenantId, companyId: c.companyId }, fn);

async function record(
  tx: PoolClient,
  c: CompanyRef,
  d: JobDomain,
  before: DomainStatus,
  after: DomainStatus,
): Promise<void> {
  await writeAudit(tx, {
    tenantId: c.tenantId,
    companyId: c.companyId,
    actorType: 'SYSTEM',
    actorId: SYSTEM_ACTOR_ID,
    action: 'storefront.domain.status_changed',
    resourceType: 'storefront_domain',
    resourceId: d.id,
    before: { domain: d.domain, status: before },
    after: { domain: d.domain, status: after },
    correlationId: uuidv7(),
  });
}

async function emit(
  tx: PoolClient,
  c: CompanyRef,
  d: JobDomain,
  eventName: EventName,
  status: DomainStatus,
): Promise<void> {
  await appendEvent(tx, {
    eventId: uuidv7(),
    eventName,
    occurredAt: new Date(),
    tenantId: c.tenantId,
    companyId: c.companyId,
    aggregateType: 'storefront_domain',
    aggregateId: d.id,
    correlationId: uuidv7(),
    actor: { type: 'SYSTEM', id: SYSTEM_ACTOR_ID },
    payload: { domainId: d.id, storefrontId: d.storefront_id, domain: d.domain, status },
  });
}

/** Domain `PENDING_VERIFICATION`: periksa DNS; lolos → `VERIFIED`, 7 hari → `FAILED`. */
export function runDomainVerifyJob(
  pool: Pool,
  config: CustomDomainConfig & { ipv4: string },
  options: DomainJobOptions = {},
): Promise<JobReport> {
  return forEachCompany(
    pool,
    async (c) => {
      let processed = 0;
      // Satu per satu supaya yang belum diperiksa tidak terkena batas satu menit tombol.
      // `after` mencegah domain yang sama terambil lagi bila satu putaran lebih dari semenit.
      let after = '00000000-0000-0000-0000-000000000000';
      for (;;) {
        if (options.signal?.aborted) break;
        // Klaim lewat `last_checked_at`: yang baru diperiksa (tombol atau worker lain) dilewati.
        const { rows } = await inCompany(pool, c, (tx) =>
          tx.query<JobDomain>(
            `UPDATE storefront_domains SET last_checked_at = now(), updated_at = now()
              WHERE id = (SELECT id FROM storefront_domains
                           WHERE company_id = $1 AND domain_type = 'CUSTOM'
                             AND status = 'PENDING_VERIFICATION' AND id > $2
                             AND (last_checked_at IS NULL
                                  OR last_checked_at <= now() - interval '1 minute')
                           ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
              RETURNING ${JOB_COLUMNS}`,
            [c.companyId, after],
          ),
        );
        const d = rows[0];
        if (d === undefined) break;
        after = d.id;
        const check = await checkDomainDns(config.resolver, {
          domain: d.domain,
          token: d.verification_token ?? '',
          ipv4: config.ipv4,
        });
        await inCompany(pool, c, async (tx) => {
          const locked = await tx.query(
            `SELECT 1 FROM storefront_domains
              WHERE id = $1 AND status = 'PENDING_VERIFICATION' FOR UPDATE`,
            [d.id],
          );
          if (!locked.rowCount) return;
          const status = await applyDomainCheck(tx, d.id, check);
          if (status !== 'PENDING_VERIFICATION') {
            await record(tx, c, d, 'PENDING_VERIFICATION', status);
          }
        });
        processed += 1;
      }
      return processed;
    },
    options.onError,
  );
}

/** Domain `VERIFIED`: picu penerbitan sertifikat; sah → `ACTIVE`, gagal → `TLS_FAILED`. */
export function runDomainActivationJob(
  pool: Pool,
  config: CustomDomainConfig & { ipv4: string },
  probe: TlsProbe,
  options: DomainJobOptions = {},
): Promise<JobReport> {
  return forEachCompany(
    pool,
    async (c) => {
      let processed = 0;
      // Satu per satu: klaim yang belum sempat dicoba tidak tertahan satu jam.
      for (;;) {
        if (options.signal?.aborted) break;
        const { rows } = await inCompany(pool, c, (tx) =>
          tx.query<JobDomain>(
            `UPDATE storefront_domains SET last_tls_attempt_at = now(), updated_at = now()
              WHERE id = (SELECT id FROM storefront_domains
                           WHERE company_id = $1 AND domain_type = 'CUSTOM' AND status = 'VERIFIED'
                             AND (last_tls_attempt_at IS NULL
                                  OR last_tls_attempt_at <= now() - make_interval(secs => $2))
                           ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
              RETURNING ${JOB_COLUMNS}`,
            [c.companyId, TLS_RETRY_SECONDS],
          ),
        );
        const d = rows[0];
        if (d === undefined) break;
        const ok = await probe({ ip: config.ipv4, servername: d.domain });
        await inCompany(pool, c, async (tx) => {
          if (!ok) {
            await tx.query(
              `UPDATE storefront_domains SET failure_reason = 'TLS_FAILED', updated_at = now()
                WHERE id = $1 AND status = 'VERIFIED'`,
              [d.id],
            );
            return;
          }
          const activated = await tx.query(
            `UPDATE storefront_domains
                SET status = 'ACTIVE', activated_at = now(), failure_reason = NULL,
                    updated_at = now()
              WHERE id = $1 AND status = 'VERIFIED'`,
            [d.id],
          );
          if (!activated.rowCount) return;
          await record(tx, c, d, 'VERIFIED', 'ACTIVE');
          await emit(tx, c, d, 'storefront_domain.status_changed', 'ACTIVE');
        });
        processed += 1;
      }
      return processed;
    },
    options.onError,
  );
}

export interface ReverifyOptions extends DomainJobOptions {
  /** Domain custom utama yang tidak ada di `TURNSTILE_HOSTNAMES` selagi captcha aktif. */
  readonly onUnregisteredPrimary?: (company: CompanyRef, domain: string) => void;
}

/**
 * Verifikasi ulang harian domain `VERIFIED`/`ACTIVE`. Gagal dihitung paling banyak sekali per
 * tanggal (UTC); resolver yang tidak menjawab tidak dihitung; tujuh kali → `DISABLED` [K].
 */
export function runDomainReverifyJob(
  pool: Pool,
  config: CustomDomainConfig & { ipv4: string },
  options: ReverifyOptions = {},
): Promise<JobReport> {
  return forEachCompany(
    pool,
    async (c) => {
      const { rows } = await inCompany(pool, c, (tx) =>
        tx.query<JobDomain & { is_primary: boolean }>(
          `SELECT ${JOB_COLUMNS}, is_primary FROM storefront_domains
            WHERE company_id = $1 AND domain_type = 'CUSTOM' AND status IN ('VERIFIED', 'ACTIVE')
            ORDER BY id`,
          [c.companyId],
        ),
      );
      let processed = 0;
      for (const d of rows) {
        if (options.signal?.aborted) break;
        if (d.is_primary && config.captchaActive && !config.turnstileHostnames.includes(d.domain)) {
          options.onUnregisteredPrimary?.(c, d.domain);
        }
        const check = await checkDomainDns(config.resolver, {
          domain: d.domain,
          token: d.verification_token ?? '',
          ipv4: config.ipv4,
        });
        if (check.kind === 'NO_ANSWER') continue;
        await inCompany(pool, c, async (tx) => {
          if (check.kind === 'OK') {
            // `TLS_FAILED` milik job aktivasi; hanya alasan DNS yang dibersihkan.
            await tx.query(
              `UPDATE storefront_domains
                  SET consecutive_verification_failures = 0, last_checked_at = now(),
                      last_verified_at = now(),
                      failure_reason = CASE WHEN failure_reason = 'TLS_FAILED'
                                            THEN failure_reason END,
                      updated_at = now()
                WHERE id = $1 AND status IN ('VERIFIED', 'ACTIVE')`,
              [d.id],
            );
            return;
          }
          // Urutan kunci sama dengan setPrimary/remove.
          await lockStorefrontDomains(tx, d.storefront_id);
          const counted = await tx.query<{ failures: number; status: DomainStatus }>(
            `UPDATE storefront_domains
                SET consecutive_verification_failures = consecutive_verification_failures + 1,
                    last_failure_counted_on = (now() AT TIME ZONE 'UTC')::date,
                    last_checked_at = now(), failure_reason = $2, updated_at = now()
              WHERE id = $1 AND status IN ('VERIFIED', 'ACTIVE')
                AND last_failure_counted_on IS DISTINCT FROM (now() AT TIME ZONE 'UTC')::date
              RETURNING consecutive_verification_failures AS failures, status`,
            [d.id, check.reason],
          );
          const row = counted.rows[0];
          if (row === undefined) return;
          if (row.failures === 1) {
            await emit(tx, c, d, 'storefront_domain.check_failed', row.status);
          }
          if (row.failures < DOMAIN_DISABLE_FAILURES) return;
          const primary = await tx.query<{ is_primary: boolean }>(
            `SELECT is_primary FROM storefront_domains WHERE id = $1`,
            [d.id],
          );
          await tx.query(
            `UPDATE storefront_domains SET status = 'DISABLED', is_primary = false,
                    updated_at = now() WHERE id = $1`,
            [d.id],
          );
          if (primary.rows[0]?.is_primary) await promotePlatformDomain(tx, d.storefront_id);
          await record(tx, c, d, row.status, 'DISABLED');
          await emit(tx, c, d, 'storefront_domain.status_changed', 'DISABLED');
        });
        processed += 1;
      }
      return processed;
    },
    options.onError,
  );
}

/** Jawaban `ask` Caddy (ADR-0050): hanya boolean, tanpa konteks tenant. */
export async function isTlsIssuanceAllowed(pool: Pool, host: string): Promise<boolean> {
  const { rows } = await pool.query<{ allowed: boolean }>(
    `SELECT storefront_domain_tls_allowed($1) AS allowed`,
    [host],
  );
  return rows[0]?.allowed === true;
}
