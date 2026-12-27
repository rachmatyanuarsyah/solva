/**
 * Layanan Purchasing untuk modul Saldo awal — kontrak R1a `14` §2, §5 (S10a).
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import { NEXT_VERSION } from '../catalog/mutation.js';
import type { CompanyScope } from '../catalog/mutation.js';
import type { SupplierType } from './suppliers.js';

type Tenancy = Pick<CompanyScope, 'tenantId' | 'companyId'>;

export interface OpeningSupplier {
  readonly id: string;
  readonly name: string;
  readonly type: SupplierType;
  readonly active: boolean;
}

/** Supplier menurut id atau nama tanpa beda huruf besar (`names` huruf kecil). */
export async function openingSuppliers(
  tx: PoolClient,
  scope: Tenancy,
  by: { readonly ids?: readonly string[]; readonly names?: readonly string[] },
): Promise<OpeningSupplier[]> {
  const { rows } = await tx.query<OpeningSupplier>(
    `SELECT id, name, supplier_type AS type, status = 'ACTIVE' AS active FROM suppliers
      WHERE tenant_id = $1 AND company_id = $2
        AND (id = ANY($3::uuid[]) OR lower(name) = ANY($4::text[]))`,
    [scope.tenantId, scope.companyId, by.ids ?? [], by.names ?? []],
  );
  return rows;
}

/** Tahan perubahan status supplier sampai commit (`14` §1). */
export async function lockOpeningSuppliers(
  tx: PoolClient,
  scope: Tenancy,
  ids: readonly string[],
): Promise<void> {
  await tx.query(
    `SELECT id FROM suppliers WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($3::uuid[])
      ORDER BY id FOR SHARE`,
    [scope.tenantId, scope.companyId, [...new Set(ids)]],
  );
}

export const billKey = (supplierId: string, billNumber: string): string =>
  `${supplierId}|${billNumber.toLowerCase()}`;

/** Nomor tagihan yang sudah dipakai (selain `VOID`) milik supplier-supplier ini. */
export async function takenBillNumbers(
  tx: PoolClient,
  scope: Tenancy,
  supplierIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const { rows } = await tx.query<{ supplier_id: string; bill_number: string }>(
    `SELECT supplier_id, bill_number FROM supplier_bills
      WHERE tenant_id = $1 AND company_id = $2 AND supplier_id = ANY($3::uuid[])
        AND status <> 'VOID'`,
    [scope.tenantId, scope.companyId, [...new Set(supplierIds)]],
  );
  return new Set(rows.map((r) => billKey(r.supplier_id, r.bill_number)));
}

export interface OpeningPayable {
  readonly supplierId: string;
  readonly supplierType: SupplierType;
  readonly billNumber: string;
  readonly billDate: string;
  readonly dueDate: string;
  readonly amount: string;
}

/** Bill `OPENING` langsung `POSTED` dengan jurnal P-16 dokumennya (`14` §5 butir 5). */
export async function createOpeningBills(
  tx: PoolClient,
  scope: CompanyScope,
  bills: readonly OpeningPayable[],
  journalEntryId: string,
): Promise<void> {
  if (bills.length === 0) return;
  const rows = bills.map((b) => ({ ...b, id: uuidv7() }));
  await tx.query(
    `INSERT INTO supplier_bills (id, tenant_id, company_id, bill_type, supplier_id, supplier_type,
        bill_number, bill_date, due_date, total, created_by)
     SELECT r.id, $1, $2, 'OPENING', r."supplierId", r."supplierType", r."billNumber",
            r."billDate", r."dueDate", r.amount, $3
       FROM jsonb_to_recordset($4::jsonb) AS r (id uuid, "supplierId" uuid, "supplierType" text,
            "billNumber" text, "billDate" date, "dueDate" date, amount numeric)`,
    [scope.tenantId, scope.companyId, scope.userId, JSON.stringify(rows)],
  );
  await tx.query(
    `UPDATE supplier_bills SET status = 'POSTED', journal_entry_id = $3, posted_by = $4,
        posted_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($5::uuid[])`,
    [scope.tenantId, scope.companyId, journalEntryId, scope.userId, rows.map((r) => r.id)],
  );
}

/** Kunci bill dokumen ini dan pastikan belum dibayar atau dibatalkan (`14` §6). */
export async function lockOpeningBills(
  tx: PoolClient,
  scope: CompanyScope,
  journalEntryId: string,
): Promise<void> {
  const { rows } = await tx.query<{ bill_number: string; status: string }>(
    `SELECT bill_number, status FROM supplier_bills
      WHERE tenant_id = $1 AND company_id = $2 AND bill_type = 'OPENING' AND journal_entry_id = $3
      ORDER BY id FOR UPDATE`,
    [scope.tenantId, scope.companyId, journalEntryId],
  );
  const changed = rows.find((r) => r.status !== 'POSTED');
  if (changed !== undefined)
    throw new AppError(
      'REVERSAL_NOT_ALLOWED',
      `Tagihan ${changed.bill_number} sudah dibayar atau dibatalkan`,
      scope.correlationId,
      { reason: 'BILL_CHANGED', billNumber: changed.bill_number },
    );
}

/** Semua bill dokumen → `VOID` dengan jurnal pembalik dokumennya; bill sudah dikunci. */
export async function voidOpeningBills(
  tx: PoolClient,
  scope: CompanyScope,
  input: {
    readonly journalEntryId: string;
    readonly voidJournalId: string;
    readonly reason: string;
  },
): Promise<void> {
  await tx.query(
    `UPDATE supplier_bills SET status = 'VOID', void_journal_id = $4, voided_by = $5,
        voided_at = now(), void_reason = $6, updated_at = ${NEXT_VERSION}
      WHERE tenant_id = $1 AND company_id = $2 AND bill_type = 'OPENING' AND journal_entry_id = $3`,
    [
      scope.tenantId,
      scope.companyId,
      input.journalEntryId,
      input.voidJournalId,
      scope.userId,
      input.reason,
    ],
  );
}

export async function reverseOpeningGrni(
  tx: PoolClient,
  scope: Tenancy,
  openingBalanceId: string,
): Promise<void> {
  await tx.query(
    `UPDATE opening_grni_items SET reversed_at = now()
      WHERE tenant_id = $1 AND company_id = $2 AND opening_balance_id = $3`,
    [scope.tenantId, scope.companyId, openingBalanceId],
  );
}

export interface OpeningGrni {
  readonly supplierId: string;
  readonly reference: string;
  readonly amount: string;
}

export async function createOpeningGrni(
  tx: PoolClient,
  scope: CompanyScope,
  input: {
    readonly openingBalanceId: string;
    readonly cutOverDate: string;
    readonly items: readonly OpeningGrni[];
  },
): Promise<void> {
  if (input.items.length === 0) return;
  await tx.query(
    `INSERT INTO opening_grni_items (id, tenant_id, company_id, opening_balance_id, supplier_id,
        reference, document_date, value, created_by)
     SELECT r.id, $1, $2, $3, r."supplierId", r.reference, $4::date, r.amount, $5
       FROM jsonb_to_recordset($6::jsonb)
         AS r (id uuid, "supplierId" uuid, reference text, amount numeric)`,
    [
      scope.tenantId,
      scope.companyId,
      input.openingBalanceId,
      input.cutOverDate,
      scope.userId,
      JSON.stringify(input.items.map((i) => ({ ...i, id: uuidv7() }))),
    ],
  );
}
