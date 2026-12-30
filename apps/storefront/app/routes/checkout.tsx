/**
 * Checkout (`/checkout`) — kontrak R1a `09` §3.1, §4, §5 (S4b).
 *
 * Alur:
 * 1. Loader membaca `checkout.options` (cart + metode kirim) dan membuat `idempotencyKey`
 *    baru per tampilan form (api.md 10.4). Total yang ditampilkan = subtotal + ongkir; pajak
 *    di luar harga hanya diketahui server, jadi `expected` yang tidak cocok berujung
 *    `PRICE_CHANGED`.
 * 2. Action memanggil `order.checkout`. `PRICE_CHANGED` → form tampil lagi dengan ringkasan
 *    terbaru dari server dan `expected` baru, key yang sama; pembeli mengonfirmasi ulang.
 * Customer yang masuk (`18` §6.1): email akun, nilai awal dari akun, tanpa captcha, dan
 * sukses mengarah ke `/akun/pesanan/<nomor>` tanpa cookie order.
 *
 * 3. Sukses (tamu) → token order ke cookie `httpOnly` (Path=/), cookie cart dihapus,
 *    redirect 303 ke `/pesanan`. Token tidak pernah masuk URL.
 *
 * `deviceId` dari cookie `solva_device` (dibuat di action bila belum ada). Captcha: widget
 * Turnstile (`10` §10) tampil bila mode efektif bukan `OFF`; token dikirim sebagai
 * `captchaToken` (kosong → null). Server yang memutuskan wajib atau tidak (`ADAPTIVE`).
 */
import { createHash, randomUUID } from 'node:crypto';
import { useEffect } from 'react';
import {
  Form,
  Link,
  data,
  redirect,
  useNavigation,
  type ShouldRevalidateFunctionArgs,
} from 'react-router';
import { callOptions, checkSession, sessionToken, unavailable } from '../lib/account.server';
import { actionError, strField, type ActionError } from '../lib/checkout.server';
import {
  CART_COOKIE,
  DEVICE_COOKIE,
  DEVICE_MAX_AGE,
  ORDER_COOKIE,
  ORDER_MAX_AGE,
  clearCookie,
  eventCookie,
  orderTracking,
  readDeviceId,
  readToken,
  setCookie,
  tracksEvents,
} from '../lib/cookies';
import { beginCheckout, item } from '../lib/events';
import { formatPrice, sumDecimals } from '../lib/format';
import { trackOnce } from '../lib/tracker';
import { TurnstileWidget } from '../lib/turnstile';
import { BUYER_CHANGED_MESSAGE } from '../lib/messages';
import type { CheckoutOptions, CheckoutResult, CustomerProfile, SavedAddress } from '../lib/types';
import type { Route } from './+types/checkout';

interface Expected {
  readonly lines: readonly { readonly skuId: string; readonly unitPrice: string }[];
  readonly shippingAmount: string;
  readonly total: string;
}

/** Ringkasan dari server setelah `PRICE_CHANGED` (rincian AppError). */
interface ServerQuote {
  readonly shippingMethodId: string;
  readonly subtotal: string;
  readonly shipping: string;
  readonly tax: string;
  readonly total: string;
  readonly pricesIncludeTax: boolean;
  readonly expected: Expected;
}

/** Untuk siapa form ini dibuat: tamu, atau hash akun (kontrak R1a `18` §6.1) [K]. */
const buyerMark = (profile: CustomerProfile | null): string =>
  profile === null
    ? 'guest'
    : createHash('sha256').update(profile.email).digest('hex').slice(0, 16);

