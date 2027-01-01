/**
 * Job kirim notifikasi — kontrak R1a `10` §7.1 "Pengiriman" (langkah 2–5).
 *
 * 1. Transaksi klaim: baris jatuh tempo `FOR UPDATE SKIP LOCKED`, `attempts` + 1,
 *    `next_attempt_at` = now() + backoff (lease), commit.
 * 2. Transaksi baca: alamat dibaca ulang dan di-HMAC (beda → `RECIPIENT_CHANGED`), isi
 *    dirender deterministik.
 * 3. Provider dipanggil DI LUAR transaksi dengan `Idempotency-Key` = id delivery.
 * 4. Transaksi catat hasil.
 */
import type { Pool, PoolClient } from 'pg';
import { withTenantContext } from '@solva/db';
import { listTransferAccounts } from '../accounting/admin.js';
import { customerAccessToken, getAccessMail } from '../customer/access.js';
import { getCustomerEmail } from '../customer/accounts.js';
import { forEachCompany } from '../jobs/scheduled.js';
import type { CompanyRef, JobReport } from '../jobs/scheduled.js';
import { getOrderNotificationContext } from '../order/payment-ops.js';
import { getShipmentNotificationContext } from '../order/shipment-flow.js';
import { hashOrderToken, orderAccessToken } from '../order/secrets.js';
import type { CheckoutSecrets } from '../order/secrets.js';
import { getPaymentProofSummary, getPaymentsForOrders } from '../payment/payments.js';
import { getRefundNotificationContext } from '../payment/refunds.js';
import { getActiveUserEmail } from '../rbac/enforce.js';
import { getStorefrontMailInfo } from '../storefront/sites.js';
import { recipientHash } from './deliveries.js';
import type { EmailMessage, EmailSender, SendResult } from './sender.js';
import { isNotificationTemplate, renderNotification } from './templates.js';
import type { TemplateData } from './templates.js';

/** Backoff setelah percobaan ke-n (`10` §11): 1, 5, 30 menit, 2 jam, 12 jam. */
export const NOTIFICATION_BACKOFF_SECONDS = [60, 300, 1800, 7200, 43_200] as const;
/** 1 percobaan + 5 ulang (`10` §7.1). */
export const NOTIFICATION_MAX_ATTEMPTS = 6;
/**
 * Baris per transaksi klaim: 5 × timeout adapter 10 detik < lease pertama 60 detik, jadi
 * worker lain tidak mengklaim ulang baris yang masih antre di memori (review #158).
 */
const CLAIM_BATCH = 5;

/** Lease/backoff untuk percobaan ke-`attempt` (1-based) yang baru diklaim. */
export function notificationLeaseSeconds(attempt: number): number {
  const i = Math.min(Math.max(attempt, 1), NOTIFICATION_BACKOFF_SECONDS.length) - 1;
  return NOTIFICATION_BACKOFF_SECONDS[i] as number;
}

export interface NotificationSendDeps {
  readonly sender: EmailSender;
  readonly secrets: CheckoutSecrets;
  /** Skema tautan storefront (`STOREFRONT_PUBLIC_SCHEME`), default `https`. */
  readonly publicScheme?: 'http' | 'https';
  /**
   * Sertakan tautan `/pesanan/akses/<token>` (`10` §7.2). Dimatikan sampai route storefront
   * tersedia, agar email tidak memuat tautan 404.
   */
  readonly includeOrderLink?: boolean;
  readonly onError?: (company: CompanyRef, error: unknown) => void;
}

interface Claimed {
  id: string;
  attempts: number;
  template_key: string;
  recipient_type: 'CUSTOMER' | 'USER' | 'ACCESS_REQUEST';
  recipient_id: string;
  storefront_id: string | null;
  recipient_hash: Buffer;
  order_id: string | null;
  shipment_id: string | null;
  refund_id: string | null;
  subject_domain: string | null;
}

type Prepared =
  | { readonly kind: 'SEND'; readonly message: EmailMessage }
  | { readonly kind: 'FAIL'; readonly code: string };

async function claim(tx: PoolClient, companyId: string): Promise<Claimed[]> {
  const { rows } = await tx.query<Claimed>(
    `SELECT id, attempts, template_key, recipient_type, recipient_id, recipient_hash, order_id,
            shipment_id, refund_id, storefront_id, subject_domain
       FROM notification_deliveries
      WHERE company_id = $1 AND status = 'PENDING' AND next_attempt_at <= now()
      ORDER BY next_attempt_at
      LIMIT ${String(CLAIM_BATCH)}
      FOR UPDATE SKIP LOCKED`,
    [companyId],
  );
  const out: Claimed[] = [];
  for (const r of rows) {
    if (r.attempts >= NOTIFICATION_MAX_ATTEMPTS) {
      await tx.query(
        `UPDATE notification_deliveries SET status = 'FAILED', last_error = 'MAX_ATTEMPTS',
                updated_at = now() WHERE id = $1`,
        [r.id],
      );
      continue;
    }
    const attempt = r.attempts + 1;
    await tx.query(
      `UPDATE notification_deliveries SET attempts = $2,
              next_attempt_at = now() + make_interval(secs => $3), updated_at = now()
        WHERE id = $1`,
      [r.id, attempt, notificationLeaseSeconds(attempt)],
    );
    out.push({ ...r, attempts: attempt });
  }
  return out;
}

