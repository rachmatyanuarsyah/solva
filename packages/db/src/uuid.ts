/**
 * UUIDv7 — R0-22 memakai ini untuk semua id fixture.
 *
 * UUIDv7 = 48 bit milidetik Unix + 74 bit acak. Keunggulannya untuk fixture:
 * id terurut waktu, jadi urutan insert deterministik dan diff snapshot stabil.
 * Implementasi lokal supaya paket db tidak menambah dependensi runtime hanya
 * untuk seeder; `@solva/shared` tetap sumber kebenaran untuk aplikasi.
 */
import { randomBytes } from 'node:crypto';

export function uuidv7(now = Date.now()): string {
  const bytes = randomBytes(16);
  // 48 bit pertama: milidetik Unix, big-endian.
  bytes[0] = (now / 2 ** 40) & 0xff;
  bytes[1] = (now / 2 ** 32) & 0xff;
  bytes[2] = (now / 2 ** 24) & 0xff;
  bytes[3] = (now / 2 ** 16) & 0xff;
  bytes[4] = (now / 2 ** 8) & 0xff;
  bytes[5] = now & 0xff;
  // versi 7
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  // varian RFC 4122
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * UUID deterministik dari sebuah label — untuk fixture yang harus punya id
 * stabil antar-run (mis. tenant demo). Bukan UUIDv7: ini UUIDv5-style hash,
 * sengaja supaya seeder idempotent tanpa tabel pemetaan.
 */
import { createHash } from 'node:crypto';

export function stableUuid(label: string): string {
  const h = createHash('sha256').update(`solva-fixture:${label}`).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
