/**
 * Titipan ongkir — kontrak R1a `11` §8.7, `13` §2.3, §7.3 (FR-079). `COLLECTED` ditulis bersama
 * P-01 (S7b), `REFUNDED` bersama P-04 (S9, `12` §4), `COURIER_BILLED` bersama P-09, dan
 * `SURPLUS_CLOSED` bersama P-15 (S8b). Order sudah dikunci oleh pemanggil setiap penulisan.
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import {
  lockJournalMappings,
  postSystemJournal,
  reverseSystemJournal,
  systemJournalIds,
} from '../accounting/journal.js';
import type { JournalScope } from '../accounting/journal.js';
import { resolvePeriod } from '../accounting/periods.js';
import { VALUE_SCALE, formatScaled, parseScaled } from '../inventory/decimal.js';

interface Tenancy {
  readonly tenantId: string;
  readonly companyId: string;
}

const v4 = (t: string): bigint => parseScaled(t, VALUE_SCALE) ?? 0n;

/** Tanda saldo per tipe entri (`13` §2.3). */
const SIGNED = `CASE WHEN entry_type IN ('COLLECTED', 'COURIER_BILL_VOIDED', 'SURPLUS_REOPENED')
                     THEN amount ELSE -amount END`;

/** Σ yang diterima, dikurangi penerimaan saldo awal yang dibalik (`14` §2). */
const COLLECTED = `sum(CASE entry_type WHEN 'COLLECTED' THEN amount ELSE -amount END)
  FILTER (WHERE entry_type IN ('COLLECTED', 'COLLECTION_REVERSED'))`;

/** Ongkir yang diterima satu receipt; nilainya sama dengan baris `SHIPPING_PASS_THROUGH` P-01. */
export async function recordShippingCollected(
  tx: PoolClient,
  scope: { readonly tenantId: string; readonly companyId: string },
  input: { readonly orderId: string; readonly receiptId: string; readonly amount: string },
): Promise<void> {
  await tx.query(
    `INSERT INTO shipping_pass_through_entries
        (id, tenant_id, company_id, order_id, entry_type, amount, source_type, source_id)
     VALUES ($1, $2, $3, $4, 'COLLECTED', $5, 'PAYMENT_RECEIPT', $6)`,
    [uuidv7(), scope.tenantId, scope.companyId, input.orderId, input.amount, input.receiptId],
  );
}

/** Porsi ongkir satu refund yang disetujui; nilainya sama dengan baris S-03 di P-04. */
export async function recordShippingRefunded(
  tx: PoolClient,
  scope: { readonly tenantId: string; readonly companyId: string },
  input: { readonly orderId: string; readonly refundId: string; readonly amount: string },
): Promise<void> {
  await tx.query(
    `INSERT INTO shipping_pass_through_entries
        (id, tenant_id, company_id, order_id, entry_type, amount, source_type, source_id)
     VALUES ($1, $2, $3, $4, 'REFUNDED', $5, 'REFUND', $6)`,
    [uuidv7(), scope.tenantId, scope.companyId, input.orderId, input.amount, input.refundId],
  );
}

/** Ongkir pesanan lama di saldo awal (`14` §4.3). */
export async function recordOpeningShipping(
  tx: PoolClient,
  scope: Tenancy,
  entries: readonly {
    readonly orderId: string;
    readonly depositId: string;
    readonly amount: string;
  }[],
): Promise<void> {
  if (entries.length === 0) return;
  await tx.query(
    `INSERT INTO shipping_pass_through_entries
        (id, tenant_id, company_id, order_id, entry_type, amount, source_type, source_id)
     SELECT id, $1, $2, order_id, 'COLLECTED', amount, 'OPENING_DEPOSIT', deposit_id
       FROM unnest($3::uuid[], $4::uuid[], $5::numeric[], $6::uuid[])
         AS x(id, order_id, amount, deposit_id)`,
    [
      scope.tenantId,
      scope.companyId,
      entries.map(() => uuidv7()),
      entries.map((e) => e.orderId),
      entries.map((e) => e.amount),
      entries.map((e) => e.depositId),
    ],
  );
}

