/**
 * Saldo awal masih mungkin? — kontrak R1a `14` §3.3 butir 1, §7 (DEC-R1A-80).
 */
import type { PoolClient } from 'pg';
import { AppError, forbidden } from '@solva/shared';
import { hasOperationalJournal } from '../accounting/opening.js';
import { mapDatabaseError, requireCompanyScope } from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import { hasOperationalStockPosting } from '../inventory/opening.js';
import { createManualOrder } from '../order/manual.js';
import type { ManualDraftResult, ManualOrderInput } from '../order/manual.js';
import { hasPaymentReceipt } from '../payment/payments.js';

export type OpeningBlocker =
  'ALREADY_POSTED' | 'PAYMENT_RECEIPT' | 'STOCK_POSTING' | 'SYSTEM_JOURNAL';

/** Transaksi operasional pertama yang ditemukan, atau `null` (`14` §3.3 butir 1). */
export async function operationalBlocker(
  tx: PoolClient,
  scope: Pick<CompanyScope, 'tenantId' | 'companyId'>,
): Promise<OpeningBlocker | null> {
  if (await hasPaymentReceipt(tx, scope)) return 'PAYMENT_RECEIPT';
  if (await hasOperationalStockPosting(tx, scope)) return 'STOCK_POSTING';
  return (await hasOperationalJournal(tx, scope)) ? 'SYSTEM_JOURNAL' : null;
}

/** Yang menutup saldo awal, atau `null` bila masih mungkin. */
export async function openingBlocker(
  tx: PoolClient,
  scope: Pick<CompanyScope, 'tenantId' | 'companyId'>,
): Promise<OpeningBlocker | null> {
  const { rows } = await tx.query(
    `SELECT 1 FROM opening_balances
      WHERE tenant_id = $1 AND company_id = $2 AND status = 'POSTED'`,
    [scope.tenantId, scope.companyId],
  );
  return rows.length > 0 ? 'ALREADY_POSTED' : operationalBlocker(tx, scope);
}

export const BLOCKED: Readonly<Record<OpeningBlocker, string>> = {
  ALREADY_POSTED: 'Saldo awal company ini sudah diposting',
  PAYMENT_RECEIPT: 'Sudah ada pembayaran customer yang dicatat',
  STOCK_POSTING: 'Sudah ada pergerakan stok',
  SYSTEM_JOURNAL: 'Sudah ada transaksi yang dijurnal',
};

export async function requirePossible(tx: PoolClient, scope: CompanyScope): Promise<void> {
  const blocker = await openingBlocker(tx, scope);
  if (blocker !== null) {
    throw new AppError('OPENING_BALANCE_NOT_ALLOWED', BLOCKED[blocker], scope.correlationId, {
      reason: blocker,
    });
  }
}

/** `order.createManual` dengan `opening: true`: hanya selama saldo awal masih mungkin (§4.1). */
export const createOpeningOrder = (
  call: DomainCall,
  input: ManualOrderInput,
): Promise<ManualDraftResult> => createManualOrder(call, input, requirePossible);

/** Pemegang salah satu izin ini, di scope apa pun, boleh melihat peringatannya (§7). */
const NOTICE_PERMISSIONS: ReadonlySet<string> = new Set([
  'payment.proof.review',
  'purchasing.receipt.post',
  'purchasing.bill.manage',
  'inventory.adjustment.create',
  'inventory.adjustment.approve',
  'inventory.stockCount.post',
  'accounting.journal.approve',
  'accounting.openingBalance.import',
  'accounting.openingBalance.approve',
  'accounting.openingBalance.post',
  'order.createManual',
]);

/** `accounting.openingBalance.notice` — hanya boolean, tanpa isi dokumen atau penyebabnya. */
export async function openingBalanceNotice(call: DomainCall): Promise<{ possible: boolean }> {
  const scope = requireCompanyScope(call.ctx);
  const allowed = [...call.ctx.permissions].some((p) =>
    NOTICE_PERMISSIONS.has(p.slice(0, p.lastIndexOf('@'))),
  );
  if (!allowed) throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
  try {
    return await withResolvedContext(call.pool, call.ctx, async (tx) => ({
      possible: (await openingBlocker(tx, scope)) === null,
    }));
  } catch (error) {
    return mapDatabaseError(error, scope.correlationId);
  }
}
