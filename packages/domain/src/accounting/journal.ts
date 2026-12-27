/**
 * Mesin jurnal `SYSTEM` — R1a S6a (kontrak R1a `06` §5, 3.1.15.6, 3.1.15.9, ADR-002/011/017/019).
 *
 * `postSystemJournal` dan `reverseSystemJournal` berjalan di transaksi MODUL PEMILIK
 * transaksi (S3b inventory, S7 fulfillment, …); tidak lewat tRPC dan tidak membuka
 * transaksi sendiri. Modul lain tidak menulis tabel akuntansi langsung (architecture 7.4).
 *
 * Urutan (06 §5.3): replay (baca saja) → gerbang kebijakan → validasi total dokumen →
 * mapping → gabung baris → pembulatan → nomor + header + baris → outbox.
 * Lock di dalam mesin: kunci sumber (advisory) → mapping → akun (FOR SHARE, urut id) →
 * counter. Database menegakkan ulang keseimbangan, akun postable, dan append-only.
 */
import type { PoolClient } from 'pg';
import { AppError, requestHash, uuidv7 } from '@solva/shared';
import { appendEvent } from '../outbox/outbox.js';
import { formatScaled, normalizeDecimal, parseScaled, VALUE_SCALE } from '../inventory/decimal.js';
import { openingAccounts } from './opening.js';
import { assertPolicyApproved } from './policy.js';

export type JournalSide = 'DEBIT' | 'CREDIT';

export interface JournalScope {
  readonly tenantId: string;
  readonly companyId: string;
  /** `created_by`; untuk job isinya `SYSTEM_ACTOR_ID`. */
  readonly userId: string;
  readonly correlationId: string;
  /** Default `USER`; job memakai `SYSTEM` (kontrak R1a `13` §7.3). */
  readonly actorType?: 'USER' | 'SYSTEM';
}

export interface SystemJournalLine {
  readonly purpose: string;
  readonly side: JournalSide;
  /** Desimal ≥ 0, skala ≤ 4 (ADR-011). */
  readonly amount: string;
  readonly warehouseId?: string;
  readonly cashBankAccountId?: string;
  readonly description?: string;
  /** Wajib tepat untuk `OPENING_OTHER_PURPOSE`: akun langsung, tanpa mapping. */
  readonly accountId?: string;
}

/**
 * Baris akun neraca lain saldo awal (kontrak R1a `14` §5): akunnya dipilih di dokumen, bukan dari
 * mapping. Hanya untuk jurnal `OPENING_BALANCE`.
 */
export const OPENING_OTHER_PURPOSE = 'OPENING_OTHER';
export const OPENING_BALANCE_SOURCE = 'OPENING_BALANCE';

export interface PostSystemJournalInput {
  readonly sourceType: string;
  readonly sourceId: string;
  readonly sourceVersion?: number;
  readonly postingPurpose: string;
  /** YYYY-MM-DD. */
  readonly documentDate: string;
  /** Dari `resolvePeriod`. */
  readonly effectivePeriodId: string;
  readonly description: string;
  /** Total dokumen sumber (3.1.15.9, DEF-R1A-35). */
  readonly documentTotal: string;
  readonly anchorSide: JournalSide;
  readonly lines: readonly SystemJournalLine[];
  /** Default tanggal posting; hanya saldo awal yang mengisinya (ADR-017, `14` §5). */
  readonly accountingDate?: string;
}

export type PostSystemJournalResult =
  | {
      readonly status: 'POSTED' | 'REPLAYED';
      readonly journalEntryId: string;
      readonly journalNumber: string;
    }
  | { readonly status: 'SKIPPED'; readonly reason: 'NO_GL_IMPACT' };

export interface ReverseSystemJournalInput {
  readonly journalEntryId: string;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly postingPurpose: string;
  readonly documentDate: string;
  readonly effectivePeriodId: string;
  readonly description: string;
  /** Hanya pembalikan dokumen saldo awal (`14` §6). */
  readonly accountingDate?: string;
}

