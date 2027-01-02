/**
 * Penulis `audit_logs` — kontrak R1a `10` §8 dan `16` §2. Pembacanya di `audit/api.ts`.
 *
 * Snapshot tidak memuat PII (email, telepon, nama, nomor rekening) atau teks alasan: hanya ID,
 * status, dan nominal. `audit_logs` append-only (trigger R0).
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';
import type { AuditFieldKey } from './registry.js';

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
  | 'inventory.projection.rebuilt'
  | 'inventory.adjustment.submitted'
  | 'inventory.adjustment.approved'
  | 'inventory.adjustment.rejected'
  | 'inventory.adjustment.cancelled'
  | 'inventory.stock_count.submitted'
  | 'inventory.stock_count.approved'
  | 'inventory.stock_count.posted'
  | 'inventory.stock_count.cancelled'
  | 'inventory.warehouse.created'
  | 'inventory.warehouse.updated'
  | 'inventory.warehouse.default_changed'
  | 'journal.manual.submitted'
  | 'journal.manual.approved'
  | 'journal.manual.rejected'
  | 'journal.manual.cancelled'
  | 'journal.manual.reversal_submitted'
  | 'journal.manual.reversed'
  | 'accounting.mapping.proposed'
  | 'accounting.mapping.approved'
  | 'accounting.mapping.rejected'
  | 'accounting.mapping.cancelled'
  | 'accounting.policy.approved'
  | 'accounting.account.created'
  | 'accounting.account.updated'
  | 'accounting.cash_bank.created'
  | 'accounting.cash_bank.updated'
  | 'accounting.exported'
  | 'catalog.media.upload'
  | 'catalog.media.attach'
  | 'catalog.media.reorder'
  | 'catalog.media.update'
  | 'catalog.media.remove'
  | 'catalog.media.takedown'
  | 'cms.content.save'
  | 'cms.content.publish'
  | 'cms.content.archive'
  | 'cms.seo.save'
  | 'pricing.price_list.activated'
  | 'pricing.price_list.archived'
  | 'pricing.price_list.items_changed'
  | 'shipping.method.created'
  | 'shipping.method.updated'
  | 'storefront.domain.add'
  | 'storefront.domain.verify'
  | 'storefront.domain.set_primary'
  | 'storefront.domain.remove'
  | 'storefront.domain.status_changed'
  | 'analytics.settings.updated'
  | 'analytics.destination.updated'
  | 'analytics.server_module.changed'
  | 'analytics.consent.withdrawn'
  | 'analytics.delivery.retried'
  | 'export.requested'
  | 'export.downloaded'
  | 'audit.exported'
  | 'tenant.provisioned'
  | 'customer.account.activated'
  | 'customer.password.reset'
  | 'customer.password.changed'
  | 'customer.order.claimed';

/** Hanya kunci yang dikenal registry (`16` §3.2 [K]); kunci baru wajib didaftarkan dulu. */
export type AuditSnapshot = { readonly [K in AuditFieldKey]?: unknown };

export interface AuditEntry {
  readonly tenantId: string;
  /** `null` = tindakan tingkat tenant. */
  readonly companyId: string | null;
  readonly actorType: 'USER' | 'SYSTEM' | 'CUSTOMER' | 'PLATFORM_OPERATOR';
  readonly actorId: string | null;
  readonly action: AuditAction;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly before?: AuditSnapshot | null;
  readonly after?: AuditSnapshot | null;
  readonly flags?: readonly string[];
  readonly correlationId: string;
}

export async function writeAudit(tx: PoolClient, e: AuditEntry): Promise<void> {
  await tx.query(
    `INSERT INTO audit_logs (id, tenant_id, company_id, actor_type, actor_id, action,
        resource_type, resource_id, before_snapshot, after_snapshot, flags, correlation_id,
        ip_hash, user_agent_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
        nullif(current_setting('app.ip_hash', true), ''),
        nullif(current_setting('app.user_agent_hash', true), ''))`,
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

/** Audit tindakan staf di company konteks. */
export function auditStaff(
  tx: PoolClient,
  scope: {
    readonly tenantId: string;
    readonly companyId: string;
    readonly userId: string;
    readonly correlationId: string;
  },
  action: AuditAction,
  resource: { readonly type: string; readonly id: string },
  detail: Pick<AuditEntry, 'before' | 'after' | 'flags'> = {},
): Promise<void> {
  return writeAudit(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    actorType: 'USER',
    actorId: scope.userId,
    action,
    resourceType: resource.type,
    resourceId: resource.id,
    correlationId: scope.correlationId,
    ...detail,
  });
}

/** `SELF_APPROVED` hanya bila pengecualian satu-penyetuju dipakai (`16` §2.1). */
export const selfApprovedFlags = (self: boolean): readonly string[] =>
  self ? ['SELF_APPROVED'] : [];
