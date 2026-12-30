/** `/akun/profil` — nama, telepon, dan ganti password (kontrak R1a `18` §0, §4). */
import { Form, Link, data, redirect, useLocation, useNavigation } from 'react-router';
import { ErrorAlert, Field } from '../../account-ui';
import {
  accountError,
  callOptions,
  checkSession,
  customerQuery,
  failedStatus,
  requireSession,
} from '../../lib/account.server';
import { strField } from '../../lib/checkout.server';
import type { CustomerProfile } from '../../lib/types';
import type { Route } from './+types/profile';

export async function loader({ context, request }: Route.LoaderArgs) {
  const profile = await customerQuery<CustomerProfile>(context, request, 'account.me', '/akun');
  const saved = new URL(request.url).searchParams.get('tersimpan');
  return { profile, saved };
}

export async function action({ context, request }: Route.ActionArgs) {
  const session = requireSession(context, request);
  const form = await request.formData();
  const intent = strField(form, 'intent') === 'password' ? 'password' : 'profile';
  const raw = (name: string): string => {
    const v = form.get(name);
    return typeof v === 'string' ? v : '';
  };
  const res = await context.api.call(
    context.host,
    intent === 'password' ? 'account.changePassword' : 'account.updateProfile',
    intent === 'password'
      ? { oldPassword: raw('oldPassword'), newPassword: raw('newPassword') }
      : { fullName: strField(form, 'fullName'), phone: strField(form, 'phone') },
    callOptions(context, request, session),
  );
  checkSession(context, res);
  if (res.ok) return redirect(`/akun/profil?tersimpan=${intent}`, 303);
  return data({ intent, error: accountError(res) }, { status: failedStatus(res) });
}

export function headers() {
  return { 'Cache-Control': 'no-store' };
}

export function meta() {
  return [{ title: 'Profil' }, { name: 'robots', content: 'noindex' }];
}

export default function Profile({ loaderData, actionData }: Route.ComponentProps) {
  const { profile, saved } = loaderData;
  const busy = useNavigation().state !== 'idle';
  // Isian password dikosongkan sesudah berhasil diganti (navigasi klien mempertahankan DOM).
  const { key } = useLocation();
  const profileError = actionData?.intent === 'profile' ? actionData.error : undefined;
  const passwordError = actionData?.intent === 'password' ? actionData.error : undefined;
  return (
    <section className="account">
      <h1>Profil</h1>
      {actionData === undefined && saved !== null && (
        <p role="status">{saved === 'password' ? 'Password diganti.' : 'Profil tersimpan.'}</p>
      )}
      <p>
        Email: <strong>{profile.email}</strong>
      </p>
      <ErrorAlert error={profileError} />
      <Form method="post">
        <input type="hidden" name="intent" value="profile" />
        <Field
          label="Nama lengkap"
          name="fullName"
          autoComplete="name"
          maxLength={120}
          required
          error={profileError}
          defaultValue={profile.fullName}
        />
        <Field
          label="Nomor HP"
          name="phone"
          type="tel"
          autoComplete="tel"
          maxLength={20}
          required
          error={profileError}
          defaultValue={profile.phone ?? ''}
        />
        <button type="submit" disabled={busy}>
          Simpan profil
        </button>
      </Form>
      <h2>Ganti password</h2>
      <ErrorAlert error={passwordError} />
      <Form method="post" key={saved === null ? 'password' : key}>
        <input type="hidden" name="intent" value="password" />
        <input type="hidden" name="username" autoComplete="username" value={profile.email} />
        <Field
          label="Password lama"
          name="oldPassword"
          type="password"
          autoComplete="current-password"
          maxLength={128}
          required
          error={passwordError}
        />
        <Field
          label="Password baru (10–128 karakter)"
          name="newPassword"
          type="password"
          autoComplete="new-password"
          minLength={10}
          maxLength={128}
          required
          error={passwordError}
        />
        <button type="submit" disabled={busy}>
          Ganti password
        </button>
      </Form>
      <p>
        <Link to="/akun">Kembali ke akun</Link>
      </p>
    </section>
  );
}