export interface ReverseSystemJournalResult {
  readonly status: 'POSTED' | 'REPLAYED';
  readonly journalEntryId: string;
  readonly journalNumber: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SOURCE_TYPE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const PURPOSE_KEY_RE = /^[A-Z0-9][A-Z0-9_-]{0,63}$/;
/** Selisih pembulatan maksimum: 1 unit currency (3.1.15.9). */
const ROUNDING_LIMIT = 10n ** BigInt(VALUE_SCALE);
const ROUNDING_PURPOSE = 'ROUNDING_DIFFERENCE';

/** Purpose mapping yang dikenal (06 §3; sama dengan `accounting_purposes()` di 0012). */
export const ACCOUNTING_PURPOSES = [
  'BANK',
  'INVENTORY',
  'INVENTORY_IN_TRANSIT',
  'VAT_INPUT',
  'ACCOUNTS_PAYABLE',
  'GRNI',
  'CUSTOMER_DEPOSIT',
  'UNIQUE_CODE_CLEARING',
  'SHIPPING_PASS_THROUGH',
  'REFUND_PAYABLE',
  'VAT_OUTPUT',
  'OPENING_BALANCE_EQUITY',
  'SALES_REVENUE',
  'SALES_RETURNS',
  'COGS',
  'SHIPPING_EXPENSE_SELLER',
  'INVENTORY_ADJUSTMENT',
  'PAYMENT_DIFFERENCE',
  'INVENTORY_TRANSFER_LOSS',
  'PURCHASE_PRICE_VARIANCE',
  'PAYMENT_UNIQUE_CODE_INCOME',
  'SHIPPING_PASS_THROUGH_SURPLUS',
  'ROUNDING_DIFFERENCE',
] as const;
const PURPOSE_SET: ReadonlySet<string> = new Set(ACCOUNTING_PURPOSES);

function invalid(correlationId: string, field: string, message: string): AppError {
  return new AppError('VALIDATION_FAILED', message, correlationId, {
    fieldErrors: { [field]: [message] },
  });
}

function bug(correlationId: string, message: string, details?: Record<string, unknown>): AppError {
  return new AppError('INTERNAL_ERROR', message, correlationId, details);
}

interface ParsedLine {
  readonly purpose: string;
  readonly side: JournalSide;
  readonly amount: bigint;
  readonly warehouseId: string | null;
  readonly cashBankAccountId: string | null;
  readonly description: string | null;
  readonly directAccountId: string | null;
}

function parseLines(
  correlationId: string,
  lines: readonly SystemJournalLine[],
  sourceType: string,
): ParsedLine[] {
  if (lines.length === 0) throw bug(correlationId, 'Jurnal tanpa baris');
  return lines.map((l, i) => {
    const direct = l.purpose === OPENING_OTHER_PURPOSE && sourceType === OPENING_BALANCE_SOURCE;
    if (!PURPOSE_SET.has(l.purpose) && !direct)
      throw bug(correlationId, `Purpose tidak dikenal di baris ${i + 1}`);
    if (l.side !== 'DEBIT' && l.side !== 'CREDIT')
      throw bug(correlationId, `Sisi salah di baris ${i + 1}`);
    const amount = parseScaled(l.amount, VALUE_SCALE);
    if (amount === null || amount < 0n)
      throw bug(correlationId, `Nilai baris ${i + 1} bukan desimal ≥ 0 skala 4`);
    const warehouseId = l.warehouseId?.toLowerCase() ?? null;
    const cashBankAccountId = l.cashBankAccountId?.toLowerCase() ?? null;
    if (warehouseId !== null && !UUID_RE.test(warehouseId))
      throw bug(correlationId, `warehouseId baris ${i + 1}`);
    if (cashBankAccountId !== null && !UUID_RE.test(cashBankAccountId)) {
      throw bug(correlationId, `cashBankAccountId baris ${i + 1}`);
    }
    const directAccountId = l.accountId?.toLowerCase() ?? null;
    if (direct !== (directAccountId !== null) || (direct && !UUID_RE.test(directAccountId ?? '')))
      throw bug(correlationId, `accountId baris ${i + 1}`);
    if (l.purpose === 'INVENTORY' && warehouseId === null) {
      throw bug(correlationId, `Baris ${i + 1}: warehouseId wajib untuk purpose INVENTORY`);
    }
    if (l.description !== undefined && l.description.length > 500) {
      throw bug(correlationId, `Deskripsi baris ${i + 1} melebihi 500 karakter`);
    }
    if ((l.purpose === 'BANK') !== (cashBankAccountId !== null)) {
      throw bug(correlationId, `Baris ${i + 1}: cashBankAccountId wajib tepat untuk purpose BANK`);
    }
    return {
      purpose: l.purpose,
      side: l.side,
      amount,
      warehouseId,
      cashBankAccountId,
      description: l.description ?? null,
      directAccountId,
    };
  });
}

function checkHeader(
  correlationId: string,
  input: {
    sourceType: string;
    sourceId: string;
    postingPurpose: string;
    documentDate: string;
    effectivePeriodId: string;
    description: string;
  },
): void {
  if (!SOURCE_TYPE_RE.test(input.sourceType)) throw bug(correlationId, 'sourceType tidak sah');
  if (!UUID_RE.test(input.sourceId.toLowerCase())) throw bug(correlationId, 'sourceId bukan UUID');
  if (!PURPOSE_KEY_RE.test(input.postingPurpose))
    throw bug(correlationId, 'postingPurpose tidak sah');
  if (!DATE_RE.test(input.documentDate))
    throw invalid(correlationId, 'documentDate', 'Wajib YYYY-MM-DD');
  if (!UUID_RE.test(input.effectivePeriodId.toLowerCase()))
    throw bug(correlationId, 'effectivePeriodId bukan UUID');
  const d = input.description.trim();
  if (d.length < 1 || d.length > 500) throw bug(correlationId, 'Deskripsi jurnal 1–500 karakter');
}

/** Kunci sumber diserialkan agar replay vs posting paralel tidak balapan (06 §5.3). */
async function lockSource(
  tx: PoolClient,
  scope: JournalScope,
  sourceType: string,
  sourceId: string,
  purpose: string,
) {
  await tx.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('journal_source:' || $1 || ':' || $2 || ':' || $3 || ':' || $4, 0))`,
    [scope.companyId, sourceType, sourceId, purpose],
  );
}

interface ExistingEntry {
  id: string;
  journal_number: string;
  request_hash: string;
  reversal_of_entry_id: string | null;
}

async function findBySource(
  tx: PoolClient,
  scope: JournalScope,
  sourceType: string,
  sourceId: string,
  purpose: string,
): Promise<ExistingEntry | undefined> {
  const { rows } = await tx.query<ExistingEntry>(
    `SELECT id, journal_number, request_hash, reversal_of_entry_id FROM journal_entries
      WHERE tenant_id = $1 AND company_id = $2 AND entry_type = 'SYSTEM'
        AND source_type = $3 AND source_id = $4 AND posting_purpose = $5`,
    [scope.tenantId, scope.companyId, sourceType, sourceId, purpose],
  );
  return rows[0];
}

async function lockPeriod(tx: PoolClient, scope: JournalScope, periodId: string): Promise<number> {
  const { rows } = await tx.query<{ fiscal_year: number; status: string }>(
    `SELECT fiscal_year, status FROM accounting_periods
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3 FOR SHARE`,
    [scope.tenantId, scope.companyId, periodId],
  );
  const p = rows[0];
  if (p === undefined) throw bug(scope.correlationId, 'Periode efektif tidak ditemukan');
  if (p.status !== 'OPEN') {
    throw new AppError('PERIOD_CLOSED', 'Periode akuntansi tidak terbuka', scope.correlationId, {
      periodId,
    });
  }
  return p.fiscal_year;
}

export async function nextJournalNumber(
  tx: PoolClient,
  scope: JournalScope,
  fiscalYear: number,
): Promise<string> {
  const { rows } = await tx.query<{ last_no: string }>(
    `INSERT INTO journal_number_counters (id, tenant_id, company_id, fiscal_year, last_no)
     VALUES ($1, $2, $3, $4, 1)
     ON CONFLICT (tenant_id, company_id, fiscal_year)
       DO UPDATE SET last_no = journal_number_counters.last_no + 1, updated_at = now()
     RETURNING last_no`,
    [uuidv7(), scope.tenantId, scope.companyId, fiscalYear],
  );
  const n = rows[0]?.last_no;
  if (n === undefined) throw bug(scope.correlationId, 'Nomor jurnal gagal diambil');
  return `JU-${String(fiscalYear).padStart(4, '0')}-${String(n).padStart(6, '0')}`;
}

interface ResolvedLine extends ParsedLine {
  readonly accountId: string;
}

/** Kunci advisory satu kunci mapping (purpose + gudang + kas/bank) per company. */
function mappingLockKey(
  companyId: string,
  purpose: string,
  warehouseId: string | null,
  cashBankAccountId: string | null,
) {
  // UUID dinormalisasi huruf kecil: pengubah dan posting wajib menghasilkan kunci yang sama.
  const lc = (v: string | null) => (v ?? '').toLowerCase();
  return `account_mapping:${lc(companyId)}:${purpose}:${lc(warehouseId)}:${lc(cashBankAccountId)}`;
}

/**
 * Pengubah mapping (approve usulan, provisioning ulang) WAJIB memanggil ini sebelum menutup/menambah
 * versi mapping, di transaksinya. Posting memegang versi shared dari kunci yang sama, sehingga
 * posting tidak pernah membaca keadaan antara "versi lama ditutup" dan "versi baru commit"
 * (review #114 B1: READ COMMITTED + LIMIT 1 bisa jatuh ke mapping default).
 */
export async function lockMappingKeyForChange(
  tx: PoolClient,
  companyId: string,
  key: { purpose: string; warehouseId?: string | null; cashBankAccountId?: string | null },
): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
    mappingLockKey(companyId, key.purpose, key.warehouseId ?? null, key.cashBankAccountId ?? null),
  ]);
}

/** Mapping aktif tiap baris; `INVENTORY` memakai override gudang bila ada (3.1.15.5). */
async function resolveAccounts(tx: PoolClient, scope: JournalScope, lines: readonly ParsedLine[]) {
  const keys = new Map<
    string,
    { purpose: string; warehouseId: string | null; cashBankAccountId: string | null }
  >();
  for (const l of lines) {
    if (l.directAccountId !== null) continue;
    const wh = l.purpose === 'INVENTORY' ? l.warehouseId : null;
    keys.set(`${l.purpose}|${wh ?? ''}|${l.cashBankAccountId ?? ''}`, {
      purpose: l.purpose,
      warehouseId: wh,
      cashBankAccountId: l.cashBankAccountId,
    });
  }
  // Kunci shared semua kunci mapping yang dibaca (override gudang DAN default untuk INVENTORY),
  // urut teks agar urutan lock deterministik. Statement berikutnya memakai snapshot baru.
  const lockKeys = new Set<string>();
  for (const k of keys.values()) {
    lockKeys.add(mappingLockKey(scope.companyId, k.purpose, k.warehouseId, k.cashBankAccountId));
    if (k.warehouseId !== null)
      lockKeys.add(mappingLockKey(scope.companyId, k.purpose, null, k.cashBankAccountId));
  }
  for (const lk of [...lockKeys].sort()) {
    await tx.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [lk]);
  }
  const resolved = new Map<string, string>();
  for (const [key, k] of [...keys.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const { rows } = await tx.query<{ account_id: string }>(
      `SELECT account_id FROM account_mappings
        WHERE tenant_id = $1 AND company_id = $2 AND purpose = $3 AND valid_to IS NULL
          AND (warehouse_id = $4::uuid OR warehouse_id IS NULL)
          AND cash_bank_account_id IS NOT DISTINCT FROM $5::uuid
        ORDER BY warehouse_id NULLS LAST
        LIMIT 1
        FOR SHARE`,
      [scope.tenantId, scope.companyId, k.purpose, k.warehouseId, k.cashBankAccountId],
    );
    const accountId = rows[0]?.account_id;
    if (accountId === undefined) {
      throw new AppError(
        'ACCOUNT_MAPPING_MISSING',
        `Mapping akun untuk ${k.purpose} belum ada`,
        scope.correlationId,
        {
          purpose: k.purpose,
          ...(k.warehouseId ? { warehouseId: k.warehouseId } : {}),
          ...(k.cashBankAccountId ? { cashBankAccountId: k.cashBankAccountId } : {}),
        },
      );
    }
    resolved.set(key, accountId);
  }
  // Akun dikunci FOR SHARE urut id: nonaktivasi paralel menunggu commit posting.
  const direct = new Set(lines.flatMap((l) => l.directAccountId ?? []));
  const ids = [...new Set([...resolved.values(), ...direct])].sort();
  const { rows: acc } = await tx.query<{ id: string; ok: boolean }>(
    `SELECT id, (status = 'ACTIVE' AND NOT is_header) AS ok FROM accounts
      WHERE tenant_id = $1 AND company_id = $2 AND id = ANY ($3::uuid[])
      ORDER BY id FOR SHARE`,
    [scope.tenantId, scope.companyId, ids],
  );
  if (direct.size > 0) {
    const facts = await openingAccounts(tx, scope, { ids: [...direct] });
    for (const id of direct) {
      if (facts.find((a) => a.id === id)?.openingOther !== true)
        throw new AppError(
          'VALIDATION_FAILED',
          'Akun saldo awal berubah menjadi akun yang diisi dari dokumen lain; validasi ulang',
          scope.correlationId,
          { reason: 'OPENING_ACCOUNT_CHANGED', accountId: id },
        );
    }
  }
  for (const a of acc) {
    if (!a.ok)
      throw bug(scope.correlationId, 'Akun hasil mapping tidak dapat diposting', {
        accountId: a.id,
      });
  }
  return lines.map<ResolvedLine>((l) => {
    const wh = l.purpose === 'INVENTORY' ? l.warehouseId : null;
    return {
      ...l,
      accountId:
        l.directAccountId ??
        (resolved.get(`${l.purpose}|${wh ?? ''}|${l.cashBankAccountId ?? ''}`) as string),
    };
  });
}

/**
 * Kunci lebih dulu mapping + akun untuk SEMUA jurnal yang akan ditulis pemanggil dalam satu
 * transaksi (mis. P-12 lalu P-13 satu posting inventory). Tanpa ini jurnal kedua mengambil
 * lock mapping/akun setelah jurnal pertama memegang counter, membalik urutan
 * "mapping → akun → counter" (06 §5.3) dan membuka siklus dengan pengubah mapping
 * (review #120 P2). Lock shared/`FOR SHARE` bersifat re-entrant, jadi `postSystemJournal`
 * berikutnya tidak menunggu dirinya sendiri. Mapping yang hilang langsung ditolak
 * `ACCOUNT_MAPPING_MISSING`.
 */
export async function lockJournalMappings(
  tx: PoolClient,
  scope: JournalScope,
  keys: readonly {
    purpose: string;
    warehouseId?: string | null;
    cashBankAccountId?: string | null;
    /** Akun langsung (`OPENING_OTHER_PURPOSE`). */
    accountId?: string | null;
  }[],
): Promise<void> {
  if (keys.length === 0) return;
  await resolveAccounts(
    tx,
    scope,
    keys.map((k) => ({
      purpose: k.purpose,
      side: 'DEBIT' as const,
      amount: 0n,
      warehouseId: k.warehouseId?.toLowerCase() ?? null,
      cashBankAccountId: k.cashBankAccountId?.toLowerCase() ?? null,
      description: null,
      directAccountId: k.accountId?.toLowerCase() ?? null,
    })),
  );
}

/** Gabung baris dengan akun + sisi + dimensi + purpose sama; buang nol (06 §5.3 langkah 5). */
function mergeLines(lines: readonly ResolvedLine[]): ResolvedLine[] {
  const merged = new Map<string, ResolvedLine>();
  for (const l of lines) {
    const key = [
      l.accountId,
      l.side,
      l.warehouseId ?? '',
      l.cashBankAccountId ?? '',
      l.purpose,
    ].join('|');
    const prev = merged.get(key);
    merged.set(
      key,
      prev ? { ...prev, amount: prev.amount + l.amount, description: prev.description } : l,
    );
  }
  return [...merged.values()].filter((l) => l.amount !== 0n);
}

async function insertEntry(
  tx: PoolClient,
  scope: JournalScope,
  e: {
    id: string;
    journalNumber: string;
    periodId: string;
    documentDate: string;
    description: string;
    sourceType: string;
    sourceId: string;
    sourceVersion: number;
    postingPurpose: string;
    policyVersionId: string;
    requestHash: string;
    reversalOfEntryId: string | null;
    accountingDate: string | null;
  },
  lines: readonly ResolvedLine[],
): Promise<void> {
  await tx.query(
    `INSERT INTO journal_entries (id, tenant_id, company_id, journal_number, entry_type, status,
       effective_period_id, document_date, posted_at, description, source_type, source_id,
       source_version, posting_purpose, policy_version_id, request_hash, reversal_of_entry_id,
       correlation_id, created_by, accounting_date)
     VALUES ($1, $2, $3, $4, 'SYSTEM', 'POSTED', $5, $6::date, now(), $7, $8, $9, $10, $11, $12, $13, $14,
             $15, $16, $17::date)`,
    [
      e.id,
      scope.tenantId,
      scope.companyId,
      e.journalNumber,
      e.periodId,
      e.documentDate,
      e.description.trim(),
      e.sourceType,
      e.sourceId,
      e.sourceVersion,
      e.postingPurpose,
      e.policyVersionId,
      e.requestHash,
      e.reversalOfEntryId,
      scope.correlationId,
      scope.userId,
      e.accountingDate,
    ],
  );
  let n = 1;
  for (const l of lines) {
    await tx.query(
      `INSERT INTO journal_lines (id, tenant_id, company_id, journal_entry_id, line_no, account_id,
         debit, credit, description, warehouse_id, cash_bank_account_id, posting_purpose_line, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        uuidv7(),
        scope.tenantId,
        scope.companyId,
        e.id,
        n++,
        l.accountId,
        l.side === 'DEBIT' ? formatScaled(l.amount, VALUE_SCALE) : '0',
        l.side === 'CREDIT' ? formatScaled(l.amount, VALUE_SCALE) : '0',
        l.description,
        l.warehouseId,
        l.cashBankAccountId,
        l.purpose,
        scope.userId,
      ],
    );
  }
  await appendEvent(tx, {
    eventId: uuidv7(),
    eventName: e.reversalOfEntryId === null ? 'journal.posted' : 'journal.reversed',
    occurredAt: new Date(),
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    aggregateType: 'journal_entry',
    aggregateId: e.id,
    correlationId: scope.correlationId,
    actor: { type: scope.actorType ?? 'USER', id: scope.userId },
    payload: {
      journalEntryId: e.id,
      journalNumber: e.journalNumber,
      entryType: 'SYSTEM',
      sourceType: e.sourceType,
      sourceId: e.sourceId,
      postingPurpose: e.postingPurpose,
      effectivePeriodId: e.periodId,
      reversalOfEntryId: e.reversalOfEntryId,
    },
  });
}

