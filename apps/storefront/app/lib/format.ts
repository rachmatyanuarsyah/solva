const IDR = new Intl.NumberFormat('id-ID', {
  style: 'currency',
  currency: 'IDR',
  maximumFractionDigits: 0,
});

/** Harga desimal string (mis. "50000.0000") → "Rp 50.000". */
import type { Media } from './types';

export function formatPrice(price: string | null): string {
  if (price === null) return '';
  return IDR.format(Number(price)).replace(/\u00a0/g, ' ');
}

/** Harga untuk JSON-LD: angka tanpa nol berlebih ("50000.0000" → "50000"). */
export function schemaPrice(price: string): string {
  const n = Number(price);
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

export function mediaUrl(cdnBaseUrl: string, objectKey: string): string {
  return `${cdnBaseUrl.replace(/\/$/, '')}/${objectKey.split('/').map(encodeURIComponent).join('/')}`;
}

/** Potong deskripsi untuk meta description (±155 karakter, di batas kata). */
export function truncate(text: string, max = 155): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > 80 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Tanggal-waktu pembeli (WIB): "23 Des 2026 14.30 WIB". */
export function formatDeadline(iso: string | null): string {
  if (iso === null) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d)} WIB`;
}

/** Tanggal terbit (WIB): "2 Jan 2027". */
export function formatDate(iso: string): string {
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(iso));
}

/** Tanggal kalender tanpa zona waktu: "2026-12-24" → "24 Des 2026". */
export function formatDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(d);
}

/** Jumlah string desimal (skala ≤ 4) tanpa pembulatan float; hasil skala 4. */
export function sumDecimals(values: readonly string[]): string {
  let acc = 0n;
  for (const v of values) {
    const m = /^(\d+)(?:\.(\d{1,4}))?$/.exec(v);
    if (m === null) throw new Error(`Nominal tidak sah: ${v}`);
    acc += BigInt(m[1] as string) * 10000n + BigInt((m[2] ?? '').padEnd(4, '0'));
  }
  const s = acc.toString().padStart(5, '0');
  return `${s.slice(0, -4)}.${s.slice(-4)}`;
}

/** `srcset` satu format; `undefined` bila gambar tidak punya rendition (baris lama). */
export function mediaSrcSet(
  cdnBaseUrl: string,
  media: Media,
  format: 'webp' | 'avif',
): string | undefined {
  const set = (media.renditions ?? [])
    .filter((r) => r.format === format)
    .map((r) => `${mediaUrl(cdnBaseUrl, r.objectKey)} ${String(r.width)}w`);
  return set.length === 0 ? undefined : set.join(', ');
}
