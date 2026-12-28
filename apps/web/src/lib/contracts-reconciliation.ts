/**
 * Rekonsiliasi dan hitung ulang (SCR-022) — salinan kontrak R1a `15` §3–§5, §7 dan keluaran
 * `packages/domain/src/reconciliation/api.ts`, dengan penjelasan awam per kode.
 */
import { formatQuantity, formatRupiah } from './format.js';

export const RECONCILIATION_PROCEDURES = {
  run: 'inventory.reconciliation.run',
  listRuns: 'inventory.reconciliation.listRuns',
  listExceptions: 'inventory.reconciliation.listExceptions',
  previewRebuild: 'inventory.admin.previewRebuild',
  rebuild: 'inventory.admin.rebuildProjections',
} as const;

export interface ReconciliationRun {
  readonly runId: string;
  readonly trigger: 'SCHEDULED' | 'MANUAL' | 'REBUILD';
  readonly status: 'WAITING' | 'RUNNING' | 'PASSED' | 'FAILED';
  readonly requestedAt: string;
  readonly requestedByName: string | null;
  readonly finishedAt: string | null;
  readonly checkedPools: number | null;
  readonly exceptionCount: number | null;
  readonly exceptionsByCheck: Readonly<Record<string, number>> | null;
  readonly errorCode: string | null;
}

export interface ReconciliationException {
  readonly position: number;
  readonly check: string;
  readonly warehouseId: string | null;
  readonly warehouseName: string | null;
  readonly skuId: string | null;
  readonly skuCode: string | null;
  readonly skuName: string | null;
  readonly locationCode: string | null;
  readonly part: string | null;
  readonly expected: string | null;
  readonly actual: string | null;
  readonly amountHidden: boolean;
}

export interface ProjectionState {
  readonly quantityOnHand: string;
  readonly quantityReserved: string;
  readonly inventoryValue: string;
  readonly averageCost: string;
  readonly lastCostLedgerId: string | null;
  readonly locations: readonly {
    readonly locationId: string;
    readonly locationCode: string;
    readonly quantity: string;
  }[];
}

export type RebuildProblem =
  | { readonly code: 'LEDGER_INCONSISTENT' }
  | {
      readonly code: 'REBUILD_BELOW_ZERO';
      readonly quantityShort: string;
      readonly locations: readonly {
        readonly locationId: string;
        readonly quantityShort: string;
      }[];
      readonly valueShort: string;
      readonly quantityForValue: string | null;
    }
  | { readonly code: 'REBUILD_BELOW_RESERVED'; readonly quantityShort: string };

export interface RebuildPreview {
  readonly before: ProjectionState;
  readonly after: ProjectionState;
  readonly changed: boolean;
  readonly problem: RebuildProblem | null;
  readonly locationCodes: Readonly<Record<string, string>>;
}

export const isPending = (run: ReconciliationRun): boolean =>
  run.status === 'WAITING' || run.status === 'RUNNING';

export function runStatus(run: ReconciliationRun): {
  readonly tone: 'neutral' | 'success' | 'danger' | 'info';
  readonly label: string;
} {
  if (run.status === 'WAITING') return { tone: 'neutral', label: 'Menunggu' };
  if (run.status === 'RUNNING') return { tone: 'info', label: 'Sedang diperiksa' };
  if (run.status === 'PASSED') return { tone: 'success', label: 'Lulus' };
  return run.errorCode === null
    ? { tone: 'danger', label: 'Ada selisih' }
    : { tone: 'danger', label: 'Tidak selesai' };
}

export const runTrigger = (run: ReconciliationRun): string =>
  run.trigger === 'SCHEDULED'
    ? 'Terjadwal'
    : `${run.trigger === 'REBUILD' ? 'Setelah hitung ulang' : 'Diminta'}${
        run.requestedByName === null || run.requestedByName === ''
          ? ''
          : ` oleh ${run.requestedByName}`
      }`;

export const CHECK_LABEL: Readonly<Record<string, string>> = {
  'R-01': 'Stok tidak sama dengan jumlah keluar-masuknya',
  'R-02': 'Stok per lokasi tidak cocok',
  'R-03': 'Stok dipesan tidak sama dengan reservasi pesanan',
  'R-04': 'Stok dipesan melebihi stok yang ada',
  'R-05': 'Nilai persediaan tidak sama dengan riwayat nilainya',
  'R-06': 'Riwayat nilai tidak cocok dengan stok',
  'R-07': 'Pergerakan stok tanpa riwayat nilai',
  'R-08': 'Harga rata-rata atau sisa nilai tidak cocok',
  'R-09': 'Ada stok di gudang transit',
  'R-11': 'Rincian transaksi tidak sama dengan buku besar',
};

