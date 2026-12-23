/**
 * Webhook status email Resend — kontrak R1a `10` §7.1 "Route `POST /webhooks/resend`".
 *
 * - Tanda tangan Svix atas body mentah, timestamp ±5 menit, perbandingan constant-time.
 * - Tenant/company/delivery dari tag email yang dipasang saat kirim (DEF-R1A-79): payload
 *   bertanda tangan, jadi webhook berjalan di `withTenantContext` biasa tanpa
 *   `SECURITY DEFINER`.
 * - Dedup global `(provider, provider_event_id)`; payload mentah tidak disimpan
 *   (DEF-R1A-78).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { withTenantContext } from '@solva/db';
import { uuidv7 } from '@solva/shared';

export const WEBHOOK_TOLERANCE_SECONDS = 300;
export const WEBHOOK_MAX_BYTES = 64 * 1024;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Kunci HMAC dari secret Svix (`whsec_<base64>`); format salah → galat konfigurasi. */
export function parseWebhookSecret(secret: string): Buffer {
  const raw = secret.trim().startsWith('whsec_') ? secret.trim().slice(6) : secret.trim();
  const key = Buffer.from(raw, 'base64');
  if (key.length < 16) throw new Error('RESEND_WEBHOOK_SECRET tidak sah (format whsec_<base64>)');
  return key;
}

/** Tanda tangan Svix v1 untuk `{id}.{timestamp}.{body}` (base64). */
export function svixSignature(key: Buffer, id: string, timestamp: string, body: Buffer): string {
  return createHmac('sha256', key)
    .update(`${id}.${timestamp}.`, 'utf8')
    .update(body)
    .digest('base64');
}

export function verifySvix(
  key: Buffer,
  headers: {
    id?: string | undefined;
    timestamp?: string | undefined;
    signature?: string | undefined;
  },
  body: Buffer,
  now: Date,
): boolean {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(svixSignature(key, id, timestamp, body), 'base64');
  for (const part of signature.split(' ')) {
    const [version, value] = part.split(',', 2);
    if (version !== 'v1' || value === undefined) continue;
    const got = Buffer.from(value, 'base64');
    if (got.length === expected.length && timingSafeEqual(got, expected)) return true;
  }
  return false;
}

/** Pemetaan event Resend → status delivery (`10` §7.1, DEF-R1A-80). */
const EVENT_STATUS: Readonly<Record<string, { status: string; error: string | null }>> = {
  'email.delivered': { status: 'DELIVERED', error: null },
  'email.bounced': { status: 'BOUNCED', error: null },
  'email.complained': { status: 'COMPLAINED', error: null },
  'email.suppressed': { status: 'BOUNCED', error: 'SUPPRESSED' },
  'email.failed': { status: 'BOUNCED', error: 'PROVIDER_FAILED' },
};

/** Transisi sah sesudah `SENT` (sama dengan trigger `notification_deliveries_guard`). */
const ALLOWED: ReadonlySet<string> = new Set([
  'SENT>DELIVERED',
  'SENT>BOUNCED',
  'SENT>COMPLAINED',
  'DELIVERED>BOUNCED',
  'DELIVERED>COMPLAINED',
]);

export type WebhookOutcome =
  | 'INVALID_SIGNATURE'
  | 'IGNORED_TYPE'
  | 'NO_TAGS'
  | 'NOT_FOUND'
  | 'NOT_SENT_YET'
  | 'NOT_SENT'
  | 'MISMATCH'
  | 'DUPLICATE'
  | 'NO_TRANSITION'
  | 'UPDATED';

export interface WebhookResult {
  readonly status: 200 | 400 | 401 | 503;
  readonly outcome: WebhookOutcome;
}

