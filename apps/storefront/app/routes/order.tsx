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
import { data } from 'react-router';
import { EVENT_COOKIE, ORDER_COOKIE, clearCookie, readOrderEvent, readToken } from '../lib/cookies';
import { orderAction } from '../lib/order.server';
import { OrderView } from '../order-view';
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

export async function action({ context, request }: Route.ActionArgs) {
  const orderToken = readToken(request, ORDER_COOKIE);
  if (orderToken === null) throw data(null, { status: 404 });
  const options = context.forwardedFor === undefined ? {} : { forwardedFor: context.forwardedFor };
  return orderAction(request, {
    cancelProcedure: 'order.cancel',
    withdrawProcedure: 'consent.withdrawForOrder',
    back: '/pesanan',
    call: (procedure) => context.api.call(context.host, procedure, { orderToken }, options),
    upload: (file) => {
      if (context.api.uploadProof === undefined) throw data(null, { status: 502 });
      return context.api.uploadProof(context.host, { orderToken, ...file }, options);
    },
  });
}

/** Halaman per pengunjung: jangan pernah di-cache (server.ts menolak menyimpannya). */
export function headers() {
  return { 'Cache-Control': 'no-store' };
}

export function meta() {
  return [{ title: 'Pesanan Anda' }, { name: 'robots', content: 'noindex' }];
}

export default function OrderPage({ loaderData, actionData }: Route.ComponentProps) {
  return <OrderView {...loaderData} account={false} actionData={actionData} />;
}
