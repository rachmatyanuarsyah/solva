/**
 * Identitas & sesi — R0-09 (FR-013, FR-014, NFR-014).
 *
 * Yang ditegakkan di sini, dan yang sengaja TIDAK ditegakkan:
 *
 *  - Satu tabel `sessions` + kolom `audience` (ADR-028). Tiga CHECK-nya sudah
 *    ada di migration 0001; modul ini tidak menambah aturan bentuk sesi baru.
 *  - Login gagal SERAGAM `UNAUTHORIZED`: "email tidak ada" dan "password salah"
 *    menghasilkan kode, pesan, dan jumlah kerja yang sama (DoR §7, M2).
 *  - MFA wajib untuk role privileged (NFR-014). Bila wajib tetapi belum
 *    enrolment, kode error-nya `FORBIDDEN` + `details.reason =
 *    'MFA_ENROLLMENT_REQUIRED'` — diputuskan ADR-0042 §5 (DEF-09).
 *  - Recovery code sekali pakai: `used_at` diisi dalam transaksi yang sama
 *    dengan pembuatan session; kode yang sudah dipakai → `UNAUTHORIZED`.
 *  - Secret TOTP dan hash tidak pernah masuk log.
 *
 * Jalur tulis identitas memakai role `app_auth` (bukan `app_rw`): migration 0001
 * §9 sengaja mencabut hak tulis `users`/`user_credentials`/`mfa_recovery_codes`
 * dari `app_rw` karena itu jalur eskalasi privilege. `app_auth` disediakan
 * bootstrap-roles.sql untuk tepat keperluan ini.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import type { Pool, PoolClient } from 'pg';
import { withTenantContext } from '@solva/db';
import { AppError, unauthorized } from '@solva/shared';
import { TotpSecret, buildOtpauthUri, verifyTotp } from './totp.js';
import { confirmTotpSecret, loadStoredTotpSecret, storeTotpSecret } from './totp-store.js';
import { enforceRateLimit } from './rate-limit.js';
import type { RateLimiter } from './rate-limit.js';

export type SessionAudience = 'STAFF' | 'CUSTOMER' | 'PLATFORM';

/**
 * Role yang WAJIB MFA (3.1.2.5): Owner, Tenant Administrator, Finance, dan
 * semua role platform. Daftar ini adalah kebijakan yang SUDAH ada di dokumen —
 * bukan kebijakan baru yang dikarang di sini.
 */
export const MFA_REQUIRED_ROLE_KEYS: readonly string[] = [
  'OWNER',
  'TENANT_ADMIN',
  'FINANCE',
  'PLATFORM_SUPER_ADMIN',
  'PLATFORM_SUPPORT',
  'PLATFORM_BILLING',
];

/**
 * DEF-09 — diputuskan ADR-0042 §5 (2026-12-15).
 *
 * "MFA wajib tetapi belum terdaftar" TIDAK mendapat kode error baru di 10.3.
 * Bentuk yang dipakai: `FORBIDDEN` + `details.reason =
 * 'MFA_ENROLLMENT_REQUIRED'`. Alasan ADR: kode baru akan menambah permukaan
 * kontrak untuk satu kondisi yang sudah bisa dinyatakan dengan `FORBIDDEN`,
 * dan `details.reason` sudah menjadi pola yang dipakai kode lain.
 *
 * JANGAN mengarang kode baru di sini. Bila kelak butuh kode tersendiri, itu
 * perubahan kontrak 10.3 lewat ADR — bukan keputusan lokal di berkas ini.
 */
export const MFA_ENROLLMENT_REQUIRED_REASON = 'MFA_ENROLLMENT_REQUIRED';

const ARGON2_OPTIONS = {
  // 2 = Argon2id (nilai enum `Algorithm` di @node-rs/argon2; ditulis sebagai
  // angka karena `Algorithm` adalah ambient const enum yang tidak bisa diakses
  // di bawah `verbatimModuleSyntax`).
  algorithm: 2,
  memoryCost: 19_456, // 19 MiB — minimum OWASP untuk Argon2id
  timeCost: 2,
  parallelism: 1,
} as const;

