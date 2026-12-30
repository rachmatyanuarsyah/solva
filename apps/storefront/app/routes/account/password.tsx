/**
 * `/akun/password` — buat password sesudah email terbukti: aktivasi atau atur ulang (kontrak
 * R1a `18` §3). Token hanya di cookie; form membawa id permintaan. Tanpa pelacak, dan form
 * memuat ulang dokumen (§8 [K]).
 */
import { Form, data, redirect, useNavigation } from 'react-router';
import { LinkGone } from '../../account-link-gone';
import { ErrorAlert, Field } from '../../account-ui';
import {
  accountError,
  callOptions,
  failedStatus,
  signedInHeaders,
  unavailable,
} from '../../lib/account.server';
import { strField } from '../../lib/checkout.server';
import {
  ACCESS_COOKIE,
  CART_COOKIE,
  clearCookie,
  eventCookie,
  readToken,
  tracksEvents,
} from '../../lib/cookies';
import type { AccessInfo } from '../../lib/types';
import type { Route } from './+types/password';

/** `same-origin`, bukan `no-referrer`: form perlu `Origin` untuk pemeriksaan CSRF (§3.2). */
const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin' };

function gone(secure: boolean) {
  return data(null, {
    status: 404,
    headers: { ...HEADERS, 'set-cookie': clearCookie(ACCESS_COOKIE, secure, '/akun') },
  });
}

export async function loader({ context, request }: Route.LoaderArgs) {
  const token = readToken(request, ACCESS_COOKIE);
  if (token === null) throw data(null, { status: 404, headers: HEADERS });
  const res = await context.api.call<AccessInfo>(
    context.host,
    'account.accessInfo',
    { token },
    callOptions(context, request),
  );
  if (res.ok) return res.data;
  if (res.code === 'NOT_FOUND') throw gone(context.secureCookies);
  unavailable(res.code);
}

export async function action({ context, request }: Route.ActionArgs) {
  const token = readToken(request, ACCESS_COOKIE);
  if (token === null) throw data(null, { status: 404, headers: HEADERS });
  const form = await request.formData();
  const password = form.get('password');
  const cartToken = readToken(request, CART_COOKIE);
  const fullName = strField(form, 'fullName');
  const phone = strField(form, 'phone');
  const res = await context.api.call<{
    sessionToken: string;
    cartDropped: number;
    activated: boolean;
  }>(
    context.host,
    'account.setPassword',
    {
      token,
      requestId: strField(form, 'requestId'),
      password: typeof password === 'string' ? password : '',
      fullName,
      phone,
      ...(cartToken === null ? {} : { cartToken }),
    },
    callOptions(context, request),
  );
  if (res.ok) {
    const headers = signedInHeaders(context, request, res.data);
    headers.append('set-cookie', clearCookie(ACCESS_COOKIE, context.secureCookies, '/akun'));
    // `sign_up` hanya sesudah aktivasi, dan hanya bila disetujui (`18` §8).
    if (res.data.activated && tracksEvents(request)) {
      headers.append('set-cookie', eventCookie('u', context.secureCookies));
    }
    return redirect('/akun', { status: 303, headers });
  }
  if (res.code === 'NOT_FOUND') throw gone(context.secureCookies);
  return data({ fullName, phone, error: accountError(res) }, { status: failedStatus(res) });
}

export function headers() {
  return HEADERS;
}

export function meta() {
  return [{ title: 'Buat password' }, { name: 'robots', content: 'noindex' }];
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  return <LinkGone error={error} />;
}

export default function SetPassword({ loaderData, actionData }: Route.ComponentProps) {
  const busy = useNavigation().state !== 'idle';
  const error = actionData?.error;
  const activate = loaderData.purpose === 'ACTIVATE';
  return (
    <section className="account">
      <h1>{activate ? 'Aktifkan akun' : 'Buat password baru'}</h1>
      <p>
        Email: <strong>{loaderData.email}</strong>
      </p>
      <ErrorAlert error={error} />
      <Form method="post" reloadDocument>
        <input type="hidden" name="requestId" value={loaderData.requestId} />
        <input type="hidden" name="username" autoComplete="username" value={loaderData.email} />
        {activate && (
          <>
            <Field
              label="Nama lengkap"
              name="fullName"
              autoComplete="name"
              maxLength={120}
              required
              error={error}
              defaultValue={actionData?.fullName ?? ''}
            />
            <Field
              label="Nomor HP"
              name="phone"
              type="tel"
              autoComplete="tel"
              maxLength={20}
              required
              error={error}
              defaultValue={actionData?.phone ?? ''}
            />
          </>
        )}
        <Field
          label="Password baru (10–128 karakter)"
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={10}
          maxLength={128}
          required
          error={error}
        />
        <button type="submit" disabled={busy}>
          {activate ? 'Aktifkan akun' : 'Simpan password'}
        </button>
      </Form>
    </section>
  );
}
