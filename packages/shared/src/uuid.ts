/**
 * UUIDv7 untuk primary key yang diisi aplikasi (data-model 9.1).
 *
 * 48 bit milidetik Unix + 12 bit penghitung + 62 bit acak: id terurut waktu, sehingga index B-tree
 * tetap rapat dan paginasi cursor berdasarkan `id` mengikuti urutan pembuatan.
 *
 * `packages/db/src/uuid.ts` punya salinan untuk seeder (tanpa dependensi);
 * kode aplikasi memakai yang ini.
 */
import { randomBytes } from 'node:crypto';

// Monoton dalam satu proses (RFC 9562 §6.2 metode 1): id yang dibuat pada milidetik yang sama
// memakai penghitung 12 bit di `rand_a`, sehingga urutan pembuatan = urutan id. Tanpa ini, dua
// baris dengan `occurred_at` sama (satu transaksi) bisa terurut terbalik oleh bit acak.
let lastMs = -1;
let counter = 0;

export function uuidv7(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  let ms = now;
  if (ms <= lastMs) {
    counter += 1;
    if (counter > 0xfff) {
      lastMs += 1;
      counter = 0;
    }
    ms = lastMs;
  } else {
    lastMs = ms;
    counter = 0;
  }
  bytes[0] = Math.floor(ms / 2 ** 40) & 0xff;
  bytes[1] = Math.floor(ms / 2 ** 32) & 0xff;
  bytes[2] = Math.floor(ms / 2 ** 24) & 0xff;
  bytes[3] = Math.floor(ms / 2 ** 16) & 0xff;
  bytes[4] = Math.floor(ms / 2 ** 8) & 0xff;
  bytes[5] = ms & 0xff;
  bytes[6] = 0x70 | ((counter >> 8) & 0x0f); // versi 7 + penghitung (4 bit atas)
  bytes[7] = counter & 0xff;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // varian RFC 9562
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