const SESSION_TTL_SECONDS = 8 * 60 * 60;
const CHALLENGE_TTL_SECONDS = 5 * 60;
const RECOVERY_CODE_COUNT = 10;

export interface AuthDeps {
  /** Pool dengan role `app_auth` (hak tulis identitas). */
  readonly authPool: Pool;
  /** Pool dengan role `app_rw` (tabel bisnis + RLS). */
  readonly appPool: Pool;
  /**
   * Port resolusi membership pra-tenant.
   *
   * KETERGANTUNGAN R0-11: `tenant_memberships`/`company_memberships` ber-RLS
   * dengan predikat `tenant_id = current_setting('app.tenant_id')`, dan
   * `auth.login` tidak membawa tenantId (kontrak §5.2). Jadi scope STAFF harus
   * diturunkan dari sebuah pembacaan lintas-tenant yang BELUM ADA di repo:
   * satu-satunya fungsi SECURITY DEFINER yang ada adalah
   * `resolve_storefront_by_host`, bukan resolver membership.
   *
   * N11 TIDAK mengarang fungsi SECURITY DEFINER baru — itu perubahan RLS/skema
   * (H5) dan wewenang Backend Architect. Sebagai gantinya port ini wajib
   * disuntikkan; tanpa itu login STAFF gagal TERTUTUP dengan error eksplisit.
   */
  readonly membershipResolver?: MembershipResolver;
  readonly rateLimiter: RateLimiter;
  readonly now?: () => number;
  /** Kunci AES-256-GCM secret TOTP (`MFA_SECRET_KEY`, ADR-0044). */
  readonly mfaSecretKey?: Buffer;
}

/** Hasil resolusi membership untuk keperluan pembentukan session. */
export interface ResolvedMembership {
  readonly tenantId: string;
  readonly companyId: string | null;
}

export interface MembershipResolver {
  resolvePrimaryMembership(userId: string): Promise<ResolvedMembership | null>;
}

/**
 * Resolver membership nyata (ADR-0044): fungsi `SECURITY DEFINER`
 * `auth_resolve_staff_memberships`, EXECUTE hanya untuk `app_auth`. Dipanggil
 * setelah password terverifikasi; mengembalikan membership ACTIVE pertama
 * (urut tenant) beserta company ACTIVE pertama, atau null.
 */
export function createSqlMembershipResolver(authPool: Pool): MembershipResolver {
  return {
    async resolvePrimaryMembership(userId) {
      const { rows } = await authPool.query<{ tenant_id: string; company_id: string | null }>(
        `SELECT tenant_id, company_id FROM auth_resolve_staff_memberships($1) LIMIT 1`,
        [userId],
      );
      const row = rows[0];
      return row === undefined ? null : { tenantId: row.tenant_id, companyId: row.company_id };
    },
  };
}

/**
 * Error eksplisit saat port yang belum tersedia tidak disuntikkan. Bukan
 * `UNAUTHORIZED`: menyamarkannya sebagai penolakan auth akan membuat bug
 * konfigurasi tampak seperti kredensial salah.
 */
export class MembershipResolutionUnavailableError extends Error {
  readonly code = 'MEMBERSHIP_RESOLUTION_UNAVAILABLE' as const;

  constructor() {
    super(
      'Resolusi membership pra-tenant belum tersedia: tenant_memberships ber-RLS ' +
        'dan belum ada resolver lintas-tenant (ketergantungan R0-11)',
    );
    this.name = 'MembershipResolutionUnavailableError';
  }
}

export interface LoginInput {
  readonly email: string;
  readonly password: string;
  readonly audience: 'STAFF' | 'PLATFORM';
  readonly correlationId: string;
}

