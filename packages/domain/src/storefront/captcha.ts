/**
 * Port captcha — kontrak R1a `09` §6 (DEC-R1A-21) dan `10` §10 (DEC-R1A-28, Turnstile).
 *
 * Tanpa verifier terpasang, mode efektif `OFF` (dilaporkan di `checkout.options`); batas
 * order belum lunas dan qty per SKU tetap berlaku. Verifier dipanggil di luar transaksi
 * database (AGENTS §4). Penyedia butuh IP mentah; IP tidak disimpan.
 */
import type { CaptchaMode } from '../registry/parameters.js';

export interface CaptchaVerdict {
  /** Token sah menurut penyedia. */
  readonly ok: boolean;
  /** Hostname halaman tempat widget diselesaikan (dicocokkan dengan host storefront). */
  readonly hostname: string | null;
  /** Action widget (dicocokkan dengan `checkout`). */
  readonly action: string | null;
}

export interface CaptchaVerifier {
  /** Site key publik untuk widget di storefront. */
  readonly siteKey: string;
  /** Kunci uji penyedia (hostname/action tidak asli); tidak pernah di production. */
  readonly testMode?: boolean;
  /**
   * Verifikasi token. Melempar bila penyedia tidak dapat dihubungi (→ `PROVIDER_UNAVAILABLE`);
   * `idempotencyKey` membuat percobaan ulang aman di sisi penyedia.
   */
  verify(token: string, remoteIp: string, idempotencyKey: string): Promise<CaptchaVerdict>;
}

export function effectiveCaptchaMode(
  configured: CaptchaMode,
  verifier: CaptchaVerifier | undefined,
): CaptchaMode {
  return verifier === undefined ? 'OFF' : configured;
}

/** Bagian bucket checkout ADR-0046 yang memicu captcha `ADAPTIVE` (`09` §6). */
export const ADAPTIVE_BUCKET_SHARE = 0.5;
