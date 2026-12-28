/**
 * Bentuk CSV saldo awal (kontrak R1a `14` §3.4), dipakai domain untuk membaca berkas dan web untuk
 * template. Subpath tersendiri supaya web tidak membawa modul `node:crypto` milik index.
 */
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