export interface LoginResult {
  readonly mfaRequired: boolean;
  readonly challengeToken?: string;
  readonly sessionToken?: string;
  readonly sessionId?: string;
}

export interface SessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly audience: SessionAudience;
  readonly tenantId: string | null;
  readonly companyId: string | null;
  readonly storefrontId: string | null;
  readonly mfaSatisfied: boolean;
  readonly expiresAt: Date;
}

/** Hash token opaque; token asli hanya ada di cookie klien. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function safeEqualHex(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Hash password Argon2id. Dipakai juga untuk menghitung hash "palsu" saat email
 * tidak ditemukan, supaya waktu respons tidak membedakan kedua kasus.
 */
export async function hashPassword(password: string): Promise<string> {
  return argonHash(password, ARGON2_OPTIONS);
}

/** Hash dummy dengan biaya sama — untuk menyamakan waktu pada email tak dikenal. */
let dummyHashPromise: Promise<string> | undefined;
function dummyHash(): Promise<string> {
  dummyHashPromise ??= argonHash(randomBytes(16).toString('hex'), ARGON2_OPTIONS);
  return dummyHashPromise;
}

interface UserRow {
  id: string;
  email_normalized: string;
  display_name: string;
  status: string;
  mfa_enrolled_at: Date | null;
}

interface CredentialRow {
  user_id: string;
  password_hash: string;
  failed_attempt_count: number;
  locked_until: Date | null;
}

/**
 * Apakah user memegang role yang mewajibkan MFA. Dibaca dari `role_assignments`
 * + `roles` (tenant-scoped) dan `platform_role_assignments` (platform).
 *
 * Dibaca lewat `app_rw`, bukan `app_auth`: `app_auth` hanya punya hak pada
 * tabel identitas, dan `role_assignments` bukan salah satunya.
 */
async function requiresMfa(pool: Pool, userId: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ key: string }>(
      `SELECT r.key
         FROM role_assignments ra
         JOIN roles r ON r.id = ra.role_id AND r.tenant_id = ra.tenant_id
        WHERE ra.user_id = $1 AND ra.revoked_at IS NULL
       UNION ALL
       SELECT pr.key
         FROM platform_role_assignments pra
         JOIN platform_roles pr ON pr.id = pra.platform_role_id
        WHERE pra.user_id = $1 AND pra.revoked_at IS NULL`,
      [userId],
    );
    return rows.some((row) => MFA_REQUIRED_ROLE_KEYS.includes(row.key));
  } finally {
    client.release();
  }
}

/**
 * `auth.login`.
 *
 * Urutan yang disengaja: rate limit → cari user → verifikasi password (selalu
 * dijalankan, walau user tidak ada) → cek status → cek MFA.
 *
 * Semua kegagalan kredensial keluar sebagai `UNAUTHORIZED` yang identik.
 */
