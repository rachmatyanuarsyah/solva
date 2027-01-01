/**
 * Modul Notifikasi — kontrak R1a `10` §7.1 (FR-125–FR-127).
 *
 * Consumer outbox membuat baris `notification_deliveries` `PENDING` (tanpa panggilan provider);
 * job kirim (`send.ts`) mengirimnya. Tabel tidak menyimpan alamat: penerima = referensi
 * `customer_accounts`/`users` + HMAC alamat. Data modul lain dibaca lewat fungsi pemiliknya
 * (ADR-001).
 */
import { createHmac } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTenantContext } from '@solva/db';
import { uuidv7 } from '@solva/shared';
import { getAccessMail, shortenAccessForReset } from '../customer/access.js';
import { getCustomerEmail, normalizeEmail } from '../customer/accounts.js';
import { getOrderNotificationContext } from '../order/payment-ops.js';
import { PoisonEventError } from '../outbox/outbox.js';
import type { EventEnvelope } from '../outbox/outbox.js';
import { listActivePermissionHolders } from '../rbac/enforce.js';
import type { NotificationTemplate } from './templates.js';

/** Permission penerima notifikasi operasional (`10` §7.1). */
export const ADMIN_NOTIFICATION_PERMISSION = 'payment.proof.review';

export type RecipientType = 'CUSTOMER' | 'USER' | 'ACCESS_REQUEST';

/**
 * HMAC alamat penerima (`10` §7.1, DEF-R1A-79): kunci `CHECKOUT_IDENTITY_HASH_KEY`, pesan
 * `notification:{tenant_id}:{alamat ternormalisasi}`. 32 byte.
 */
export function recipientHash(identityKey: Buffer, tenantId: string, email: string): Buffer {
  return createHmac('sha256', identityKey)
    .update(`notification:${tenantId}:${normalizeEmail(email)}`, 'utf8')
    .digest();
}

/** `<type>:<id>:<hex>` — sama dengan `notification_deliveries_ref_ck`. */
export function recipientRef(type: RecipientType, id: string, hash: Buffer): string {
  return `${type.toLowerCase()}:${id.toLowerCase()}:${hash.toString('hex')}`;
}

interface Target {
  readonly template: NotificationTemplate;
  readonly to: 'CUSTOMER' | 'ADMIN';
  /** Penerima `ADMIN`: pemegang permission ini; default `ADMIN_NOTIFICATION_PERMISSION`. */
  readonly permission?: string;
}