const PURPOSE_LABEL: Readonly<Record<string, string>> = {
  CUSTOMER_DEPOSIT: 'Deposit customer',
  SHIPPING_PASS_THROUGH: 'Titipan ongkir',
  REFUND_PAYABLE: 'Utang refund',
  ACCOUNTS_PAYABLE: 'Utang supplier',
  GRNI: 'Barang diterima, belum ditagih (GRNI)',
  UNIQUE_CODE_CLEARING: 'Kode unik',
};

export const purposeLabel = (purpose: string | null): string =>
  PURPOSE_LABEL[purpose ?? ''] ?? purpose ?? '';

const PART_LABEL: Readonly<Record<string, string>> = {
  'R-02 LOCATION': 'di satu lokasi',
  'R-02 TOTAL': 'jumlah semua lokasi',
  'R-06 TOTAL': 'jumlah seluruh riwayat',
  'R-06 ROW': 'satu baris riwayat',
  'R-06 RUNNING_QUANTITY': 'stok berjalan',
  'R-06 RUNNING_VALUE': 'nilai berjalan',
  'R-08 VALUE': 'stok habis tetapi masih bernilai',
  'R-08 AVERAGE': 'harga rata-rata',
  'R-08 COST_HISTORY': 'rujukan riwayat nilai terakhir',
};

export const partLabel = (e: ReconciliationException): string | null =>
  PART_LABEL[`${e.check} ${e.part ?? ''}`] ?? null;

const isMoney = (e: ReconciliationException): boolean =>
  e.check === 'R-05' ||
  e.check === 'R-11' ||
  (e.check === 'R-08' && e.part !== 'COST_HISTORY') ||
  e.part === 'RUNNING_VALUE' ||
  (e.check === 'R-09' && e.part === 'VALUE');

export function amountText(e: ReconciliationException, value: string | null): string {
  if (e.amountHidden || value === null) return 'Disembunyikan';
  // Id baris riwayat, bukan jumlah; 0 = tidak ada.
  if (e.part === 'COST_HISTORY') return Number(value) === 0 ? 'Tidak ada' : `Baris ${value}`;
  return isMoney(e) ? formatRupiah(value) : formatQuantity(value);
}

/** Jalan keluar satu selisih (`15` §7): hitung ulang, atau hubungi dukungan. */
export function remedy(e: ReconciliationException): 'REBUILD' | 'SUPPORT' {
  const rebuildable =
    ['R-01', 'R-02', 'R-03', 'R-04', 'R-05', 'R-08'].includes(e.check) ||
    (e.check === 'R-06' && e.part !== 'ROW');
  return rebuildable && e.warehouseId !== null && e.skuId !== null ? 'REBUILD' : 'SUPPORT';
}

/** Langkah `15` §5.3 untuk hitung ulang yang ditolak; `null` = hubungi dukungan. */
export function problemSteps(p: RebuildPreview): readonly string[] | null {
  const { problem } = p;
  if (problem === null) return [];
  if (problem.code === 'LEDGER_INCONSISTENT') return null;
  if (problem.code === 'REBUILD_BELOW_RESERVED')
    return [
      `Batalkan pesanan yang memesannya, atau buat adjustment masuk ${formatQuantity(problem.quantityShort)} bila barangnya memang ada.`,
      'Hitung ulang lagi.',
    ];
  const steps = problem.locations.map(
    (l) =>
      `Buat adjustment masuk ${formatQuantity(l.quantityShort)} di lokasi ${p.locationCodes[l.locationId] ?? '—'}, lalu setujui.`,
  );
  if (steps.length > 0) return [...steps, 'Hitung ulang lagi.'];
  if (problem.quantityForValue === null) return null;
  const qty = formatQuantity(problem.quantityForValue);
  return [
    `Buat adjustment masuk ${qty} untuk menutup kekurangan nilai ${formatRupiah(problem.valueShort)}, lalu setujui.`,
    'Hitung ulang lagi.',
    `Buat adjustment keluar ${qty}, lalu setujui.`,
  ];
}

/** Angka saldonya sama; yang berbeda hanya catatan pemeriksaan di baliknya. */
export const sameBalances = (a: ProjectionState, b: ProjectionState): boolean =>
  JSON.stringify({ ...a, lastCostLedgerId: null }) ===
  JSON.stringify({ ...b, lastCostLedgerId: null });

/** Stok 0 yang masih bernilai: hitung ulang tidak mengubahnya (`15` §5.3 baris terakhir). */
export const hasLeftoverValue = (s: ProjectionState): boolean =>
  !/[1-9]/.test(s.quantityOnHand) && /[1-9]/.test(s.inventoryValue);
