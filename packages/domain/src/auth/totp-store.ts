/**
 * Penyimpanan secret TOTP terenkripsi — ADR-0044 (menutup DEF-41).
 *
 * - AES-256-GCM, kunci 32 byte dari `MFA_SECRET_KEY` (base64) lewat
 *   `AuthDeps.mfaSecretKey`; tidak pernah dari database atau repo.
 * - AAD `solva:totp:v{versi}:{userId huruf kecil}`: ciphertext milik user A
 *   tidak dapat dipindah ke baris user B, dan versi kunci ikut diautentikasi.
 * - Secret aktif vs tertunda: enrolment (ulang) menulis `pending_*`; login tetap
 *   memakai secret aktif sampai `promotePendingEnrollment` setelah user
 *   mengonfirmasi kode dari secret baru (review #81 S4).
 * - Anti-replay RFC 6238 §5.2: `last_used_step` hanya boleh naik (review #81 S1).
 * - Penguncian MFA setelah `MFA_MAX_FAILURES` kegagalan berturut-turut (S2).
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { TotpSecret } from './totp.js';

export const MFA_KEY_VERSION = 1;
export const MFA_MAX_FAILURES = 5;
export const MFA_LOCK_MINUTES = 15;
/** Enrolment tertunda kedaluwarsa bila tidak dikonfirmasi dalam waktu ini. */
export const MFA_PENDING_TTL_MINUTES = 15;

export class MfaKeyUnavailableError extends Error {
  readonly code = 'MFA_KEY_UNAVAILABLE' as const;

  constructor() {
    super('MFA_SECRET_KEY belum disetel (32 byte, base64) — TOTP tidak dapat dipakai');
    this.name = 'MfaKeyUnavailableError';
  }
}

/** Secret tidak dapat didekripsi (kunci salah, baris diubah, versi tak dikenal). */
export class MfaSecretUndecryptableError extends Error {
  readonly code = 'MFA_SECRET_UNDECRYPTABLE' as const;

  constructor() {
    super('Secret TOTP tidak dapat dibaca dengan kunci yang tersedia');
    this.name = 'MfaSecretUndecryptableError';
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

function aad(userId: string, version: number): Buffer {
  return Buffer.from(`solva:totp:v${String(version)}:${userId.toLowerCase()}`, 'utf8');
}

interface Sealed {
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
  readonly authTag: Buffer;
}

function seal(key: Buffer | undefined, userId: string, secret: TotpSecret): Sealed {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', requireKey(key), nonce);
  cipher.setAAD(aad(userId, MFA_KEY_VERSION));
  const ciphertext = Buffer.concat([cipher.update(secret.reveal()), cipher.final()]);
  return { ciphertext, nonce, authTag: cipher.getAuthTag() };
}

function unseal(
  key: Buffer | undefined,
  userId: string,
  version: number,
  sealed: Sealed,
): TotpSecret {
  const k = requireKey(key);
  // Hanya satu versi kunci saat ini; rotasi kelak menambah peta versi → kunci.
  if (version !== MFA_KEY_VERSION) throw new MfaSecretUndecryptableError();
  try {
    const decipher = createDecipheriv('aes-256-gcm', k, sealed.nonce);
    decipher.setAAD(aad(userId, version));
    decipher.setAuthTag(sealed.authTag);
    return TotpSecret.fromBytes(
      Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]),
    );
  } catch {
    // Detail kriptografi (mis. "unable to authenticate data") tidak diteruskan.
    throw new MfaSecretUndecryptableError();
  }
}

interface Row {
  active_ciphertext: Buffer | null;
  active_nonce: Buffer | null;
  active_auth_tag: Buffer | null;
  active_key_version: number | null;
  pending_ciphertext: Buffer | null;
  pending_nonce: Buffer | null;
  pending_auth_tag: Buffer | null;
  pending_key_version: number | null;
  pending_recovery_hashes: string[] | null;
  pending_fresh: boolean | null;
  locked: boolean;
}

async function loadRow(client: PoolClient, userId: string, lock: boolean): Promise<Row | null> {
  const { rows } = await client.query<Row>(
    `SELECT active_ciphertext, active_nonce, active_auth_tag, active_key_version,
            pending_ciphertext, pending_nonce, pending_auth_tag, pending_key_version,
            pending_recovery_hashes,
            pending_created_at > now() - make_interval(mins => $2) AS pending_fresh,
            coalesce(locked_until > now(), false) AS locked
       FROM user_mfa_totp_secrets WHERE user_id = $1${lock ? ' FOR UPDATE' : ''}`,
    [userId, MFA_PENDING_TTL_MINUTES],
  );
  return rows[0] ?? null;
}

export interface MfaState {
  readonly hasActive: boolean;
  readonly locked: boolean;
}

export async function loadMfaState(client: PoolClient, userId: string): Promise<MfaState> {
  const row = await loadRow(client, userId, false);
  if (row === null) return { hasActive: false, locked: false };
  return { hasActive: row.active_ciphertext !== null, locked: row.locked };
}

/** Secret aktif (untuk login). `null` bila belum ada enrolment terkonfirmasi. */
export async function loadActiveTotpSecret(
  client: PoolClient,
  key: Buffer | undefined,
  userId: string,
): Promise<TotpSecret | null> {
  const row = await loadRow(client, userId, false);
  if (row === null || row.active_ciphertext === null) return null;
  return unseal(key, userId, row.active_key_version as number, {
    ciphertext: row.active_ciphertext,
    nonce: row.active_nonce as Buffer,
    authTag: row.active_auth_tag as Buffer,
  });
}