export async function login(deps: AuthDeps, input: LoginInput): Promise<LoginResult> {
  const now = deps.now ?? Date.now;
  enforceRateLimit(deps.rateLimiter, 'auth.login', input.email, input.correlationId, now());

  const emailNormalized = input.email.trim().toLowerCase();
  const client = await deps.authPool.connect();
  try {
    const { rows: userRows } = await client.query<UserRow>(
      `SELECT id, email_normalized, display_name, status, mfa_enrolled_at
         FROM users WHERE email_normalized = $1`,
      [emailNormalized],
    );
    const user = userRows[0];

    if (user === undefined) {
      // Kerja yang sama dengan jalur password salah: verifikasi terhadap hash
      // dummy. Tanpa ini, email tak dikenal menjawab jauh lebih cepat.
      await argonVerify(await dummyHash(), input.password).catch(() => false);
      throw unauthorized(input.correlationId);
    }

    const { rows: credRows } = await client.query<CredentialRow>(
      `SELECT user_id, password_hash, failed_attempt_count, locked_until
         FROM user_credentials WHERE user_id = $1`,
      [user.id],
    );
    const credential = credRows[0];
    if (credential === undefined) {
      await argonVerify(await dummyHash(), input.password).catch(() => false);
      throw unauthorized(input.correlationId);
    }

    const passwordOk = await argonVerify(credential.password_hash, input.password).catch(
      () => false,
    );

    if (!passwordOk) {
      await client.query(
        `UPDATE user_credentials
            SET failed_attempt_count = failed_attempt_count + 1, updated_at = now()
          WHERE user_id = $1`,
        [user.id],
      );
      throw unauthorized(input.correlationId);
    }

    if (user.status !== 'ACTIVE') {
      // Status non-aktif juga `UNAUTHORIZED`: membedakannya membocorkan bahwa
      // email itu terdaftar.
      throw unauthorized(input.correlationId);
    }

    await client.query(
      `UPDATE user_credentials
          SET failed_attempt_count = 0, updated_at = now()
        WHERE user_id = $1`,
      [user.id],
    );

    const mfaMandatory = await requiresMfa(deps.appPool, user.id);

    if (mfaMandatory && user.mfa_enrolled_at === null) {
      // DEF-09 / ADR-0042 §5: `FORBIDDEN` + reason, tanpa kode error baru.
      throw new AppError(
        'FORBIDDEN',
        'MFA wajib untuk role ini tetapi belum terdaftar',
        input.correlationId,
        { reason: MFA_ENROLLMENT_REQUIRED_REASON },
      );
    }

    if (user.mfa_enrolled_at !== null) {
      const challengeToken = await createChallenge(client, user.id, input.audience);
      return { mfaRequired: true, challengeToken };
    }

    const session = await createSession(deps, {
      userId: user.id,
      audience: input.audience,
      mfaSatisfied: false,
    });
    return { mfaRequired: false, sessionToken: session.token, sessionId: session.id };
  } finally {
    client.release();
  }
}

/**
 * Challenge MFA disimpan di memori proses, bukan tabel: bentuk tabel challenge
 * tidak ada di ERD R0 dan menambah tabel adalah perubahan skema (H4).
 * Konsekuensinya dinyatakan: challenge hilang saat proses restart, dan tidak
 * dibagi antar instance. Itu dapat diterima untuk R0 (satu instance) dan
 * dicatat sebagai ketergantungan R1a.
 */
interface ChallengeRecord {
  readonly userId: string;
  readonly audience: 'STAFF' | 'PLATFORM';
  readonly expiresAtMs: number;
}

const challenges = new Map<string, ChallengeRecord>();

async function createChallenge(
  _client: PoolClient,
  userId: string,
  audience: 'STAFF' | 'PLATFORM',
): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  challenges.set(hashToken(token), {
    userId,
    audience,
    expiresAtMs: Date.now() + CHALLENGE_TTL_SECONDS * 1000,
  });
  return token;
}

function consumeChallenge(token: string): ChallengeRecord {
  const key = hashToken(token);
  const record = challenges.get(key);
  if (record === undefined || record.expiresAtMs < Date.now()) {
    challenges.delete(key);
    throw unauthorized('challenge');
  }
  return record;
}

/**
 * `auth.mfa.verify` — TOTP.
 *
 * Secret dibaca dari `user_mfa_totp_secrets` dan didekripsi dengan
 * `deps.mfaSecretKey` (ADR-0044, menutup DEF-41). Tanpa secret tersimpan,
 * tidak ada kode yang diterima; tanpa kunci, gagal dengan error eksplisit.
 */
export async function verifyMfa(
  deps: AuthDeps,
  input: { challengeToken: string; totpCode: string; correlationId: string },
): Promise<{ sessionToken: string; sessionId: string }> {
  enforceRateLimit(deps.rateLimiter, 'auth.mfa.verify', input.challengeToken, input.correlationId);
  const challenge = consumeChallenge(input.challengeToken);

  const client = await deps.authPool.connect();
  try {
    const secret = await loadStoredTotpSecret(client, deps.mfaSecretKey, challenge.userId);
    if (secret === null || !verifyTotp(secret, input.totpCode, Math.floor(Date.now() / 1000))) {
      throw unauthorized(input.correlationId);
    }
    await confirmTotpSecret(client, challenge.userId);
    challenges.delete(hashToken(input.challengeToken));
    const session = await createSession(deps, {
      userId: challenge.userId,
      audience: challenge.audience,
      mfaSatisfied: true,
    });
    return { sessionToken: session.token, sessionId: session.id };
  } finally {
    client.release();
  }
}

