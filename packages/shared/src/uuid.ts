/**
 * UUIDv7 untuk primary key yang diisi aplikasi (data-model 9.1).
 *
 * 48 bit milidetik Unix + 74 bit acak: id terurut waktu, sehingga index B-tree
 * tetap rapat dan paginasi cursor berdasarkan `id` mengikuti urutan pembuatan.
 *
 * `packages/db/src/uuid.ts` punya salinan untuk seeder (tanpa dependensi);
 * kode aplikasi memakai yang ini.
 */
import { randomBytes } from 'node:crypto';

export function uuidv7(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  bytes[0] = Math.floor(now / 2 ** 40) & 0xff;
  bytes[1] = Math.floor(now / 2 ** 32) & 0xff;
  bytes[2] = Math.floor(now / 2 ** 24) & 0xff;
  bytes[3] = Math.floor(now / 2 ** 16) & 0xff;
  bytes[4] = Math.floor(now / 2 ** 8) & 0xff;
  bytes[5] = now & 0xff;
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70; // versi 7
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // varian RFC 9562
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