export async function postSystemJournal(
  tx: PoolClient,
  scope: JournalScope,
  input: PostSystemJournalInput,
): Promise<PostSystemJournalResult> {
  const cid = scope.correlationId;
  checkHeader(cid, input);
  const sourceId = input.sourceId.toLowerCase();
  const periodId = input.effectivePeriodId.toLowerCase();
  if (input.anchorSide !== 'DEBIT' && input.anchorSide !== 'CREDIT')
    throw bug(cid, 'anchorSide tidak sah');
  const documentTotal = parseScaled(input.documentTotal, VALUE_SCALE);
  if (documentTotal === null || documentTotal < 0n)
    throw bug(cid, 'documentTotal bukan desimal ≥ 0 skala 4');
  if (
    input.sourceVersion !== undefined &&
    (!Number.isInteger(input.sourceVersion) || input.sourceVersion < 1)
  ) {
    throw bug(cid, 'sourceVersion tidak sah');
  }
  const lines = parseLines(cid, input.lines, input.sourceType);

  const hash = requestHash({
    sourceType: input.sourceType,
    sourceId,
    sourceVersion: input.sourceVersion ?? 1,
    postingPurpose: input.postingPurpose,
    documentDate: input.documentDate,
    documentTotal: normalizeDecimal(input.documentTotal, VALUE_SCALE),
    anchorSide: input.anchorSide,
    reversalOfEntryId: null,
    lines: lines
      .map((l) => ({
        purpose: l.purpose,
        side: l.side,
        warehouseId: l.warehouseId,
        cashBankAccountId: l.cashBankAccountId,
        amount: normalizeDecimal(formatScaled(l.amount, VALUE_SCALE), VALUE_SCALE),
        ...(l.directAccountId === null ? {} : { accountId: l.directAccountId }),
      }))
      .sort((a, b) => {
        const ka = [
          a.purpose,
          a.side,
          a.warehouseId ?? '',
          a.cashBankAccountId ?? '',
          a.amount,
          ...(a.accountId === undefined ? [] : [a.accountId]),
        ].join('|');
        const kb = [
          b.purpose,
          b.side,
          b.warehouseId ?? '',
          b.cashBankAccountId ?? '',
          b.amount,
          ...(b.accountId === undefined ? [] : [b.accountId]),
        ].join('|');
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      }),
  });

  // 1. Replay (baca saja).
  await lockSource(tx, scope, input.sourceType, sourceId, input.postingPurpose);
  const existing = await findBySource(tx, scope, input.sourceType, sourceId, input.postingPurpose);
  if (existing !== undefined) {
    if (existing.request_hash !== hash || existing.reversal_of_entry_id !== null) {
      throw new AppError('IDEMPOTENCY_CONFLICT', 'Sumber sudah diposting dengan isi berbeda', cid, {
        journalEntryId: existing.id,
      });
    }
    return {
      status: 'REPLAYED',
      journalEntryId: existing.id,
      journalNumber: existing.journal_number,
    };
  }

  // 2. Gerbang kebijakan.
  const policy = await assertPolicyApproved(tx, scope);

  // 3. Sisi jangkar = total dokumen persis.
  let anchorSum = 0n;
  let otherSum = 0n;
  for (const l of lines) {
    if (l.side === input.anchorSide) anchorSum += l.amount;
    else otherSum += l.amount;
  }
  if (anchorSum === 0n && otherSum !== 0n) {
    throw bug(cid, 'Sisi jangkar nol tetapi sisi lawan bernilai');
  }
  if (anchorSum !== documentTotal) {
    throw bug(cid, 'Jumlah sisi jangkar ≠ total dokumen', {
      anchorSum: formatScaled(anchorSum, VALUE_SCALE),
      documentTotal: formatScaled(documentTotal, VALUE_SCALE),
    });
  }

  // 4–5. Mapping, gabung, buang nol.
  const resolved = await resolveAccounts(tx, scope, lines);
  let merged = mergeLines(resolved);
  if (merged.length === 0) {
    if (otherSum !== 0n) throw bug(cid, 'Sisi lawan bernilai tanpa sisi jangkar');
    return { status: 'SKIPPED', reason: 'NO_GL_IMPACT' };
  }

  // 6. Pembulatan (3.1.15.9).
  const diff = anchorSum - otherSum;
  if (diff !== 0n) {
    const abs = diff < 0n ? -diff : diff;
    if (abs > ROUNDING_LIMIT) {
      throw bug(cid, 'Selisih pembulatan melebihi 1', {
        reason: 'ROUNDING_EXCEEDED',
        difference: formatScaled(diff, VALUE_SCALE),
      });
    }
    const otherSide: JournalSide = input.anchorSide === 'DEBIT' ? 'CREDIT' : 'DEBIT';
    const [rounding] = await resolveAccounts(tx, scope, [
      {
        purpose: ROUNDING_PURPOSE,
        side: diff > 0n ? otherSide : input.anchorSide,
        amount: abs,
        warehouseId: null,
        cashBankAccountId: null,
        description: 'Selisih pembulatan',
        directAccountId: null,
      },
    ]);
    merged = [...merged, rounding as ResolvedLine];
  }

  // 7–8. Nomor, header, baris, outbox.
  const fiscalYear = await lockPeriod(tx, scope, periodId);
  const journalNumber = await nextJournalNumber(tx, scope, fiscalYear);
  const entryId = uuidv7();
  await insertEntry(
    tx,
    scope,
    {
      id: entryId,
      journalNumber,
      periodId,
      documentDate: input.documentDate,
      description: input.description,
      sourceType: input.sourceType,
      sourceId,
      sourceVersion: input.sourceVersion ?? 1,
      postingPurpose: input.postingPurpose,
      policyVersionId: policy.id,
      requestHash: hash,
      reversalOfEntryId: null,
      accountingDate: input.accountingDate ?? null,
    },
    merged,
  );
  return { status: 'POSTED', journalEntryId: entryId, journalNumber };
}

