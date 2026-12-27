/**
 * Port produksi Accounting untuk mesin posting inventory — R1a S3b, S7a
 * (kontrak R1a `04` §5.6, `06` §5.1, `11` §5; 15-akuntansi P-03/P-12/P-13).
 *
 * - `ADJUSTMENT`, `STOCK_COUNT`, dan `REVERSAL` atas keduanya: gerbang pengesahan
 *   kebijakan, periode `CURRENT` (waktu transaksi = `inventory_postings.posted_at`),
 *   lalu jurnal `SYSTEM` per arah movement.
 * - `ISSUE` (handover, S7a): gerbang dan periode yang sama, satu jurnal P-03. Reversal-nya
 *   belum tersedia (retur, R1b).
 * - `RECEIPT` (penerimaan barang, S8a) dan reversal-nya: satu jurnal P-08 (`13` §5).
 * - `OPENING_BALANCE` (S10a) dan reversal-nya: satu jurnal P-16, periode dan tanggal akuntansi
 *   cut-over (ADR-017, `14` §5–§6).
 * - Jenis posting lain ditolak `ACCOUNT_MAPPING_MISSING`
 *   (`POSTING_TYPE_NOT_AVAILABLE`) di langkah periode, sebelum menulis apa pun.
 *
 * Accounting tidak membaca tabel inventory: data posting asal untuk reversal diisi
 * mesin inventory (architecture 7.4).
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';
import { SALES_INVOICE_PURPOSES } from '../accounting/invoices.js';
import { assertPolicyApproved } from '../accounting/policy.js';
import { resolvePeriod } from '../accounting/periods.js';
import {
  lockJournalMappings,
  postSystemJournal,
  reverseSystemJournal,
} from '../accounting/journal.js';
import type { JournalSide, SystemJournalLine } from '../accounting/journal.js';
import { VALUE_SCALE, formatScaled, parseScaled } from './decimal.js';
import type { GlOutcome, InventoryPostingPorts } from './posting.js';

/** Jenis posting yang punya tabel posting akuntansi. */
const SUPPORTED = new Set(['ADJUSTMENT', 'STOCK_COUNT', 'ISSUE', 'RECEIPT', 'OPENING_BALANCE']);
/** Jenis posting asal yang boleh dibalik. */
const REVERSIBLE = new Set(['ADJUSTMENT', 'STOCK_COUNT', 'RECEIPT', 'OPENING_BALANCE']);

const isOpening = (input: { postingType: string; originPostingType?: string }): boolean =>
  (input.originPostingType ?? input.postingType) === 'OPENING_BALANCE';

/** Arah movement → purpose (15-akuntansi: P-12 masuk, P-13 keluar). */
const PURPOSE_OF: Readonly<Record<string, 'P-12' | 'P-13'>> = {
  ADJUSTMENT_IN: 'P-12',
  ADJUSTMENT_OUT: 'P-13',
};

function supported(postingType: string, originPostingType: string | undefined): boolean {
  if (postingType === 'REVERSAL')
    return originPostingType !== undefined && REVERSIBLE.has(originPostingType);
  return SUPPORTED.has(postingType);
}

function notAvailable(correlationId: string, postingType: string): AppError {
  return new AppError(
    'ACCOUNT_MAPPING_MISSING',
    'Jurnal untuk jenis posting inventory ini belum tersedia',
    correlationId,
    { reason: 'POSTING_TYPE_NOT_AVAILABLE', postingType },
  );
}

const DESCRIPTION: Readonly<Record<string, string>> = {
  ADJUSTMENT: 'Adjustment persediaan',
  STOCK_COUNT: 'Selisih stock opname',
  RECEIPT: 'Penerimaan barang',
  OPENING_BALANCE: 'Saldo awal persediaan',
};

type JournalInput = Parameters<InventoryPostingPorts['writeInventoryJournal']>[1];

