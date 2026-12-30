/**
 * Pesanan akun customer — modul Order, kontrak R1a `18` §6.2–6.3 (FR-025, FR-026; AT-ACC-07).
 *
 * Akses = sesi customer + nomor order, hanya untuk order yang `account_linked_at`-nya terisi
 * milik akun itu di storefront ini. Order tamu dengan email yang sama ditawarkan untuk
 * diklaim; tidak pernah masuk otomatis, karena dapat dibuat orang yang salah ketik email.
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';
import { readOrderAttribution } from '../analytics/attribution.js';
import { withdrawOrderConsent } from '../analytics/consent.js';
import { writeAudit } from '../audit/audit.js';
import type { CustomerSession } from '../auth/customer-session.js';
import { mapDatabaseError } from '../catalog/mutation.js';
import { withStorefrontContext, withStorefrontWriteContext } from '../storefront/sites.js';
import type { StorefrontCall } from '../storefront/storefront.js';

export const ACCOUNT_ORDERS_PAGE = 20;
const CLAIM_MAX = 20;
const ORDER_NUMBER_RE = /^[A-Za-z0-9-]{1,40}$/;

export interface AccountOrderSummary {
  readonly orderNumber: string;
  readonly status: string;
  readonly methodType: string;
  readonly placedAt: string | null;
  readonly total: string;
}

interface SummaryRow {
  order_number: string;
  status: string;
  method_type: string | null;
  placed_at: Date | null;
  total_amount: string;
}

const SUMMARY = `order_number, status, snapshot->'shippingMethod'->>'methodType' AS method_type,
  placed_at, total_amount`;

const summary = (r: SummaryRow): AccountOrderSummary => ({
  orderNumber: r.order_number,
  status: r.status,
  methodType: r.method_type ?? '',
  placedAt: r.placed_at?.toISOString() ?? null,
  total: r.total_amount,
});

/** Yang dapat diklaim: order customer tanpa akun, email sama, token belum dicabut [K]. */
const CLAIMABLE = `customer_account_id = $1 AND storefront_id = $2 AND account_linked_at IS NULL
  AND created_actor_type = 'CUSTOMER' AND access_token_hash IS NOT NULL`;

const notFound = (call: StorefrontCall): AppError =>
  new AppError('NOT_FOUND', 'Pesanan tidak ditemukan', call.correlationId);

