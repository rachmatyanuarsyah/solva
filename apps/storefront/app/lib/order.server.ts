/**
 * Aksi halaman pesanan, dipakai `/pesanan` (token order) dan `/akun/pesanan/<nomor>` (sesi):
 * unggah bukti (multipart, kontrak R1a `10` §4.1), batal (`10` §6.3), dan penarikan
 * persetujuan (`17` §3.4). Yang berbeda hanya bukti aksesnya (kontrak R1a `18` §6.2).
 */
import { data, redirect } from 'react-router';
import type { ApiResult, ProofUploadInput } from './api.server';

export interface OrderTarget {
  readonly cancelProcedure: string;
  readonly withdrawProcedure: string;
  /** Halaman tujuan sesudah aksi berhasil. */
  readonly back: string;
  /** Memanggil procedure dengan bukti akses target ini. */
  readonly call: <T>(procedure: string) => Promise<ApiResult<T>>;
  readonly upload: (
    file: Pick<ProofUploadInput, 'idempotencyKey' | 'bytes' | 'contentType'>,
  ) => Promise<ApiResult<{ proofId: string; paymentStatus: string }>>;
}

/** Body form: file ≤ 5 MiB + bagian form lain (kontrak R1a `10` §4.1). */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FORM_BYTES = MAX_FILE_BYTES + 64 * 1024;

/**
 * Baca body form dengan batas, tanpa bergantung pada `Content-Length` (chunked/proxy).
 * `null` bila melewati batas.
 */
async function readFormBounded(request: Request): Promise<FormData | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > MAX_FORM_BYTES) return null;
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader !== undefined) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_FORM_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  }
  const body = Buffer.concat(chunks);
  return new Request(request.url, {
    method: 'POST',
    headers: { 'content-type': request.headers.get('content-type') ?? '' },
    body,
  }).formData();
}

const UPLOAD_MESSAGES: Record<string, string> = {
  FILE_TYPE: 'File harus JPG, PNG, atau PDF.',
  FILE_SIZE: 'Ukuran file maksimal 5 MB.',
  PROOF_PENDING_REVIEW: 'Bukti sebelumnya masih diperiksa.',
  PROOF_LIMIT: 'Batas jumlah bukti untuk pesanan ini sudah tercapai. Hubungi toko.',
  PAYMENT_NOT_ACCEPTING_PROOF: 'Pesanan ini tidak menerima bukti transfer saat ini.',
};

const CANCEL_MESSAGES: Record<string, string> = {
  ORDER_NOT_CANCELLABLE: 'Pesanan ini tidak dapat dibatalkan lagi.',
};

async function cancelAction(target: OrderTarget, form: FormData) {
  if (form.get('confirm') !== 'yes') {
    return data(
      { error: 'Centang konfirmasi untuk membatalkan pesanan.', intent: 'cancel' as const },
      { status: 422 },
    );
  }
  const res = await target.call<unknown>(target.cancelProcedure);
  if (res.ok) return redirect(target.back, 303);
  if (res.code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
  if (res.code === 'NOT_FOUND') throw data(null, { status: 404 });
  const reason = typeof res.details?.['reason'] === 'string' ? res.details['reason'] : '';
  const message =
    res.code === 'RATE_LIMITED'
      ? 'Terlalu banyak percobaan. Tunggu beberapa menit lalu coba lagi.'
      : (CANCEL_MESSAGES[reason] ?? 'Pesanan gagal dibatalkan. Silakan coba lagi.');
  return data(
    { error: message, intent: 'cancel' as const },
    { status: res.status >= 400 ? res.status : 422 },
  );
}

/** Menarik persetujuan pelacakan order ini, juga dari perangkat lain (kontrak R1a `17` §3.4). */
async function withdrawAction(target: OrderTarget) {
  const res = await target.call<{ withdrawn: boolean }>(target.withdrawProcedure);
  if (res.ok) return redirect(target.back, 303);
  if (res.code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
  if (res.code === 'NOT_FOUND') throw data(null, { status: 404 });
  return data(
    {
      error: 'Penarikan belum tercatat. Silakan coba lagi.',
      intent: 'withdraw-consent' as const,
    },
    { status: res.status >= 400 ? res.status : 502 },
  );
}

/** Aksi halaman pesanan: batal, tarik persetujuan, atau unggah bukti. */
export async function orderAction(request: Request, target: OrderTarget) {
  const form = await readFormBounded(request);
  if (form !== null && form.get('intent') === 'cancel') {
    return cancelAction(target, form);
  }
  if (form !== null && form.get('intent') === 'withdraw-consent') {
    return withdrawAction(target);
  }
  if (form === null) {
    // Hanya unggahan multipart yang wajar sebesar ini; body lain mendapat pesan umum.
    const multipart = (request.headers.get('content-type') ?? '').startsWith('multipart/');
    return data(
      {
        error: multipart
          ? (UPLOAD_MESSAGES['FILE_SIZE'] as string)
          : 'Permintaan terlalu besar. Muat ulang halaman lalu coba lagi.',
      },
      { status: 413 },
    );
  }
  const file = form.get('proof');
  const idempotencyKey = form.get('idempotencyKey');
  if (!(file instanceof File) || file.size === 0 || typeof idempotencyKey !== 'string') {
    return data({ error: 'Pilih file bukti transfer.' }, { status: 422 });
  }
  // Ditolak di sini, bukan oleh API (yang menutup koneksi sebelum body terkirim).
  if (file.size > MAX_FILE_BYTES) {
    return data({ error: UPLOAD_MESSAGES['FILE_SIZE'] as string }, { status: 413 });
  }
  const res = await target.upload({
    idempotencyKey,
    bytes: Buffer.from(await file.arrayBuffer()),
    contentType: file.type,
  });
  if (res.ok) return redirect(target.back, 303);
  if (res.code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
  if (res.code === 'NOT_FOUND') throw data(null, { status: 404 });
  const reason = typeof res.details?.['reason'] === 'string' ? res.details['reason'] : '';
  const message =
    res.code === 'RATE_LIMITED'
      ? 'Terlalu banyak percobaan. Tunggu beberapa menit lalu coba lagi.'
      : (UPLOAD_MESSAGES[reason] ?? 'Bukti gagal dikirim. Silakan coba lagi.');
  return data({ error: message }, { status: res.status >= 400 ? res.status : 422 });
}
