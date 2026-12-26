/**
 * Berkas dan isian saldo awal menjadi baris bertipe — kontrak R1a `14` §3.4 (FR-122).
 *
 * Tidak ada nilai yang ditebak: angka berpemisah ribuan atau ambigu ditolak dengan nomor barisnya.
 */
import { formatScaled, parseScaled } from '../inventory/decimal.js';

export const OPENING_LINE_TYPES = [
  'STOCK',
  'AP_OPEN',
  'GRNI_OPEN',
  'CUSTOMER_DEPOSIT',
  'CASH_BANK',
  'OTHER',
] as const;
export type OpeningLineType = (typeof OPENING_LINE_TYPES)[number];

interface Spec {
  readonly columns: readonly string[];
  readonly optional?: readonly string[];
  readonly max: number;
  readonly example: readonly string[];
}

export const OPENING_SPECS: Readonly<Record<OpeningLineType, Spec>> = {
  STOCK: {
    columns: ['kode_gudang', 'kode_lokasi', 'kode_sku', 'qty', 'harga_per_satuan'],
    optional: ['kode_lokasi'],
    max: 1000,
    example: ['WH-01', '', 'KODE-SKU', '24', '15000'],
  },
  AP_OPEN: {
    columns: [
      'tipe_supplier',
      'nama_supplier',
      'nomor_tagihan',
      'tanggal_tagihan',
      'jatuh_tempo',
      'sisa',
    ],
    max: 500,
    example: ['GOODS', 'PT Contoh', 'INV-001', '2026-12-01', '2026-12-31', '1250000'],
  },
  GRNI_OPEN: {
    columns: ['nama_supplier', 'referensi_penerimaan', 'nilai'],
    max: 500,
    example: ['PT Contoh', 'SJ-001', '750000'],
  },
  CUSTOMER_DEPOSIT: {
    columns: ['nomor_order', 'jumlah'],
    max: 200,
    example: ['SO-2026-000001', '115000'],
  },
  CASH_BANK: {
    columns: ['kode_kas_bank', 'saldo'],
    max: 50,
    example: ['BANK-1', '80000000'],
  },
  OTHER: {
    columns: ['kode_akun', 'debit', 'kredit'],
    optional: ['debit', 'kredit'],
    max: 200,
    example: ['1-2000', '5000000', ''],
  },
};

/** Batas berkas unggahan (`14` §8). */
export const OPENING_CSV_MAX_BYTES = 1_000_000;

export interface RowError {
  readonly lineType: OpeningLineType;
  /** Nomor baris seperti di Excel (judul = 1), atau urutan isian di layar; 0 = seluruh berkas. */
  readonly row: number;
  readonly column: string | null;
  readonly message: string;
  readonly reason?: 'AMOUNT_MISMATCH';
}

export interface RawRow {
  readonly row: number;
  readonly cells: Readonly<Record<string, string>>;
}