export async function reverseSystemJournal(
  tx: PoolClient,
  scope: JournalScope,
  input: ReverseSystemJournalInput,
): Promise<ReverseSystemJournalResult> {
  const cid = scope.correlationId;
  checkHeader(cid, input);
  const sourceId = input.sourceId.toLowerCase();
  const periodId = input.effectivePeriodId.toLowerCase();
  const originalId = input.journalEntryId.toLowerCase();
  if (!UUID_RE.test(originalId)) throw bug(cid, 'journalEntryId bukan UUID');

  const hash = requestHash({
    sourceType: input.sourceType,
    sourceId,
    postingPurpose: input.postingPurpose,
    documentDate: input.documentDate,
    reversalOfEntryId: originalId,
  });

  await lockSource(tx, scope, input.sourceType, sourceId, input.postingPurpose);
  const existing = await findBySource(tx, scope, input.sourceType, sourceId, input.postingPurpose);
  if (existing !== undefined) {
    if (existing.request_hash !== hash || existing.reversal_of_entry_id !== originalId) {
      throw new AppError(
        'IDEMPOTENCY_CONFLICT',
        'Sumber pembalik sudah diposting dengan isi berbeda',
        cid,
        {
          journalEntryId: existing.id,
        },
      );
    }
    return {
      status: 'REPLAYED',
      journalEntryId: existing.id,
      journalNumber: existing.journal_number,
    };
  }

  const { rows } = await tx.query<{
    entry_type: string;
    status: string;
    posting_purpose: string | null;
    reversal_of_entry_id: string | null;
    reversed: boolean;
  }>(
    `SELECT e.entry_type, e.status, e.posting_purpose, e.reversal_of_entry_id,
            EXISTS (SELECT 1 FROM journal_entries r
                     WHERE r.tenant_id = e.tenant_id AND r.company_id = e.company_id
                       AND r.reversal_of_entry_id = e.id
                       AND r.status NOT IN ('REJECTED', 'CANCELLED')) AS reversed
       FROM journal_entries e
      WHERE e.tenant_id = $1 AND e.company_id = $2 AND e.id = $3
      FOR SHARE`,
    [scope.tenantId, scope.companyId, originalId],
  );
  const original = rows[0];
  if (original === undefined) throw new AppError('NOT_FOUND', 'Jurnal asal tidak ditemukan', cid);
  if (original.entry_type !== 'SYSTEM' || original.status !== 'POSTED') {
    throw new AppError(
      'REVERSAL_NOT_ALLOWED',
      'Hanya jurnal SYSTEM POSTED yang dibalik modul pemiliknya',
      cid,
    );
  }
  if (original.reversal_of_entry_id !== null || original.reversed) {
    throw new AppError('REVERSAL_NOT_ALLOWED', 'Jurnal sudah dibalik atau merupakan reversal', cid);
  }
  if (original.posting_purpose !== input.postingPurpose) {
    throw bug(cid, 'postingPurpose reversal harus sama dengan jurnal asal', {
      expected: original.posting_purpose,
    });
  }

  const policy = await assertPolicyApproved(tx, scope);

  const { rows: lineRows } = await tx.query<{
    account_id: string;
    debit: string;
    credit: string;
    description: string | null;
    warehouse_id: string | null;
    cash_bank_account_id: string | null;
    posting_purpose_line: string | null;
  }>(
    `SELECT account_id, debit::text, credit::text, description, warehouse_id, cash_bank_account_id,
            posting_purpose_line
       FROM journal_lines
      WHERE tenant_id = $1 AND company_id = $2 AND journal_entry_id = $3
      ORDER BY line_no`,
    [scope.tenantId, scope.companyId, originalId],
  );
  const reversed: ResolvedLine[] = lineRows.map((l) => {
    const debit = parseScaled(l.debit, VALUE_SCALE) ?? 0n;
    const credit = parseScaled(l.credit, VALUE_SCALE) ?? 0n;
    return {
      accountId: l.account_id,
      purpose: l.posting_purpose_line ?? '',
      side: debit > 0n ? 'CREDIT' : 'DEBIT',
      amount: debit > 0n ? debit : credit,
      warehouseId: l.warehouse_id,
      cashBankAccountId: l.cash_bank_account_id,
      description: l.description,
      directAccountId: null,
    };
  });

  const fiscalYear = await lockPeriod(tx, scope, periodId);
  const journalNumber = await nextJournalNumber(tx, scope, fiscalYear);
  const entryId = uuidv7();
  await insertEntry(
    tx,
    scope,
    {
      id: entryId,
      journalNumber,
      periodId,
      documentDate: input.documentDate,
      description: input.description,
      sourceType: input.sourceType,
      sourceId,
      sourceVersion: 1,
      postingPurpose: input.postingPurpose,
      policyVersionId: policy.id,
      requestHash: hash,
      reversalOfEntryId: originalId,
      accountingDate: input.accountingDate ?? null,
    },
    reversed,
  );
  return { status: 'POSTED', journalEntryId: entryId, journalNumber };
}

