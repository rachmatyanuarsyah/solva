/**
 * `/akun/pesanan/<nomor>` — rincian pesanan milik akun (kontrak R1a `18` §6.2): status,
 * instruksi bayar, unggah bukti, batal, pengiriman, refund, dan privasi. Order akun lain,
 * toko lain, dan nomor acak mendapat 404 yang sama.
 */
import { randomUUID } from 'node:crypto';
import { data } from 'react-router';
import { callOptions, checkSession, requireSession, unavailable } from '../../lib/account.server';
import { EVENT_COOKIE, clearCookie, readCookie, readOrderEvent } from '../../lib/cookies';
import { orderAction } from '../../lib/order.server';
import type { GuestOrder } from '../../lib/types';
import { OrderView } from '../../order-view';
import type { Route } from './+types/order';

/** Penanda sekali pakai: "Simpan alamat ini" tidak dapat dilakukan karena sudah 10 alamat. */
const ADDRESS_FULL_COOKIE = 'solva_addr_full';

export async function loader({ context, request, params }: Route.LoaderArgs) {
  const session = requireSession(context, request, '/akun/pesanan');
  const res = await context.api.call<GuestOrder>(
    context.host,
    'account.order.view',
    { orderNumber: params.number },
    callOptions(context, request, session),
  );
  checkSession(context, res, '/akun/pesanan');
  if (!res.ok) unavailable(res.code);
  const placed = readOrderEvent(request) === res.data.orderNumber;
  const addressFull = readCookie(request, ADDRESS_FULL_COOKIE) === '1';
  const headers = new Headers();
  if (placed) headers.append('set-cookie', clearCookie(EVENT_COOKIE, context.secureCookies));
  if (addressFull) {
    headers.append('set-cookie', clearCookie(ADDRESS_FULL_COOKIE, context.secureCookies));
  }
  return data({ order: res.data, uploadKey: randomUUID(), placed, addressFull }, { headers });
}

export async function action({ context, request, params }: Route.ActionArgs) {
  const session = requireSession(context, request, '/akun/pesanan');
  const options = callOptions(context, request, session);
  const orderNumber = params.number;
  return orderAction(request, {
    cancelProcedure: 'account.order.cancel',
    withdrawProcedure: 'account.order.withdrawConsent',
    back: `/akun/pesanan/${encodeURIComponent(orderNumber)}`,
    call: async (procedure) => {
      const res = await context.api.call<never>(context.host, procedure, { orderNumber }, options);
      checkSession(context, res, '/akun/pesanan');
      return res;
    },
    upload: async (file) => {
      if (context.api.uploadProof === undefined) throw data(null, { status: 502 });
      const res = await context.api.uploadProof(context.host, { orderNumber, ...file }, options);
      checkSession(context, res, '/akun/pesanan');
      return res;
    },
  });
}

export function headers() {
  return { 'Cache-Control': 'no-store' };
}

export function meta() {
  return [{ title: 'Pesanan Anda' }, { name: 'robots', content: 'noindex' }];
}

export default function AccountOrder({ loaderData, actionData }: Route.ComponentProps) {
  const { addressFull, ...order } = loaderData;
  return (
    <>
      {addressFull && (
        <p role="status" className="alert">
          Pesanan dibuat, tetapi alamat tidak disimpan: sudah ada 10 alamat.
        </p>
      )}
      <OrderView {...order} account actionData={actionData} />
    </>
  );
}
