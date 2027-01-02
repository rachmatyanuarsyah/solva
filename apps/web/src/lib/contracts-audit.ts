/** Audit log tenant (SCR-033) — salinan kontrak R1a `16` §3 dan `packages/domain/src/audit/api.ts`. */
export const AUDIT_PROCEDURES = {
  list: 'audit.list',
  actors: 'audit.actors',
  exportCsv: 'audit.exportCsv',
} as const;

export interface AuditItem {
  readonly id: string;
  readonly at: string;
  readonly actorType: string;
  readonly actorName: string;
  readonly categoryLabel: string | null;
  readonly action: string;
  readonly actionLabel: string;
  readonly resourceId: string | null;
  readonly resourceNumber: string | null;
  readonly orderNumber: string | null;
  readonly companyName: string | null;
  readonly flags: readonly { readonly code: string; readonly label: string }[];
  readonly detailVisible: boolean;
  readonly costHidden: boolean;
  readonly fields: readonly {
    readonly key: string;
    readonly label: string;
    readonly before: string | null;
    readonly after: string | null;
  }[];
}

export interface AuditPage {
  readonly tenantWide: boolean;
  readonly companies: readonly { readonly id: string; readonly name: string }[];
  readonly items: readonly AuditItem[];
  readonly nextCursor: string | null;
}

export interface AuditActors {
  readonly items: readonly { readonly id: string; readonly name: string }[];
}

export const AUDIT_CATEGORY_OPTIONS = [
  ['ORDER', 'Pesanan'],
  ['PAYMENT', 'Pembayaran'],
  ['REFUND', 'Refund'],
  ['FULFILLMENT', 'Pengiriman'],
  ['INVENTORY', 'Stok'],
  ['PURCHASING', 'Pembelian'],
  ['ACCOUNTING', 'Akuntansi'],
  ['CATALOG', 'Katalog'],
  ['PRICING', 'Harga'],
  ['STORE', 'Pengaturan toko'],
  ['CONTENT', 'Konten toko'],
  ['DATA', 'Data & ekspor'],
] as const;

/** Kalimat satu baris audit (`16` §6): "Fina menyetujui refund untuk SO-2026-000123". */
export function sentence(i: AuditItem): string {
  const document =
    i.resourceNumber ??
    (i.orderNumber !== null || i.resourceId === null ? null : `…${i.resourceId.slice(-8)}`);
  return [
    i.actorName,
    i.actionLabel,
    document,
    i.orderNumber === null ? null : `untuk ${i.orderNumber}`,
  ]
    .filter((x) => x !== null)
    .join(' ');
}

/** Apa yang ditulis di rincian bila tidak ada nilainya. */
export function detailNote(i: AuditItem): string | null {
  if (!i.detailVisible)
    return 'Rincian disembunyikan: Anda tidak punya izin membaca data ini di company tersebut.';
  if (i.costHidden)
    return 'Nilai persediaan disembunyikan: Anda tidak punya izin melihat harga pokok.';
  return i.fields.length === 0 ? 'Tidak ada rincian untuk tindakan ini.' : null;
}

const shift = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Tujuh hari terakhir termasuk hari ini. */
export const lastWeek = (today: string): { from: string; to: string } => ({
  from: shift(today, -6),
  to: today,
});

/** Bulan kalender sebelum `today`, untuk laporan audit bulanan. */
export function previousMonth(today: string): { from: string; to: string } {
  const to = shift(`${today.slice(0, 8)}01`, -1);
  return { from: `${to.slice(0, 8)}01`, to };
}

/** Pesan bila rentangnya belum dapat dimuat; `null` = sah. Batas 366 hari sama dengan server. */
export function rangeError(from: string, to: string): string | null {
  const [a, b] = [Date.parse(`${from}T00:00:00Z`), Date.parse(`${to}T00:00:00Z`)];
  if (Number.isNaN(a) || Number.isNaN(b)) return 'Isi kedua tanggal.';
  if (a > b) return 'Tanggal akhir tidak boleh sebelum tanggal awal.';
  return (b - a) / 86_400_000 + 1 > 366 ? 'Rentang paling lama 366 hari.' : null;
}
