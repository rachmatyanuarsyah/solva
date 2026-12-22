/**
 * Status pesanan tamu (`/pesanan`) — kontrak R1a `09` §3.1 `order.view`, §5 (S4b).
 *
 * Token order hanya di cookie `httpOnly` (Path=/pesanan), tidak di URL. Data pembeli
 * dimasking oleh API. Token tidak ada/salah/dicabut/kedaluwarsa → 404 yang sama.
 */
import { Link, data } from 'react-router';
import { ORDER_COOKIE, readToken } from '../lib/cookies';
import { formatDeadline, formatPrice } from '../lib/format';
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
  return { order: res.data };
}

/** Halaman per pengunjung: jangan pernah di-cache (server.ts menolak menyimpannya). */
export function headers() {
  return { 'Cache-Control': 'no-store' };
}

export function meta() {
  return [{ title: 'Pesanan Anda' }, { name: 'robots', content: 'noindex' }];
}

const STATUS_LABEL: Record<string, string> = {
  PLACED: 'Menunggu pembayaran',
  CONFIRMED: 'Pembayaran diterima',
  CANCELLED: 'Dibatalkan',
  EXPIRED: 'Kedaluwarsa',
};

export default function OrderPage({ loaderData }: Route.ComponentProps) {
  const { order } = loaderData;
  const pay = order.payment;
  return (
    <section className="order">
      <h1>Pesanan {order.orderNumber}</h1>
      <p>
        Status: <strong>{STATUS_LABEL[order.status] ?? order.status}</strong>
      </p>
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
      <p>
        <Link to="/">Kembali belanja</Link>
      </p>
    </section>
  );
}
