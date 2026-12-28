/**
 * Saldo awal — kontrak R1a `14-kontrak-saldo-awal.md` §3, §7, §8 (S10a). Salinan bentuk keluaran
 * `packages/domain/src/opening/`. Uang = STRING desimal (ADR-011).
 */
import { OPENING_LINE_TYPES, OPENING_SPECS, openingTemplate } from '@solva/shared/opening-balance';
import type { OpeningLineType } from '@solva/shared/opening-balance';
import { fieldErrorsOf, isApiError } from './errors.js';
import { parseQuantityInput } from './format.js';

const P = 'accounting.openingBalance';
export const OPENING_PROCEDURES = {
  list: `${P}.list`,
  preview: `${P}.preview`,
  lines: `${P}.lines`,
  notice: `${P}.notice`,
  create: `${P}.create`,
  setCutOverDate: `${P}.setCutOverDate`,
  setLines: `${P}.setLines`,
  validate: `${P}.validate`,
  reopen: `${P}.reopen`,
  approve: `${P}.approve`,
  cancel: `${P}.cancel`,
  post: `${P}.post`,
  reverse: `${P}.reverse`,
  copyFromReversed: `${P}.copyFromReversed`,
  voidOrder: `${P}.voidOrder`,
  export: `${P}.export`,
} as const;

export type OpeningStatus =
  'DRAFT' | 'VALIDATED' | 'APPROVED' | 'POSTED' | 'REVERSED' | 'CANCELLED';

export const OPENING_STATUS_LABEL: Readonly<Record<OpeningStatus, string>> = {
  DRAFT: 'Draf',
  VALIDATED: 'Menunggu persetujuan',
  APPROVED: 'Disetujui, belum diposting',
  POSTED: 'Diposting',
  REVERSED: 'Dibalik',
  CANCELLED: 'Dibatalkan',
};

export type OpeningBlocker =
  'ALREADY_POSTED' | 'PAYMENT_RECEIPT' | 'STOCK_POSTING' | 'SYSTEM_JOURNAL';

export const OPENING_BLOCKER_LABEL: Readonly<Record<OpeningBlocker, string>> = {
  ALREADY_POSTED: 'Saldo awal company ini sudah diposting.',
  PAYMENT_RECEIPT: 'Sudah ada pembayaran customer yang dicatat.',
  STOCK_POSTING:
    'Sudah ada pergerakan stok: penerimaan barang, adjustment, opname, atau penyerahan barang.',
  SYSTEM_JOURNAL: 'Sudah ada transaksi yang dijurnal, misalnya tagihan kurir atau refund.',
};

export { OPENING_LINE_TYPES, openingTemplate };
export type { OpeningLineType };

interface OpeningTypeText {
  readonly label: string;
  readonly hint: string;
  /** Judul kolom di layar, urut sama dengan kolom CSV. */
  readonly headings: readonly string[];
  /** Kolom angka: tampil rata kanan dengan format Indonesia. */
  readonly numeric: readonly string[];
}

const TYPE_TEXT: Readonly<Record<OpeningLineType, OpeningTypeText>> = {
  STOCK: {
    label: 'Stok',
    hint: 'Jumlah stok fisik dan harga pokok per satuan dasar. Lokasi kosong berarti lokasi utama gudang.',
    headings: ['Gudang', 'Lokasi', 'SKU', 'Jumlah', 'Harga pokok'],
    numeric: ['qty', 'harga_per_satuan'],
  },
  AP_OPEN: {
    label: 'Utang supplier',
    hint: 'Tagihan yang belum lunas. Supplier harus sudah terdaftar di Pembelian; tipe GOODS (barang) atau COURIER (kurir).',
    headings: ['Tipe', 'Supplier', 'Nomor tagihan', 'Tanggal', 'Jatuh tempo', 'Sisa utang'],
    numeric: ['sisa'],
  },
  GRNI_OPEN: {
    label: 'Barang diterima, belum ditagih',
    hint: 'Nilai barang yang sudah diterima dari supplier tetapi tagihannya belum datang.',
    headings: ['Supplier', 'Referensi', 'Nilai'],
    numeric: ['nilai'],
  },
  CUSTOMER_DEPOSIT: {
    label: 'Pesanan lama yang sudah dibayar',
    hint: 'Ketik dulu tiap pesanan di Pesanan → Order manual dengan pilihan "Pesanan lama", lalu unggah nomor dan totalnya.',
    headings: ['Nomor pesanan', 'Total pesanan'],
    numeric: ['jumlah'],
  },
  CASH_BANK: {
    label: 'Kas dan bank',
    hint: 'Saldo tiap kas dan rekening di akhir tanggal cut-over. Saldo negatif hanya untuk bank.',
    headings: ['Kas/bank', 'Saldo'],
    numeric: ['saldo'],
  },
  OTHER: {
    label: 'Akun lain',
    hint: 'Aset, liabilitas, dan ekuitas lain. Isi debit atau kredit, salah satu saja.',
    headings: ['Akun', 'Debit', 'Kredit'],
    numeric: ['debit', 'kredit'],
  },
};