async function prepare(
  tx: PoolClient,
  c: CompanyRef,
  d: Claimed,
  deps: NotificationSendDeps,
): Promise<Prepared> {
  if (!isNotificationTemplate(d.template_key)) return { kind: 'FAIL', code: 'UNKNOWN_TEMPLATE' };
  const access =
    d.recipient_type === 'ACCESS_REQUEST' ? await getAccessMail(tx, d.recipient_id) : null;
  // Tautan yang sudah mati tidak pernah dikirim (`18` §7).
  if (d.recipient_type === 'ACCESS_REQUEST' && !access?.live) {
    return { kind: 'FAIL', code: 'EXPIRED' };
  }
  const email =
    access !== null
      ? access.email
      : d.recipient_type === 'CUSTOMER'
        ? await getCustomerEmail(tx, d.recipient_id)
        : await getActiveUserEmail(tx, d.recipient_id);
  if (email === null) return { kind: 'FAIL', code: 'RECIPIENT_MISSING' };
  // Alamat tidak pernah dikirim ke penerima lain selain yang di-hash saat event (`10` §7.1).
  if (!recipientHash(deps.secrets.identityKey, c.tenantId, email).equals(d.recipient_hash)) {
    return { kind: 'FAIL', code: 'RECIPIENT_CHANGED' };
  }

  let data: TemplateData = { storefrontName: 'Solva' };
  if (d.subject_domain !== null) data = { ...data, domain: d.subject_domain };
  let replyTo: string | undefined;
  if (d.storefront_id !== null) {
    const site = await getStorefrontMailInfo(tx, d.storefront_id);
    data = { storefrontName: site?.name ?? 'Solva' };
    if (d.recipient_type === 'ACCESS_REQUEST') {
      if (!site?.host) return { kind: 'FAIL', code: 'NO_HOST' };
      const token = customerAccessToken(deps.secrets, {
        tenantId: c.tenantId,
        requestId: d.recipient_id,
      });
      data = {
        ...data,
        accountLink: `${deps.publicScheme ?? 'https'}://${site.host}/akun/akses/${token}`,
      };
    }
  }
  if (d.order_id !== null) {
    const order = await getOrderNotificationContext(tx, d.order_id);
    if (order === null) return { kind: 'FAIL', code: 'ORDER_MISSING' };
    const site = await getStorefrontMailInfo(tx, order.storefrontId);
    const payment = (await getPaymentsForOrders(tx, [order.id])).get(order.id);
    if (d.template_key === 'payment_reminder' && payment?.status !== 'PENDING') {
      // Pengingat basi: payment sudah dibayar/kedaluwarsa sebelum terkirim.
      return { kind: 'FAIL', code: 'OBSOLETE' };
    }
    const shipment =
      d.shipment_id === null ? null : await getShipmentNotificationContext(tx, c, d.shipment_id);
    if (d.template_key === 'order_shipped' || d.template_key === 'order_delivered') {
      if (shipment === null) return { kind: 'FAIL', code: 'SHIPMENT_MISSING' };
      // Basi (`11` §8.8): resi dibatalkan, atau "terkirim" sudah dikoreksi sebelum email keluar.
      if (
        d.template_key === 'order_shipped'
          ? shipment.status === 'CANCELLED'
          : shipment.status !== 'DELIVERED'
      ) {
        return { kind: 'FAIL', code: 'OBSOLETE' };
      }
    }
    const paidRefund =
      d.refund_id === null ? null : await getRefundNotificationContext(tx, d.refund_id);
    if (d.template_key === 'refund_paid' && paidRefund === null) {
      return { kind: 'FAIL', code: 'REFUND_MISSING' };
    }
    let orderLink: string | null = null;
    if (deps.includeOrderLink === true && site?.host && order.accessTokenHash !== null) {
      const token = orderAccessToken(deps.secrets, { tenantId: c.tenantId, orderId: order.id });
      // Token yang dicabut atau diganti tidak pernah dikirim (`10` §7.2).
      if (hashOrderToken(token).equals(order.accessTokenHash)) {
        orderLink = `${deps.publicScheme ?? 'https'}://${site.host}/pesanan/akses/${token}`;
      }
    }
    const summary =
      payment === undefined ||
      (d.template_key !== 'payment_proof_rejected' && d.template_key !== 'refund_requested')
        ? undefined
        : await getPaymentProofSummary(tx, payment.id);
    const rejected = summary?.proofs
      .filter((p) => p.status === 'REJECTED')
      .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))[0];
    // Delivery `refund_requested` tidak menyimpan referensi refund (DEF-R1A-81): nominal hanya disebut bila payment
    // punya tepat satu refund, supaya dua email tidak menyebut nominal yang sama.
    const refund = summary?.refunds.length === 1 ? summary.refunds[0] : undefined;
    const needsAccounts =
      d.template_key === 'order_placed' || d.template_key === 'payment_reminder';
    data = {
      storefrontName: site?.name ?? 'Solva',
      orderNumber: order.orderNumber,
      customerName: d.recipient_type === 'CUSTOMER' ? order.customerName : '',
      totalAmount: order.totalAmount,
      ...(payment === undefined
        ? {}
        : { amountDue: payment.amountDue, deadlineAt: new Date(payment.deadlineAt) }),
      ...(needsAccounts ? { transferAccounts: await listTransferAccounts(tx) } : {}),
      rejectReason: rejected?.rejectReason ?? null,
      refundAmount: paidRefund?.amount ?? refund?.amount ?? null,
      ...(paidRefund === null ? {} : { refundTransferredOn: paidRefund.transferredOn }),
      orderLink,
      ...(shipment === null ? {} : { shipment }),
      manualOrder: order.createdActorType === 'STAFF',
    };
    // Order manual: balasan customer ke pembuat order bila masih aktif (`10` §7.3).
    if (order.createdActorType === 'STAFF' && order.createdBy !== null) {
      replyTo = (await getActiveUserEmail(tx, order.createdBy)) ?? undefined;
    }
    if (order.createdActorType === 'STAFF') {
      data = { ...data, manualCanReply: replyTo !== undefined && d.recipient_type === 'CUSTOMER' };
    }
  }
  const rendered = renderNotification(d.template_key, data);
  return {
    kind: 'SEND',
    message: {
      idempotencyKey: d.id,
      fromName: data.storefrontName,
      to: email,
      ...(replyTo === undefined || d.recipient_type !== 'CUSTOMER' ? {} : { replyTo }),
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      tags: [
        { name: 'tenant_id', value: c.tenantId },
        { name: 'company_id', value: c.companyId },
        { name: 'delivery_id', value: d.id },
      ],
    },
  };
}

