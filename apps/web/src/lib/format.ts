/**
 * Format uang dan waktu untuk Admin SPA — design-system §14.1:
 * uang `Rp1.234.567`, tanggal `dd MMM yyyy`, zona waktu company.
 *
 * Uang diproses sebagai STRING desimal (ADR-011). Tidak ada `Number()` /
 * `parseFloat` pada nilai uang di berkas ini.
 */

const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

/** `"1234567.5000"` → `"Rp1.234.567,5"`; `null` → `"—"`. */
export function formatRupiah(value: string | null | undefined): string {
  if (value === null || value === undefined) return '—';
  const match = DECIMAL_RE.exec(value.trim());
  if (match === null) return value;
  const [, sign = '', whole = '0', fraction = ''] = match;
  const grouped = whole.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const trimmed = fraction.replace(/0+$/, '');
  return `${sign}Rp${grouped}${trimmed === '' ? '' : `,${trimmed}`}`;
}

/**
 * Masukan uang gaya Indonesia → string desimal kontrak, atau `null` bila
 * tidak sah. Titik = pemisah ribuan, koma = desimal: `15.000` → `15000`,
 * `15.000,5` → `15000.5`. Maksimal 4 digit desimal (NUMERIC(19,4)).
 */
export function parseRupiahInput(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^rp\s*/i, '')
    .replace(/\s+/g, '');
  if (cleaned === '') return null;
  if (!/^[1-9]\d{0,2}(\.\d{3})+(,\d{1,4})?$|^\d+(,\d{1,4})?$/.test(cleaned)) return null;
  const [whole = '', fraction] = cleaned.split(',');
  const digits = whole.replace(/\./g, '').replace(/^0+(?=\d)/, '');
  if (digits.length > 15) return null;
  return fraction === undefined ? digits : `${digits}.${fraction}`;
}

/**
 * Angka gaya Indonesia → string desimal kontrak, atau `null` bila tidak sah. Sama dengan
 * tampilan `formatQuantity`: titik = ribuan, koma = desimal (`1.000` → `1000`, `1,5` → `1.5`).
 * `1.5` dan `0.500` ditolak, tidak ditebak. Nilai dari server WAJIB lewat `formatQuantity` sebelum mengisi
 * input. `signed`: boleh negatif (delta stok). `maxFraction`: 6 untuk qty, 8 untuk biaya satuan.
 */
export function parseQuantityInput(
  raw: string,
  { maxFraction = 6, signed = false }: { maxFraction?: number; signed?: boolean } = {},
): string | null {
  const cleaned = raw.trim().replace(/^\u2212/, '-');
  const re = new RegExp(
    `^(-?)([1-9]\\d{0,2}(?:\\.\\d{3}){1,4}|\\d{1,13})(?:,(\\d{1,${String(maxFraction)}}))?$`,
  );
  const m = re.exec(cleaned);
  if (m === null) return null;
  const [, sign = '', whole = '', fraction] = m;
  if (sign !== '' && !signed) return null;
  const digits = whole.replace(/\./g, '').replace(/^0+(?=\d)/, '');
  return `${sign}${digits}${fraction === undefined ? '' : `.${fraction}`}`;
}

/** ISO → `18 Des 2026 14.30` di zona waktu company. */
export function formatDateTime(iso: string | null | undefined, timeZone: string): string {
  if (iso === null || iso === undefined) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('id-ID', {
    timeZone,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function offsetMinutes(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type: string): number => {
    const part = parts.find((p) => p.type === type)?.value ?? '0';
    return Number.parseInt(part, 10);
  };
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return Math.round((asUtc - utcMs) / 60_000);
}

/**
 * Nilai `<input type="datetime-local">` dibaca sebagai jam dinding di zona
 * waktu COMPANY (bukan zona browser) → ISO UTC. `null` bila kosong/tidak sah.
 */
export function zonedLocalToIso(local: string, timeZone: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
  if (m === null) return null;
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  let utc = wall - offsetMinutes(wall, timeZone) * 60_000;
  // Satu koreksi untuk jam di sekitar pergantian offset.
  utc = wall - offsetMinutes(utc, timeZone) * 60_000;
  const iso = new Date(utc).toISOString();
  // Jam dinding yang tidak ada / ganda (pergantian DST) → tolak, jangan digeser diam-diam.
  return isoToZonedLocal(iso, timeZone) === local ? iso : null;
}

/** Tanggal kalender `YYYY-MM-DD` → `25 Des 2026`, tanpa zona waktu. */
export function formatDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'UTC',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date);
}

/** ISO → nilai `datetime-local` di zona waktu company. */
export function isoToZonedLocal(iso: string, timeZone: string): string {
  const utc = new Date(iso).getTime();
  const local = new Date(utc + offsetMinutes(utc, timeZone) * 60_000);
  return local.toISOString().slice(0, 16);
}

/**
 * Kunci idempotency per niat submit (kontrak api §10.4). `randomUUID` hanya
 * ada di secure context; host admin HTTP non-localhost memakai UUID v4 dari
 * `getRandomValues` (tersedia di semua konteks).
 */
export function newIdempotencyKey(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Kuantitas string desimal → `1.234,5` (tanpa satuan, tanpa `Number()`). */
export function formatQuantity(value: string | null | undefined): string {
  if (value === null || value === undefined) return '—';
  const match = DECIMAL_RE.exec(value.trim());
  if (match === null) return value;
  const [, sign = '', whole = '0', fraction = ''] = match;
  const grouped = whole.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const trimmed = fraction.replace(/0+$/, '');
  return `${sign}${grouped}${trimmed === '' ? '' : `,${trimmed}`}`;
}

/**
 * Tanggal kalender `YYYY-MM-DD` (tanpa jam, mis. tanggal dokumen) → `18 Des 2026`.
 * Dibaca sebagai tanggal UTC supaya tidak bergeser oleh zona waktu peramban.
 */
export function formatDocumentDate(value: string | null | undefined): string {
  if (value === null || value === undefined) return '—';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'UTC',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date);
}

/** `YYYY-MM-DD` → `Desember 2026`. */
export function formatMonth(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'UTC',
    month: 'long',
    year: 'numeric',
  }).format(date);
}
