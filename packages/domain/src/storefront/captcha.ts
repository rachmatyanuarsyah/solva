/**
 * Port captcha — kontrak R1a `09` §6 (DEC-R1A-21). Penyedia belum dipilih (DEF-R1A-57).
 *
 * Tanpa verifier terpasang, mode efektif `OFF` (dilaporkan di `checkout.options`); batas
 * order belum lunas dan qty per SKU tetap berlaku. Verifier dipanggil di luar transaksi
 * database (AGENTS §4). Penyedia (Turnstile/hCaptcha) butuh IP mentah; IP tidak disimpan.
 */
import type { CaptchaMode } from '../registry/parameters.js';

export interface CaptchaVerifier {
  verify(token: string, remoteIp: string): Promise<boolean>;
}

export function effectiveCaptchaMode(
  configured: CaptchaMode,
  verifier: CaptchaVerifier | undefined,
): CaptchaMode {
  return verifier === undefined ? 'OFF' : configured;
}
