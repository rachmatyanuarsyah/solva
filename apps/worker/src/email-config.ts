/**
 * Konfigurasi email worker — kontrak R1a `10` §7.1 "Adapter dan env", deployment.md 13.2.
 *
 * Worker hanya memegang `RESEND_API_KEY` dan `EMAIL_FROM` (secret webhook milik api).
 * - Production: keduanya wajib; kosong → gagal start.
 * - Di luar production tanpa keduanya: adapter log (tanpa alamat dan isi).
 * - Hanya salah satu terisi: gagal start (konfigurasi setengah).
 */
import { logEmailSender, type EmailSender } from '@solva/domain';
import { resendEmailSender } from './resend.js';

const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

export function loadEmailSender(
  env: NodeJS.ProcessEnv,
  log: (entry: Record<string, unknown>) => void,
  fetchImpl?: typeof fetch,
): EmailSender {
  const apiKey = env['RESEND_API_KEY']?.trim() ?? '';
  const from = env['EMAIL_FROM']?.trim() ?? '';
  const production = env['NODE_ENV'] === 'production';
  if (apiKey === '' && from === '') {
    if (production) {
      throw new Error(
        'RESEND_API_KEY dan EMAIL_FROM wajib disetel di production (kontrak R1a 10 §7.1)',
      );
    }
    log({ level: 'warn', msg: 'email.log_sender_active' });
    return logEmailSender(log);
  }
  if (apiKey === '' || from === '') {
    throw new Error('RESEND_API_KEY dan EMAIL_FROM wajib diisi keduanya atau dikosongkan keduanya');
  }
  if (!EMAIL_RE.test(from)) throw new Error('EMAIL_FROM harus alamat email tanpa nama tampilan');
  return resendEmailSender({
    apiKey,
    fromAddress: from,
    log,
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
  });
}