/** Balik `COLLECTED` saldo awal order-order ini (`14` §6). */
export async function reverseOpeningShipping(
  tx: PoolClient,
  scope: Tenancy,
  orderIds: readonly string[],
): Promise<void> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM shipping_pass_through_entries
      WHERE tenant_id = $1 AND company_id = $2 AND order_id = ANY($3::uuid[])
        AND entry_type = 'COLLECTED' AND source_type = 'OPENING_DEPOSIT'`,
    [scope.tenantId, scope.companyId, orderIds],
  );
  await insertReversals(
    tx,
    scope,
    'COLLECTION_REVERSED',
    rows.map((r) => r.id),
  );
}

/** Σ `COLLECTED` satu order, dikurangi yang dibalik. */
export async function shippingCollectedTotal(tx: PoolClient, orderId: string): Promise<string> {
  const { rows } = await tx.query<{ s: string }>(
    `SELECT coalesce(${COLLECTED}, 0)::text AS s FROM shipping_pass_through_entries
      WHERE order_id = $1`,
    [orderId],
  );
  return (rows[0] as { s: string }).s;
}

export interface PassThroughBalance {
  readonly collected: bigint;
  readonly balance: bigint;
}

/** Σ diterima dan saldo titipan per order; order tanpa entri tidak ada di hasil. */
export async function passThroughBalances(
  tx: PoolClient,
  scope: Tenancy,
  orderIds: readonly string[],
): Promise<Map<string, PassThroughBalance>> {
  const { rows } = await tx.query<{ order_id: string; collected: string; balance: string }>(
    `SELECT order_id, coalesce(${COLLECTED}, 0)::text AS collected, sum(${SIGNED})::text AS balance
       FROM shipping_pass_through_entries
      WHERE tenant_id = $1 AND company_id = $2 AND order_id = ANY($3::uuid[]) GROUP BY order_id`,
    [scope.tenantId, scope.companyId, orderIds],
  );
  return new Map(
    rows.map((r) => [r.order_id, { collected: v4(r.collected), balance: v4(r.balance) }]),
  );
}

export interface OpenPassThrough {
  readonly orderId: string;
  readonly collected: string;
  /** `COLLECTED` − saldo. */
  readonly used: string;
  readonly balance: string;
  /** Tanggal titipan pertama diterima, zona waktu company. */
  readonly collectedOn: string;
}

/** Order dengan saldo titipan > 0, urut id (kursor). */
export async function pageOpenPassThrough(
  tx: PoolClient,
  scope: Tenancy,
  input: { readonly after: string | null; readonly limit: number },
): Promise<OpenPassThrough[]> {
  const { rows } = await tx.query<{
    order_id: string;
    collected: string;
    balance: string;
    collected_on: string;
  }>(
    `SELECT b.order_id, b.collected::text, b.balance::text,
            (SELECT to_char((min(e.created_at) AT TIME ZONE c.timezone)::date, 'YYYY-MM-DD')
               FROM shipping_pass_through_entries e
              WHERE e.tenant_id = $1 AND e.company_id = $2 AND e.order_id = b.order_id
                AND e.entry_type = 'COLLECTED') AS collected_on
       FROM (SELECT order_id, ${COLLECTED} AS collected,
                    sum(${SIGNED}) AS balance
               FROM shipping_pass_through_entries
              WHERE tenant_id = $1 AND company_id = $2 AND ($3::uuid IS NULL OR order_id > $3)
              GROUP BY order_id HAVING sum(${SIGNED}) > 0
              ORDER BY order_id LIMIT $4) b
       JOIN companies c ON c.id = $2
      ORDER BY b.order_id`,
    [scope.tenantId, scope.companyId, input.after, input.limit],
  );
  return rows.map((r) => ({
    orderId: r.order_id,
    collected: r.collected,
    used: formatScaled(v4(r.collected) - v4(r.balance), VALUE_SCALE),
    balance: r.balance,
    collectedOn: r.collected_on,
  }));
}

/** Total titipan terbuka company = saldo GL `SHIPPING_PASS_THROUGH` (`13` §8). */
export async function openPassThroughTotal(tx: PoolClient, scope: Tenancy): Promise<string> {
  const { rows } = await tx.query<{ total: string }>(
    `SELECT coalesce(sum(${SIGNED}), 0)::numeric(19, 4)::text AS total
       FROM shipping_pass_through_entries WHERE tenant_id = $1 AND company_id = $2`,
    [scope.tenantId, scope.companyId],
  );
  return (rows[0] as { total: string }).total;
}

/** Σ ongkir yang diterima company, dikurangi yang dibalik (`15` §3.1). */
export async function collectedShippingTotal(tx: PoolClient, scope: Tenancy): Promise<string> {
  const { rows } = await tx.query<{ total: string }>(
    `SELECT coalesce(${COLLECTED}, 0)::numeric(19, 4)::text AS total
       FROM shipping_pass_through_entries WHERE tenant_id = $1 AND company_id = $2`,
    [scope.tenantId, scope.companyId],
  );
  return (rows[0] as { total: string }).total;
}

/** Σ ongkir yang diterima per order, dikurangi yang dibalik, seluruh company (`15` §6.1). */
export async function collectedShippingByOrder(
  tx: PoolClient,
  scope: Tenancy,
): Promise<Map<string, string>> {
  const { rows } = await tx.query<{ order_id: string; s: string }>(
    `SELECT order_id, coalesce(${COLLECTED}, 0)::text AS s
       FROM shipping_pass_through_entries WHERE tenant_id = $1 AND company_id = $2
      GROUP BY order_id`,
    [scope.tenantId, scope.companyId],
  );
  return new Map(rows.map((r) => [r.order_id, r.s]));
}

export interface CourierBilledEntry {
  readonly billLineId: string;
  readonly orderId: string;
  readonly shipmentId: string;
  readonly amount: string;
}

export async function recordCourierBilled(
  tx: PoolClient,
  scope: Tenancy,
  entries: readonly CourierBilledEntry[],
): Promise<void> {
  if (entries.length === 0) return;
  await tx.query(
    `INSERT INTO shipping_pass_through_entries
        (id, tenant_id, company_id, order_id, shipment_id, entry_type, amount, source_type, source_id)
     SELECT id, $1, $2, order_id, shipment_id, 'COURIER_BILLED', amount, 'SUPPLIER_BILL_LINE', line_id
       FROM unnest($3::uuid[], $4::uuid[], $5::uuid[], $6::numeric[], $7::uuid[])
         AS x(id, order_id, shipment_id, amount, line_id)`,
    [
      scope.tenantId,
      scope.companyId,
      entries.map(() => uuidv7()),
      entries.map((e) => e.orderId),
      entries.map((e) => e.shipmentId),
      entries.map((e) => e.amount),
      entries.map((e) => e.billLineId),
    ],
  );
}

/** Entri pembalik untuk setiap `COURIER_BILLED` baris bill ini. */
export async function recordCourierBillVoided(
  tx: PoolClient,
  scope: Tenancy,
  billLineIds: readonly string[],
): Promise<void> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM shipping_pass_through_entries
      WHERE tenant_id = $1 AND company_id = $2 AND entry_type = 'COURIER_BILLED'
        AND source_type = 'SUPPLIER_BILL_LINE' AND source_id = ANY($3::uuid[])`,
    [scope.tenantId, scope.companyId, billLineIds],
  );
  await insertReversals(
    tx,
    scope,
    'COURIER_BILL_VOIDED',
    rows.map((r) => r.id),
  );
}

