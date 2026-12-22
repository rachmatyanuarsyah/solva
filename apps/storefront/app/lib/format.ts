const IDR = new Intl.NumberFormat('id-ID', {
  style: 'currency',
  currency: 'IDR',
  maximumFractionDigits: 0,
});

/** Harga desimal string (mis. "50000.0000") → "Rp 50.000". */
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

/** JSON untuk <script type="application/ld+json">: cegah penutupan tag lewat `</`. */
export function jsonLd(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}
