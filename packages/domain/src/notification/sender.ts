/**
 * Port pengirim email — kontrak R1a `10` §7.1, integrations/email.md.
 *
 * Adapter Resend ada di `apps/worker`; modul ini hanya mengenal port. Hasil kirim sudah
 * dipetakan adapter ke tiga kelas: terkirim, coba lagi, atau gagal permanen.
 */
import { randomUUID } from 'node:crypto';

export interface EmailMessage {
  /** Header `Idempotency-Key` provider = id delivery (`10` §7.1 langkah 4). */
  readonly idempotencyKey: string;
  /** Nama tampilan pengirim (nama storefront); alamat dari `EMAIL_FROM` di adapter. */
  readonly fromName: string;
  readonly to: string;
  readonly replyTo?: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  /** Tag provider untuk webhook (`10` §7.1): `tenant_id`, `company_id`, `delivery_id`. */
  readonly tags: readonly { readonly name: string; readonly value: string }[];
}

export type SendResult =
  | { readonly kind: 'SENT'; readonly messageId: string }
  /** Galat sementara (429, 5xx, timeout, 401/403, permintaan bersamaan): coba lagi. */
  | { readonly kind: 'RETRY'; readonly code: string }
  /** Galat permanen (validasi, isi berubah untuk kunci idempotensi yang sama). */
  | { readonly kind: 'FAILED'; readonly code: string };

export interface EmailSender {
  send(message: EmailMessage): Promise<SendResult>;
}

/**
 * Adapter log untuk development tanpa kunci (`10` §7.1): mencatat template dan id delivery
 * saja, tanpa alamat dan tanpa isi.
 */
export function logEmailSender(log: (entry: Record<string, unknown>) => void): EmailSender {
  return {
    send(message) {
      log({
        msg: 'email.log_sender',
        deliveryId: message.idempotencyKey,
        subjectLength: message.subject.length,
      });
      return Promise.resolve({ kind: 'SENT', messageId: `log-${randomUUID()}` });
    },
  };
}
