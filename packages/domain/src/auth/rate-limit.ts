/**
 * Rate limit auth — R0-09, ADR-0033.
 *
 * Kontrak yang mengikat:
 *  - `auth.login`, `auth.mfa.verify`, `auth.mfa.useRecoveryCode` dibatasi.
 *  - Melebihi batas → `RATE_LIMITED` (429) dengan `retryAfterSeconds`.
 *  - T-18: 11 panggilan `auth.login` berturut-turut → `RATE_LIMITED`.
 *
 * Implementasi R0 adalah penghitung jendela tetap di memori proses. Itu cukup
 * untuk satu instance dan untuk membuktikan kontrak; batas yang dibagi antar
 * instance (Redis) adalah pekerjaan R1a dan TIDAK dijanjikan di sini.
 *
 * Kunci limit memakai hash identitas, bukan email mentah: tabel penghitung
 * tidak boleh menjadi salinan daftar email yang dicoba.
 */
import { createHash } from 'node:crypto';
import { rateLimited } from '@solva/shared';
import type { AppError } from '@solva/shared';

export type RateLimitedOperation =
  | 'auth.login'
  | 'auth.mfa.verify'
  | 'auth.mfa.useRecoveryCode'
  /** Semua percobaan faktor kedua per USER (bukan per challenge) — review #81 S2. */
  | 'auth.mfa.user'
  /** Login + faktor kedua per ALAMAT KLIEN (ADR-0045). */
  | 'auth.ip'
  /** `cart.setLine` per alamat klien (ADR-0046). */
  | 'storefront.cart.ip'
  /** `cart.setLine` per cart token (ADR-0046). */
  | 'storefront.cart.token'
  /** `order.checkout` per alamat klien (ADR-0046). */
  | 'storefront.checkout.ip'
  /** Unggah bukti per alamat klien (ADR-0047). */
  | 'storefront.upload.ip'
  /** Unggah bukti per order (ADR-0047). */
  | 'storefront.upload.order'
  /** Unggah bukti oleh staf per pengguna (ADR-0048). */
  | 'admin.upload.user'
  | 'admin.upload.media.user'
  /** Batal pesanan / tukar tautan email per alamat klien (ADR-0047). */
  | 'storefront.order_action.ip'
  /** Persetujuan pelacakan per alamat klien; penarikan tidak dibatasi (kontrak R1a `17` §3.3). */
  | 'storefront.consent.grant.ip'
  | 'storefront.consent.refuse.ip'
  /** Baca persetujuan yang berlaku, sekali per halaman (kontrak R1a `17` §6). */
  | 'storefront.consent.check.ip'
  /** "Uji kirim" analytics per pengguna (kontrak R1a `17` §6). */
  | 'analytics.test_send.user'
  /** Webhook status email Resend per alamat klien (kontrak R1a `10` §7.1, §11). */
  | 'webhook.resend.ip'
  /** Akun customer (kontrak R1a `18` §4.1). Batas email permintaan tautan ada di database. */
  | 'storefront.account.auth.ip'
  | 'storefront.account.request.ip'
  | 'storefront.account.login.email_ip'
  | 'storefront.account.login.email'
  | 'storefront.account.password.account'
  /** Ubah cart akun per akun (kontrak R1a `18` §4.1). */
  | 'storefront.account.cart';

export interface RateLimitPolicy {
  readonly maxAttempts: number;
  readonly windowSeconds: number;
}

/**
 * Batas per operasi. Angka ini adalah kebijakan R0 yang dipilih konservatif:
 * 10 percobaan per 5 menit per identitas. Ia BUKAN angka dari ADR — ADR-0033
 * hanya menetapkan kode dan perilakunya. Bila Owner menetapkan angka lain,
 * ubah di sini dan di test T-18.
 */