export async function loader({ context, request }: Route.LoaderArgs) {
  const session = sessionToken(context, request);
  let account: { profile: CustomerProfile; addresses: SavedAddress[] } | null = null;
  const auth = session === null ? {} : callOptions(context, request, session);
  if (session !== null) {
    const me = await context.api.call<CustomerProfile>(context.host, 'account.me', {}, auth);
    checkSession(context, me, '/checkout');
    if (!me.ok) unavailable(me.code);
    const list = await context.api.call<SavedAddress[]>(
      context.host,
      'account.address.list',
      {},
      auth,
    );
    checkSession(context, list, '/checkout');
    if (!list.ok) unavailable(list.code);
    account = { profile: me.data, addresses: list.data };
  }
  // Penjelasan "keadaan masuk berubah" ikut bila form tidak dapat dibuka dan beralih ke keranjang.
  const changed = new URL(request.url).searchParams.get('berubah') === '1';
  const toCart = () => redirect(changed ? '/keranjang?berubah=1' : '/keranjang', 303);
  const cartToken = session === null ? readToken(request, CART_COOKIE) : null;
  if (session === null && cartToken === null) throw toCart();
  const res = await context.api.call<CheckoutOptions>(
    context.host,
    'checkout.options',
    cartToken === null ? {} : { cartToken },
    auth,
  );
  checkSession(context, res, '/checkout');
  if (!res.ok) {
    if (res.code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
    throw data(null, { status: 502 });
  }
  const options = res.data;
  if (options.cart.lines.length === 0 || options.cart.hasUnsellable) {
    throw toCart();
  }
  // Pengenal keranjang untuk `begin_checkout` sekali per tab; bukan token dan tidak dapat dibalik.
  const cartKey = createHash('sha256')
    .update(cartToken ?? `${session ?? ''}:${options.cart.expiresAt ?? ''}`)
    .digest('hex')
    .slice(0, 16);
  const wanted = new URL(request.url).searchParams.get('alamat');
  const saved =
    account === null || wanted === 'baru'
      ? null
      : (account.addresses.find((a) => a.id === wanted) ??
        account.addresses.find((a) => a.isDefault) ??
        null);
  return {
    changed,
    options,
    idempotencyKey: randomUUID(),
    cartKey,
    buyer: buyerMark(account?.profile ?? null),
    account: account === null ? null : { ...account, addressId: saved?.id ?? null, prefill: saved },
  };
}

const ADDRESS_FIELDS = [
  'recipientName',
  'phone',
  'line1',
  'line2',
  'district',
  'city',
  'province',
  'postalCode',
  'note',
] as const;
const OPTIONAL_ADDRESS = new Set(['line2', 'note']);

function parseExpected(raw: string): Expected | null {
  try {
    const v = JSON.parse(raw) as Expected;
    if (!Array.isArray(v.lines) || typeof v.shippingAmount !== 'string') return null;
    if (typeof v.total !== 'string') return null;
    return v;
  } catch {
    return null;
  }
}

export async function action({ context, request }: Route.ActionArgs) {
  const form = await request.formData();
  const session = sessionToken(context, request);
  const auth =
    session === null
      ? context.forwardedFor === undefined
        ? {}
        : { forwardedFor: context.forwardedFor }
      : callOptions(context, request, session);
  let profile: CustomerProfile | null = null;
  if (session !== null) {
    const me = await context.api.call<CustomerProfile>(context.host, 'account.me', {}, auth);
    checkSession(context, me, '/checkout');
    if (!me.ok) unavailable(me.code);
    profile = me.data;
  }
  // Masuk, keluar, atau ganti akun sejak form dibuat → tidak ada order, form dimuat ulang [K].
  if ((strField(form, 'buyer') || 'guest') !== buyerMark(profile)) {
    return redirect('/checkout?berubah=1', 303);
  }
  const cartToken = session === null ? readToken(request, CART_COOKIE) : null;
  if (session === null && cartToken === null) throw redirect('/keranjang', 303);
  const expected = parseExpected(strField(form, 'expected'));
  const idempotencyKey = strField(form, 'idempotencyKey');
  const shippingMethodId = strField(form, 'shippingMethodId');
  const values = Object.fromEntries(
    [...form.entries()].filter(
      (e): e is [string, string] =>
        typeof e[1] === 'string' && e[0] !== 'expected' && e[0] !== 'captchaToken',
    ),
  );
  if (expected === null) {
    return data(
      {
        values,
        quote: null,
        attempt: randomUUID(),
        error: {
          code: 'BAD_REQUEST',
          message: 'Formulir tidak lengkap. Muat ulang halaman.',
          fieldErrors: {},
        } satisfies ActionError,
      },
      { status: 400 },
    );
  }
  // Ongkir metode yang dipilih: `expected` menyimpan semua opsi per metode (lihat komponen).
  const byMethod = (expected as unknown as { byMethod?: Record<string, Expected> }).byMethod;
  const chosen = byMethod?.[shippingMethodId] ?? expected;

  const headers = new Headers();
  let deviceId = readDeviceId(request);
  if (deviceId === null) {
    deviceId = randomUUID();
    headers.append(
      'set-cookie',
      setCookie(DEVICE_COOKIE, deviceId, {
        maxAgeSeconds: DEVICE_MAX_AGE,
        secure: context.secureCookies,
      }),
    );
  }
  const requiresAddress = form.getAll('requiresAddress').includes(shippingMethodId);
  const address = requiresAddress
    ? Object.fromEntries(
        ADDRESS_FIELDS.map((f) => {
          const v = strField(form, `address.${f}`);
          return [f, OPTIONAL_ADDRESS.has(f) && v === '' ? null : v];
        }),
      )
    : null;

  const res = await context.api.call<CheckoutResult>(
    context.host,
    'order.checkout',
    {
      ...(cartToken === null ? {} : { cartToken }),
      ...(session === null || strField(form, 'saveAddress') !== 'yes'
        ? {}
        : { saveAddress: { label: strField(form, 'saveAddressLabel') } }),
      ...(session === null || strField(form, 'savedAddressId') === ''
        ? {}
        : { savedAddressId: strField(form, 'savedAddressId') }),
      idempotencyKey,
      customer: {
        email: strField(form, 'customer.email'),
        fullName: strField(form, 'customer.fullName'),
        phone: strField(form, 'customer.phone'),
      },
      shippingMethodId,
      address,
      expected: { lines: chosen.lines, shippingAmount: chosen.shippingAmount, total: chosen.total },
      deviceId,
      captchaToken: strField(form, 'captchaToken') === '' ? null : strField(form, 'captchaToken'),
      tracking: orderTracking(request),
    },
    auth,
  );
  checkSession(context, res, '/checkout');
  if (res.ok && session !== null) {
    // Customer: tanpa cookie order; pesanan dibuka dari akunnya (`18` §6.1).
    if (tracksEvents(request)) {
      headers.append('set-cookie', eventCookie(`o.${res.data.orderNumber}`, context.secureCookies));
    }
    if (res.data.addressSaved === false) {
      headers.append(
        'set-cookie',
        setCookie('solva_addr_full', '1', { maxAgeSeconds: 60, secure: context.secureCookies }),
      );
    }
    return redirect(`/akun/pesanan/${encodeURIComponent(res.data.orderNumber)}`, {
      status: 303,
      headers,
    });
  }
  if (res.ok) {
    headers.append(
      'set-cookie',
      setCookie(ORDER_COOKIE, res.data.orderToken, {
        maxAgeSeconds: ORDER_MAX_AGE,
        secure: context.secureCookies,
      }),
    );
    headers.append('set-cookie', clearCookie(CART_COOKIE, context.secureCookies));
    if (tracksEvents(request)) {
      headers.append('set-cookie', eventCookie(`o.${res.data.orderNumber}`, context.secureCookies));
    }
    return redirect('/pesanan', { status: 303, headers });
  }
  if (res.code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
  let quote: ServerQuote | null = null;
  if (res.code === 'PRICE_CHANGED' && res.details !== undefined) {
    const d = res.details as {
      lines?: { skuId: string; unitPrice: string }[];
      subtotal?: string;
      shipping?: string;
      tax?: string;
      total?: string;
      pricesIncludeTax?: boolean;
    };
    if (
      Array.isArray(d.lines) &&
      typeof d.subtotal === 'string' &&
      typeof d.shipping === 'string' &&
      typeof d.tax === 'string' &&
      typeof d.total === 'string'
    ) {
      quote = {
        shippingMethodId,
        subtotal: d.subtotal,
        shipping: d.shipping,
        tax: d.tax,
        total: d.total,
        pricesIncludeTax: d.pricesIncludeTax === true,
        expected: {
          lines: d.lines.map((l) => ({ skuId: l.skuId, unitPrice: l.unitPrice })),
          shippingAmount: d.shipping,
          total: d.total,
        },
      };
    }
  }
  return data(
    // `attempt`: token captcha sekali pakai, widget di-reset tiap percobaan gagal.
    { values, quote, attempt: randomUUID(), error: actionError(res) },
    { status: res.status >= 400 ? res.status : 422, headers },
  );
}

/** Halaman per pengunjung: jangan pernah di-cache (server.ts menolak menyimpannya). */
export function headers() {
  return { 'Cache-Control': 'no-store' };
}

/**
 * React Router tidak memuat ulang loader setelah action 4xx. Setelah `PRICE_CHANGED` cart
 * (harga baris) harus segar supaya ringkasan sesuai total server.
 */
export function shouldRevalidate({
  actionResult,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  const code = (actionResult as { error?: { code?: string } } | undefined)?.error?.code;
  if (code === 'PRICE_CHANGED' || code === 'INSUFFICIENT_STOCK' || code === 'QTY_LIMIT_EXCEEDED') {
    return true;
  }
  return defaultShouldRevalidate;
}

export function meta() {
  return [{ title: 'Checkout' }, { name: 'robots', content: 'noindex' }];
}

/** Field yang punya input sendiri; error lain (cartToken, address, expected.*) di alert. */
const INPUT_FIELDS = new Set([
  'customer.email',
  'customer.fullName',
  'customer.phone',
  'shippingMethodId',
  'captchaToken',
  'saveAddress.label',
  ...ADDRESS_FIELDS.map((f) => `address.${f}`),
]);

function otherErrors(error: ActionError): string[] {
  return Object.entries(error.fieldErrors)
    .filter(([k]) => !INPUT_FIELDS.has(k))
    .flatMap(([, v]) => v);
}

function FieldError({ errors, name }: { errors: ActionError | undefined; name: string }) {
  const list = errors?.fieldErrors[name];
  if (list === undefined || list.length === 0) return null;
  return (
    <span className="field-error" id={`${name}-error`}>
      {list.join(' ')}
    </span>
  );
}

export default function CheckoutPage({ loaderData, actionData }: Route.ComponentProps) {
  // Form baru bila pembeli berganti. Memilih alamat tersimpan hanya mengganti isian alamat,
  // supaya nama, telepon, dan metode kirim yang sudah diubah tidak hilang.
  return <CheckoutForm key={loaderData.buyer} loaderData={loaderData} actionData={actionData} />;
}

function CheckoutForm({
  loaderData,
  actionData,
}: {
  loaderData: Route.ComponentProps['loaderData'];
  actionData: Route.ComponentProps['actionData'];
}) {
  const { options, cartKey, account, buyer } = loaderData;
  useEffect(() => {
    trackOnce(`solva_checkout_${cartKey}`, () =>
      beginCheckout(
        options.cart.lines.map((l) => item(l.skuCode, l.productName, l.unitPrice, l.qty)),
      ),
    );
  }, [cartKey]);
  const busy = useNavigation().state !== 'idle';
  const error = actionData?.error;
  const values = actionData?.values ?? {};
  const quote = actionData?.quote ?? null;
  const idempotencyKey = values['idempotencyKey'] ?? loaderData.idempotencyKey;
  const ready = options.guestCheckoutEnabled && options.transferReady;
  const methods = options.shippingMethods;
  const selected = values['shippingMethodId'] ?? methods[0]?.id ?? '';

  // `expected` per metode kirim: harga baris dari cart, ongkir metode, total = subtotal +
  // ongkir. Ringkasan server (setelah PRICE_CHANGED) menggantikan entri metode itu.
  const lines = options.cart.lines.map((l) => ({
    skuId: l.skuId,
    unitPrice: l.unitPrice ?? '0',
  }));
  const byMethod: Record<string, Expected> = {};
  for (const m of methods) {
    byMethod[m.id] =
      quote !== null && quote.shippingMethodId === m.id
        ? quote.expected
        : {
            lines,
            shippingAmount: m.fee,
            total: sumDecimals([options.cart.subtotal, m.fee]),
          };
  }
  const expected = JSON.stringify({ ...byMethod[selected], byMethod });
  // Nilai awal dari akun: nama, telepon, dan alamat tersimpan yang dipilih.
  const prefill: Record<string, string> = {};
  if (account !== null) {
    prefill['customer.fullName'] = account.profile.fullName;
    prefill['customer.phone'] = account.profile.phone ?? '';
    for (const f of ADDRESS_FIELDS) prefill[`address.${f}`] = account.prefill?.[f] ?? '';
  }
  const v = (name: string) => values[name] ?? prefill[name] ?? '';

  return (
    <section className="checkout">
      <h1>Checkout</h1>
      {loaderData.changed && actionData === undefined && (
        <p role="alert" className="alert">
          {BUYER_CHANGED_MESSAGE}
        </p>
      )}
      {!ready && (
        <p role="alert" className="alert">
          {options.guestCheckoutEnabled
            ? 'Toko belum siap menerima pesanan. Silakan coba lagi nanti.'
            : 'Checkout tamu tidak tersedia di toko ini.'}
          {!options.guestCheckoutEnabled && (
            <>
              {' '}
              <Link to="/akun/masuk?lanjut=%2Fcheckout">Masuk</Link> atau{' '}
              <Link to="/akun/daftar">daftar</Link> untuk melanjutkan.
            </>
          )}
        </p>
      )}
      {error !== undefined && (
        <p role="alert" className="alert">
          {error.message}
          {otherErrors(error).length > 0 && ` ${otherErrors(error).join(' ')}`}
          {(error.fieldErrors as Readonly<Record<string, unknown>>)['cartToken'] !== undefined && (
            <>
              {' '}
              <Link to="/keranjang">Periksa keranjang</Link>
            </>
          )}
        </p>
      )}
      <Form method="post" className="checkout-form" noValidate={false}>
        <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
        <input type="hidden" name="expected" value={expected} />
        <input type="hidden" name="buyer" value={buyer} />
        <fieldset>
          <legend>Data pembeli</legend>
          {account === null ? (
            <label>
              Email
              <input
                name="customer.email"
                type="email"
                autoComplete="email"
                maxLength={254}
                required
                defaultValue={v('customer.email')}
              />
              <FieldError errors={error} name="customer.email" />
            </label>
          ) : (
            <>
              <p>
                Email: <strong>{account.profile.email}</strong>
              </p>
              <input type="hidden" name="customer.email" value={account.profile.email} />
            </>
          )}
          <label>
            Nama lengkap
            <input
              name="customer.fullName"
              autoComplete="name"
              maxLength={120}
              required
              defaultValue={v('customer.fullName')}
            />
            <FieldError errors={error} name="customer.fullName" />
          </label>
          <label>
            Nomor HP
            <input
              name="customer.phone"
              type="tel"
              autoComplete="tel"
              maxLength={20}
              required
              defaultValue={v('customer.phone')}
            />
            <FieldError errors={error} name="customer.phone" />
          </label>
        </fieldset>

        <fieldset>
          <legend>Pengiriman</legend>
          {methods.length === 0 && <p className="alert">Belum ada metode kirim.</p>}
          {methods.map((m) => (
            <label key={m.id} className="radio">
              <input
                type="radio"
                name="shippingMethodId"
                value={m.id}
                defaultChecked={m.id === selected}
                required
              />
              {m.name} — ongkir {m.methodType === 'PICKUP' ? 'gratis' : formatPrice(m.fee)}, total{' '}
              {formatPrice(byMethod[m.id]?.total ?? null)}
              {m.pickupNote !== null && <span className="muted"> ({m.pickupNote})</span>}
              {m.requiresAddress && <input type="hidden" name="requiresAddress" value={m.id} />}
            </label>
          ))}
          <FieldError errors={error} name="shippingMethodId" />
          {methods.some((m) => m.requiresAddress) && (
            <div className="address" key={account?.addressId ?? ''}>
              <p className="muted">Alamat wajib diisi untuk pengiriman ke alamat.</p>
              {account !== null && account.addresses.length > 0 && (
                <p>
                  Alamat tersimpan:{' '}
                  {account.addresses.map((a) => (
                    <span key={a.id}>
                      {a.id === account.addressId ? (
                        <strong>{a.label}</strong>
                      ) : (
                        <Link to={`/checkout?alamat=${a.id}`}>{a.label}</Link>
                      )}
                      {' · '}
                    </span>
                  ))}
                  <Link to="/checkout?alamat=baru">alamat lain</Link>
                </p>
              )}
              {(
                [
                  ['recipientName', 'Nama penerima', 'name', 120],
                  ['phone', 'HP penerima', 'tel', 20],
                  ['line1', 'Alamat', 'address-line1', 200],
                  ['line2', 'Alamat (lanjutan, opsional)', 'address-line2', 200],
                  ['district', 'Kecamatan', 'address-level3', 100],
                  ['city', 'Kota/Kabupaten', 'address-level2', 100],
                  ['province', 'Provinsi', 'address-level1', 100],
                  ['postalCode', 'Kode pos', 'postal-code', 5],
                  ['note', 'Catatan untuk kurir (opsional)', 'off', 500],
                ] as const
              ).map(([f, label, auto, max]) => (
                <label key={f}>
                  {label}
                  <input
                    name={`address.${f}`}
                    autoComplete={auto}
                    maxLength={max}
                    defaultValue={v(`address.${f}`)}
                  />
                  <FieldError errors={error} name={`address.${f}`} />
                </label>
              ))}
              {account !== null && (
                <>
                  <input type="hidden" name="savedAddressId" value={account.addressId ?? ''} />
                  <label className="radio">
                    <input
                      type="checkbox"
                      name="saveAddress"
                      value="yes"
                      defaultChecked={values['saveAddress'] === 'yes'}
                    />
                    Simpan alamat ini
                  </label>
                  <label>
                    Nama alamat (bila disimpan)
                    <input
                      name="saveAddressLabel"
                      maxLength={40}
                      placeholder="Rumah"
                      defaultValue={v('saveAddressLabel')}
                    />
                    <FieldError errors={error} name="saveAddress.label" />
                  </label>
                </>
              )}
            </div>
          )}
        </fieldset>

        <fieldset>
          <legend>Ringkasan</legend>
          <ul className="summary">
            {options.cart.lines.map((l) => (
              <li key={l.skuId}>
                {l.productName} ({l.skuName}) × {l.qty} — {formatPrice(l.lineTotal)}
              </li>
            ))}
          </ul>
          {quote === null ? (
            <p>
              Subtotal {formatPrice(options.cart.subtotal)} + ongkir sesuai metode kirim. Pajak
              (bila ada) dihitung saat pesanan dikirim.
            </p>
          ) : (
            <dl className="totals">
              <dt>Subtotal</dt>
              <dd>{formatPrice(quote.subtotal)}</dd>
              <dt>Ongkir</dt>
              <dd>{formatPrice(quote.shipping)}</dd>
              <dt>{quote.pricesIncludeTax ? 'Pajak (termasuk harga)' : 'Pajak'}</dt>
              <dd>{formatPrice(quote.tax)}</dd>
              <dt>Total</dt>
              <dd>
                <strong>{formatPrice(quote.total)}</strong>
              </dd>
            </dl>
          )}
          <p className="muted">
            Pembayaran: transfer bank manual. Batas bayar {options.paymentDeadlineHours} jam setelah
            pesanan dibuat.
          </p>
        </fieldset>
        {options.captchaMode !== 'OFF' && options.captchaSiteKey !== null && (
          <fieldset>
            <legend>Verifikasi</legend>
            <TurnstileWidget
              siteKey={options.captchaSiteKey}
              resetKey={actionData?.attempt ?? idempotencyKey}
            />
            <FieldError errors={error} name="captchaToken" />
          </fieldset>
        )}
        <button type="submit" disabled={busy || !ready || methods.length === 0}>
          {quote === null ? 'Buat pesanan' : 'Konfirmasi total & buat pesanan'}
        </button>
        <p>
          <Link to="/keranjang">Kembali ke keranjang</Link>
        </p>
      </Form>
    </section>
  );
}