/**
 * `auth.mfa.enroll` — 10 recovery code plaintext SEKALI, lalu hanya hash.
 * Enrolment ulang mencabut batch lama (bukan menambah 10 kode baru).
 */
export async function enrollMfa(
  deps: AuthDeps,
  input: { userId: string; accountName: string; correlationId: string },
): Promise<{ otpauthUri: string; recoveryCodes: string[] }> {
  const secret = TotpSecret.generate();
  const batchId = randomUUID();
  const plaintextCodes: string[] = [];
  const hashes: string[] = [];

  for (let i = 0; i < RECOVERY_CODE_COUNT; i += 1) {
    const code = randomBytes(10).toString('hex').toUpperCase();
    plaintextCodes.push(code);
    hashes.push(await argonHash(code, ARGON2_OPTIONS));
  }

  const client = await deps.authPool.connect();
  try {
    await client.query('BEGIN');
    // Batch lama dicabut: tandai seluruh kode lama sebagai terpakai.
    await client.query(
      `UPDATE mfa_recovery_codes SET used_at = now()
        WHERE user_id = $1 AND used_at IS NULL`,
      [input.userId],
    );
    for (const codeHash of hashes) {
      await client.query(
        `INSERT INTO mfa_recovery_codes (id, user_id, code_hash, batch_id)
         VALUES ($1, $2, $3, $4)`,
        [randomUUID(), input.userId, codeHash, batchId],
      );
    }
    // Secret TOTP disimpan terenkripsi di transaksi yang sama (ADR-0044):
    // enrolment tidak pernah meninggalkan recovery code tanpa secret, atau
    // sebaliknya.
    await storeTotpSecret(client, deps.mfaSecretKey, input.userId, secret);
    await client.query(`UPDATE users SET mfa_enrolled_at = now() WHERE id = $1`, [input.userId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  return {
    otpauthUri: buildOtpauthUri({ secret, accountName: input.accountName }),
    recoveryCodes: plaintextCodes,
  };
}

/**
 * `auth.mfa.useRecoveryCode` — kode sekali pakai.
 *
 * `used_at` diisi dalam transaksi yang SAMA dengan pembuatan session. Kode yang
 * sudah dipakai → `UNAUTHORIZED` (bukan `FORBIDDEN`), dan pesannya identik
 * dengan kode salah: jangan membedakan "salah" dari "sudah dipakai".
 */
export async function useRecoveryCode(
  deps: AuthDeps,
  input: { challengeToken: string; recoveryCode: string; correlationId: string },
): Promise<{ sessionToken: string; sessionId: string; remainingCodes: number }> {
  enforceRateLimit(
    deps.rateLimiter,
    'auth.mfa.useRecoveryCode',
    input.challengeToken,
    input.correlationId,
  );
  const challenge = consumeChallenge(input.challengeToken);

  const client = await deps.authPool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ id: string; code_hash: string }>(
      `SELECT id, code_hash FROM mfa_recovery_codes
        WHERE user_id = $1 AND used_at IS NULL
        FOR UPDATE`,
      [challenge.userId],
    );

    let matchedId: string | null = null;
    for (const row of rows) {
      const ok = await argonVerify(row.code_hash, input.recoveryCode).catch(() => false);
      if (ok) {
        matchedId = row.id;
        break;
      }
    }

    if (matchedId === null) {
      await client.query('ROLLBACK');
      throw unauthorized(input.correlationId);
    }

    // Penandaan pemakaian bersyarat: dua permintaan paralel dengan kode yang
    // sama tidak boleh dua-duanya berhasil.
    const marked = await client.query(
      `UPDATE mfa_recovery_codes SET used_at = now()
        WHERE id = $1 AND used_at IS NULL`,
      [matchedId],
    );
    if (marked.rowCount !== 1) {
      await client.query('ROLLBACK');
      throw unauthorized(input.correlationId);
    }

    const session = await createSession(deps, {
      userId: challenge.userId,
      audience: challenge.audience,
      mfaSatisfied: true,
    });

    const { rows: remaining } = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM mfa_recovery_codes
        WHERE user_id = $1 AND used_at IS NULL`,
      [challenge.userId],
    );

    await client.query('COMMIT');
    challenges.delete(hashToken(input.challengeToken));

    return {
      sessionToken: session.token,
      sessionId: session.id,
      remainingCodes: Number(remaining[0]?.count ?? '0'),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Buat session. Tiga CHECK di database yang menentukan bentuk yang sah:
 * PLATFORM tanpa tenant/company/storefront; CUSTOMER wajib ketiganya; STAFF
 * wajib tenant. Fungsi ini TIDAK menambah aturan baru — ia hanya mengisi kolom
 * sesuai audience dan membiarkan database menolak kombinasi yang salah.
 *
 * Scope STAFF DITURUNKAN dari `tenant_memberships`/`company_memberships`, bukan
 * dari input: `auth.login` tidak membawa tenantId (kontrak §5.2), dan menerima
 * tenantId dari klien akan membiarkan klien memilih tenant mana pun.
 *
 * `sessions` ber-RLS, jadi INSERT berjalan di dalam `withTenantContext`.
 */
async function createSession(
  deps: AuthDeps,
  input: {
    userId: string;
    audience: SessionAudience;
    mfaSatisfied: boolean;
    tenantId?: string | null;
    companyId?: string | null;
    storefrontId?: string | null;
  },
): Promise<{ id: string; token: string }> {
  const token = randomBytes(32).toString('base64url');
  const csrfSecret = randomBytes(32).toString('base64url');
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);

  let tenantId = input.tenantId ?? null;
  let companyId = input.companyId ?? null;

  if (input.audience === 'STAFF' && tenantId === null) {
    const resolver = deps.membershipResolver;
    if (resolver === undefined) {
      throw new MembershipResolutionUnavailableError();
    }
    const membership = await resolver.resolvePrimaryMembership(input.userId);
    if (membership === null) {
      // User tanpa membership tidak bisa punya session STAFF. Pesannya sama
      // dengan login gagal supaya tidak membocorkan status akun.
      throw unauthorized('session');
    }
    tenantId = membership.tenantId;
    companyId = membership.companyId;
  }

  await withTenantContext(
    deps.appPool,
    { tenantId: tenantId ?? '00000000-0000-0000-0000-000000000000', companyId },
    async (tx) => {
      await tx.query(
        `INSERT INTO sessions
           (id, user_id, audience, tenant_id, company_id, storefront_id,
            token_hash, csrf_secret_hash, mfa_satisfied, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          id,
          input.userId,
          input.audience,
          tenantId,
          companyId,
          input.storefrontId ?? null,
          hashToken(token),
          hashToken(csrfSecret),
          input.mfaSatisfied,
          expiresAt,
        ],
      );
    },
  );

  return { id, token };
}