/** Nomor jurnal per id (untuk tampilan dokumen modul lain; tanpa lock). */
export async function journalNumbersOf(
  tx: PoolClient,
  companyId: string,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; journal_number: string }>(
    `SELECT id, journal_number FROM journal_entries WHERE company_id = $1 AND id = ANY($2::uuid[])`,
    [companyId, [...new Set(ids)]],
  );
  return new Map(rows.map((r) => [r.id, r.journal_number]));
}

/** Id jurnal `SYSTEM` per sumber, untuk pembalikan oleh modul pemiliknya (tanpa pembaliknya). */
export async function systemJournalIds(
  tx: PoolClient,
  scope: Pick<JournalScope, 'tenantId' | 'companyId'>,
  sourceType: string,
  sourceIds: readonly string[],
): Promise<Map<string, string>> {
  const { rows } = await tx.query<{ source_id: string; id: string }>(
    `SELECT source_id, id FROM journal_entries
      WHERE tenant_id = $1 AND company_id = $2 AND source_type = $3
        AND source_id = ANY($4::uuid[]) AND reversal_of_entry_id IS NULL`,
    [scope.tenantId, scope.companyId, sourceType, sourceIds],
  );
  return new Map(rows.map((r) => [r.source_id, r.id]));
}

/** Σ (kredit − debit) satu purpose per jurnal (skala 4); jurnal tanpa purpose itu tidak ada. */
export async function journalPurposeCredits(
  tx: PoolClient,
  scope: Pick<JournalScope, 'tenantId' | 'companyId'>,
  journalEntryIds: readonly string[],
  purpose: string,
): Promise<Map<string, bigint>> {
  if (journalEntryIds.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; s: string }>(
    `SELECT journal_entry_id AS id, sum(credit - debit)::text AS s FROM journal_lines
      WHERE tenant_id = $1 AND company_id = $2 AND journal_entry_id = ANY($3::uuid[])
        AND posting_purpose_line = $4
      GROUP BY journal_entry_id`,
    [scope.tenantId, scope.companyId, journalEntryIds, purpose],
  );
  return new Map(rows.map((r) => [r.id, parseScaled(r.s, VALUE_SCALE) ?? 0n]));
}

/** Σ (kredit − debit) satu purpose pada jurnal-jurnal ini (skala 4), dari GL yang terposting. */
export async function journalPurposeCredit(
  tx: PoolClient,
  scope: Pick<JournalScope, 'tenantId' | 'companyId'>,
  journalEntryIds: readonly string[],
  purpose: string,
): Promise<bigint> {
  if (journalEntryIds.length === 0) return 0n;
  const { rows } = await tx.query<{ s: string }>(
    `SELECT coalesce(sum(credit - debit), 0)::text AS s FROM journal_lines
      WHERE tenant_id = $1 AND company_id = $2 AND journal_entry_id = ANY($3::uuid[])
        AND posting_purpose_line = $4`,
    [scope.tenantId, scope.companyId, journalEntryIds, purpose],
  );
  return parseScaled((rows[0] as { s: string }).s, VALUE_SCALE) ?? 0n;
}