/** Sel CSV (RFC 4180); `null` bila kutipnya tidak tertutup atau diikuti teks lain. */
function records(content: string, delimiter: string): string[][] | null {
  const out: string[][] = [];
  let record: string[] = [];
  let cell = '';
  let quoted = false;
  /** Kutip sudah ditutup: hanya pemisah atau akhir baris yang boleh menyusul. */
  let closed = false;
  for (let i = 0; i < content.length; i += 1) {
    const c = content[i] as string;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (content[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (closed && c !== delimiter && c !== '\n' && c !== '\r') return null;
    else if (c === '"' && cell === '') quoted = true;
    else if (c === delimiter) {
      record.push(cell);
      cell = '';
      closed = false;
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && content[i + 1] === '\n') i += 1;
      record.push(cell);
      out.push(record);
      record = [];
      cell = '';
      closed = false;
    } else cell += c;
  }
  if (quoted) return null;
  if (cell !== '' || record.length > 0) out.push([...record, cell]);
  return out;
}

const heading = (cell: string): string => cell.trim().toLowerCase();

/** Baris berkas; galat judul atau bentuk berkas memakai `row` 0 atau 1. */
export function readOpeningCsv(
  lineType: OpeningLineType,
  content: string,
): { readonly rows: readonly RawRow[]; readonly errors: readonly RowError[] } {
  const spec = OPENING_SPECS[lineType];
  const fail = (row: number, column: string | null, message: string) => ({
    rows: [],
    errors: [{ lineType, row, column, message }],
  });
  const body = content.replace(/^\uFEFF/, '');
  const first = body.split(/\r?\n|\r/, 1)[0] ?? '';
  const score = (d: string): number =>
    first.split(d).filter((c) => spec.columns.includes(heading(c.replaceAll('"', '')))).length;
  const delimiter = [',', ';', '\t'].sort((a, b) => score(b) - score(a))[0] as string;
  const all = records(body, delimiter);
  if (all === null)
    return fail(0, null, 'Tanda kutip di berkas tidak ditutup atau diikuti teks lain');
  const header = (all[0] ?? []).map(heading);
  const missing = spec.columns.filter((c) => !header.includes(c));
  if (missing.length > 0) return fail(1, null, `Judul kolom belum ada: ${missing.join(', ')}`);
  const seen = new Set<string>();
  for (const h of header) {
    if (h === '') continue;
    if (!spec.columns.includes(h)) return fail(1, h.slice(0, 60), 'Kolom tidak dikenal');
    if (seen.has(h)) return fail(1, h, 'Judul kolom ganda');
    seen.add(h);
  }
  const rows: RawRow[] = [];
  const errors: RowError[] = [];
  all.slice(1).forEach((record, i) => {
    if (record.every((c) => c.trim() === '')) return;
    const row = i + 2;
    // Jumlah sel wajib sama dengan judul: desimal koma tanpa kutip menambah satu sel, walaupun
    // sel lebihnya kosong.
    if (
      record.length !== header.length ||
      record.some((c, k) => c.trim() !== '' && header[k] === '')
    ) {
      errors.push({
        lineType,
        row,
        column: null,
        message: 'Jumlah kolom berbeda dari judul; beri tanda kutip pada angka berkoma, "0,5"',
      });
      return;
    }
    rows.push({
      row,
      cells: Object.fromEntries(spec.columns.map((c) => [c, record[header.indexOf(c)] ?? ''])),
    });
  });
  if (rows.length === 0 && errors.length === 0) return fail(0, null, 'Berkas tidak berisi baris');
  if (rows.length > spec.max) return fail(0, null, `Maksimal ${String(spec.max)} baris`);
  return { rows, errors };
}

/** Template unduhan: judul dan satu baris contoh. */
export function openingTemplate(lineType: OpeningLineType): {
  readonly filename: string;
  readonly contentType: 'text/csv';
  readonly content: string;
} {
  const spec = OPENING_SPECS[lineType];
  return {
    filename: `saldo-awal-${lineType.toLowerCase().replaceAll('_', '-')}.csv`,
    contentType: 'text/csv',
    content: `\uFEFF${spec.columns.join(',')}\r\n${spec.example.join(',')}\r\n`,
  };
}

const NUMBER_RE = /^(-?)(\d+)(?:[.,](\d+))?$/;

export type Parsed = { readonly value: bigint } | { readonly error: string };

/** Angka CSV: tanpa pemisah ribuan, desimal titik atau koma, skala tetap. */
export function readNumber(text: string, scale: number, max: bigint): Parsed {
  const t = text.trim();
  const m = NUMBER_RE.exec(t);
  if (m === null) return { error: 'Angka tanpa pemisah ribuan, misalnya 1500 atau 1500.5' };
  const [, sign = '', whole = '', fraction] = m;
  if (fraction?.length === 3 && !/^0+$/.test(whole))
    return { error: `Ambigu: tulis ${sign}${whole}${fraction} atau ${sign}${whole}.${fraction}0` };
  const value = parseScaled(fraction === undefined ? t : `${sign}${whole}.${fraction}`, scale);
  if (value === null) return { error: `Maksimal ${String(scale)} angka di belakang koma` };
  if (value >= max || value <= -max) return { error: 'Angka terlalu besar' };
  return { value };
}

/** `YYYY-MM-DD` atau `DD/MM/YYYY` yang benar-benar ada, sejak tahun 2000; selain itu `null`. */
export function readDate(text: string): string | null {
  const t = text.trim();
  const local = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
  const iso =
    local === null
      ? t
      : `${local[3] as string}-${(local[2] as string).padStart(2, '0')}-${(local[1] as string).padStart(2, '0')}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const at = new Date(`${iso}T00:00:00Z`);
  return iso >= '2000-01-01' && !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === iso
    ? iso
    : null;
}

export const plain = (n: bigint, scale: number): string => formatScaled(n, scale);