/** Teks layar digabung dengan kolom dan batas yang dipakai server. */
const typeSpec = (t: OpeningLineType) => ({
  ...TYPE_TEXT[t],
  max: OPENING_SPECS[t].max,
  /** [kolom CSV, judul di layar]. */
  columns: OPENING_SPECS[t].columns.map((c, i) => [c, TYPE_TEXT[t].headings[i] ?? c] as const),
});
export const OPENING_TYPES: Readonly<Record<OpeningLineType, ReturnType<typeof typeSpec>>> = {
  STOCK: typeSpec('STOCK'),
  AP_OPEN: typeSpec('AP_OPEN'),
  GRNI_OPEN: typeSpec('GRNI_OPEN'),
  CUSTOMER_DEPOSIT: typeSpec('CUSTOMER_DEPOSIT'),
  CASH_BANK: typeSpec('CASH_BANK'),
  OTHER: typeSpec('OTHER'),
};

/** Bagian yang pernah disentuh pembuat (`details.makers`): jenis baris, tanggal, atau pesanan. */
export const makerPartLabel = (part: string): string =>
  part === 'CUT_OVER'
    ? 'tanggal cut-over'
    : part === 'ORDERS'
      ? 'pesanan lama'
      : part in OPENING_TYPES
        ? OPENING_TYPES[part as OpeningLineType].label.toLowerCase()
        : part;

export interface OpeningBalance {
  readonly openingBalanceId: string;
  readonly status: OpeningStatus;
  readonly cutOverDate: string;
  readonly updatedAt: string;
  readonly createdAt: string;
  readonly createdByName: string | null;
  readonly validatedAt: string | null;
  readonly validatedByName: string | null;
  readonly approvedAt: string | null;
  readonly approvedByName: string | null;
  readonly selfApproved: boolean;
  readonly postedAt: string | null;
  readonly postedByName: string | null;
  /** Jurnal selain stok; `null` bila dokumen hanya berisi stok. */
  readonly journalEntryId: string | null;
  readonly cancelReason: string | null;
  readonly reversedAt: string | null;
  readonly reversedByName: string | null;
  readonly reversalReason: string | null;
}

export interface OpeningList {
  readonly items: readonly OpeningBalance[];
  /** `null` = saldo awal masih mungkin. */
  readonly blocker: OpeningBlocker | null;
  readonly today: string;
  readonly firstPeriodStart: string;
  /** Tahun buku terkunci: cut-over tidak boleh sebelum `firstPeriodStart`. */
  readonly locked: boolean;
}

export interface OpeningWriteResult {
  readonly openingBalanceId: string;
  readonly status: OpeningStatus;
  readonly cutOverDate: string;
  readonly updatedAt: string;
}

export interface OpeningRowError {
  readonly lineType: OpeningLineType;
  /** Nomor baris di Excel (judul = 1) atau urutan isian di layar; 0 = seluruh berkas. */
  readonly row: number;
  readonly column: string | null;
  readonly message: string;
}

export interface OpeningPreview {
  readonly totals: readonly {
    readonly lineType: OpeningLineType;
    readonly lineCount: number;
    readonly debit: string;
    readonly credit: string;
  }[];
  readonly debit: string;
  readonly credit: string;
  /** Ekuitas Saldo Awal: kredit bila > 0, debit bila < 0. */
  readonly equity: string;
  readonly blocker: OpeningBlocker | null;
  readonly problems: readonly {
    readonly code: string;
    readonly message: string;
    readonly shortages?: readonly { readonly skuCode: string; readonly shortage: string }[];
  }[];
  readonly errorCount: number;
  readonly errors: readonly OpeningRowError[];
  readonly warnings: readonly {
    readonly code: 'MANUAL_JOURNALS' | 'UNLISTED_ORDERS' | 'ZERO_UNIT_COST';
    readonly count: number;
    readonly orderNumbers?: readonly string[];
  }[];
}

export interface OpeningLines {
  readonly items: readonly {
    readonly row: number;
    readonly cells: Readonly<Record<string, string>>;
    readonly amount: string;
  }[];
  readonly nextCursor: number | null;
}

/**
 * Angka ketikan gaya Indonesia → sel CSV, atau `null`. Desimal ditulis empat angka supaya server
 * tidak membacanya sebagai pemisah ribuan (`1,125` → `1.1250`).
 */
export function openingAmountCell(raw: string, signed: boolean): string | null {
  const n = parseQuantityInput(raw, { maxFraction: 4, signed });
  if (n === null) return null;
  const [whole = '', fraction] = n.split('.');
  return fraction === undefined ? whole : `${whole}.${fraction.padEnd(4, '0')}`;
}

/** Galat per baris dari impor, ketikan, atau pengajuan. */
export function openingRowErrors(error: unknown): {
  readonly count: number;
  readonly rows: readonly OpeningRowError[];
} | null {
  if (!isApiError(error)) return null;
  const rows = error.details?.['rowErrors'];
  if (!Array.isArray(rows)) return null;
  const count = error.details?.['errorCount'];
  return {
    count: typeof count === 'number' ? count : rows.length,
    rows: rows as readonly OpeningRowError[],
  };
}

/** Dokumen di layar basi: versi berubah atau statusnya sudah pindah. */
export const isStaleOpening = (error: unknown): boolean =>
  isApiError(error) &&
  (error.details?.['reason'] === 'STALE_OPENING_BALANCE' ||
    error.code === 'INVALID_STATE_TRANSITION');

/** `true` bila galat hanya berisi galat baris, yang ditampilkan di tabelnya sendiri. */
export const onlyRowErrors = (error: unknown): boolean =>
  openingRowErrors(error) !== null && Object.keys(fieldErrorsOf(error)).length === 0;
