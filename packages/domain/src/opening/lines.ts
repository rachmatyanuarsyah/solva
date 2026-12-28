/**
 * Baris saldo awal: pencocokan kode, pemeriksaan, dan penyimpanan — kontrak R1a `14` §3.3–§3.4.
 *
 * Pemeriksaan referensi (`problemsOf`) sama untuk impor, validasi, dan posting, sehingga data yang
 * dinonaktifkan sesudah impor tetap tertangkap.
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';
import { openingAccounts, openingCashBanks } from '../accounting/opening.js';
import type { OpeningAccount, OpeningCashBank } from '../accounting/opening.js';
import { openingSkus } from '../catalog/inventory-lock.js';
import type { OpeningSku } from '../catalog/inventory-lock.js';
import type { CompanyScope } from '../catalog/mutation.js';
import { COST_SCALE, QTY_SCALE, VALUE_SCALE, parseScaled, valueOf } from '../inventory/decimal.js';
import { openingWarehouses } from '../inventory/opening.js';
import type { OpeningLocation, OpeningWarehouse } from '../inventory/opening.js';
import { openingOrders } from '../order/opening.js';
import type { OpeningOrder } from '../order/opening.js';
import { billKey, openingSuppliers, takenBillNumbers } from '../purchasing/opening.js';
import type { OpeningSupplier } from '../purchasing/opening.js';
import { plain, readDate, readNumber } from './csv.js';
import type { OpeningLineType, RawRow, RowError } from './csv.js';

/** Kolom selain milik jenisnya selalu `null` (CHECK di 0027). */
export interface OpeningLine {
  readonly id: string;
  readonly lineType: OpeningLineType;
  readonly row: number;
  readonly warehouseId: string | null;
  readonly locationId: string | null;
  readonly skuId: string | null;
  readonly qty: string | null;
  readonly unitCost: string | null;
  readonly supplierId: string | null;
  readonly supplierType: 'GOODS' | 'COURIER' | null;
  readonly externalRef: string | null;
  readonly documentDate: string | null;
  readonly dueDate: string | null;
  readonly orderId: string | null;
  readonly accountId: string | null;
  readonly cashBankAccountId: string | null;
  readonly amount: string;
  readonly side: 'DR' | 'CR';
}

const EMPTY = {
  warehouseId: null,
  locationId: null,
  skuId: null,
  qty: null,
  unitCost: null,
  supplierId: null,
  supplierType: null,
  externalRef: null,
  documentDate: null,
  dueDate: null,
  orderId: null,
  accountId: null,
  cashBankAccountId: null,
} as const;

/** Batas per angka; jumlah seluruh dokumen diperiksa saat validasi. */
const MAX_VALUE = 10n ** 12n;

export interface OpeningRefs {
  readonly warehouses: readonly OpeningWarehouse[];
  readonly skus: readonly OpeningSku[];
  readonly suppliers: readonly OpeningSupplier[];
  readonly accounts: readonly OpeningAccount[];
  readonly cashBanks: readonly OpeningCashBank[];
  /** Order saldo awal; SKU barisnya ada di `skus`. */
  readonly orders: readonly OpeningOrder[];
  /** `billKey` tagihan yang sudah ada. */
  readonly takenBills: ReadonlySet<string>;
}

const lower = (t: string): string => t.trim().toLowerCase();
const present = (ids: readonly (string | null)[]): string[] => [
  ...new Set(ids.flatMap((i) => i ?? [])),
];

async function loadRefs(
  tx: PoolClient,
  scope: CompanyScope,
  want: {
    readonly stock: boolean;
    readonly cash: boolean;
    readonly skus: { readonly ids?: string[]; readonly codes?: string[] };
    readonly suppliers: { readonly ids?: string[]; readonly names?: string[] };
    readonly accounts: { readonly ids?: string[]; readonly codes?: string[] };
    readonly orders: { readonly ids?: string[]; readonly numbers?: string[] };
  },
): Promise<OpeningRefs> {
  const some = (k: Readonly<Record<string, readonly string[] | undefined>>): boolean =>
    Object.values(k).some((v) => (v?.length ?? 0) > 0);
  const suppliers = some(want.suppliers) ? await openingSuppliers(tx, scope, want.suppliers) : [];
  const orders = some(want.orders) ? await openingOrders(tx, scope, want.orders) : [];
  const skus = {
    ...want.skus,
    ids: [
      ...new Set([...(want.skus.ids ?? []), ...orders.flatMap((o) => o.lines.map((l) => l.skuId))]),
    ],
  };
  return {
    orders,
    warehouses: want.stock ? await openingWarehouses(tx, scope) : [],
    skus: some(skus) ? await openingSkus(tx, skus) : [],
    suppliers,
    accounts: some(want.accounts) ? await openingAccounts(tx, scope, want.accounts) : [],
    cashBanks: want.cash ? await openingCashBanks(tx, scope) : [],
    takenBills:
      suppliers.length > 0
        ? await takenBillNumbers(
            tx,
            scope,
            suppliers.map((s) => s.id),
          )
        : new Set(),
  };
}

