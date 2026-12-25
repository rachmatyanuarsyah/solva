/**
 * Tagihan per shipment dan tanda "tidak akan ditagih" — kontrak R1a `13` §2.3, §7.2 (S8b).
 * Milik Fulfillment supaya Order dan Fulfillment tidak memanggil Purchasing (`13` §1).
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';

interface Tenancy {
  readonly tenantId: string;
  readonly companyId: string;
}

export const CHARGE_KINDS = ['MAIN', 'CORRECTION', 'RETURN'] as const;
export type ChargeKind = (typeof CHARGE_KINDS)[number];

export interface ActiveCharge {
  readonly shipmentId: string;
  readonly kind: ChargeKind;
  readonly billNumber: string;
}

/** Baris tagihan yang belum di-void untuk shipment ini. */
export async function activeShipmentCharges(
  tx: PoolClient,
  scope: Tenancy,
  shipmentIds: readonly string[],
): Promise<ActiveCharge[]> {
  const { rows } = await tx.query<{
    shipment_id: string;
    charge_kind: ChargeKind;
    bill_number: string;
  }>(
    `SELECT shipment_id, charge_kind, bill_number FROM shipment_charges
      WHERE tenant_id = $1 AND company_id = $2 AND shipment_id = ANY($3::uuid[])
        AND voided_at IS NULL ORDER BY id`,
    [scope.tenantId, scope.companyId, shipmentIds],
  );
  return rows.map((r) => ({
    shipmentId: r.shipment_id,
    kind: r.charge_kind,
    billNumber: r.bill_number,
  }));
}

/** Shipment **tertagih** = punya baris `MAIN` aktif → nomor bill-nya (`13` §2.3). */
export async function mainBillNumbers(
  tx: PoolClient,
  scope: Tenancy,
  shipmentIds: readonly string[],
): Promise<Map<string, string>> {
  const { rows } = await tx.query<{ shipment_id: string; bill_number: string }>(
    `SELECT shipment_id, bill_number FROM shipment_charges
      WHERE tenant_id = $1 AND company_id = $2 AND shipment_id = ANY($3::uuid[])
        AND charge_kind = 'MAIN' AND voided_at IS NULL`,
    [scope.tenantId, scope.companyId, shipmentIds],
  );
  return new Map(rows.map((r) => [r.shipment_id, r.bill_number]));
}

export interface ShipmentChargeInput {
  readonly billLineId: string;
  readonly shipmentId: string;
  readonly orderId: string;
  readonly kind: ChargeKind;
  /** Desimal skala 4. */
  readonly passThrough: string;
}

export async function insertShipmentCharges(
  tx: PoolClient,
  scope: Tenancy,
  billNumber: string,
  lines: readonly ShipmentChargeInput[],
): Promise<void> {
  await tx.query(
    `INSERT INTO shipment_charges (id, tenant_id, company_id, shipment_id, order_id, bill_line_id,
        bill_number, charge_kind, pass_through_amount)
     SELECT id, $1, $2, shipment_id, order_id, bill_line_id, $3, charge_kind, amount
       FROM unnest($4::uuid[], $5::uuid[], $6::uuid[], $7::uuid[], $8::text[], $9::numeric[])
         AS x(id, shipment_id, order_id, bill_line_id, charge_kind, amount)`,
    [
      scope.tenantId,
      scope.companyId,
      billNumber,
      lines.map(() => uuidv7()),
      lines.map((l) => l.shipmentId),
      lines.map((l) => l.orderId),
      lines.map((l) => l.billLineId),
      lines.map((l) => l.kind),
      lines.map((l) => l.passThrough),
    ],
  );
}

export async function voidShipmentCharges(
  tx: PoolClient,
  scope: Tenancy,
  billLineIds: readonly string[],
): Promise<void> {
  await tx.query(
    `UPDATE shipment_charges SET voided_at = now()
      WHERE tenant_id = $1 AND company_id = $2 AND bill_line_id = ANY($3::uuid[])`,
    [scope.tenantId, scope.companyId, billLineIds],
  );
}

/** Fulfillment order-order ini yang ditandai "tidak akan ditagih". */
export async function waivedFulfillments(
  tx: PoolClient,
  scope: Tenancy,
  orderIds: readonly string[],
): Promise<Set<string>> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT fulfillment_id AS id FROM fulfillment_billing_waivers
      WHERE tenant_id = $1 AND company_id = $2 AND order_id = ANY($3::uuid[])`,
    [scope.tenantId, scope.companyId, orderIds],
  );
  return new Set(rows.map((r) => r.id));
}

export async function insertBillingWaiver(
  tx: PoolClient,
  scope: Tenancy,
  input: {
    readonly fulfillmentId: string;
    readonly orderId: string;
    readonly reason: string;
    readonly userId: string;
  },
): Promise<string> {
  const id = uuidv7();
  await tx.query(
    `INSERT INTO fulfillment_billing_waivers (id, tenant_id, company_id, fulfillment_id, order_id,
        reason, waived_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      scope.tenantId,
      scope.companyId,
      input.fulfillmentId,
      input.orderId,
      input.reason,
      input.userId,
    ],
  );
  return id;
}

export interface HandedOverFulfillment {
  readonly id: string;
  readonly number: string;
  readonly orderId: string;
}

/** Fulfillment `HANDED_OVER` beberapa order (syarat penutupan `13` §7.3). */
export async function handedOverFulfillments(
  tx: PoolClient,
  scope: Tenancy,
  orderIds: readonly string[],
): Promise<HandedOverFulfillment[]> {
  const { rows } = await tx.query<{ id: string; fulfillment_number: string; order_id: string }>(
    `SELECT id, fulfillment_number, order_id FROM fulfillments
      WHERE tenant_id = $1 AND company_id = $2 AND order_id = ANY($3::uuid[])
        AND status = 'HANDED_OVER' ORDER BY id`,
    [scope.tenantId, scope.companyId, orderIds],
  );
  return rows.map((r) => ({ id: r.id, number: r.fulfillment_number, orderId: r.order_id }));
}
