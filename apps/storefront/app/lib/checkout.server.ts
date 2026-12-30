/**
 * Bantuan server S4b: pesan error checkout/cart untuk pembeli (kontrak R1a `09` §4,
 * api.md 10.3). Pesan ditulis di sini, bukan diteruskan dari API.
 */
import type { ApiResult } from './api.server';

export type FieldErrors = Readonly<Record<string, readonly string[]>>;

export interface ActionError {
  readonly code: string;
  readonly message: string;
  readonly fieldErrors: FieldErrors;
}

const MESSAGES: Record<string, string> = {
  VALIDATION_FAILED: 'Periksa kembali isian Anda.',
  PRICE_CHANGED: 'Harga atau ongkir berubah. Periksa ringkasan terbaru lalu kirim ulang.',
  UNPAID_ORDER_LIMIT_REACHED:
    'Masih ada pesanan yang belum dibayar. Selesaikan pembayaran pesanan sebelumnya terlebih dahulu.',
  QTY_LIMIT_EXCEEDED: 'Jumlah per produk melebihi batas toko.',
  INSUFFICIENT_STOCK: 'Stok salah satu produk tidak mencukupi. Kurangi jumlahnya.',
  POLICY_APPROVAL_REQUIRED: 'Toko belum siap menerima pesanan. Silakan coba lagi nanti.',
  INTEGRATION_NOT_CONFIGURED: 'Toko belum siap menerima pesanan. Silakan coba lagi nanti.',
  FORBIDDEN: 'Checkout tamu tidak tersedia di toko ini.',
  RATE_LIMITED: 'Terlalu banyak percobaan. Tunggu beberapa menit lalu coba lagi.',
  CONFLICT: 'Toko sedang ramai. Coba kirim ulang.',
  PROVIDER_UNAVAILABLE: 'Verifikasi sedang tidak tersedia. Coba lagi sebentar lagi.',
  IDEMPOTENCY_CONFLICT:
    'Formulir sudah dikirim dengan isi berbeda. Periksa email Anda: pesanannya mungkin sudah dibuat.',
};

export function actionError(result: ApiResult<unknown>): ActionError {
  if (result.ok) throw new Error('actionError dipanggil untuk hasil sukses');
  const raw = result.details?.['fieldErrors'];
  const fieldErrors: Record<string, string[]> = {};
  if (typeof raw === 'object' && raw !== null) {
    for (const [k, v] of Object.entries(raw)) {
      if (Array.isArray(v)) fieldErrors[k] = v.filter((x): x is string => typeof x === 'string');
    }
  }
  return {
    code: result.code,
    message: MESSAGES[result.code] ?? 'Terjadi kesalahan. Silakan coba lagi.',
    fieldErrors,
  };
}

/** Bilangan bulat dari form; `null` bila tidak sah. */
export function intField(form: FormData, name: string, min: number, max: number): number | null {
  const raw = form.get(name);
  if (typeof raw !== 'string' || !/^\d{1,4}$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return n >= min && n <= max ? n : null;
}

export function strField(form: FormData, name: string): string {
  const raw = form.get(name);
  return typeof raw === 'string' ? raw.trim() : '';
}