/** Tabel `10` §7.1: event outbox → template → penerima. */
export const NOTIFICATION_EVENTS: Readonly<Record<string, readonly Target[]>> = {
  'order.placed': [{ template: 'order_placed', to: 'CUSTOMER' }],
  'payment.proof_uploaded': [
    { template: 'payment_proof_received', to: 'CUSTOMER' },
    { template: 'payment_proof_new', to: 'ADMIN' },
  ],
  'payment.paid': [{ template: 'payment_confirmed', to: 'CUSTOMER' }],
  'payment.proof_rejected': [{ template: 'payment_proof_rejected', to: 'CUSTOMER' }],
  'order.expired': [{ template: 'order_expired', to: 'CUSTOMER' }],
  'order.late_payment_restored': [{ template: 'late_payment_restored', to: 'CUSTOMER' }],
  'refund.requested': [{ template: 'refund_requested', to: 'CUSTOMER' }],
  // S9 (`12` §6): satu email per refund yang dibayar.
  'refund.paid': [{ template: 'refund_paid', to: 'CUSTOMER' }],
  'payment.review_sla_breached': [{ template: 'review_sla_breached', to: 'ADMIN' }],
  // S7b (`11` §8.8): satu email per paket.
  'shipment.booked': [{ template: 'order_shipped', to: 'CUSTOMER' }],
  'shipment.status_changed': [{ template: 'order_delivered', to: 'CUSTOMER' }],
  'storefront.expired_ratio_spiked': [{ template: 'expired_ratio_spiked', to: 'ADMIN' }],
  // S10b (`15` §4): hanya bila `notify`; penerimanya yang dapat menjalankan pemeriksaan.
  'inventory.reconciliation.failed': [
    {
      template: 'reconciliation_failed',
      to: 'ADMIN',
      permission: 'inventory.reconciliation.run',
    },
  ],
  // S2c (`19` §7): kegagalan harian pertama, dan saat domain dinonaktifkan.
  'storefront_domain.check_failed': [
    { template: 'domain_check_failed', to: 'ADMIN', permission: 'storefront.domain.manage' },
  ],
  'storefront_domain.status_changed': [
    { template: 'domain_disabled', to: 'ADMIN', permission: 'storefront.domain.manage' },
  ],
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface NewDelivery {
  readonly tenantId: string;
  readonly companyId: string;
  readonly eventId: string;
  readonly template: NotificationTemplate;
  readonly recipientType: RecipientType;
  readonly recipientId: string;
  readonly email: string;
  readonly orderId: string | null;
  /** Wajib untuk template per paket (`order_shipped`, `order_delivered`). */
  readonly shipmentId?: string;
  /** Wajib untuk `refund_paid`. */
  readonly refundId?: string;
  /** Wajib untuk template akun (`18` §2): toko tempat diminta atau diubah. */
  readonly storefrontId?: string;
  /** Nama domain untuk email domain custom (`19` §7). */
  readonly subjectDomain?: string;
}

/** Sisipkan delivery `PENDING`; idempotent per kunci unik (`10` §7.1). `true` bila baru. */
export async function insertDelivery(
  tx: PoolClient,
  identityKey: Buffer,
  d: NewDelivery,
): Promise<boolean> {
  const hash = recipientHash(identityKey, d.tenantId, d.email);
  const res = await tx.query(
    `INSERT INTO notification_deliveries (id, tenant_id, company_id, event_id, template_key,
        recipient_type, recipient_id, recipient_hash, recipient_ref, order_id, shipment_id,
        refund_id, storefront_id, subject_domain)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT ON CONSTRAINT notification_deliveries_key_uq DO NOTHING`,
    [
      uuidv7(),
      d.tenantId,
      d.companyId,
      d.eventId,
      d.template,
      d.recipientType,
      d.recipientId,
      hash,
      recipientRef(d.recipientType, d.recipientId, hash),
      d.orderId,
      d.shipmentId ?? null,
      d.refundId ?? null,
      d.storefrontId ?? null,
      d.subjectDomain ?? null,
    ],
  );
  return (res.rowCount ?? 0) > 0;
}

export type NotificationEventOutcome = 'SKIPPED' | { readonly created: number };

/**
 * Consumer outbox notifikasi. Idempotent lewat kunci unik delivery, sehingga event yang
 * dikirim ulang relay tidak membuat baris kedua.
 */
export async function handleNotificationEvent(
  pool: Pool,
  identityKey: Buffer,
  envelope: EventEnvelope,
): Promise<NotificationEventOutcome> {
  if (
    envelope.event_name === 'customer.access_requested' ||
    envelope.event_name === 'customer.password_changed'
  ) {
    return handleAccountEvent(pool, identityKey, envelope);
  }
  const targets = NOTIFICATION_EVENTS[envelope.event_name];
  if (targets === undefined) return 'SKIPPED';
  const companyId = envelope.company_id;
  if (companyId === null) throw new PoisonEventError(`${envelope.event_name} tanpa company_id`);
  if (
    !UUID_RE.test(envelope.tenant_id) ||
    !UUID_RE.test(companyId) ||
    !UUID_RE.test(envelope.event_id)
  ) {
    throw new PoisonEventError(`${envelope.event_name}: id envelope bukan UUID`);
  }
  const payload = (envelope.payload ?? {}) as Record<string, unknown>;
  const rawOrderId = payload['orderId'];
  const orderId = typeof rawOrderId === 'string' && UUID_RE.test(rawOrderId) ? rawOrderId : null;
  // Pembayaran yang memulihkan order kedaluwarsa sudah diberitahukan lewat
  // `late_payment_restored`; konfirmasi biasa tidak dikirim dua kali (DEF-R1A-81).
  const lateRestore = envelope.event_name === 'payment.paid' && payload['latePayment'] === true;
  // Bukti yang diunggah staf tidak diberitahukan ke pengunggahnya sendiri (`10` §7.3).
  const rawUploader = payload['uploadedByUserId'];
  const uploader =
    typeof rawUploader === 'string' && UUID_RE.test(rawUploader) ? rawUploader.toLowerCase() : null;

  // Dari semua transisi shipment hanya `DELIVERED` yang diberitahukan (`11` §8.8).
  if (envelope.event_name === 'shipment.status_changed' && payload['to'] !== 'DELIVERED') {
    return 'SKIPPED';
  }
  if (envelope.event_name === 'inventory.reconciliation.failed' && payload['notify'] !== true) {
    return 'SKIPPED';
  }
  // Dari semua perubahan status domain hanya `DISABLED` yang diberitahukan (`19` §7).
  if (
    envelope.event_name === 'storefront_domain.status_changed' &&
    payload['status'] !== 'DISABLED'
  ) {
    return 'SKIPPED';
  }
  const rawDomain = payload['domain'];
  const subjectDomain = typeof rawDomain === 'string' ? rawDomain : undefined;
  if (envelope.event_name.startsWith('storefront_domain.') && subjectDomain === undefined) {
    throw new PoisonEventError(`${envelope.event_name} tanpa domain`);
  }
  const rawShipmentId = payload['shipmentId'];
  const shipmentId =
    typeof rawShipmentId === 'string' && UUID_RE.test(rawShipmentId) ? rawShipmentId : undefined;
  if (envelope.event_name.startsWith('shipment.') && shipmentId === undefined) {
    throw new PoisonEventError(`${envelope.event_name} tanpa shipmentId`);
  }
  // `refund_requested` tidak menunjuk refund (CHECK `notification_deliveries_refund_ck`).
  const rawRefundId = envelope.event_name === 'refund.paid' ? payload['refundId'] : undefined;
  const refundId =
    typeof rawRefundId === 'string' && UUID_RE.test(rawRefundId) ? rawRefundId : undefined;
  if (envelope.event_name === 'refund.paid' && (refundId === undefined || orderId === null)) {
    throw new PoisonEventError(`${envelope.event_name} tanpa refundId atau orderId`);
  }

  const created = await withTenantContext(
    pool,
    { tenantId: envelope.tenant_id, companyId },
    async (tx) => {
      // Pasangan tenant/company yang tidak cocok tidak menghasilkan baris: order dan
      // pemegang permission dibaca di bawah RLS tenant envelope (ADR-001: tanpa membaca
      // tabel `companies` di sini).
      let n = 0;
      for (const t of targets) {
        if (t.to === 'CUSTOMER') {
          if (orderId === null || lateRestore) continue;
          const order = await getOrderNotificationContext(tx, orderId);
          if (order === null || order.customerAccountId === null) continue;
          const email = await getCustomerEmail(tx, order.customerAccountId);
          if (email === null) continue;
          if (
            await insertDelivery(tx, identityKey, {
              tenantId: envelope.tenant_id,
              companyId,
              eventId: envelope.event_id,
              template: t.template,
              recipientType: 'CUSTOMER',
              recipientId: order.customerAccountId,
              email,
              orderId,
              ...(shipmentId === undefined ? {} : { shipmentId }),
              ...(refundId === undefined ? {} : { refundId }),
            })
          ) {
            n += 1;
          }
        } else {
          const users = await listActivePermissionHolders(
            tx,
            envelope.tenant_id,
            companyId,
            t.permission ?? ADMIN_NOTIFICATION_PERMISSION,
          );
          for (const u of users) {
            if (u.userId.toLowerCase() === uploader) continue;
            if (
              await insertDelivery(tx, identityKey, {
                tenantId: envelope.tenant_id,
                companyId,
                eventId: envelope.event_id,
                template: t.template,
                recipientType: 'USER',
                recipientId: u.userId,
                email: u.email,
                orderId,
                ...(subjectDomain === undefined ? {} : { subjectDomain }),
              })
            ) {
              n += 1;
            }
          }
        }
      }
      return n;
    },
  );
  return { created };
}

/**
 * Email akun (`18` §7). Template dipilih di sini, bukan saat diminta, supaya jawaban kepada
 * pengunjung tidak bergantung pada keberadaan akun.
 */
async function handleAccountEvent(
  pool: Pool,
  identityKey: Buffer,
  envelope: EventEnvelope,
): Promise<NotificationEventOutcome> {
  const companyId = envelope.company_id;
  const payload = (envelope.payload ?? {}) as Record<string, unknown>;
  const access = envelope.event_name === 'customer.access_requested';
  const id = payload[access ? 'requestId' : 'customerAccountId'];
  const storefront = payload['storefrontId'];
  if (
    companyId === null ||
    !UUID_RE.test(companyId) ||
    !UUID_RE.test(envelope.tenant_id) ||
    !UUID_RE.test(envelope.event_id) ||
    typeof id !== 'string' ||
    !UUID_RE.test(id) ||
    (!access && (typeof storefront !== 'string' || !UUID_RE.test(storefront)))
  ) {
    throw new PoisonEventError(`${envelope.event_name}: payload tidak sah`);
  }
  const base = { tenantId: envelope.tenant_id, companyId, eventId: envelope.event_id };
  return withTenantContext(pool, { tenantId: envelope.tenant_id, companyId }, async (tx) => {
    let delivery: NewDelivery;
    if (access) {
      const mail = await getAccessMail(tx, id);
      // Sudah dipakai, kedaluwarsa, atau terhapus sebelum worker sempat.
      if (mail === null || !mail.live) return { created: 0 };
      if (mail.registered) await shortenAccessForReset(tx, id);
      delivery = {
        ...base,
        template: mail.registered ? 'customer_reset_password' : 'customer_activate',
        recipientType: 'ACCESS_REQUEST',
        recipientId: id,
        email: mail.email,
        orderId: null,
        storefrontId: mail.storefrontId,
      };
    } else {
      const email = await getCustomerEmail(tx, id);
      if (email === null) return { created: 0 };
      delivery = {
        ...base,
        template: 'customer_password_changed',
        recipientType: 'CUSTOMER',
        recipientId: id,
        email,
        orderId: null,
        storefrontId: storefront as string,
      };
    }
    return { created: (await insertDelivery(tx, identityKey, delivery)) ? 1 : 0 };
  });
}