export const refsOfLines = (
  tx: PoolClient,
  scope: CompanyScope,
  lines: readonly OpeningLine[],
): Promise<OpeningRefs> =>
  loadRefs(tx, scope, {
    stock: lines.some((l) => l.lineType === 'STOCK'),
    cash: lines.some((l) => l.lineType === 'CASH_BANK'),
    skus: { ids: present(lines.map((l) => l.skuId)) },
    suppliers: { ids: present(lines.map((l) => l.supplierId)) },
    accounts: { ids: present(lines.map((l) => l.accountId)) },
    orders: { ids: present(lines.map((l) => l.orderId)) },
  });

type Problem = readonly [column: string, message: string, reason?: RowError['reason']];

const value = (t: string): bigint => parseScaled(t, VALUE_SCALE) ?? 0n;
/** Untuk pesan: koma desimal tanpa nol di belakangnya, supaya `115000.0000` tidak terbaca jutaan. */
export const trimmed = (t: string): string =>
  t.includes('.') ? t.replace(/\.?0+$/, '').replace('.', ',') : t;
const rupiah = (t: string): string => trimmed(plain(value(t), VALUE_SCALE));

/** Pemeriksaan satu baris yang referensinya sudah ditemukan. */
function problemsOf(l: OpeningLine, refs: OpeningRefs, cutOverDate: string): Problem[] {
  const out: Problem[] = [];
  const need = (ok: boolean, column: string, message: string): void => {
    if (!ok) out.push([column, message]);
  };
  switch (l.lineType) {
    case 'STOCK': {
      const w = refs.warehouses.find((x) => x.id === l.warehouseId);
      const loc = w?.locations.find((x) => x.id === l.locationId);
      const sku = refs.skus.find((x) => x.id === l.skuId);
      need(w?.receivable === true, 'kode_gudang', 'Gudang tidak aktif atau bukan gudang fisik');
      need(loc?.active === true, 'kode_lokasi', 'Lokasi tidak aktif');
      need(sku?.active === true, 'kode_sku', 'SKU tidak aktif');
      need(sku?.trackInventory === true, 'kode_sku', 'SKU tidak dilacak stoknya');
      break;
    }
    case 'AP_OPEN': {
      const s = refs.suppliers.find((x) => x.id === l.supplierId);
      need(s?.active === true, 'nama_supplier', 'Supplier tidak aktif');
      need(
        !refs.takenBills.has(billKey(l.supplierId ?? '', l.externalRef ?? '')),
        'nomor_tagihan',
        'Nomor tagihan supplier ini sudah ada',
      );
      need((l.documentDate ?? '') <= cutOverDate, 'tanggal_tagihan', 'Setelah tanggal cut-over');
      break;
    }
    case 'GRNI_OPEN':
      need(
        refs.suppliers.find((x) => x.id === l.supplierId)?.active === true,
        'nama_supplier',
        'Supplier tidak aktif',
      );
      break;
    case 'CUSTOMER_DEPOSIT':
      {
        const o = refs.orders.find((x) => x.id === l.orderId);
        need(o?.draft === true, 'nomor_order', 'Bukan draft pesanan lama');
        if (o === undefined) break;
        if (value(l.amount) !== value(o.amount))
          out.push([
            'jumlah',
            `Harus sama dengan total pesanan: ${rupiah(o.amount)}, bukan ${rupiah(l.amount)}`,
            'AMOUNT_MISMATCH',
          ]);
        need(
          o.lines.every((x) => {
            const sku = refs.skus.find((k) => k.id === x.skuId);
            return sku?.active === true && sku.trackInventory === x.trackInventory;
          }),
          'nomor_order',
          'Produk di pesanan ini berubah atau tidak aktif; perbarui draft pesanannya',
        );
      }
      break;
    case 'CASH_BANK': {
      const c = refs.cashBanks.find((x) => x.id === l.cashBankAccountId);
      need(c?.active === true, 'kode_kas_bank', 'Kas/bank tidak aktif');
      need(c?.kind === 'BANK' || l.side === 'DR', 'saldo', 'Saldo negatif hanya untuk bank');
      break;
    }
    case 'OTHER':
      need(
        refs.accounts.find((x) => x.id === l.accountId)?.openingOther === true,
        'kode_akun',
        'Hanya akun detail neraca yang aktif, bukan akun yang diisi dari dokumen lain, kas/bank, ' +
          'atau Ekuitas Saldo Awal',
      );
      break;
  }
  return out;
}

