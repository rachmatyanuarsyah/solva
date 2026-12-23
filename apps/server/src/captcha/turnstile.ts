/**
 * Cloudflare Turnstile — kontrak R1a `10` §10 (DEC-R1A-28).
 *
 * Siteverify: `POST https://challenges.cloudflare.com/turnstile/v0/siteverify`, body
 * `application/x-www-form-urlencoded` dengan `secret`, `response`, `remoteip`,
 * `idempotency_key` (dokumentasi resmi Cloudflare "Server-side validation", dicek
 * 2026-12-23). Jawaban JSON: `success`, `hostname`, `error-codes`, …
 * Token maks. 2048 karakter, berlaku 300 detik, sekali pakai (ulang dengan
 * `idempotency_key` yang sama aman).
 *
 * Dipanggil domain SEBELUM transaksi database dibuka (AGENTS §4). Galat jaringan/timeout/
 * jawaban bukan JSON → melempar (domain memetakan ke `PROVIDER_UNAVAILABLE`).
 */
import type { CaptchaVerdict, CaptchaVerifier } from '@solva/domain';

export const TURNSTILE_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const TURNSTILE_TIMEOUT_MS = 5000;
const MAX_TOKEN_LENGTH = 2048;

/**
 * Secret uji resmi Cloudflare (halaman "Testing"): selalu lolos / selalu gagal / token
 * terpakai. Jawabannya tidak memuat hostname/action asli, jadi domain melewati pencocokan
 * itu dalam mode uji. Ditolak saat start bila NODE_ENV=production.
 */
export const TURNSTILE_TEST_SECRETS: ReadonlySet<string> = new Set([
  '1x0000000000000000000000000000000AA',
  '2x0000000000000000000000000000000AA',
  '3x0000000000000000000000000000000AA',
]);

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class TurnstileVerifier implements CaptchaVerifier {
  readonly testMode: boolean;

  constructor(
    readonly siteKey: string,
    private readonly secretKey: string,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
    private readonly timeoutMs: number = TURNSTILE_TIMEOUT_MS,
  ) {
    this.testMode = TURNSTILE_TEST_SECRETS.has(secretKey);
  }

  async verify(token: string, remoteIp: string, idempotencyKey: string): Promise<CaptchaVerdict> {
    // Token di luar format tidak dikirim ke penyedia (hemat kuota, tanpa galat jaringan).
    if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      return { ok: false, hostname: null, action: null };
    }
    const body = new URLSearchParams({
      secret: this.secretKey,
      response: token,
      remoteip: remoteIp,
      idempotency_key: idempotencyKey,
    });
    const res = await this.fetchImpl(TURNSTILE_SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`siteverify HTTP ${String(res.status)}`);
    const raw: unknown = await res.json();
    if (raw === null || typeof raw !== 'object') throw new Error('siteverify: jawaban bukan objek');
    const json = raw as {
      success?: unknown;
      hostname?: unknown;
      action?: unknown;
      'error-codes'?: unknown;
    };
    const codes = Array.isArray(json['error-codes']) ? json['error-codes'] : [];
    // Galat penyedia (bukan token buruk): dianggap tidak tersedia, bukan penolakan.
    if (codes.includes('internal-error')) throw new Error('siteverify internal-error');
    // `bad-request` = permintaan kita salah bentuk (bug), bukan token buruk.
    if (codes.includes('bad-request')) throw new Error('siteverify bad-request');
    if (codes.includes('missing-input-secret') || codes.includes('invalid-input-secret')) {
      throw new Error('siteverify: secret tidak sah');
    }
    return {
      ok: json.success === true,
      hostname: typeof json.hostname === 'string' ? json.hostname : null,
      action: typeof json.action === 'string' ? json.action : null,
    };
  }
}

/**
 * `TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET_KEY`: keduanya → verifier; keduanya kosong →
 * tanpa verifier (mode efektif `OFF`); salah satu saja → gagal start (konfigurasi setengah).
 */
export function loadCaptchaVerifier(env: NodeJS.ProcessEnv): CaptchaVerifier | undefined {
  const site = (env['TURNSTILE_SITE_KEY'] ?? '').trim();
  const secret = (env['TURNSTILE_SECRET_KEY'] ?? '').trim();
  if (site === '' && secret === '') return undefined;
  if (site === '' || secret === '') {
    throw new Error('TURNSTILE_SITE_KEY dan TURNSTILE_SECRET_KEY harus diisi bersama');
  }
  if (env['NODE_ENV'] === 'production' && TURNSTILE_TEST_SECRETS.has(secret)) {
    throw new Error('TURNSTILE_SECRET_KEY uji Cloudflare dilarang di production');
  }
  return new TurnstileVerifier(site, secret);
}
