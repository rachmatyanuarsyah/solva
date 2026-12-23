/**
 * Job pengingat bayar (setiap 15 menit) — kontrak R1a `10` §7.1 "Pengingat bayar", 3.1.17.
 *
 * Payment `PENDING` dengan `deadline_at − notifications.payment_reminder_hours_before ≤ now()
 * < deadline_at` (parameter 0 = mati) → delivery `payment_reminder` langsung (tanpa event
 * outbox). `event_id` = UUIDv5(`{payment_id}:{deadline_at}:reminder`), jadi satu pengingat per
 * batas waktu walau job berjalan berulang atau paralel.
 */
import type { Pool } from 'pg';
import { withTenantContext } from '@solva/db';
import { getCustomerEmail } from '../customer/accounts.js';
import { forEachCompany } from '../jobs/scheduled.js';
import type { CompanyRef, JobReport } from '../jobs/scheduled.js';
import { getOrderNotificationContext } from '../order/payment-ops.js';
import { listPaymentsDueForReminder } from '../payment/payments.js';
import { uuidv5 } from '../provisioning/provision.js';
import { readPaymentParameters } from '../registry/parameters.js';
import { insertDelivery } from './deliveries.js';

export function reminderEventId(paymentId: string, deadlineAt: Date): string {
  return uuidv5(`${paymentId}:${deadlineAt.toISOString()}:reminder`);
}

export function runPaymentReminderJob(
  pool: Pool,
  options: {
    identityKey: Buffer;
    onError?: (company: CompanyRef, error: unknown) => void;
  },
): Promise<JobReport> {
  return forEachCompany(
    pool,
    (c) =>
      withTenantContext(pool, { tenantId: c.tenantId, companyId: c.companyId }, async (tx) => {
        const params = await readPaymentParameters(tx);
        if (params.paymentReminderHoursBefore <= 0) return 0;
        const due = await listPaymentsDueForReminder(tx, params.paymentReminderHoursBefore);
        let n = 0;
        for (const p of due) {
          const order = await getOrderNotificationContext(tx, p.orderId);
          if (order === null || order.customerAccountId === null) continue;
          const email = await getCustomerEmail(tx, order.customerAccountId);
          if (email === null) continue;
          if (
            await insertDelivery(tx, options.identityKey, {
              tenantId: c.tenantId,
              companyId: c.companyId,
              eventId: reminderEventId(p.paymentId, p.deadlineAt),
              template: 'payment_reminder',
              recipientType: 'CUSTOMER',
              recipientId: order.customerAccountId,
              email,
              orderId: order.id,
            })
          ) {
            n += 1;
          }
        }
        return n;
      }),
    options.onError,
  );
}