const rowError = (
  lineType: OpeningLineType,
  row: number,
  [column, message, reason]: Problem,
): RowError => ({ lineType, row, column, message, ...(reason === undefined ? {} : { reason }) });

export const checkOpeningLines = (
  lines: readonly OpeningLine[],
  refs: OpeningRefs,
  cutOverDate: string,
): RowError[] =>
  lines.flatMap((l) => problemsOf(l, refs, cutOverDate).map((p) => rowError(l.lineType, l.row, p)));

/** Karakter kendali dan tak terlihat: dua nomor yang tampak sama tidak boleh berbeda. */
const CONTROL_RE = /[\p{Cc}\p{Cf}]/u;

/** Baris mentah menjadi baris siap simpan; semua galat dikumpulkan. */
export async function resolveOpeningRows(
  tx: PoolClient,
  scope: CompanyScope,
  lineType: OpeningLineType,
  rows: readonly RawRow[],
  cutOverDate: string,
): Promise<{ readonly lines: readonly OpeningLine[]; readonly errors: readonly RowError[] }> {
  const col = (name: string): string[] => rows.map((r) => (r.cells[name] ?? '').trim());
  const supplierRows = lineType === 'AP_OPEN' || lineType === 'GRNI_OPEN';
  const refs = await loadRefs(tx, scope, {
    stock: lineType === 'STOCK',
    cash: lineType === 'CASH_BANK',
    skus: lineType === 'STOCK' ? { codes: [...new Set(col('kode_sku'))] } : {},
    suppliers: supplierRows ? { names: [...new Set(col('nama_supplier').map(lower))] } : {},
    accounts: lineType === 'OTHER' ? { codes: [...new Set(col('kode_akun'))] } : {},
    orders:
      lineType === 'CUSTOMER_DEPOSIT'
        ? { numbers: [...new Set(col('nomor_order').map((n) => n.toUpperCase()))] }
        : {},
  });
  const errors: RowError[] = [];
  const lines: OpeningLine[] = [];
  const seen = new Map<string, number>();

  for (const r of rows) {
    const found: Problem[] = [];
    const bad = (column: string, message: string): null => {
      found.push([column, message]);
      return null;
    };
    const cell = (name: string): string => (r.cells[name] ?? '').trim();
    const filled = (name: string): string | null =>
      cell(name) === '' ? bad(name, 'Wajib diisi') : cell(name);
    const label = (name: string): string | null => {
      const t = filled(name);
      if (t === null) return null;
      return [...t].length > 60 || CONTROL_RE.test(t) ? bad(name, '1–60 karakter') : t;
    };
    const amount = (name: string, scale: number, min: 'any' | 'zero' | 'positive') => {
      if (filled(name) === null) return null;
      const n = readNumber(cell(name), scale, MAX_VALUE * 10n ** BigInt(scale));
      if ('error' in n) return bad(name, n.error);
      if (min === 'positive' && n.value <= 0n) return bad(name, 'Harus lebih dari 0');
      if (min === 'zero' && n.value < 0n) return bad(name, 'Tidak boleh negatif');
      return n.value;
    };
    const day = (name: string): string | null =>
      filled(name) === null
        ? null
        : (readDate(cell(name)) ?? bad(name, 'Tanggal YYYY-MM-DD atau DD/MM/YYYY'));
    const supplier = (type: string): OpeningSupplier | null => {
      if (filled('nama_supplier') === null) return null;
      return (
        refs.suppliers.find(
          (s) => s.type === type && lower(s.name) === lower(cell('nama_supplier')),
        ) ??
        bad(
          'nama_supplier',
          type === 'COURIER' ? 'Kurir belum terdaftar' : 'Supplier barang belum terdaftar',
        )
      );
    };
    const money = (n: bigint): string => plain(n, VALUE_SCALE);

    const base = { ...EMPTY, id: uuidv7(), lineType, row: r.row };
    let line: OpeningLine | null = null;
    /** Kunci "tidak ganda" (`14` §3.4) dan kolom tempat galatnya ditampilkan. */
    let key: Problem = ['', ''];
    switch (lineType) {
      case 'STOCK': {
        const w =
          filled('kode_gudang') === null
            ? null
            : (refs.warehouses.find((x) => lower(x.code) === lower(cell('kode_gudang'))) ??
              bad('kode_gudang', 'Gudang tidak ditemukan'));
        const locations: readonly OpeningLocation[] = w?.locations ?? [];
        const loc =
          w === null
            ? null
            : cell('kode_lokasi') === ''
              ? (locations.find((x) => x.isDefault) ??
                bad('kode_lokasi', 'Gudang tanpa lokasi default'))
              : (locations.find((x) => lower(x.code) === lower(cell('kode_lokasi'))) ??
                bad('kode_lokasi', 'Lokasi tidak ditemukan di gudang ini'));
        const sku =
          filled('kode_sku') === null
            ? null
            : (refs.skus.find((x) => x.code === cell('kode_sku')) ??
              bad('kode_sku', 'SKU tidak ditemukan (huruf besar dan kecil harus sama)'));
        const qty = amount('qty', QTY_SCALE, 'positive');
        const cost = amount('harga_per_satuan', COST_SCALE, 'zero');
        if (w !== null && loc !== null && sku !== null && qty !== null && cost !== null) {
          const value = valueOf(qty, cost);
          if (value >= MAX_VALUE * 10n ** BigInt(VALUE_SCALE))
            bad('harga_per_satuan', 'Nilai baris terlalu besar');
          line = {
            ...base,
            warehouseId: w.id,
            locationId: loc.id,
            skuId: sku.id,
            qty: plain(qty, QTY_SCALE),
            unitCost: plain(cost, COST_SCALE),
            amount: money(value),
            side: 'DR',
          };
          key = ['kode_sku', `${loc.id}|${sku.id}`];
        }
        break;
      }
      case 'AP_OPEN': {
        const type = cell('tipe_supplier').toUpperCase();
        const s =
          type === 'GOODS' || type === 'COURIER'
            ? supplier(type)
            : bad('tipe_supplier', 'GOODS atau COURIER');
        const ref = label('nomor_tagihan');
        const date = day('tanggal_tagihan');
        const due = day('jatuh_tempo');
        const n = amount('sisa', VALUE_SCALE, 'positive');
        if (date !== null && due !== null && due < date)
          bad('jatuh_tempo', 'Sebelum tanggal tagihan');
        if (s !== null && ref !== null && date !== null && due !== null && n !== null) {
          line = {
            ...base,
            supplierId: s.id,
            supplierType: s.type,
            externalRef: ref,
            documentDate: date,
            dueDate: due,
            amount: money(n),
            side: 'CR',
          };
          key = ['nomor_tagihan', billKey(s.id, ref)];
        }
        break;
      }
      case 'GRNI_OPEN': {
        const s = supplier('GOODS');
        const ref = label('referensi_penerimaan');
        const n = amount('nilai', VALUE_SCALE, 'positive');
        if (s !== null && ref !== null && n !== null) {
          line = {
            ...base,
            supplierId: s.id,
            supplierType: 'GOODS',
            externalRef: ref,
            amount: money(n),
            side: 'CR',
          };
          key = ['referensi_penerimaan', billKey(s.id, ref)];
        }
        break;
      }
      case 'CUSTOMER_DEPOSIT': {
        const o =
          filled('nomor_order') === null
            ? null
            : (refs.orders.find((x) => x.orderNumber === cell('nomor_order').toUpperCase()) ??
              bad('nomor_order', 'Draft pesanan lama tidak ditemukan'));
        const n = amount('jumlah', VALUE_SCALE, 'positive');
        if (o !== null && n !== null) {
          line = { ...base, orderId: o.id, amount: money(n), side: 'CR' };
          key = ['nomor_order', o.id];
        }
        break;
      }
      case 'CASH_BANK': {
        const c =
          filled('kode_kas_bank') === null
            ? null
            : (refs.cashBanks.find((x) => lower(x.code) === lower(cell('kode_kas_bank'))) ??
              bad('kode_kas_bank', 'Kas/bank tidak ditemukan'));
        const n = amount('saldo', VALUE_SCALE, 'any');
        if (n === 0n) bad('saldo', 'Tidak boleh 0; hapus barisnya');
        else if (c !== null && n !== null) {
          line = {
            ...base,
            cashBankAccountId: c.id,
            amount: money(n < 0n ? -n : n),
            side: n < 0n ? 'CR' : 'DR',
          };
          key = ['kode_kas_bank', c.id];
        }
        break;
      }
      case 'OTHER': {
        const a =
          filled('kode_akun') === null
            ? null
            : (refs.accounts.find((x) => x.code === cell('kode_akun')) ??
              bad('kode_akun', 'Akun tidak ditemukan'));
        // Sisi yang tidak dipakai wajib kosong: `0,5` tanpa kutip akan terbaca debit 0, kredit 5.
        if ((cell('debit') === '') === (cell('kredit') === '')) {
          bad('debit', 'Isi tepat satu, debit atau kredit; kosongkan yang lain');
          break;
        }
        const isDebit = cell('debit') !== '';
        const n = amount(isDebit ? 'debit' : 'kredit', VALUE_SCALE, 'positive');
        if (a !== null && n !== null) {
          line = {
            ...base,
            accountId: a.id,
            amount: money(n),
            side: isDebit ? 'DR' : 'CR',
          };
          key = ['kode_akun', a.id];
        }
        break;
      }
    }
    if (line !== null) {
      const first = seen.get(key[1]);
      if (first === undefined) seen.set(key[1], r.row);
      else bad(key[0], `Ganda dengan baris ${String(first)}`);
      found.push(...problemsOf(line, refs, cutOverDate));
      if (found.length === 0) lines.push(line);
    }
    for (const f of found) errors.push(rowError(lineType, r.row, f));
  }
  return { lines, errors };
}

