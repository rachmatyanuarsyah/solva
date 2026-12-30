/**
 * `/akun/pesanan` — daftar pesanan akun di toko ini, 20 per halaman, dan klaim pesanan tamu
 * dengan email yang sama (kontrak R1a `18` §6.2–6.3). Klaim tidak otomatis.
 */
import { Form, Link, data, redirect, useNavigation } from 'react-router';
import {
  callOptions,
  checkSession,
  customerQuery,
  requireSession,
  unavailable,
} from '../../lib/account.server';
import { formatDeadline, formatPrice } from '../../lib/format';
import type { AccountOrderSummary } from '../../lib/types';
import { orderStatusLabel } from '../../order-view';
import type { Route } from './+types/orders';

export async function loader({ context, request }: Route.LoaderArgs) {
  const raw = new URL(request.url).searchParams.get('halaman') ?? '';
  const page = /^[1-9]\d{0,2}$/.test(raw) ? Number(raw) : 1;
  const session = requireSession(context, request, '/akun/pesanan');
  const res = await context.api.call<{
    orders: AccountOrderSummary[];
    page: number;
    hasNext: boolean;
  }>(context.host, 'account.order.list', { page }, callOptions(context, request, session));
  checkSession(context, res, '/akun/pesanan');
  if (!res.ok) unavailable(res.code);
  const claimable = await customerQuery<AccountOrderSummary[]>(
    context,
    request,
    'account.order.claimable',
    '/akun/pesanan',
  );
  return { ...res.data, claimable };
}

export async function action({ context, request }: Route.ActionArgs) {
  const session = requireSession(context, request, '/akun/pesanan');
  const form = await request.formData();
  const orderNumbers = form.getAll('orderNumber').filter((x): x is string => typeof x === 'string');
  if (orderNumbers.length === 0) {
    return data({ error: 'Pilih minimal satu pesanan.' }, { status: 422 });
  }
  const res = await context.api.call<{ claimed: number }>(
    context.host,
    'account.order.claim',
    { orderNumbers },
    callOptions(context, request, session),
  );
  checkSession(context, res, '/akun/pesanan');
  if (res.ok) return redirect('/akun/pesanan', 303);
  if (res.code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
  return data(
    {
      error:
        res.code === 'RATE_LIMITED'
          ? 'Terlalu banyak percobaan. Tunggu beberapa menit lalu coba lagi.'
          : 'Pesanan gagal ditambahkan. Silakan coba lagi.',
    },
    { status: res.status >= 400 && res.status < 500 ? res.status : 502 },
  );
}

export function headers() {
  return { 'Cache-Control': 'no-store' };
}

export function meta() {
  return [{ title: 'Pesanan' }, { name: 'robots', content: 'noindex' }];
}

const summaryText = (o: AccountOrderSummary): string =>
  `${o.placedAt === null ? '' : formatDeadline(o.placedAt)} · ${formatPrice(o.total)}`;

export default function AccountOrders({ loaderData, actionData }: Route.ComponentProps) {
  const { orders, page, hasNext, claimable } = loaderData;
  const busy = useNavigation().state !== 'idle';
  return (
    <section className="account">
      <h1>Pesanan</h1>
      {orders.length === 0 ? (
        <p>Belum ada pesanan di akun ini.</p>
      ) : (
        <ul className="addresses">
          {orders.map((o) => (
            <li key={o.orderNumber}>
              <Link to={`/akun/pesanan/${encodeURIComponent(o.orderNumber)}`}>{o.orderNumber}</Link>{' '}
              — {orderStatusLabel({ status: o.status, shipping: { methodType: o.methodType } })}
              <br />
              <span className="muted">{summaryText(o)}</span>
            </li>
          ))}
        </ul>
      )}
      {(page > 1 || hasNext) && (
        <p>
          {page > 1 && <Link to={`/akun/pesanan?halaman=${String(page - 1)}`}>Sebelumnya</Link>}
          {page > 1 && hasNext && ' · '}
          {hasNext && <Link to={`/akun/pesanan?halaman=${String(page + 1)}`}>Berikutnya</Link>}
        </p>
      )}
      {claimable.length > 0 && (
        <Form method="post">
          <h2>Ada pesanan tamu dengan email ini</h2>
          <p className="muted">
            Pilih pesanan yang memang Anda buat. Pesanan yang tidak Anda kenali biarkan saja.
          </p>
          {actionData?.error !== undefined && (
            <p role="alert" className="alert">
              {actionData.error}
            </p>
          )}
          <ul className="addresses">
            {claimable.map((o) => (
              <li key={o.orderNumber}>
                <label>
                  <input type="checkbox" name="orderNumber" value={o.orderNumber} /> {o.orderNumber}
                  <br />
                  <span className="muted">{summaryText(o)}</span>
                </label>
              </li>
            ))}
          </ul>
          <button type="submit" disabled={busy}>
            Tambahkan ke akun
          </button>
        </Form>
      )}
      <p>
        <Link to="/akun">Kembali ke akun</Link>
      </p>
    </section>
  );
}
