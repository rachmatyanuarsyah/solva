/**
 * Sesi customer — modul Identity, kontrak R1a `18` §1, §4 (ADR-028).
 *
 * Tiga fungsi di dalam transaksi pemanggil (RLS tenant/company storefront): membuat,
 * membaca, mencabut. Token acak 32 byte; database hanya menyimpan SHA-256-nya. Fungsi
 * sesi staf tidak berubah.
 */
import { randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';
import { hashToken } from './identity.js';

export const CUSTOMER_SESSION_TTL_DAYS = 30;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export interface CustomerSession {
  readonly id: string;
  readonly customerAccountId: string;
}

export async function createCustomerSession(
  tx: PoolClient,
  input: { customerAccountId: string; storefrontId: string },
): Promise<{ id: string; token: string }> {
  const id = uuidv7();
  const token = randomBytes(32).toString('base64url');
  await tx.query(
    `INSERT INTO sessions (id, audience, tenant_id, company_id, storefront_id,
        customer_account_id, token_hash, csrf_secret_hash, expires_at)
     VALUES ($1, 'CUSTOMER', nullif(current_setting('app.tenant_id', true), '')::uuid,
             nullif(current_setting('app.company_id', true), '')::uuid, $2, $3, $4, $5,
             now() + make_interval(days => $6))`,
    [
      id,
      input.storefrontId,
      input.customerAccountId,
      hashToken(token),
      hashToken(randomBytes(32).toString('base64url')),
      CUSTOMER_SESSION_TTL_DAYS,
    ],
  );
  return { id, token };
}

/** Sesi sah untuk storefront ini; `null` untuk token apa pun yang tidak berlaku. */
export async function findCustomerSession(
  tx: PoolClient,
  input: { token: string; storefrontId: string },
): Promise<CustomerSession | null> {
  if (!TOKEN_RE.test(input.token)) return null;
  const { rows } = await tx.query<{ id: string; customer_account_id: string }>(
    `SELECT id, customer_account_id FROM sessions
      WHERE token_hash = $1 AND audience = 'CUSTOMER' AND storefront_id = $2
        AND revoked_at IS NULL AND expires_at > now()`,
    [hashToken(input.token), input.storefrontId],
  );
  const row = rows[0];
  return row === undefined ? null : { id: row.id, customerAccountId: row.customer_account_id };
}

/** Cabut sesi akun: satu (`onlyId`), semua, atau semua selain `exceptId`. */
export async function revokeCustomerSessions(
  tx: PoolClient,
  input: { customerAccountId: string; reason: string; onlyId?: string; exceptId?: string },
): Promise<number> {
  const res = await tx.query(
    `UPDATE sessions SET revoked_at = now(), revoked_reason = $2, updated_at = now()
      WHERE customer_account_id = $1 AND revoked_at IS NULL
        AND ($3::uuid IS NULL OR id = $3) AND ($4::uuid IS NULL OR id <> $4)`,
    [input.customerAccountId, input.reason, input.onlyId ?? null, input.exceptId ?? null],
  );
  return res.rowCount ?? 0;
}
