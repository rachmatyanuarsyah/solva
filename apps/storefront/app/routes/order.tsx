/**
 * Status pesanan tamu (`/pesanan`) — kontrak R1a `09` §3.1 `order.view`, §5 (S4b).
 *
 * Token order hanya di cookie `httpOnly` (Path=/pesanan), tidak di URL. Data pembeli
 * dimasking oleh API. Token tidak ada/salah/dicabut/kedaluwarsa → 404 yang sama.
 *
 * Action: unggah bukti (multipart, kontrak R1a `10` §4.1) atau batal pesanan
 * (`intent=cancel`, urlencoded + konfirmasi, `10` §6.3; batas laju ADR-0047 di API).
 */
import { randomUUID } from 'node:crypto';
import { useEffect } from 'react';
import { Form, Link, data, redirect, useNavigation } from 'react-router';
import { EVENT_COOKIE, ORDER_COOKIE, clearCookie, readOrderEvent, readToken } from '../lib/cookies';
import { amount, item, orderPlaced } from '../lib/events';
import { formatDay, formatDeadline, formatPrice, sumDecimals } from '../lib/format';
import { pause, track } from '../lib/tracker';
import type { GuestOrder } from '../lib/types';
import type { Route } from './+types/order';

export async function loader({ context, request }: Route.LoaderArgs) {
  const orderToken = readToken(request, ORDER_COOKIE);
  if (orderToken === null) throw data(null, { status: 404 });
  const res = await context.api.call<GuestOrder>(context.host, 'order.view', { orderToken });
  if (!res.ok) {
    if (res.code === 'NOT_FOUND') throw data(null, { status: 404 });
    if (res.code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
    throw data(null, { status: 502 });
  }
  // Kunci idempotency baru per tampilan form unggah (api.md 10.4).
  const placed = readOrderEvent(request);
  return data(
    { order: res.data, uploadKey: randomUUID(), placed: placed === res.data.orderNumber },
    placed === null
      ? {}
      : { headers: { 'set-cookie': clearCookie(EVENT_COOKIE, context.secureCookies) } },
  );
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

async function cancelAction(
  context: Route.ActionArgs['context'],
  orderToken: string,
  form: FormData,
) {
  if (form.get('confirm') !== 'yes') {
    return data(
      { error: 'Centang konfirmasi untuk membatalkan pesanan.', intent: 'cancel' as const },
      { status: 422 },
    );
  }
  const res = await context.api.call<unknown>(
    context.host,
    'order.cancel',
    { orderToken },
    context.forwardedFor === undefined ? {} : { forwardedFor: context.forwardedFor },
  );
  if (res.ok) return redirect('/pesanan', 303);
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
async function withdrawAction(context: Route.ActionArgs['context'], orderToken: string) {
  const res = await context.api.call<{ withdrawn: boolean }>(
    context.host,
    'consent.withdrawForOrder',
    { orderToken },
    context.forwardedFor === undefined ? {} : { forwardedFor: context.forwardedFor },
  );
  if (res.ok) return redirect('/pesanan', 303);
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

export async function action({ context, request }: Route.ActionArgs) {
  const orderToken = readToken(request, ORDER_COOKIE);
  if (orderToken === null) throw data(null, { status: 404 });
  const form = await readFormBounded(request);
  if (form !== null && form.get('intent') === 'cancel') {
    return cancelAction(context, orderToken, form);
  }
  if (form !== null && form.get('intent') === 'withdraw-consent') {
    return withdrawAction(context, orderToken);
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
  if (context.api.uploadProof === undefined) throw data(null, { status: 502 });
  const res = await context.api.uploadProof(
    context.host,
    {
      orderToken,
      idempotencyKey,
      bytes: Buffer.from(await file.arrayBuffer()),
      contentType: file.type,
    },
    context.forwardedFor === undefined ? {} : { forwardedFor: context.forwardedFor },
  );
  if (res.ok) return redirect('/pesanan', 303);
  if (res.code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
  if (res.code === 'NOT_FOUND') throw data(null, { status: 404 });
  const reason = typeof res.details?.['reason'] === 'string' ? res.details['reason'] : '';
  const message =
    res.code === 'RATE_LIMITED'
      ? 'Terlalu banyak percobaan. Tunggu beberapa menit lalu coba lagi.'
      : (UPLOAD_MESSAGES[reason] ?? 'Bukti gagal dikirim. Silakan coba lagi.');
  return data({ error: message }, { status: res.status >= 400 ? res.status : 422 });
}

/** Halaman per pengunjung: jangan pernah di-cache (server.ts menolak menyimpannya). */
export function headers() {
  return { 'Cache-Control': 'no-store' };
}

export function meta() {
  return [{ title: 'Pesanan Anda' }, { name: 'robots', content: 'noindex' }];
}

const REFUND_LABEL: Record<string, string> = {
  OVERPAYMENT: 'kelebihan bayar',
  LATE_PAYMENT_UNRESERVABLE: 'stok tidak lagi tersedia',
  LATE_PAYMENT_OUT_OF_WINDOW: 'pembayaran lewat batas waktu',
  ORDER_CANCELLED: 'pesanan dibatalkan',
  LINE_CANCELLED: 'sebagian barang dibatalkan',
};

const STATUS_LABEL: Record<string, string> = {
  PLACED: 'Menunggu pembayaran',
  CONFIRMED: 'Pembayaran diterima',
  IN_FULFILLMENT: 'Sedang disiapkan',
  COMPLETED: 'Selesai',
  CANCELLED: 'Dibatalkan',
  EXPIRED: 'Kedaluwarsa',
};

function orderStatusLabel(order: GuestOrder): string {
  const pickup = order.shipping.methodType === 'PICKUP';
  if (order.status === 'PARTIALLY_FULFILLED') {
    return pickup ? 'Sebagian sudah diambil' : 'Sebagian dikirim';
  }
  if (order.status === 'FULFILLED') return pickup ? 'Sudah diambil' : 'Dikirim';
  return STATUS_LABEL[order.status] ?? order.status;
}

type Shipment = NonNullable<GuestOrder['shipments']>[number];

function shipmentLabel(s: Shipment): string {
  switch (s.status) {
    case 'DELIVERED':
      if (s.deliveryBasis === 'ASSUMED') return 'Diperkirakan sudah sampai';
      return s.deliveredOn === null ? 'Sudah sampai' : `Sudah sampai ${formatDay(s.deliveredOn)}`;
    case 'FAILED':
      return 'Pengiriman gagal';
    case 'RETURN_TO_SENDER':
      return 'Kembali ke penjual';
    default:
      return 'Dalam pengiriman';
  }
}

const PROOF_LABEL: Record<string, string> = {
  SUBMITTED: 'Sedang diperiksa',
  ACCEPTED: 'Diterima',
  REJECTED: 'Ditolak',
};

export default function OrderPage({ loaderData, actionData }: Route.ComponentProps) {
  const { order, uploadKey, placed } = loaderData;
  useEffect(() => {
    if (!placed) return;
    track(() => {
      const { subtotal, tax, pricesIncludeTax } = order.totals;
      return orderPlaced(
        order.orderNumber,
        amount(pricesIncludeTax ? subtotal : sumDecimals([subtotal, tax])),
        order.lines.map((l) => item(l.skuCode, l.productName, l.unitPrice, l.qty)),
      );
    });
  }, [placed, order.orderNumber]);
  const pay = order.payment;
  const busy = useNavigation().state !== 'idle';
  const intent = actionData !== undefined && 'intent' in actionData ? actionData.intent : undefined;
  const isCancel = intent === 'cancel';
  const isWithdraw = intent === 'withdraw-consent';
  return (
    <section className="order">
      <h1>Pesanan {order.orderNumber}</h1>
      <p>
        Status: <strong>{orderStatusLabel(order)}</strong>
      </p>
      {pay !== null && pay.status === 'UNDER_REVIEW' && (
        <p className="notice">Bukti transfer Anda sedang diperiksa toko.</p>
      )}
      {order.status === 'EXPIRED' && (
        <p className="notice">
          Batas waktu pembayaran sudah lewat.
          {pay?.latePaymentOpen === true
            ? ' Bila Anda sudah mentransfer, unggah bukti di bawah. Pesanan dipulihkan bila stok masih tersedia; bila tidak, dana dikembalikan.'
            : ''}
        </p>
      )}
      {(pay?.refunds ?? []).length > 0 && (
        <div className="refunds">
          <h2>Pengembalian dana</h2>
          <ul>
            {(pay?.refunds ?? []).map((r, i) => (
              <li key={i}>
                {formatPrice(r.amount)} — {REFUND_LABEL[r.reason] ?? 'pengembalian dana'}.{' '}
                {r.status === 'PAID'
                  ? `Sudah ditransfer${r.transferredOn ? ` ${formatDay(r.transferredOn)}` : ''}.`
                  : 'Sedang diproses. Toko akan menghubungi Anda bila membutuhkan rekening tujuan.'}
              </li>
            ))}
          </ul>
        </div>
      )}
      {pay !== null && pay.status === 'PENDING' && (
        <div className="payment">
          <h2>Cara bayar</h2>
          <p>
            Transfer <strong>{formatPrice(pay.amountDue)}</strong> sebelum{' '}
            <strong>{formatDeadline(pay.deadlineAt)}</strong> ke salah satu rekening berikut. Tulis
            berita transfer <strong>{pay.reference}</strong>.
          </p>
          <ul>
            {pay.accounts.map((a) => (
              <li key={`${a.bankName}-${a.accountNumber}`}>
                {a.bankName} — {a.accountNumber} a.n. {a.accountHolder}
              </li>
            ))}
          </ul>
          <p className="muted">
            Simpan nomor pesanan ini. Halaman ini hanya bisa dibuka dari peramban yang sama.
          </p>
        </div>
      )}
      {pay !== null && (pay.proofs ?? []).length > 0 && (
        <div className="proofs">
          <h2>Bukti transfer</h2>
          <ul>
            {(pay.proofs ?? []).map((p, i) => (
              <li key={i}>
                {formatDeadline(p.uploadedAt)} — {PROOF_LABEL[p.status] ?? p.status}
                {p.rejectReason !== null && <span className="muted"> ({p.rejectReason})</span>}
              </li>
            ))}
          </ul>
          {pay.partiallyReceived === true && (
            <p>
              Diterima {formatPrice(pay.amountReceived ?? '0')} dari {formatPrice(pay.amountDue)}.
              {pay.canUploadProof === true ? ' Transfer sisanya lalu unggah bukti baru.' : ''}
            </p>
          )}
        </div>
      )}
      {pay !== null && pay.canUploadProof === true && (
        <Form method="post" encType="multipart/form-data" className="upload-proof">
          <h2>Unggah bukti transfer</h2>
          {actionData?.error !== undefined && intent === undefined && (
            <p role="alert" className="alert">
              {actionData.error}
            </p>
          )}
          <input type="hidden" name="idempotencyKey" value={uploadKey} />
          <label>
            File (JPG, PNG, atau PDF, maks. 5 MB)
            <input
              type="file"
              name="proof"
              accept="image/jpeg,image/png,application/pdf"
              required
            />
          </label>
          <button type="submit" disabled={busy}>
            Kirim bukti
          </button>
        </Form>
      )}
      {(order.shipments ?? []).length > 0 && (
        <div className="shipments">
          <h2>Pengiriman</h2>
          <ul>
            {(order.shipments ?? []).map((s, i) => (
              <li key={i}>
                {s.courier}
                {s.trackingNumber !== null && (
                  <>
                    {' '}
                    — resi <strong>{s.trackingNumber}</strong>
                  </>
                )}{' '}
                — {shipmentLabel(s)}
              </li>
            ))}
          </ul>
        </div>
      )}
      <h2>Rincian</h2>
      <ul className="summary">
        {order.lines.map((l, i) => (
          <li key={i}>
            {l.productName} ({l.skuName}) × {l.qty} — {formatPrice(l.lineTotal)}
          </li>
        ))}
      </ul>
      <dl className="totals">
        <dt>Subtotal</dt>
        <dd>{formatPrice(order.totals.subtotal)}</dd>
        <dt>Ongkir ({order.shipping.name})</dt>
        <dd>{formatPrice(order.totals.shipping)}</dd>
        <dt>{order.totals.pricesIncludeTax ? 'Pajak (termasuk harga)' : 'Pajak'}</dt>
        <dd>{formatPrice(order.totals.tax)}</dd>
        <dt>Total</dt>
        <dd>
          <strong>{formatPrice(order.totals.total)}</strong>
        </dd>
      </dl>
      <h2>Pembeli</h2>
      <p>
        {order.customer.fullName} · {order.customer.email} · {order.customer.phone}
      </p>
      {order.shipping.city !== null && (
        <p>
          Dikirim ke {order.shipping.city}, {order.shipping.province}
        </p>
      )}
      {order.shipping.pickupNote !== null && <p>Ambil di: {order.shipping.pickupNote}</p>}
      {order.canCancel === true && (
        <Form method="post" className="cancel-order">
          <h2>Batalkan pesanan</h2>
          {actionData?.error !== undefined && isCancel && (
            <p role="alert" className="alert" id="cancel-error">
              {actionData.error}
            </p>
          )}
          <input type="hidden" name="intent" value="cancel" />
          <label>
            <input
              type="checkbox"
              name="confirm"
              value="yes"
              required
              {...(actionData?.error !== undefined && isCancel
                ? { 'aria-invalid': true, 'aria-describedby': 'cancel-error' }
                : {})}
            />{' '}
            Saya ingin membatalkan pesanan ini. Dana yang sudah diterima toko akan dikembalikan.
          </label>
          <button type="submit" disabled={busy}>
            Batalkan pesanan
          </button>
        </Form>
      )}
      {order.trackingConsent === 'GRANTED' && (
        // Dokumen dimuat ulang, supaya browser ini membaca lagi pilihannya dan berhenti melacak.
        <Form method="post" reloadDocument id="privasi-pesanan" onSubmit={() => pause()}>
          <h2>Privasi pesanan ini</h2>
          {isWithdraw && (
            <p role="alert" className="alert">
              {actionData?.error}
            </p>
          )}
          <p>
            Anda menyetujui pelacakan saat memesan. Bila ditarik, pesanan ini dan pesanan lain dari
            browser yang sama tidak lagi dikirim ke layanan analytics dan iklan. Data yang sudah
            terkirim tidak dapat ditarik kembali.
          </p>
          <input type="hidden" name="intent" value="withdraw-consent" />
          <button type="submit" disabled={busy}>
            Tarik persetujuan
          </button>
        </Form>
      )}
      {order.trackingConsent === 'WITHDRAWN' && (
        <div id="privasi-pesanan">
          <h2>Privasi pesanan ini</h2>
          <p>
            Persetujuan pelacakan sudah ditarik. Pesanan ini tidak dikirim lagi ke layanan lain.
          </p>
        </div>
      )}
      <p>
        <Link to="/">Kembali belanja</Link>
      </p>
    </section>
  );
}