async function record(
  tx: PoolClient,
  d: Claimed,
  outcome: SendResult | { kind: 'FAILED'; code: string },
): Promise<void> {
  if (outcome.kind === 'SENT') {
    await tx.query(
      `UPDATE notification_deliveries SET status = 'SENT', provider_message_id = $2,
              sent_at = now(), last_error = NULL, updated_at = now()
        WHERE id = $1 AND status = 'PENDING'`,
      [d.id, outcome.messageId],
    );
    return;
  }
  const final = outcome.kind === 'FAILED' || d.attempts >= NOTIFICATION_MAX_ATTEMPTS;
  await tx.query(
    `UPDATE notification_deliveries
        SET status = CASE WHEN $3 THEN 'FAILED' ELSE status END, last_error = $2,
            updated_at = now()
      WHERE id = $1 AND status = 'PENDING'`,
    [d.id, outcome.code.slice(0, 120), final],
  );
}

/** Satu putaran job kirim untuk semua company (`10` §7.1, §9). */
export function runNotificationSendJob(pool: Pool, deps: NotificationSendDeps): Promise<JobReport> {
  return forEachCompany(
    pool,
    async (c) => {
      const ctx = { tenantId: c.tenantId, companyId: c.companyId };
      let processed = 0;
      for (;;) {
        const claimed = await withTenantContext(pool, ctx, (tx) => claim(tx, c.companyId));
        if (claimed.length === 0) break;
        for (const d of claimed) {
          const prepared = await withTenantContext(pool, ctx, (tx) => prepare(tx, c, d, deps));
          let outcome: SendResult;
          if (prepared.kind === 'FAIL') {
            outcome = { kind: 'FAILED', code: prepared.code };
          } else {
            try {
              outcome = await deps.sender.send(prepared.message);
            } catch {
              outcome = { kind: 'RETRY', code: 'SENDER_ERROR' };
            }
          }
          await withTenantContext(pool, ctx, (tx) => record(tx, d, outcome));
          processed += 1;
        }
        // Batas per putaran agar satu company tidak memonopoli job.
        if (processed >= 200) break;
      }
      return processed;
    },
    deps.onError,
  );
}
