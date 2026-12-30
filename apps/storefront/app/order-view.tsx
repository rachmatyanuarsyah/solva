/** Rincian satu pesanan: sama untuk `/pesanan` dan `/akun/pesanan/<nomor>` (`18` §6.2). */
import { useEffect } from 'react';
import { Form, Link, useNavigation } from 'react-router';
import { amount, item, orderPlaced } from './lib/events';
import { formatDay, formatDeadline, formatPrice, sumDecimals } from './lib/format';
import { pause, track } from './lib/tracker';
import type { GuestOrder } from './lib/types';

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

export function orderStatusLabel(order: {
  status: string;
  shipping: { methodType: string };
}): string {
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

export function OrderView({
  order,
  uploadKey,
  placed,
  account,
  actionData,
}: {
  order: GuestOrder;
  uploadKey: string;
  placed: boolean;
  /** Dibuka dari akun: tidak terikat satu peramban. */
  account: boolean;
  actionData: { error?: string; intent?: 'cancel' | 'withdraw-consent' } | undefined;
}) {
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
  const intent = actionData?.intent;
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
          {!account && (
            <p className="muted">
              Simpan nomor pesanan ini. Halaman ini hanya bisa dibuka dari peramban yang sama.
            </p>
          )}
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
        {account && (
          <>
            <Link to="/akun/pesanan">Semua pesanan</Link> ·{' '}
          </>
        )}
        <Link to="/">Kembali belanja</Link>
      </p>
    </section>
  );
}
