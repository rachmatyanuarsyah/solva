/**
 * Penyimpanan secret TOTP terenkripsi — ADR-0044 (menutup DEF-41).
 *
 * AES-256-GCM. Kunci 32 byte dari `MFA_SECRET_KEY` (base64), disuntikkan lewat
 * `AuthDeps.mfaSecretKey` — tidak pernah dibaca dari database atau repo.
 * Tanpa kunci, enrolment dan verifikasi TOTP gagal TERTUTUP dengan error
 * eksplisit: lebih baik konfigurasi yang kurang terlihat sebagai error, daripada
 * terlihat seperti kode TOTP yang salah.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { TotpSecret } from './totp.js';

export const MFA_KEY_VERSION = 1;

export class MfaKeyUnavailableError extends Error {
  readonly code = 'MFA_KEY_UNAVAILABLE' as const;

  constructor() {
    super('MFA_SECRET_KEY belum disetel (32 byte, base64) — TOTP tidak dapat dipakai');
    this.name = 'MfaKeyUnavailableError';
  }
}

/** Parse `MFA_SECRET_KEY`. Mengembalikan undefined bila kosong; melempar bila salah bentuk. */
export function parseMfaSecretKey(raw: string | undefined): Buffer | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const key = Buffer.from(raw.trim(), 'base64');
  if (key.length !== 32) {
    throw new Error('MFA_SECRET_KEY harus 32 byte dalam base64');
  }
  return key;
}

function requireKey(key: Buffer | undefined): Buffer {
  if (key === undefined || key.length !== 32) throw new MfaKeyUnavailableError();
  return key;
}

/** Simpan (atau ganti) secret TOTP user. Dipanggil di dalam transaksi enrolment. */
export async function storeTotpSecret(
  client: PoolClient,
  key: Buffer | undefined,
  userId: string,
  secret: TotpSecret,
): Promise<void> {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', requireKey(key), nonce);
  // AAD = user id: ciphertext milik user A tidak dapat dipindah ke baris user B.
  cipher.setAAD(Buffer.from(userId, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(secret.reveal()), cipher.final()]);
  const authTag = cipher.getAuthTag();
  await client.query(
    `INSERT INTO user_mfa_totp_secrets
       (user_id, secret_ciphertext, nonce, auth_tag, key_version, created_at, confirmed_at)
     VALUES ($1, $2, $3, $4, $5, now(), NULL)
     ON CONFLICT (user_id) DO UPDATE
       SET secret_ciphertext = EXCLUDED.secret_ciphertext, nonce = EXCLUDED.nonce,
           auth_tag = EXCLUDED.auth_tag, key_version = EXCLUDED.key_version,
           created_at = now(), confirmed_at = NULL`,
    [userId, ciphertext, nonce, authTag, MFA_KEY_VERSION],
  );
}

/** Baca secret TOTP user. `null` bila belum enrolment. */
export async function loadStoredTotpSecret(
  client: PoolClient,
  key: Buffer | undefined,
  userId: string,
): Promise<TotpSecret | null> {
  const { rows } = await client.query<{
    secret_ciphertext: Buffer;
    nonce: Buffer;
    auth_tag: Buffer;
  }>(`SELECT secret_ciphertext, nonce, auth_tag FROM user_mfa_totp_secrets WHERE user_id = $1`, [
    userId,
  ]);
  const row = rows[0];
  if (row === undefined) return null;
  const decipher = createDecipheriv('aes-256-gcm', requireKey(key), row.nonce);
  decipher.setAAD(Buffer.from(userId, 'utf8'));
  decipher.setAuthTag(row.auth_tag);
  const plain = Buffer.concat([decipher.update(row.secret_ciphertext), decipher.final()]);
  return TotpSecret.fromBytes(plain);
}

/** Tandai secret terkonfirmasi setelah kode TOTP pertama yang benar. */
export async function confirmTotpSecret(client: PoolClient, userId: string): Promise<void> {
  await client.query(
    `UPDATE user_mfa_totp_secrets SET confirmed_at = now()
      WHERE user_id = $1 AND confirmed_at IS NULL`,
    [userId],
  );
}
