/**
 * CSV ekspor (kontrak R1a `06` §8): dipakai ekspor akuntansi dan laporan pembelian (`13` §8).
 */
export const MAX_EXPORT_ROWS = 50_000;

/** Label wajib 3.1.15.1. */
export const REPORT_LABEL =
  'Laporan operasional platform — tidak mencakup jurnal yang dibuat di luar platform';

/** Sel teks: anti formula injection (06 §8) lalu kutip RFC 4180. */
export function text(v: string | null | undefined): string {
  let s = v ?? '';
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Sel angka/tanggal: apa adanya (saldo boleh negatif). */
export const raw = (v: string | number | null | undefined): string =>
  v === null || v === undefined ? '' : String(v);

/** `label` = baris pertama; `null` untuk berkas yang bukan laporan akuntansi. */
export function csv(
  header: readonly string[],
  rows: readonly string[][],
  label: string | null = REPORT_LABEL,
): string {
  const lines = [
    ...(label === null ? [] : [text(label)]),
    header.join(','),
    ...rows.map((r) => r.join(',')),
  ];
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
