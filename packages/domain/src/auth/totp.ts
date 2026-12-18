/**
 * TOTP (RFC 6238) — R0-09, NFR-014.
 *
 * Ditulis sendiri, bukan memakai pustaka: satu-satunya yang dibutuhkan R0 adalah
 * HMAC-SHA1 6 digit / 30 detik, dan menambah dependensi kripto untuk 40 baris
 * kode memperluas permukaan audit tanpa manfaat.
 *
 * Aturan yang mengikat:
 *  - Secret TIDAK PERNAH masuk log. `TotpSecret` hanya bisa dibaca lewat
 *    `reveal()` yang dipanggil tepat di dua tempat: pembuatan otpauth URI dan
 *    verifikasi. `toString()`/`toJSON()` sengaja diredaksi.
 *  - Jendela ±1 langkah (30 detik) untuk toleransi jam, tidak lebih: jendela
 *    lebar memperbesar peluang kode ditebak.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_WINDOW_STEPS = 1;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Secret TOTP yang tidak bisa bocor lewat `console.log`/`JSON.stringify`. */
export class TotpSecret {
  readonly #bytes: Buffer;

  private constructor(bytes: Buffer) {
    this.#bytes = bytes;
  }

  static generate(byteLength = 20): TotpSecret {
    return new TotpSecret(randomBytes(byteLength));
  }

  static fromBase32(encoded: string): TotpSecret {
    return new TotpSecret(base32Decode(encoded));
  }

  /** Dari byte mentah hasil dekripsi penyimpanan (ADR-0044). Buffer disalin. */
  static fromBytes(bytes: Buffer): TotpSecret {
    return new TotpSecret(Buffer.from(bytes));
  }

  /** Satu-satunya jalan keluar secret. Jangan diteruskan ke logger. */
  reveal(): Buffer {
    return Buffer.from(this.#bytes);
  }

  toBase32(): string {
    return base32Encode(this.#bytes);
  }

  toString(): string {
    return '[TotpSecret REDACTED]';
  }

  toJSON(): string {
    return '[TotpSecret REDACTED]';
  }
}

function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(encoded: string): Buffer {
  const clean = encoded.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) {
      throw new Error('Secret TOTP bukan base32 yang sah');
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Kode TOTP untuk satu langkah waktu tertentu. */
export function totpCodeAt(secret: TotpSecret, unixSeconds: number): string {
  const counter = Math.floor(unixSeconds / TOTP_PERIOD_SECONDS);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', secret.reveal()).update(buffer).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary =
    (((digest[offset] ?? 0) & 0x7f) << 24) |
    ((digest[offset + 1] ?? 0) << 16) |
    ((digest[offset + 2] ?? 0) << 8) |
    (digest[offset + 3] ?? 0);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

/**
 * Verifikasi kode TOTP dengan jendela ±1 langkah.
 * Perbandingan memakai `timingSafeEqual` supaya waktu eksekusi tidak
 * membocorkan berapa digit awal yang cocok.
 */
export function verifyTotp(
  secret: TotpSecret,
  code: string,
  unixSeconds: number,
  windowSteps = TOTP_WINDOW_STEPS,
): boolean {
  return matchTotpStep(secret, code, unixSeconds, windowSteps) !== null;
}

/**
 * Seperti `verifyTotp`, tetapi mengembalikan nomor langkah (counter RFC 6238)
 * yang cocok, atau `null`. Dipakai penyimpanan untuk anti-replay (ADR-0044):
 * langkah yang sudah dipakai tidak boleh diterima lagi. Semua langkah di
 * jendela selalu dibandingkan supaya waktu tidak membocorkan langkah mana.
 */
export function matchTotpStep(
  secret: TotpSecret,
  code: string,
  unixSeconds: number,
  windowSteps = TOTP_WINDOW_STEPS,
): number | null {
  if (!/^\d{6}$/.test(code)) {
    return null;
  }
  const expected = Buffer.from(code, 'utf8');
  const baseStep = Math.floor(unixSeconds / TOTP_PERIOD_SECONDS);
  let matched: number | null = null;
  for (let offset = -windowSteps; offset <= windowSteps; offset += 1) {
    const candidate = Buffer.from(
      totpCodeAt(secret, unixSeconds + offset * TOTP_PERIOD_SECONDS),
      'utf8',
    );
    if (
      matched === null &&
      candidate.length === expected.length &&
      timingSafeEqual(candidate, expected)
    ) {
      matched = baseStep + offset;
    }
  }
  return matched;
}

/** `otpauth://` URI untuk aplikasi authenticator. */
export function buildOtpauthUri(input: {
  readonly secret: TotpSecret;
  readonly accountName: string;
  readonly issuer?: string;
}): string {
  const issuer = input.issuer ?? 'Solva';
  const label = encodeURIComponent(`${issuer}:${input.accountName}`);
  const params = new URLSearchParams({
    secret: input.secret.toBase32(),
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