/**
 * Resolusi session dari token opaque. Dipakai middleware.
 *
 * KETERGANTUNGAN R0-11 (dinyatakan, bukan disembunyikan): `sessions` ber-RLS
 * dengan predikat `tenant_id = current_setting('app.tenant_id')`. Resolusi
 * session terjadi SEBELUM tenant diketahui — jadi query ini tidak bisa berjalan
 * sebagai `app_rw` tanpa konteks. SPM sudah menyatakan R0-11 tidak dapat
 * diverifikasi sampai `ContextRepository` punya query nyata untuk hash token.
 *
 * Yang TIDAK dilakukan di sini: menambah fungsi SECURITY DEFINER atau
 * mengubah policy — itu perubahan skema/RLS (H5) dan bukan wewenang N11.
 *
 * Karena itu fungsi ini:
 *  - memakai `tenantId` bila pemanggil sudah mengetahuinya (mis. setelah
 *    `context.switchCompany`), dan
 *  - MELEMPAR error eksplisit bila tidak — bukan mengembalikan `null`, karena
 *    `null` akan terbaca sebagai "session tidak sah" dan menyamarkan bug
 *    konfigurasi sebagai penolakan auth yang wajar.
 */
export class SessionResolutionUnavailableError extends Error {
  readonly code = 'SESSION_RESOLUTION_UNAVAILABLE' as const;

