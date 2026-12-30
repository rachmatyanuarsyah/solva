/** `/akun/masuk` (kontrak R1a `18` §4, §9). */
import { randomUUID } from 'node:crypto';
import { Form, Link, data, redirect, useNavigation } from 'react-router';
import { Captcha, ErrorAlert, Field } from '../../account-ui';
import {
  accountError,
  callOptions,
  captchaSiteKey,
  failedStatus,
  nextPath,
  sessionToken,
  signedInHeaders,
} from '../../lib/account.server';
import { strField } from '../../lib/checkout.server';
import { CART_COOKIE, readToken } from '../../lib/cookies';
import type { Route } from './+types/login';

export function loader({ context, request }: Route.LoaderArgs) {
  const next = nextPath(new URL(request.url).searchParams.get('lanjut'));
  if (sessionToken(context, request) !== null) throw redirect(next, 303);
  return { next };
}

export async function action({ context, request }: Route.ActionArgs) {
  const form = await request.formData();
  const email = strField(form, 'email');
  const password = form.get('password');
  const cartToken = readToken(request, CART_COOKIE);
  const res = await context.api.call<{ sessionToken: string; cartDropped: number }>(
    context.host,
    'account.login',
    {
      email,
      password: typeof password === 'string' ? password : '',
      captchaToken: strField(form, 'captchaToken'),
      ...(cartToken === null ? {} : { cartToken }),
    },
    callOptions(context, request),
  );
  if (res.ok) {
    return redirect(nextPath(new URL(request.url).searchParams.get('lanjut')), {
      status: 303,
      headers: signedInHeaders(context, request, res.data),
    });
  }
  return data(
    {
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

export function meta() {
  return [{ title: 'Masuk' }, { name: 'robots', content: 'noindex' }];
}

export default function Login({ loaderData, actionData }: Route.ComponentProps) {
  const busy = useNavigation().state !== 'idle';
  const error = actionData?.error;
  return (
    <section className="account">
      <h1>Masuk</h1>
      <ErrorAlert error={error} />
      <Form method="post" action={`/akun/masuk?lanjut=${encodeURIComponent(loaderData.next)}`}>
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
        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete="current-password"
          maxLength={128}
          required
          error={error}
        />
        <Captcha
          siteKey={actionData?.siteKey ?? null}
          resetKey={actionData?.attempt ?? ''}
          error={error}
        />
        <button type="submit" disabled={busy}>
          Masuk
        </button>
      </Form>
      <p>
        <Link to="/akun/lupa-password">Lupa password</Link>
      </p>
      <p>
        Belum punya akun? <Link to="/akun/daftar">Daftar</Link>
      </p>
    </section>
  );
}