async function insertReversals(
  tx: PoolClient,
  scope: Tenancy,
  type: 'COURIER_BILL_VOIDED' | 'SURPLUS_REOPENED' | 'COLLECTION_REVERSED',
  entryIds: readonly string[],
): Promise<void> {
  if (entryIds.length === 0) return;
  await tx.query(
    `INSERT INTO shipping_pass_through_entries (id, tenant_id, company_id, order_id, shipment_id,
        entry_type, amount, source_type, source_id, reversal_of_id)
     SELECT x.id, e.tenant_id, e.company_id, e.order_id, e.shipment_id, $3, e.amount,
            e.source_type, e.source_id, e.id
       FROM unnest($4::uuid[], $5::uuid[]) AS x(id, entry_id)
       JOIN shipping_pass_through_entries e
         ON e.tenant_id = $1 AND e.company_id = $2 AND e.id = x.entry_id`,
    [scope.tenantId, scope.companyId, type, entryIds.map(() => uuidv7()), entryIds],
  );
}

const CLOSURE = 'PASS_THROUGH_CLOSURE';
export const PASS_THROUGH_CLOSURE_PURPOSES = [
  'SHIPPING_PASS_THROUGH',
  'SHIPPING_PASS_THROUGH_SURPLUS',
] as const;

/** P-15 sebesar seluruh saldo dan entri `SURPLUS_CLOSED` (`13` §7.3). */
export async function closePassThrough(
  tx: PoolClient,
  scope: JournalScope,
  input: {
    readonly orderId: string;
    readonly orderNumber: string;
    readonly amount: string;
    readonly documentDate: string;
  },
): Promise<void> {
  const closureId = uuidv7();
  const period = await resolvePeriod(tx, scope, { mode: 'CURRENT' });
  await lockJournalMappings(
    tx,
    scope,
    PASS_THROUGH_CLOSURE_PURPOSES.map((purpose) => ({ purpose })),
  );
  const journal = await postSystemJournal(tx, scope, {
    sourceType: CLOSURE,
    sourceId: closureId,
    postingPurpose: 'P-15',
    documentDate: input.documentDate,
    effectivePeriodId: period.periodId,
    description: `Penutupan titipan ongkir ${input.orderNumber}`,
    documentTotal: input.amount,
    anchorSide: 'DEBIT',
    lines: [
      { purpose: 'SHIPPING_PASS_THROUGH', side: 'DEBIT', amount: input.amount },
      { purpose: 'SHIPPING_PASS_THROUGH_SURPLUS', side: 'CREDIT', amount: input.amount },
    ],
  });
  if (journal.status === 'SKIPPED')
    throw new AppError('INTERNAL_ERROR', 'Jurnal P-15 tidak terbentuk', scope.correlationId);
  await tx.query(
    `INSERT INTO shipping_pass_through_entries
        (id, tenant_id, company_id, order_id, entry_type, amount, source_type, source_id)
     VALUES ($1, $2, $3, $4, 'SURPLUS_CLOSED', $5, $6, $7)`,
    [uuidv7(), scope.tenantId, scope.companyId, input.orderId, input.amount, CLOSURE, closureId],
  );
}

