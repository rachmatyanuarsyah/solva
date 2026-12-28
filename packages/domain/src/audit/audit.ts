/**
 * Penulis `audit_logs` minimal — kontrak R1a `10` §8 (S5a). Audit log tenant lengkap
 * (pencarian, ekspor, retensi) di S10 (DEF-R1A-46, DEF-R1A-64).
 *
 * Snapshot tidak memuat PII (email, telepon, nama, nomor rekening): hanya ID, status, dan
 * nominal. `audit_logs` append-only (trigger R0).
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';

export type AuditAction =
  | 'payment.receipt.recorded'
  | 'payment.receipt.self_verified'
  | 'payment.proof.rejected'
  | 'payment.proof.viewed'
  | 'payment.proof.duplicate_override'
  | 'order.cancelled'
  | 'order.lines_cancelled'
  | 'order.access_token_revoked'
  | 'order.manual.created'
  | 'order.manual.updated'
  | 'order.manual.discarded'
  | 'order.manual.placed'
  | 'config.parameter.updated'
  | 'fulfillment.allocated'
  | 'fulfillment.split'
  | 'fulfillment.exception'
  | 'fulfillment.handed_over'
  | 'shipment.booked'
  | 'shipment.cancelled'
  | 'shipment.delivered'
  | 'shipment.failed'
  | 'shipment.returned'
  | 'shipment.recipient_viewed'
  | 'refund.destination_set'
  | 'refund.destination_viewed'
  | 'refund.proof_viewed'
  | 'refund.approved'
  | 'refund.paid'
  | 'refund.failed'
  | 'supplier.created'
  | 'supplier.updated'
  | 'supplier.bank_account_set'
  | 'purchase_order.created'
  | 'purchase_order.updated'
  | 'purchase_order.approved'
  | 'purchase_order.cancelled'
  | 'purchase_order.closed'
  | 'goods_receipt.posted'
  | 'goods_receipt.reversed'
  | 'supplier_bill.created'
  | 'supplier_bill.updated'
  | 'supplier_bill.posted'
  | 'supplier_bill.voided'
  | 'supplier_payment.recorded'
  | 'supplier_payment.reversed'
  | 'fulfillment.billing_waived'
  | 'report.exported'
  | 'opening_balance.created'
  | 'opening_balance.updated'
  | 'opening_balance.validated'
  | 'opening_balance.reopened'
  | 'opening_balance.approved'
  | 'opening_balance.cancelled'
  | 'opening_balance.posted'
  | 'opening_balance.reversed'
  | 'opening_balance.order_voided'
  | 'inventory.reconciliation.requested'
  | 'inventory.projection.rebuilt';

export interface AuditEntry {
  readonly tenantId: string;
  readonly companyId: string;
  readonly actorType: 'USER' | 'SYSTEM' | 'CUSTOMER';
  readonly actorId: string | null;
  readonly action: AuditAction;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly before?: Readonly<Record<string, unknown>> | null;
  readonly after?: Readonly<Record<string, unknown>> | null;
  readonly flags?: readonly string[];
  readonly correlationId: string;
}

export async function writeAudit(tx: PoolClient, e: AuditEntry): Promise<void> {
  await tx.query(
    `INSERT INTO audit_logs (id, tenant_id, company_id, actor_type, actor_id, action,
        resource_type, resource_id, before_snapshot, after_snapshot, flags, correlation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      uuidv7(),
      e.tenantId,
      e.companyId,
      e.actorType,
      e.actorId,
      e.action,
      e.resourceType,
      e.resourceId,
      e.before === undefined || e.before === null ? null : JSON.stringify(e.before),
      e.after === undefined || e.after === null ? null : JSON.stringify(e.after),
      [...(e.flags ?? [])],
      e.correlationId,
    ],
  );
}
