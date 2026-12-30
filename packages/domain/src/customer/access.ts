/**
 * Permintaan tautan aktivasi dan atur ulang — modul Customer, kontrak R1a `18` §3.1, §3.2,
 * §4.1.
 *
 * Jawaban, status, dan pekerjaan sama untuk setiap email: keberadaan akun baru diperiksa
 * worker. Batas per email dihitung dari `customer_access_requests` (tahan restart);
 * permintaan yang melewati batas tidak disimpan, sehingga tidak memperpanjang batas orang
 * lain.
 */
import { createHash, createHmac } from 'node:crypto';
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';
import { withTenantContext } from '@solva/db';
import type { Pool } from 'pg';
import { forEachCompany } from '../jobs/scheduled.js';
import type { CompanyRef, JobReport } from '../jobs/scheduled.js';
import { appendEvent } from '../outbox/outbox.js';
import { withStorefrontWriteContext } from '../storefront/sites.js';
import type { CheckoutSecrets } from '../order/secrets.js';
import type { StorefrontCall } from '../storefront/storefront.js';
import { normalizeEmail } from './accounts.js';

export const ACCESS_TTL_HOURS = 24;
export const ACCESS_RESET_TTL_MINUTES = 60;
export const ACCESS_RETENTION_DAYS = 7;
export const ACCESS_LIMITS = {
  emailClientPerHour: 3,
  emailClientPerDay: 5,
  emailPerDay: 20,
  storefrontPerHour: 200,
} as const;

export const ACCESS_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Email ternormalisasi yang sah, atau `null`. */
export function customerEmailOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const email = normalizeEmail(raw);
  return email.length >= 3 && email.length <= 254 && EMAIL_RE.test(email) ? email : null;
}

/** Token tautan (`18` §3.2): diturunkan, tidak disimpan. */
export function customerAccessToken(
  secrets: CheckoutSecrets,
  input: { tenantId: string; requestId: string },
): string {
  return createHmac('sha256', secrets.orderTokenKey)
    .update(`customer-access:${input.tenantId}:${input.requestId.toLowerCase()}`, 'utf8')
    .digest('base64url');
}

export const hashAccessToken = (token: string): Buffer =>
  createHash('sha256').update(token, 'utf8').digest();

/** Kunci per email per company (`18` §3.1, §4.1), sampai akhir transaksi. */
export async function lockCustomerEmail(tx: PoolClient, email: string): Promise<void> {
  await tx.query(
    `SELECT pg_advisory_xact_lock(hashtextextended(
       'customer-email:' || current_setting('app.tenant_id', true) || ':'
       || current_setting('app.company_id', true) || ':' || $1, 0))`,
    [email],
  );
}

export interface RequestAccessCall extends StorefrontCall {
  readonly secrets: CheckoutSecrets;
  readonly clientIp: string;
}

/** Simpan permintaan + event, atau diam bila batas email tercapai (`18` §4.1). */
export async function createAccessRequest(call: RequestAccessCall, email: string): Promise<void> {
  const { tenantId, companyId, storefrontId } = call.site;
  const clientHash = createHmac('sha256', call.secrets.identityKey)
    .update(`customer-access:ip:${tenantId}:${call.clientIp}`, 'utf8')
    .digest();
  await withStorefrontWriteContext(call.pool, call.site, call.correlationId, async (tx) => {
    await lockCustomerEmail(tx, email);
    const { rows } = await tx.query<{ hour: string; day: string; all_day: string; store: string }>(
      `SELECT
         (SELECT count(*) FROM customer_access_requests WHERE email_normalized = $1
            AND client_hash = $2 AND created_at > now() - interval '1 hour') AS hour,
         (SELECT count(*) FROM customer_access_requests WHERE email_normalized = $1
            AND client_hash = $2 AND created_at > now() - interval '1 day') AS day,
         (SELECT count(*) FROM customer_access_requests WHERE email_normalized = $1
            AND created_at > now() - interval '1 day') AS all_day,
         (SELECT count(*) FROM customer_access_requests WHERE storefront_id = $3
            AND created_at > now() - interval '1 hour') AS store`,
      [email, clientHash, storefrontId],
    );
    const seen = rows[0] as { hour: string; day: string; all_day: string; store: string };
    if (
      Number(seen.hour) >= ACCESS_LIMITS.emailClientPerHour ||
      Number(seen.day) >= ACCESS_LIMITS.emailClientPerDay ||
      Number(seen.all_day) >= ACCESS_LIMITS.emailPerDay
    ) {
      return;
    }
    if (Number(seen.store) >= ACCESS_LIMITS.storefrontPerHour) {
      process.stderr.write(
        `[${call.correlationId}] customer.access: batas email per toko tercapai (storefront ${storefrontId})\n`,
      );
      return;
    }
    const id = uuidv7();
    const token = customerAccessToken(call.secrets, { tenantId, requestId: id });
    await tx.query(
      `INSERT INTO customer_access_requests (id, tenant_id, company_id, storefront_id,
          email_normalized, client_hash, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(hours => $8))`,
      [
        id,
        tenantId,
        companyId,
        storefrontId,
        email,
        clientHash,
        hashAccessToken(token),
        ACCESS_TTL_HOURS,
      ],
    );
    await appendEvent(tx, {
      eventId: uuidv7(),
      eventName: 'customer.access_requested',
      occurredAt: new Date(),
      tenantId,
      companyId,
      aggregateType: 'customer_access_request',
      aggregateId: id,
      correlationId: call.correlationId,
      actor: { type: 'SYSTEM', id: null },
      payload: { requestId: id },
    });
  });
}