function readTags(data: Record<string, unknown>): Record<string, string> {
  const tags = data['tags'];
  const out: Record<string, string> = {};
  if (Array.isArray(tags)) {
    for (const t of tags as unknown[]) {
      if (t !== null && typeof t === 'object') {
        const { name, value } = t as { name?: unknown; value?: unknown };
        if (typeof name === 'string' && typeof value === 'string') out[name] = value;
      }
    }
  } else if (tags !== null && typeof tags === 'object') {
    for (const [k, v] of Object.entries(tags as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
  }
  return out;
}

export async function handleResendWebhook(
  pool: Pool,
  key: Buffer,
  input: {
    readonly svixId?: string | undefined;
    readonly svixTimestamp?: string | undefined;
    readonly svixSignature?: string | undefined;
    readonly body: Buffer;
    readonly now?: Date;
  },
): Promise<WebhookResult> {
  if (
    !verifySvix(
      key,
      { id: input.svixId, timestamp: input.svixTimestamp, signature: input.svixSignature },
      input.body,
      input.now ?? new Date(),
    )
  ) {
    return { status: 401, outcome: 'INVALID_SIGNATURE' };
  }
  const eventId = input.svixId as string;
  if (eventId.length > 128) return { status: 400, outcome: 'INVALID_SIGNATURE' };
  let event: { type?: unknown; data?: unknown };
  try {
    event = JSON.parse(input.body.toString('utf8')) as { type?: unknown; data?: unknown };
  } catch {
    return { status: 400, outcome: 'IGNORED_TYPE' };
  }
  const type = typeof event.type === 'string' ? event.type : '';
  const mapped = EVENT_STATUS[type];
  if (mapped === undefined) return { status: 200, outcome: 'IGNORED_TYPE' };
  const data = (event.data ?? {}) as Record<string, unknown>;
  const tags = readTags(data);
  const tenantId = tags['tenant_id'];
  const companyId = tags['company_id'];
  const deliveryId = tags['delivery_id'];
  const emailId = typeof data['email_id'] === 'string' ? data['email_id'] : '';
  if (
    tenantId === undefined ||
    companyId === undefined ||
    deliveryId === undefined ||
    !UUID_RE.test(tenantId) ||
    !UUID_RE.test(companyId) ||
    !UUID_RE.test(deliveryId) ||
    emailId === ''
  ) {
    return { status: 200, outcome: 'NO_TAGS' };
  }

  return withTenantContext(pool, { tenantId, companyId }, async (tx) => {
    const { rows } = await tx.query<{ status: string; provider_message_id: string | null }>(
      `SELECT status, provider_message_id FROM notification_deliveries
        WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [deliveryId, companyId],
    );
    const d = rows[0];
    if (d === undefined) return { status: 200, outcome: 'NOT_FOUND' } as const;
    // Webhook lebih cepat dari pencatatan SENT: 503 tanpa dedup, sehingga Svix mengulang.
    if (d.status === 'PENDING') return { status: 503, outcome: 'NOT_SENT_YET' } as const;
    // FAILED final (DEF-R1A-81): provider mungkin tetap menerima email; jawab 200 tanpa
    // perubahan agar Svix tidak mengulang tanpa akhir.
    if (d.provider_message_id === null) return { status: 200, outcome: 'NOT_SENT' } as const;
    if (d.provider_message_id !== emailId) return { status: 200, outcome: 'MISMATCH' } as const;
    const ins = await tx.query(
      `INSERT INTO notification_webhook_events (id, tenant_id, company_id, provider,
          provider_event_id, event_type, delivery_id)
       VALUES ($1, $2, $3, 'RESEND', $4, $5, $6)
       ON CONFLICT ON CONSTRAINT notification_webhook_events_provider_uq DO NOTHING`,
      [uuidv7(), tenantId, companyId, eventId, type.slice(0, 64), deliveryId],
    );
    if ((ins.rowCount ?? 0) === 0) return { status: 200, outcome: 'DUPLICATE' } as const;
    if (!ALLOWED.has(`${d.status}>${mapped.status}`)) {
      return { status: 200, outcome: 'NO_TRANSITION' } as const;
    }
    await tx.query(
      `UPDATE notification_deliveries
          SET status = $2, last_error = coalesce($3, last_error),
              delivered_at = CASE WHEN $2 = 'DELIVERED' THEN now() ELSE delivered_at END,
              updated_at = now()
        WHERE id = $1`,
      [deliveryId, mapped.status, mapped.error],
    );
    return { status: 200, outcome: 'UPDATED' } as const;
  });
}