/** Id order milik akun; lain dari itu 404 yang sama [K]. `lock` = `FOR UPDATE`. */
export async function findAccountOrderId(
  tx: PoolClient,
  call: StorefrontCall,
  session: CustomerSession,
  orderNumber: unknown,
  lock = false,
): Promise<string> {
  if (typeof orderNumber !== 'string' || !ORDER_NUMBER_RE.test(orderNumber)) throw notFound(call);
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM orders
      WHERE order_number = $1 AND storefront_id = $2 AND customer_account_id = $3
        AND account_linked_at IS NOT NULL${lock ? ' FOR UPDATE' : ''}`,
    [orderNumber, call.site.storefrontId, session.customerAccountId],
  );
  if (rows[0] === undefined) throw notFound(call);
  return rows[0].id;
}

export function listAccountOrders(
  call: StorefrontCall,
  session: CustomerSession,
  input: { page?: unknown },
): Promise<{ orders: AccountOrderSummary[]; page: number; hasNext: boolean }> {
  const page =
    typeof input.page === 'number' && Number.isInteger(input.page) && input.page > 1
      ? Math.min(input.page, 1000)
      : 1;
  return withStorefrontContext(call.pool, call.site, call.correlationId, async (tx) => {
    const { rows } = await tx.query<SummaryRow>(
      `SELECT ${SUMMARY} FROM orders
        WHERE customer_account_id = $1 AND storefront_id = $2 AND account_linked_at IS NOT NULL
        ORDER BY placed_at DESC, id DESC LIMIT $3 OFFSET $4`,
      [
        session.customerAccountId,
        call.site.storefrontId,
        ACCOUNT_ORDERS_PAGE + 1,
        (page - 1) * ACCOUNT_ORDERS_PAGE,
      ],
    );
    return {
      orders: rows.slice(0, ACCOUNT_ORDERS_PAGE).map(summary),
      page,
      hasNext: rows.length > ACCOUNT_ORDERS_PAGE,
    };
  });
}

export function listClaimableOrders(
  call: StorefrontCall,
  session: CustomerSession,
): Promise<AccountOrderSummary[]> {
  return withStorefrontContext(call.pool, call.site, call.correlationId, async (tx) => {
    const { rows } = await tx.query<SummaryRow>(
      `SELECT ${SUMMARY} FROM orders WHERE ${CLAIMABLE}
        ORDER BY placed_at DESC, id DESC LIMIT $3`,
      [session.customerAccountId, call.site.storefrontId, CLAIM_MAX],
    );
    return rows.map(summary);
  });
}

/**
 * Masukkan order tamu pilihan customer ke akunnya. Nomor yang tidak dapat diklaim dilewati,
 * jadi dua klaim bersamaan hanya satu yang tercatat (dan diaudit). Token order tidak dicabut.
 */
export async function claimOrders(
  call: StorefrontCall & {
    readonly client?: { readonly ipHash: string; readonly userAgentHash: string | null };
  },
  session: CustomerSession,
  input: { orderNumbers?: unknown },
): Promise<{ claimed: number }> {
  const raw = input.orderNumbers;
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > CLAIM_MAX ||
    !raw.every((x) => typeof x === 'string' && ORDER_NUMBER_RE.test(x))
  ) {
    throw new AppError('VALIDATION_FAILED', 'Input tidak lolos validasi', call.correlationId, {
      fieldErrors: { orderNumbers: ['Pilih minimal satu pesanan'] },
    });
  }
  const account = session.customerAccountId;
  try {
    return await withStorefrontWriteContext(
      call.pool,
      call.site,
      call.correlationId,
      async (tx) => {
        await tx.query(`SET LOCAL lock_timeout = '5s'`);
        if (call.client !== undefined) {
          await tx.query(
            `SELECT set_config('app.ip_hash', $1, true),
                    set_config('app.user_agent_hash', $2, true)`,
            [call.client.ipHash, call.client.userAgentHash ?? ''],
          );
        }
        const { rows } = await tx.query<{ id: string; status: string }>(
          `UPDATE orders SET account_linked_at = now(), updated_at = now()
            WHERE ${CLAIMABLE} AND order_number = ANY($3::text[])
          RETURNING id, status`,
          [account, call.site.storefrontId, raw],
        );
        for (const o of rows) {
          await writeAudit(tx, {
            tenantId: call.site.tenantId,
            companyId: call.site.companyId,
            actorType: 'CUSTOMER',
            actorId: account,
            action: 'customer.order.claimed',
            resourceType: 'order',
            resourceId: o.id,
            after: { status: o.status },
            correlationId: call.correlationId,
          });
        }
        return { claimed: rows.length };
      },
    );
  } catch (error) {
    return mapDatabaseError(error, call.correlationId);
  }
}

/** `storefront.account.order.withdrawConsent` (`17` §3.4), tanpa batas laju. */
export async function withdrawAccountOrderConsent(
  call: StorefrontCall,
  session: CustomerSession,
  input: { orderNumber?: unknown },
): Promise<{ withdrawn: boolean }> {
  const cid = call.correlationId;
  try {
    return await withStorefrontWriteContext(call.pool, call.site, cid, async (tx) => {
      const orderId = await findAccountOrderId(tx, call, session, input.orderNumber);
      const withdrawn = await withdrawOrderConsent(
        tx,
        { tenantId: call.site.tenantId, companyId: call.site.companyId, correlationId: cid },
        {
          orderId,
          attribution: await readOrderAttribution(tx, orderId),
          actor: { type: 'CUSTOMER' },
        },
      );
      return { withdrawn };
    });
  } catch (error) {
    return mapDatabaseError(error, cid);
  }
}