export interface AccessRequest {
  readonly id: string;
  readonly email: string;
}

/** Permintaan yang masih berlaku untuk token di storefront ini; `null` bila tidak. */
export async function findAccessRequest(
  tx: PoolClient,
  input: { token: unknown; storefrontId: string; lock?: boolean },
): Promise<AccessRequest | null> {
  if (typeof input.token !== 'string' || !ACCESS_TOKEN_RE.test(input.token)) return null;
  const { rows } = await tx.query<{ id: string; email_normalized: string }>(
    `SELECT id, email_normalized FROM customer_access_requests
      WHERE token_hash = $1 AND storefront_id = $2 AND used_at IS NULL AND expires_at > now()
      ${input.lock === true ? 'FOR UPDATE' : ''}`,
    [hashAccessToken(input.token), input.storefrontId],
  );
  const row = rows[0];
  return row === undefined ? null : { id: row.id, email: row.email_normalized };
}

/** Matikan semua permintaan email ini di seluruh toko company (`18` §3.2). */
export async function consumeAccessRequests(tx: PoolClient, email: string): Promise<void> {
  await tx.query(
    `UPDATE customer_access_requests SET used_at = now()
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND email_normalized = $1 AND used_at IS NULL`,
    [email],
  );
}

/** Job harian (`18` §2): hapus permintaan 7 hari sesudah dibuat. Konteks company (RLS). */
export async function pruneAccessRequests(tx: PoolClient): Promise<number> {
  const res = await tx.query(
    `DELETE FROM customer_access_requests
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND created_at < now() - make_interval(days => $1)`,
    [ACCESS_RETENTION_DAYS],
  );
  return res.rowCount ?? 0;
}

export interface AccessMail {
  readonly email: string;
  readonly storefrontId: string;
  /** Belum dipakai dan belum kedaluwarsa. */
  readonly live: boolean;
  readonly registered: boolean;
}

/** Penerima tautan dibaca dari permintaannya: customer mungkin belum ada (`18` §7). */
export async function getAccessMail(tx: PoolClient, requestId: string): Promise<AccessMail | null> {
  const { rows } = await tx.query<{
    email_normalized: string;
    storefront_id: string;
    live: boolean;
    registered: boolean;
  }>(
    `SELECT r.email_normalized, r.storefront_id,
            r.used_at IS NULL AND r.expires_at > now() AS live,
            EXISTS (SELECT 1 FROM customer_accounts a
                     WHERE a.company_id = r.company_id AND a.email_normalized = r.email_normalized
                       AND a.kind = 'REGISTERED') AS registered
       FROM customer_access_requests r WHERE r.id = $1`,
    [requestId],
  );
  const row = rows[0];
  return row === undefined
    ? null
    : {
        email: row.email_normalized,
        storefrontId: row.storefront_id,
        live: row.live,
        registered: row.registered,
      };
}

/** Tautan atur ulang berlaku 60 menit sejak diminta (`18` §3.1). */
export async function shortenAccessForReset(tx: PoolClient, requestId: string): Promise<void> {
  await tx.query(
    `UPDATE customer_access_requests
        SET expires_at = LEAST(expires_at, created_at + make_interval(mins => $2))
      WHERE id = $1`,
    [requestId, ACCESS_RESET_TTL_MINUTES],
  );
}

export function runAccessRequestPruneJob(
  pool: Pool,
  options: { onError?: (company: CompanyRef, error: unknown) => void } = {},
): Promise<JobReport> {
  return forEachCompany(
    pool,
    (c) =>
      withTenantContext(
        pool,
        { tenantId: c.tenantId, companyId: c.companyId },
        pruneAccessRequests,
      ),
    options.onError,
  );
}
