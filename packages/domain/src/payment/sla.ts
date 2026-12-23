/**
 * Job SLA review pembayaran (setiap 15 menit) — kontrak R1a `10` §9, 3.1.9.3 butir 5.
 *
 * Payment `UNDER_REVIEW` lebih lama dari `payments.manual_transfer.review_sla_hours` →
 * `REVIEW_SLA_BREACHED` + outbox `payment.review_sla_breached`, sekali per periode review
 * (unik parsial di DB; `ON CONFLICT DO NOTHING`, sehingga worker paralel tetap tepat sekali).
 * Bukti late payment pada payment `EXPIRED` ikut di S5b.
 */
import type { Pool } from 'pg';
import { withTenantContext } from '@solva/db';
import { uuidv7 } from '@solva/shared';
import { forEachCompany } from '../jobs/scheduled.js';
import type { JobReport } from '../jobs/scheduled.js';
import { appendEvent } from '../outbox/outbox.js';
import { readPaymentParameters } from '../registry/parameters.js';

const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000';

export function runReviewSlaJob(
  pool: Pool,
  options: {
    onError?: (company: { tenantId: string; companyId: string }, e: unknown) => void;
  } = {},
): Promise<JobReport> {
  return forEachCompany(
    pool,
    (c) =>
      withTenantContext(pool, { tenantId: c.tenantId, companyId: c.companyId }, async (tx) => {
        const params = await readPaymentParameters(tx);
        const { rows } = await tx.query<{ id: string; order_id: string; under_review_since: Date }>(
          // Hanya yang belum tercatat breach untuk periode review ini (tanpa starvation saat
          // > 500 sudah tercatat), dikunci agar reviewer yang mencatat receipt bersamaan tidak
          // ditimpa: SKIP LOCKED + WHERE dievaluasi ulang pada versi baris terkunci.
          `SELECT p.id, p.order_id, p.under_review_since FROM payments p
            WHERE p.company_id = $1 AND p.status = 'UNDER_REVIEW'
              AND p.under_review_since < now() - make_interval(hours => $2)
              AND NOT EXISTS (
                SELECT 1 FROM payment_events e
                 WHERE e.payment_id = p.id AND e.event_type = 'REVIEW_SLA_BREACHED'
                   AND e.review_period_start = p.under_review_since)
            ORDER BY p.under_review_since
            LIMIT 500
            FOR UPDATE OF p SKIP LOCKED`,
          [c.companyId, params.reviewSlaHours],
        );
        let n = 0;
        for (const p of rows) {
          const ins = await tx.query(
            `INSERT INTO payment_events (id, tenant_id, company_id, payment_id, event_type,
                review_period_start, actor_type)
             VALUES ($1, $2, $3, $4, 'REVIEW_SLA_BREACHED', $5, 'SYSTEM')
             ON CONFLICT DO NOTHING`,
            [uuidv7(), c.tenantId, c.companyId, p.id, p.under_review_since],
          );
          if ((ins.rowCount ?? 0) === 0) continue;
          await appendEvent(tx, {
            eventId: uuidv7(),
            eventName: 'payment.review_sla_breached',
            occurredAt: new Date(),
            tenantId: c.tenantId,
            companyId: c.companyId,
            aggregateType: 'payment',
            aggregateId: p.id,
            correlationId: uuidv7(),
            actor: { type: 'SYSTEM', id: SYSTEM_ACTOR_ID },
            payload: {
              paymentId: p.id,
              orderId: p.order_id,
              underReviewSince: p.under_review_since.toISOString(),
              slaHours: params.reviewSlaHours,
            },
          });
          n += 1;
        }
        return n;
      }),
    options.onError,
  );
}