export const DEFAULT_RATE_LIMITS: Readonly<Record<RateLimitedOperation, RateLimitPolicy>> = {
  'auth.login': { maxAttempts: 10, windowSeconds: 300 },
  'auth.mfa.verify': { maxAttempts: 10, windowSeconds: 300 },
  'auth.mfa.useRecoveryCode': { maxAttempts: 5, windowSeconds: 900 },
  // Challenge baru tiap login; tanpa kunci per user, penyerang yang tahu
  // password bisa memutar challenge untuk menebak TOTP tanpa batas.
  'auth.mfa.user': { maxAttempts: 10, windowSeconds: 900 },
  // ADR-0045: satu alamat tidak boleh menyemprot banyak akun. Longgar karena
  // satu kantor di belakang NAT berbagi bucket ini, dan login ber-MFA memakai
  // dua panggilan (login + verify); semua panggilan dihitung.
  'auth.ip': { maxAttempts: 100, windowSeconds: 300 },
  // ADR-0046: angka tetap, longgar untuk NAT bersama. Batas bisnis 3.1.3.4 (order belum
  // lunas per IP) yang menentukan; bucket ini hanya memutus penyemprotan.
  'storefront.cart.ip': { maxAttempts: 300, windowSeconds: 300 },
  'storefront.cart.token': { maxAttempts: 120, windowSeconds: 300 },
  'storefront.checkout.ip': { maxAttempts: 20, windowSeconds: 600 },
  // ADR-0047: angka tetap. Dihitung sebelum body dibaca.
  'storefront.upload.ip': { maxAttempts: 20, windowSeconds: 600 },
  'storefront.upload.order': { maxAttempts: 5, windowSeconds: 3600 },
  'admin.upload.user': { maxAttempts: 30, windowSeconds: 600 },
  // Kontrak R1a 20 §2.1: unggah foto produk beruntun.
  'admin.upload.media.user': { maxAttempts: 200, windowSeconds: 600 },
  'storefront.order_action.ip': { maxAttempts: 30, windowSeconds: 600 },
  'storefront.consent.grant.ip': { maxAttempts: 30, windowSeconds: 600 },
  'storefront.consent.refuse.ip': { maxAttempts: 120, windowSeconds: 600 },
  'storefront.consent.check.ip': { maxAttempts: 1200, windowSeconds: 600 },
  'analytics.test_send.user': { maxAttempts: 10, windowSeconds: 600 },
  // Kontrak R1a 10 §11: IP Svix dipakai bersama, jadi praktis global; 429 diulang Svix.
  'webhook.resend.ip': { maxAttempts: 600, windowSeconds: 60 },
  // Kontrak R1a 18 §4.1.
  'storefront.account.auth.ip': { maxAttempts: 60, windowSeconds: 600 },
  'storefront.account.request.ip': { maxAttempts: 10, windowSeconds: 600 },
  'storefront.account.login.email_ip': { maxAttempts: 10, windowSeconds: 300 },
  'storefront.account.login.email': { maxAttempts: 50, windowSeconds: 3600 },
  'storefront.account.password.account': { maxAttempts: 10, windowSeconds: 900 },
  'storefront.account.cart': { maxAttempts: 120, windowSeconds: 300 },
};

/** Sapu bucket kedaluwarsa setiap N panggilan supaya peta tidak tumbuh tanpa batas. */
const SWEEP_EVERY = 1000;

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export interface RateLimiter {
  check(operation: RateLimitedOperation, identity: string, nowMs?: number): RateLimitDecision;
  reset(operation: RateLimitedOperation, identity: string): void;
  /** Kembalikan satu hitungan: untuk batas yang hanya menghitung percobaan gagal. */
  refund(operation: RateLimitedOperation, identity: string): void;
  /** Bagian bucket yang sudah terpakai (0–1) tanpa menghitung panggilan baru. */
  usage(operation: RateLimitedOperation, identity: string, nowMs?: number): number;
}

/** Hash identitas supaya penghitung tidak menyimpan email mentah. */
export function rateLimitKey(identity: string): string {
  return createHash('sha256').update(identity.trim().toLowerCase(), 'utf8').digest('hex');
}

export function createInMemoryRateLimiter(
  policies: Readonly<Record<RateLimitedOperation, RateLimitPolicy>> = DEFAULT_RATE_LIMITS,
): RateLimiter {
  const buckets = new Map<string, { count: number; windowStartMs: number; windowMs: number }>();
  let calls = 0;

  function sweep(nowMs: number): void {
    for (const [key, b] of buckets) {
      if (nowMs - b.windowStartMs >= b.windowMs) buckets.delete(key);
    }
  }

  return {
    check(operation, identity, nowMs = Date.now()): RateLimitDecision {
      calls += 1;
      if (calls % SWEEP_EVERY === 0) sweep(nowMs);
      const policy = policies[operation];
      const key = `${operation}:${rateLimitKey(identity)}`;
      const existing = buckets.get(key);
      const windowMs = policy.windowSeconds * 1000;

      if (existing === undefined || nowMs - existing.windowStartMs >= windowMs) {
        buckets.set(key, { count: 1, windowStartMs: nowMs, windowMs });
        return { allowed: true, retryAfterSeconds: 0 };
      }

      if (existing.count >= policy.maxAttempts) {
        const elapsed = nowMs - existing.windowStartMs;
        const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - elapsed) / 1000));
        return { allowed: false, retryAfterSeconds };
      }

      existing.count += 1;
      return { allowed: true, retryAfterSeconds: 0 };
    },

    refund(operation, identity): void {
      const b = buckets.get(`${operation}:${rateLimitKey(identity)}`);
      if (b !== undefined && b.count > 0) b.count -= 1;
    },

    reset(operation, identity): void {
      buckets.delete(`${operation}:${rateLimitKey(identity)}`);
    },

    usage(operation, identity, nowMs = Date.now()): number {
      const b = buckets.get(`${operation}:${rateLimitKey(identity)}`);
      if (b === undefined || nowMs - b.windowStartMs >= b.windowMs) return 0;
      return Math.min(1, b.count / policies[operation].maxAttempts);
    },
  };
}

/**
 * Gerbang yang dipanggil procedure sebelum menyentuh kredensial.
 * Melempar `RATE_LIMITED` — bukan mengembalikan boolean — supaya tidak ada
 * jalur yang lupa memeriksa hasilnya.
 */
export function enforceRateLimit(
  limiter: RateLimiter,
  operation: RateLimitedOperation,
  identity: string,
  correlationId: string,
  nowMs?: number,
): void {
  const decision = limiter.check(operation, identity, nowMs);
  if (!decision.allowed) {
    throw rateLimited(correlationId, decision.retryAfterSeconds);
  }
}

export type { AppError };