/** P-03 (`11` §5 butir 5): Debit `COGS`, Kredit `INVENTORY` per gudang, nilai Σ `value_delta`. */
async function writeCogsJournal(tx: PoolClient, input: JournalInput): Promise<GlOutcome[]> {
  const { scope } = input;
  const byWarehouse = new Map<string, bigint>();
  let total = 0n;
  for (const l of input.lines) {
    const value = parseScaled(l.valueDelta, VALUE_SCALE);
    if (l.movementType !== 'ISSUE_OUT' || value === null || value > 0n) {
      throw new AppError('INTERNAL_ERROR', 'Movement tidak sah untuk ISSUE', scope.correlationId);
    }
    byWarehouse.set(l.warehouseId, (byWarehouse.get(l.warehouseId) ?? 0n) - value);
    total -= value;
  }
  const warehouses = [...byWarehouse.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  // P-02 ditulis setelah P-03 dalam transaksi handover yang sama: mapping-nya dikunci di sini,
  // sebelum counter jurnal pertama (`11` §1.2 butir 6).
  await lockJournalMappings(tx, scope, [
    { purpose: 'COGS' },
    ...warehouses.map(([warehouseId]) => ({ purpose: 'INVENTORY', warehouseId })),
    ...SALES_INVOICE_PURPOSES.map((purpose) => ({ purpose })),
  ]);
  const documentTotal = formatScaled(total, VALUE_SCALE);
  const r = await postSystemJournal(tx, scope, {
    sourceType: 'INVENTORY_POSTING',
    sourceId: input.postingId,
    postingPurpose: 'P-03',
    documentDate: input.documentDate,
    effectivePeriodId: input.effectivePeriodId,
    description: 'Harga pokok penjualan',
    documentTotal,
    anchorSide: 'CREDIT',
    lines: [
      { purpose: 'COGS', side: 'DEBIT', amount: documentTotal },
      ...warehouses.map(([warehouseId, amount]): SystemJournalLine => ({
        purpose: 'INVENTORY',
        side: 'CREDIT',
        amount: formatScaled(amount, VALUE_SCALE),
        warehouseId,
      })),
    ],
  });
  return [
    r.status === 'SKIPPED'
      ? { postingPurpose: 'P-03', journalEntryId: null, skipReason: 'NO_GL_IMPACT' }
      : { postingPurpose: 'P-03', journalEntryId: r.journalEntryId, skipReason: null },
  ];
}

/** Jurnal barang masuk bernilai: Debit `INVENTORY` per gudang, Kredit satu akun lawan. */
const INBOUND = {
  /** `13` §5.1 butir 5. */
  RECEIPT: { purpose: 'P-08', movementType: 'RECEIPT_IN', contra: 'GRNI' },
  /** `14` §5 butir 3. */
  OPENING_BALANCE: {
    purpose: 'P-16',
    movementType: 'OPENING_IN',
    contra: 'OPENING_BALANCE_EQUITY',
  },
} as const;

async function writeInboundJournal(
  tx: PoolClient,
  input: JournalInput,
  type: keyof typeof INBOUND,
): Promise<GlOutcome[]> {
  const { scope } = input;
  const { purpose, movementType, contra } = INBOUND[type];
  const byWarehouse = new Map<string, bigint>();
  let total = 0n;
  for (const l of input.lines) {
    const value = parseScaled(l.valueDelta, VALUE_SCALE);
    if (l.movementType !== movementType || value === null || value < 0n) {
      throw new AppError('INTERNAL_ERROR', `Movement tidak sah untuk ${type}`, scope.correlationId);
    }
    byWarehouse.set(l.warehouseId, (byWarehouse.get(l.warehouseId) ?? 0n) + value);
    total += value;
  }
  const warehouses = [...byWarehouse.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  await lockJournalMappings(tx, scope, [
    { purpose: contra },
    ...warehouses.map(([warehouseId]) => ({ purpose: 'INVENTORY', warehouseId })),
  ]);
  const documentTotal = formatScaled(total, VALUE_SCALE);
  const r = await postSystemJournal(tx, scope, {
    sourceType: 'INVENTORY_POSTING',
    sourceId: input.postingId,
    postingPurpose: purpose,
    documentDate: input.documentDate,
    effectivePeriodId: input.effectivePeriodId,
    description: DESCRIPTION[type] as string,
    ...(isOpening(input) ? { accountingDate: input.documentDate } : {}),
    documentTotal,
    anchorSide: 'DEBIT',
    lines: [
      ...warehouses.map(([warehouseId, amount]): SystemJournalLine => ({
        purpose: 'INVENTORY',
        side: 'DEBIT',
        amount: formatScaled(amount, VALUE_SCALE),
        warehouseId,
      })),
      { purpose: contra, side: 'CREDIT', amount: documentTotal },
    ],
  });
  return [
    r.status === 'SKIPPED'
      ? { postingPurpose: purpose, journalEntryId: null, skipReason: 'NO_GL_IMPACT' }
      : { postingPurpose: purpose, journalEntryId: r.journalEntryId, skipReason: null },
  ];
}

export const PRODUCTION_PORTS: InventoryPostingPorts = {
  async resolvePostingPeriod(tx, input) {
    const { scope } = input;
    if (!supported(input.postingType, input.originPostingType)) {
      throw notAvailable(scope.correlationId, input.originPostingType ?? input.postingType);
    }
    // Gerbang pengesahan lebih dulu: ditolak sebelum lock pool, tanpa baris tertinggal.
    await assertPolicyApproved(tx, scope);
    const period = await resolvePeriod(
      tx,
      scope,
      isOpening(input)
        ? { mode: 'OPENING_BALANCE', documentDate: input.documentDate }
        : { mode: 'CURRENT' },
    );
    return period.periodId;
  },

  async writeInventoryJournal(tx, input) {
    const { scope } = input;
    if (!supported(input.postingType, input.originPostingType)) {
      throw notAvailable(scope.correlationId, input.originPostingType ?? input.postingType);
    }

    if (input.postingType === 'REVERSAL') {
      const origin = input.originGlOutcomes ?? [];
      if (origin.length === 0) {
        throw new AppError('INTERNAL_ERROR', 'Posting asal tanpa gl link', scope.correlationId);
      }
      const out: GlOutcome[] = [];
      for (const o of origin) {
        if (o.journalEntryId === null) {
          out.push({
            postingPurpose: o.postingPurpose,
            journalEntryId: null,
            skipReason: 'NO_GL_IMPACT',
          });
          continue;
        }
        const r = await reverseSystemJournal(tx, scope, {
          journalEntryId: o.journalEntryId,
          sourceType: 'INVENTORY_POSTING',
          sourceId: input.postingId,
          postingPurpose: o.postingPurpose,
          documentDate: input.documentDate,
          effectivePeriodId: input.effectivePeriodId,
          description: `Pembalikan ${DESCRIPTION[input.originPostingType ?? ''] ?? 'posting persediaan'}`,
          ...(isOpening(input) ? { accountingDate: input.documentDate } : {}),
        });
        out.push({
          postingPurpose: o.postingPurpose,
          journalEntryId: r.journalEntryId,
          skipReason: null,
        });
      }
      return out;
    }

    if (input.postingType === 'ISSUE') return writeCogsJournal(tx, input);
    if (input.postingType === 'RECEIPT' || input.postingType === 'OPENING_BALANCE')
      return writeInboundJournal(tx, input, input.postingType);

    // Kelompokkan per arah movement, lalu per gudang (dimensi INVENTORY, override per gudang).
    const groups = new Map<'P-12' | 'P-13', Map<string, bigint>>();
    for (const l of input.lines) {
      const purpose = PURPOSE_OF[l.movementType];
      if (purpose === undefined) {
        throw new AppError(
          'INTERNAL_ERROR',
          `Jenis movement ${l.movementType} tidak sah untuk ${input.postingType}`,
          scope.correlationId,
        );
      }
      const value = parseScaled(l.valueDelta, VALUE_SCALE) ?? 0n;
      const abs = value < 0n ? -value : value;
      const byWarehouse = groups.get(purpose) ?? new Map<string, bigint>();
      byWarehouse.set(l.warehouseId, (byWarehouse.get(l.warehouseId) ?? 0n) + abs);
      groups.set(purpose, byWarehouse);
    }

    // Kunci semua mapping + akun kedua purpose lebih dulu (06 §5.3: mapping → akun →
    // counter), supaya jurnal kedua tidak mengambil lock mapping setelah counter.
    const mappingKeys: { purpose: string; warehouseId?: string }[] = [
      { purpose: 'INVENTORY_ADJUSTMENT' },
    ];
    for (const byWarehouse of groups.values())
      for (const warehouseId of byWarehouse.keys())
        mappingKeys.push({ purpose: 'INVENTORY', warehouseId });
    await lockJournalMappings(tx, scope, mappingKeys);

    const out: GlOutcome[] = [];
    // Urutan tetap (P-12 lalu P-13): urutan lock counter deterministik.
    for (const purpose of ['P-12', 'P-13'] as const) {
      const byWarehouse = groups.get(purpose);
      if (byWarehouse === undefined) continue;
      let total = 0n;
      for (const v of byWarehouse.values()) total += v;
      const inventorySide: JournalSide = purpose === 'P-12' ? 'DEBIT' : 'CREDIT';
      const adjustmentSide: JournalSide = purpose === 'P-12' ? 'CREDIT' : 'DEBIT';
      const lines: SystemJournalLine[] = [
        ...[...byWarehouse.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([warehouseId, amount]) => ({
            purpose: 'INVENTORY',
            side: inventorySide,
            amount: formatScaled(amount, VALUE_SCALE),
            warehouseId,
          })),
        {
          purpose: 'INVENTORY_ADJUSTMENT',
          side: adjustmentSide,
          amount: formatScaled(total, VALUE_SCALE),
        },
      ];
      // Selalu dipanggil walau nilainya 0: mapping tetap dicek (3.1.12.4, 06 §5.3).
      const r = await postSystemJournal(tx, scope, {
        sourceType: 'INVENTORY_POSTING',
        sourceId: input.postingId,
        postingPurpose: purpose,
        documentDate: input.documentDate,
        effectivePeriodId: input.effectivePeriodId,
        description: DESCRIPTION[input.postingType] ?? 'Posting persediaan',
        documentTotal: formatScaled(total, VALUE_SCALE),
        anchorSide: inventorySide,
        lines,
      });
      out.push(
        r.status === 'SKIPPED'
          ? { postingPurpose: purpose, journalEntryId: null, skipReason: 'NO_GL_IMPACT' }
          : { postingPurpose: purpose, journalEntryId: r.journalEntryId, skipReason: null },
      );
    }
    if (out.length === 0) {
      throw new AppError('INTERNAL_ERROR', 'Posting tanpa baris', scope.correlationId);
    }
    return out;
  },
};
