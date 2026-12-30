/** `/akun/alamat` — alamat tersimpan (kontrak R1a `18` §2, AT-ACC-08). */
import { Form, Link, data, redirect, useNavigation } from 'react-router';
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
import type { SavedAddress } from '../../lib/types';
import type { Route } from './+types/addresses';

const ADDRESS_MAX = 10;

const FIELDS = [
  ['recipientName', 'Nama penerima', 'name', 120, true],
  ['phone', 'HP penerima', 'tel', 20, true],
  ['line1', 'Alamat', 'address-line1', 200, true],
  ['line2', 'Alamat (lanjutan, opsional)', 'address-line2', 200, false],
  ['district', 'Kecamatan', 'address-level3', 100, true],
  ['city', 'Kota/Kabupaten', 'address-level2', 100, true],
  ['province', 'Provinsi', 'address-level1', 100, true],
  ['postalCode', 'Kode pos', 'postal-code', 5, true],
  ['note', 'Catatan untuk kurir (opsional)', 'off', 500, false],
] as const;

export async function loader({ context, request }: Route.LoaderArgs) {
  const addresses = await customerQuery<SavedAddress[]>(
    context,
    request,
    'account.address.list',
    '/akun',
  );
  const editing = new URL(request.url).searchParams.get('ubah');
  return { addresses, editing };
}

export async function action({ context, request }: Route.ActionArgs) {
  const session = requireSession(context, request);
  const form = await request.formData();
  const id = strField(form, 'id');
  const remove = strField(form, 'intent') === 'delete';
  const values: Record<string, string> = Object.fromEntries(
    [...form.entries()].filter((e): e is [string, string] => typeof e[1] === 'string'),
  );
  const res = await context.api.call(
    context.host,
    remove ? 'account.address.delete' : 'account.address.save',
    remove
      ? { id }
      : {
          id,
          label: strField(form, 'label'),
          isDefault: form.get('isDefault') !== null,
          address: Object.fromEntries(
            FIELDS.map(([name]) => [name, strField(form, `address.${name}`)]),
          ),
        },
    callOptions(context, request, session),
  );
  checkSession(context, res);
  if (res.ok) return redirect('/akun/alamat', 303);
  return data({ values, error: accountError(res) }, { status: failedStatus(res) });
}

export function headers() {
  return { 'Cache-Control': 'no-store' };
}

export function meta() {
  return [{ title: 'Alamat tersimpan' }, { name: 'robots', content: 'noindex' }];
}

export default function Addresses({ loaderData, actionData }: Route.ComponentProps) {
  const { addresses } = loaderData;
  const busy = useNavigation().state !== 'idle';
  const error = actionData?.error;
  const values = actionData?.values;
  const editId = values?.['id'] ?? loaderData.editing;
  const current = addresses.find((a) => a.id === editId);
  const value = (name: string, saved: string | null | undefined): string =>
    values?.[name] ?? saved ?? '';
  return (
    <section className="account">
      <h1>Alamat tersimpan</h1>
      <ErrorAlert error={error} />
      {addresses.length === 0 ? (
        <p>Belum ada alamat tersimpan.</p>
      ) : (
        <ul className="addresses">
          {addresses.map((a) => (
            <li key={a.id}>
              <strong>{a.label}</strong>
              {a.isDefault && <span className="muted"> (utama)</span>}
              <br />
              {a.recipientName}, {a.phone}
              <br />
              {[a.line1, a.line2, a.district, a.city, a.province, a.postalCode]
                .filter(Boolean)
                .join(', ')}
              <br />
              <Link to={`/akun/alamat?ubah=${a.id}`}>Ubah</Link>
              <Form method="post">
                <input type="hidden" name="intent" value="delete" />
                <input type="hidden" name="id" value={a.id} />
                <button type="submit" disabled={busy} aria-label={`Hapus alamat ${a.label}`}>
                  Hapus
                </button>
              </Form>
            </li>
          ))}
        </ul>
      )}
      {current === undefined && addresses.length >= ADDRESS_MAX ? (
        <p>Sudah {ADDRESS_MAX} alamat. Hapus satu untuk menambah yang baru.</p>
      ) : (
        <>
          <h2>{current === undefined ? 'Tambah alamat' : `Ubah alamat ${current.label}`}</h2>
          <Form method="post" key={current?.id ?? `baru-${String(addresses.length)}`}>
            <input type="hidden" name="id" value={current?.id ?? ''} />
            <Field
              label="Label (mis. Rumah)"
              name="label"
              maxLength={40}
              required
              error={error}
              defaultValue={value('label', current?.label)}
            />
            {FIELDS.map(([name, label, auto, max, required]) => (
              <Field
                key={name}
                label={label}
                name={`address.${name}`}
                autoComplete={auto}
                maxLength={max}
                required={required}
                error={error}
                defaultValue={value(`address.${name}`, current?.[name])}
              />
            ))}
            <label className="radio">
              <input type="checkbox" name="isDefault" defaultChecked={current?.isDefault} />
              Jadikan alamat utama
            </label>
            <button type="submit" disabled={busy}>
              Simpan alamat
            </button>
          </Form>
        </>
      )}
      <p>
        <Link to="/akun">Kembali ke akun</Link>
      </p>
    </section>
  );
}