/** Enrolment tertunda yang masih segar (dikunci FOR UPDATE di transaksi pemanggil). */
export async function loadPendingEnrollment(
  client: PoolClient,
  key: Buffer | undefined,
  userId: string,
): Promise<{ secret: TotpSecret; recoveryHashes: string[] } | null> {
  const row = await loadRow(client, userId, true);
  if (row === null || row.pending_ciphertext === null || row.pending_fresh !== true) return null;
  return {
    secret: unseal(key, userId, row.pending_key_version as number, {
      ciphertext: row.pending_ciphertext,
      nonce: row.pending_nonce as Buffer,
      authTag: row.pending_auth_tag as Buffer,
    }),
    recoveryHashes: row.pending_recovery_hashes ?? [],
  };
}

/** Simpan enrolment tertunda; secret aktif (bila ada) TIDAK disentuh. */
export async function storePendingEnrollment(
  client: PoolClient,
  key: Buffer | undefined,
  userId: string,
  secret: TotpSecret,
  recoveryHashes: readonly string[],
): Promise<void> {
  const sealed = seal(key, userId, secret);
  await client.query(
    `INSERT INTO user_mfa_totp_secrets
       (user_id, pending_ciphertext, pending_nonce, pending_auth_tag, pending_key_version,
        pending_recovery_hashes, pending_created_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (user_id) DO UPDATE
       SET pending_ciphertext = EXCLUDED.pending_ciphertext,
           pending_nonce = EXCLUDED.pending_nonce,
           pending_auth_tag = EXCLUDED.pending_auth_tag,
           pending_key_version = EXCLUDED.pending_key_version,
           pending_recovery_hashes = EXCLUDED.pending_recovery_hashes,
           pending_created_at = now(), updated_at = now()`,
    [userId, sealed.ciphertext, sealed.nonce, sealed.authTag, MFA_KEY_VERSION, recoveryHashes],
  );
}

/**
 * Jadikan enrolment tertunda aktif (dalam transaksi pemanggil): secret
 * menggantikan yang lama, batch recovery code lama dicabut dan diganti batch
 * baru, `users.mfa_enrolled_at` diisi, dan langkah TOTP yang dipakai konfirmasi
 * dicatat supaya kode yang sama tidak dapat dipakai login.
 */
export async function promotePendingEnrollment(
  client: PoolClient,
  userId: string,
  usedStep: number,
  recoveryHashes: readonly string[],
  newId: () => string,
): Promise<void> {
  await client.query(
    `UPDATE user_mfa_totp_secrets
        SET active_ciphertext = pending_ciphertext, active_nonce = pending_nonce,
            active_auth_tag = pending_auth_tag, active_key_version = pending_key_version,
            confirmed_at = now(), last_used_step = $2,
            pending_ciphertext = NULL, pending_nonce = NULL, pending_auth_tag = NULL,
            pending_key_version = NULL, pending_recovery_hashes = NULL, pending_created_at = NULL,
            failed_attempts = 0, locked_until = NULL, updated_at = now()
      WHERE user_id = $1 AND pending_ciphertext IS NOT NULL`,
    [userId, usedStep],
  );
  await client.query(
    `UPDATE mfa_recovery_codes SET used_at = now() WHERE user_id = $1 AND used_at IS NULL`,
    [userId],
  );
  const batchId = newId();
  for (const codeHash of recoveryHashes) {
    await client.query(
      `INSERT INTO mfa_recovery_codes (id, user_id, code_hash, batch_id) VALUES ($1, $2, $3, $4)`,
      [newId(), userId, codeHash, batchId],
    );
  }
  await client.query(
    `UPDATE users SET mfa_enrolled_at = coalesce(mfa_enrolled_at, now()), updated_at = now()
      WHERE id = $1`,
    [userId],
  );
}

/**
 * Anti-replay: catat langkah yang baru dipakai. `false` bila langkah ini atau
 * yang lebih baru sudah pernah dipakai — termasuk oleh request paralel.
 */
export async function consumeTotpStep(
  client: PoolClient,
  userId: string,
  step: number,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE user_mfa_totp_secrets SET last_used_step = $2, updated_at = now()
      WHERE user_id = $1 AND (last_used_step IS NULL OR last_used_step < $2)`,
    [userId, step],
  );
  return rowCount === 1;
}

/** Kegagalan MFA (TOTP atau recovery code). Kunci setelah `MFA_MAX_FAILURES`. */
export async function recordMfaFailure(client: PoolClient, userId: string): Promise<void> {
  await client.query(
    `UPDATE user_mfa_totp_secrets
        SET failed_attempts = failed_attempts + 1,
            locked_until = CASE WHEN failed_attempts + 1 >= $2
                                THEN now() + make_interval(mins => $3) ELSE locked_until END,
            updated_at = now()
      WHERE user_id = $1`,
    [userId, MFA_MAX_FAILURES, MFA_LOCK_MINUTES],
  );
}

export async function recordMfaSuccess(client: PoolClient, userId: string): Promise<void> {
  await client.query(
    `UPDATE user_mfa_totp_secrets SET failed_attempts = 0, locked_until = NULL, updated_at = now()
      WHERE user_id = $1`,
    [userId],
  );
}