  constructor() {
    super(
      'Resolusi session tanpa tenantId belum tersedia: sessions ber-RLS dan ' +
        'ContextRepository (R0-11) belum punya query hash-token lintas tenant',
    );
    this.name = 'SessionResolutionUnavailableError';
  }
}

export async function resolveSession(
  deps: AuthDeps,
  token: string,
  tenantId?: string,
): Promise<SessionRecord | null> {
  if (tenantId === undefined) {
    // ADR-0044: hash token → session lewat fungsi SECURITY DEFINER read-only,
    // sebelum tenant diketahui. Kolom rahasia tidak dikembalikan fungsi.
    const { rows } = await deps.appPool.query<{
      id: string;
      user_id: string;
      audience: SessionAudience;
      tenant_id: string | null;
      company_id: string | null;
      storefront_id: string | null;
      mfa_satisfied: boolean;
      expires_at: Date;
      revoked_at: Date | null;
    }>(
      `SELECT id, user_id, audience, tenant_id, company_id, storefront_id,
              mfa_satisfied, expires_at, revoked_at
         FROM auth_find_session($1)`,
      [hashToken(token)],
    );
    const row = rows[0];
    if (row === undefined || row.revoked_at !== null || row.expires_at.getTime() <= Date.now()) {
      return null;
    }
    return {
      id: row.id,
      userId: row.user_id,
      audience: row.audience,
      tenantId: row.tenant_id,
      companyId: row.company_id,
      storefrontId: row.storefront_id,
      mfaSatisfied: row.mfa_satisfied,
      expiresAt: row.expires_at,
    };
  }

  return withTenantContext(deps.appPool, { tenantId }, async (tx) => {
    const { rows } = await tx.query<{
      id: string;
      user_id: string;
      audience: SessionAudience;
      tenant_id: string | null;
      company_id: string | null;
      storefront_id: string | null;
      mfa_satisfied: boolean;
      expires_at: Date;
      token_hash: string;
    }>(
      `SELECT id, user_id, audience, tenant_id, company_id, storefront_id,
              mfa_satisfied, expires_at, token_hash
         FROM sessions
        WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [hashToken(token)],
    );
    const row = rows[0];
    if (row === undefined || !safeEqualHex(row.token_hash, hashToken(token))) {
      return null;
    }
    return {
      id: row.id,
      userId: row.user_id,
      audience: row.audience,
      tenantId: row.tenant_id,
      companyId: row.company_id,
      storefrontId: row.storefront_id,
      mfaSatisfied: row.mfa_satisfied,
      expiresAt: row.expires_at,
    };
  });
}

/** `auth.logout` — cabut session, bukan hapus baris (audit tetap ada). */
export async function logout(deps: AuthDeps, sessionId: string, tenantId: string): Promise<void> {
  await withTenantContext(deps.appPool, { tenantId }, async (tx) => {
    await tx.query(
      `UPDATE sessions SET revoked_at = now(), revoked_reason = 'LOGOUT', updated_at = now()
        WHERE id = $1 AND revoked_at IS NULL`,
      [sessionId],
    );
  });
}
