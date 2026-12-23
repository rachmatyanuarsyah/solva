/**
 * Adapter `EmailSender` → Resend (kontrak R1a `10` §7.1, integrations/email.md).
 *
 * POST /emails lewat API (bukan SMTP), header `Idempotency-Key` = id delivery, timeout 10
 * detik. Galat dipetakan ke tiga kelas sesuai `10` §7.1 langkah 5:
 * - `concurrent_idempotent_requests` (409), 429, 5xx, timeout/jaringan, 401/403 → coba lagi;
 * - `invalid_idempotent_request` (409), 400/422 dan 4xx lain → gagal permanen.
 * Kode/format galat dicek ke https://resend.com/docs/api-reference/errors (Desember 2026).
 * Alamat dan isi email tidak pernah dicatat.
 */
import type { EmailMessage, EmailSender, SendResult } from '@solva/domain';

export const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const TIMEOUT_MS = 10_000;

export interface ResendConfig {
  readonly apiKey: string;
  /** Alamat pengirim (`EMAIL_FROM`), mis. `pesanan@toko.example`. */
  readonly fromAddress: string;
  readonly fetch?: typeof fetch;
  readonly log?: (entry: Record<string, unknown>) => void;
}

/** Nama tampilan aman untuk header `From` (tanpa kutip, kurung sudut, atau baris baru). */
export function displayName(name: string): string {
  return (
    name
      .replace(/[\r\n"<>\\]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 78) || 'Solva'
  );
}

export function classifyResendError(status: number, name: string): SendResult {
  if (name === 'concurrent_idempotent_requests') return { kind: 'RETRY', code: name };
  if (name === 'invalid_idempotent_request') return { kind: 'FAILED', code: name };
  if (status === 429 || status >= 500) return { kind: 'RETRY', code: `HTTP_${String(status)}` };
  // Kunci API atau domain bermasalah: konfigurasi, bukan per email.
  if (status === 401 || status === 403) {
    return { kind: 'RETRY', code: `AUTH_${String(status)}${name ? `_${name}` : ''}` };
  }
  return { kind: 'FAILED', code: `HTTP_${String(status)}${name ? `_${name}` : ''}` };
}

export function resendEmailSender(config: ResendConfig): EmailSender {
  const doFetch = config.fetch ?? fetch;
  const log = config.log ?? (() => {});
  return {
    async send(message: EmailMessage): Promise<SendResult> {
      const body = {
        // Nama dikutip (RFC 5322): koma, titik dua, dsb. di nama toko tidak memecah header.
        from: `"${displayName(message.fromName)}" <${config.fromAddress}>`,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
        ...(message.replyTo === undefined ? {} : { reply_to: message.replyTo }),
        tags: message.tags.map((t) => ({ name: t.name, value: t.value })),
      };
      let res: Response;
      try {
        res = await doFetch(RESEND_ENDPOINT, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${config.apiKey}`,
            'content-type': 'application/json',
            'idempotency-key': message.idempotencyKey,
            'user-agent': 'solva-worker',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (error) {
        const timeout = error instanceof Error && error.name === 'TimeoutError';
        return { kind: 'RETRY', code: timeout ? 'TIMEOUT' : 'NETWORK' };
      }
      let json: { id?: unknown; name?: unknown } = {};
      try {
        json = (await res.json()) as { id?: unknown; name?: unknown };
      } catch {
        // Body bukan JSON: diputuskan dari status saja.
      }
      if (res.ok && typeof json.id === 'string' && json.id !== '') {
        return { kind: 'SENT', messageId: json.id };
      }
      if (res.ok) return { kind: 'RETRY', code: 'NO_MESSAGE_ID' };
      const name = typeof json.name === 'string' ? json.name.slice(0, 64) : '';
      const result = classifyResendError(res.status, name);
      if (res.status === 401 || res.status === 403) {
        log({ level: 'error', msg: 'email.resend.auth', status: res.status, name });
      }
      return result;
    },
  };
}