// ---------------------------------------------------------------------------
// Penyimpanan
// ---------------------------------------------------------------------------

const RECORD = `(id uuid, "lineType" text, "row" int, "warehouseId" uuid, "locationId" uuid,
  "skuId" uuid, qty numeric, "unitCost" numeric, "supplierId" uuid, "supplierType" text,
  "externalRef" text, "documentDate" date, "dueDate" date, "orderId" uuid, "accountId" uuid,
  "cashBankAccountId" uuid, amount numeric, side text)`;

/** Ganti semua baris satu jenis (`14` §3.4). */
export async function replaceOpeningLines(
  tx: PoolClient,
  scope: CompanyScope,
  openingBalanceId: string,
  lineType: OpeningLineType,
  lines: readonly OpeningLine[],
): Promise<void> {
  await tx.query(
    `DELETE FROM opening_balance_lines
      WHERE tenant_id = $1 AND company_id = $2 AND opening_balance_id = $3 AND line_type = $4`,
    [scope.tenantId, scope.companyId, openingBalanceId, lineType],
  );
  if (lines.length === 0) return;
  await tx.query(
    `INSERT INTO opening_balance_lines (id, tenant_id, company_id, opening_balance_id, line_type,
        source_row, warehouse_id, location_id, sku_id, qty, unit_cost, supplier_id, supplier_type,
        external_ref, document_date, due_date, order_id, account_id, cash_bank_account_id, amount,
        side, imported_by)
     SELECT r.id, $1, $2, $3, r."lineType", r."row", r."warehouseId", r."locationId", r."skuId",
            r.qty, r."unitCost", r."supplierId", r."supplierType", r."externalRef",
            r."documentDate", r."dueDate", r."orderId", r."accountId", r."cashBankAccountId",
            r.amount, r.side, $4
       FROM jsonb_to_recordset($5::jsonb) AS r ${RECORD}`,
    [scope.tenantId, scope.companyId, openingBalanceId, scope.userId, JSON.stringify(lines)],
  );
}