export interface OpenClosure {
  readonly entryId: string;
  readonly closureId: string;
}

/** Penutupan yang belum dibalik untuk order-order ini. */
export async function openClosures(
  tx: PoolClient,
  scope: Tenancy,
  orderIds: readonly string[],
): Promise<OpenClosure[]> {
  const { rows } = await tx.query<{ id: string; source_id: string }>(
    `SELECT e.id, e.source_id FROM shipping_pass_through_entries e
      WHERE e.tenant_id = $1 AND e.company_id = $2 AND e.order_id = ANY($3::uuid[])
        AND e.entry_type = 'SURPLUS_CLOSED'
        AND NOT EXISTS (
          SELECT 1 FROM shipping_pass_through_entries r
           WHERE r.tenant_id = e.tenant_id AND r.company_id = e.company_id
             AND r.reversal_of_id = e.id)
      ORDER BY e.id`,
    [scope.tenantId, scope.companyId, orderIds],
  );
  return rows.map((r) => ({ entryId: r.id, closureId: r.source_id }));
}

/** Balik P-15 dan tulis `SURPLUS_REOPENED`. Mapping sudah dikunci pemanggil. */
export async function reopenClosures(
  tx: PoolClient,
  scope: JournalScope,
  closures: readonly OpenClosure[],
  input: { readonly documentDate: string; readonly periodId: string; readonly description: string },
): Promise<void> {
  if (closures.length === 0) return;
  const journals = await systemJournalIds(
    tx,
    scope,
    CLOSURE,
    closures.map((c) => c.closureId),
  );
  for (const c of closures) {
    const journalEntryId = journals.get(c.closureId);
    if (journalEntryId === undefined)
      throw new AppError('INTERNAL_ERROR', 'Jurnal P-15 tidak ditemukan', scope.correlationId);
    await reverseSystemJournal(tx, scope, {
      journalEntryId,
      sourceType: 'PASS_THROUGH_REOPEN',
      sourceId: c.closureId,
      postingPurpose: 'P-15',
      documentDate: input.documentDate,
      effectivePeriodId: input.periodId,
      description: input.description,
    });
  }
  await insertReversals(
    tx,
    scope,
    'SURPLUS_REOPENED',
    closures.map((c) => c.entryId),
  );
}
