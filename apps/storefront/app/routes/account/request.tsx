/**
 * `/akun/daftar` dan `/akun/lupa-password` — satu permintaan tautan untuk keduanya (kontrak
 * R1a `18` §3.1). Jawabannya sama untuk setiap email [K].
 */
import { randomUUID } from 'node:crypto';
import { Form, Link, data, useLocation, useNavigation } from 'react-router';
import { Captcha, ErrorAlert, Field } from '../../account-ui';
import { accountError, callOptions, captchaSiteKey, failedStatus } from '../../lib/account.server';
import { strField } from '../../lib/checkout.server';
import type { Route } from './+types/request';

export async function action({ context, request }: Route.ActionArgs) {
  const form = await request.formData();
  const email = strField(form, 'email');
  const res = await context.api.call<{ sent: true }>(
    context.host,
    'account.requestAccess',
    { email, captchaToken: strField(form, 'captchaToken') },
    callOptions(context, request),
  );
  if (res.ok) {
    return data({ sent: true, email, error: undefined, siteKey: null, attempt: '' });
  }
  return data(
    {
      sent: false,
      email,
      error: accountError(res),
      siteKey: captchaSiteKey(res, form),
      attempt: randomUUID(),
    },
    { status: failedStatus(res) },
  );
}

export function headers() {
  return { 'Cache-Control': 'no-store' };
}

export function meta({ location }: Route.MetaArgs) {
  const title = location.pathname.includes('daftar') ? 'Daftar' : 'Lupa password';
  return [{ title }, { name: 'robots', content: 'noindex' }];
}

export default function RequestAccess({ actionData }: Route.ComponentProps) {
  const register = useLocation().pathname.includes('daftar');
  const busy = useNavigation().state !== 'idle';
  const error = actionData?.error;
  return (
    <section className="account">
      <h1>{register ? 'Daftar' : 'Lupa password'}</h1>
      {actionData?.sent === true ? (
        <p role="status">Kami mengirim tautan ke email itu. Periksa kotak masuk dan spam.</p>
      ) : (
        <>
          <p>
            {register
              ? 'Isi email Anda. Password dibuat sesudah Anda membuka tautan yang kami kirim.'
              : 'Isi email akun Anda. Kami mengirim tautan untuk membuat password baru.'}
          </p>
          <ErrorAlert error={error} />
          <Form method="post">
            <Field
              label="Email"
              name="email"
              type="email"
              autoComplete="email"
              maxLength={254}
              required
              error={error}
              defaultValue={actionData?.email ?? ''}
            />
            <Captcha
              siteKey={actionData?.siteKey ?? null}
              resetKey={actionData?.attempt ?? ''}
              error={error}
            />
            <button type="submit" disabled={busy}>
              Kirim tautan
            </button>
          </Form>
        </>
      )}
      <p>
        <Link to="/akun/masuk">Kembali ke halaman masuk</Link>
      </p>
    </section>
  );
}