export async function readOpeningLines(
  tx: PoolClient,
  scope: CompanyScope,
  openingBalanceId: string,
  page?: { readonly lineType: OpeningLineType; readonly after: number; readonly limit: number },
): Promise<OpeningLine[]> {
  const { rows } = await tx.query<OpeningLine>(
    `SELECT id, line_type AS "lineType", source_row AS "row", warehouse_id AS "warehouseId",
            location_id AS "locationId", sku_id AS "skuId", qty::text, unit_cost::text AS "unitCost",
            supplier_id AS "supplierId", supplier_type AS "supplierType",
            external_ref AS "externalRef", to_char(document_date, 'YYYY-MM-DD') AS "documentDate",
            to_char(due_date, 'YYYY-MM-DD') AS "dueDate", order_id AS "orderId",
            account_id AS "accountId", cash_bank_account_id AS "cashBankAccountId", amount::text, side
       FROM opening_balance_lines
      WHERE tenant_id = $1 AND company_id = $2 AND opening_balance_id = $3
        AND ($4::text IS NULL OR line_type = $4) AND source_row > $5
      ORDER BY line_type, source_row LIMIT $6`,
    [
      scope.tenantId,
      scope.companyId,
      openingBalanceId,
      page?.lineType ?? null,
      page?.after ?? 0,
      page?.limit ?? null,
    ],
  );
  return rows;
}

