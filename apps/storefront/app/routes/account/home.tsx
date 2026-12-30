/** `/akun` — ringkasan akun dan keluar (kontrak R1a `18` §4, SCR-009). */
import { useEffect } from 'react';
import { Form, Link, data, redirect } from 'react-router';
import {
  callOptions,
  customerQuery,
  readCartNotice,
  sessionToken,
  unavailable,
} from '../../lib/account.server';
import {
  CART_NOTICE_COOKIE,
  EVENT_COOKIE,
  ORDER_COOKIE,
  clearCookie,
  customerCookie,
  readCookie,
  readSignUpEvent,
} from '../../lib/cookies';
import { signUp } from '../../lib/events';
import { track } from '../../lib/tracker';
import type { CustomerProfile } from '../../lib/types';
import type { Route } from './+types/home';

export async function loader({ context, request }: Route.LoaderArgs) {
  const profile = await customerQuery<CustomerProfile>(context, request, 'account.me', '/akun');
  const dropped = readCartNotice(request);
  // Ditulis sekali sesudah aktivasi (`18` §8); dibaca dan dihapus di sini.
  const signedUp = readSignUpEvent(request);
  const headers = new Headers();
  if (readCookie(request, CART_NOTICE_COOKIE) !== null) {
    headers.append('set-cookie', clearCookie(CART_NOTICE_COOKIE, context.secureCookies));
  }
  if (signedUp) headers.append('set-cookie', clearCookie(EVENT_COOKIE, context.secureCookies));
  return data({ profile, dropped, signedUp }, { headers });
}

export async function action({ context, request }: Route.ActionArgs) {
  // Tanpa cookie sesi (tab lama di perangkat bersama) keluar tetap membersihkan cookie (§4).
  const session = sessionToken(context, request);
  if (session !== null) {
    const res = await context.api.call(
      context.host,
      'account.logout',
      {},
      callOptions(context, request, session),
    );
    // Sesi yang sudah tidak sah dianggap sudah keluar; gangguan lain tidak boleh menghapus
    // cookie sementara sesinya masih hidup.
    if (!res.ok && res.code !== 'UNAUTHORIZED') unavailable(res.code);
  }
  const headers = new Headers({ 'cache-control': 'no-store' });
  headers.append(
    'set-cookie',
    clearCookie(customerCookie(context.secureCookies), context.secureCookies),
  );
  // Pesanan tidak boleh tetap terbuka di perangkat bersama (§4).
  headers.append('set-cookie', clearCookie(ORDER_COOKIE, context.secureCookies));
  return redirect('/akun/masuk', { status: 303, headers });
}

export function headers() {
  return { 'Cache-Control': 'no-store' };
}

export function meta() {
  return [{ title: 'Akun' }, { name: 'robots', content: 'noindex' }];
}

export default function AccountHome({ loaderData }: Route.ComponentProps) {
  const { profile, dropped, signedUp } = loaderData;
  useEffect(() => {
    if (signedUp) track(() => signUp());
  }, [signedUp]);
  return (
    <section className="account">
      <h1>Akun</h1>
      {dropped > 0 && (
        <p role="status" className="alert">
          Keranjang sudah penuh: {dropped} produk tidak dipindahkan.
        </p>
      )}
      <p>
        {profile.fullName}
        <br />
        <span className="muted">{profile.email}</span>
      </p>
      <ul>
        <li>
          <Link to="/akun/pesanan">Pesanan</Link>
        </li>
        <li>
          <Link to="/akun/profil">Profil dan password</Link>
        </li>
        <li>
          <Link to="/akun/alamat">Alamat tersimpan</Link>
        </li>
        <li>
          <Link to="/keranjang">Keranjang</Link>
        </li>
      </ul>
      <Form method="post">
        <button type="submit">Keluar</button>
      </Form>
    </section>
  );
}