/** Isi baris kembali ke kolom CSV-nya, untuk layar dan laporan. */
export function openingCells(l: OpeningLine, refs: OpeningRefs): Record<string, string> {
  const amount = l.amount;
  switch (l.lineType) {
    case 'STOCK': {
      const w = refs.warehouses.find((x) => x.id === l.warehouseId);
      return {
        kode_gudang: w?.code ?? '',
        kode_lokasi: w?.locations.find((x) => x.id === l.locationId)?.code ?? '',
        kode_sku: refs.skus.find((x) => x.id === l.skuId)?.code ?? '',
        qty: l.qty ?? '',
        harga_per_satuan: l.unitCost ?? '',
      };
    }
    case 'AP_OPEN':
      return {
        tipe_supplier: l.supplierType ?? '',
        nama_supplier: refs.suppliers.find((x) => x.id === l.supplierId)?.name ?? '',
        nomor_tagihan: l.externalRef ?? '',
        tanggal_tagihan: l.documentDate ?? '',
        jatuh_tempo: l.dueDate ?? '',
        sisa: amount,
      };
    case 'GRNI_OPEN':
      return {
        nama_supplier: refs.suppliers.find((x) => x.id === l.supplierId)?.name ?? '',
        referensi_penerimaan: l.externalRef ?? '',
        nilai: amount,
      };
    case 'CUSTOMER_DEPOSIT':
      return {
        nomor_order: refs.orders.find((x) => x.id === l.orderId)?.orderNumber ?? '',
        jumlah: amount,
      };
    case 'CASH_BANK':
      return {
        kode_kas_bank: refs.cashBanks.find((x) => x.id === l.cashBankAccountId)?.code ?? '',
        saldo: l.side === 'CR' ? `-${amount}` : amount,
      };
    case 'OTHER':
      return {
        kode_akun: refs.accounts.find((x) => x.id === l.accountId)?.code ?? '',
        debit: l.side === 'DR' ? amount : '',
        kredit: l.side === 'CR' ? amount : '',
      };
  }
}

/** Σ nilai (skala 4) baris-baris yang lolos `pick`. */
export const sumOf = (lines: readonly OpeningLine[], pick: (l: OpeningLine) => boolean): bigint =>
  lines.reduce((a, l) => (pick(l) ? a + (parseScaled(l.amount, VALUE_SCALE) ?? 0n) : a), 0n);

/** Gudang dan SKU baris stok. */
export const stockPools = (
  lines: readonly OpeningLine[],
): { readonly warehouseId: string; readonly skuId: string }[] =>
  lines.flatMap((l) =>
    l.warehouseId === null || l.skuId === null
      ? []
      : [{ warehouseId: l.warehouseId, skuId: l.skuId }],
  );
