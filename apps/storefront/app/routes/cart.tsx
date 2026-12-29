/**
 * Keranjang (`/keranjang`) — kontrak R1a `09` §3.1, §5 (S4b).
 *
 * Token cart di cookie `httpOnly`; harga selalu dihitung ulang API (cart tidak menyimpan
 * harga). Form biasa (POST) supaya berfungsi tanpa JavaScript. Halaman `no-store` dan tidak
 * di-cache (server.ts).
 */
import { randomUUID } from 'node:crypto';
import { useEffect } from 'react';
import { Form, Link, data, redirect, useNavigation } from 'react-router';
import { actionError, intField, strField } from '../lib/checkout.server';
import {
  CART_COOKIE,
  CART_MAX_AGE,
  EVENT_COOKIE,
  clearCookie,
  eventCookie,
  readCartEvent,
  readToken,
  setCookie,
  tracksEvents,
} from '../lib/cookies';
import { addToCart, item } from '../lib/events';
import { formatPrice, mediaUrl } from '../lib/format';
import { track } from '../lib/tracker';
import type { Cart } from '../lib/types';
import type { Route } from './+types/cart';

const EMPTY: Cart = { lines: [], subtotal: '0.0000', hasUnsellable: false, expiresAt: null };

export async function loader({ context, request }: Route.LoaderArgs) {
  const token = readToken(request, CART_COOKIE);
  let cart = EMPTY;
  if (token !== null) {
    const res = await context.api.call<Cart>(context.host, 'cart.get', { cartToken: token });
    if (res.ok) cart = res.data;
    else if (res.code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
    else throw data(null, { status: 502 });
  }
  const event = readCartEvent(request);
  const added = event === null ? null : { ...event, id: randomUUID() };
  return data(
    { cart, cdnBaseUrl: context.cdnBaseUrl, added },
    added === null
      ? {}
      : { headers: { 'set-cookie': clearCookie(EVENT_COOKIE, context.secureCookies) } },
  );
}

export async function action({ context, request }: Route.ActionArgs) {
  const form = await request.formData();
  const intent = strField(form, 'intent');
  const skuId = strField(form, 'skuId');
  const token = readToken(request, CART_COOKIE);
  let qty: number | null;
  let before = 0;
  if (intent === 'remove') {
    qty = 0;
  } else if (intent === 'set') {
    qty = intField(form, 'qty', 0, 999);
    before = intField(form, 'before', 0, 999) ?? qty ?? 0;
  } else if (intent === 'add') {
    const add = intField(form, 'qty', 1, 999);
    if (add === null) {
      qty = null;
    } else {
      // setLine menyetel jumlah, bukan menambah: baca jumlah sekarang lebih dulu.
      let current = 0;
      if (token !== null) {
        const res = await context.api.call<Cart>(context.host, 'cart.get', { cartToken: token });
        // Tanpa jumlah sekarang, setLine bisa menurunkan jumlah: hentikan.
        if (!res.ok) {
          if (res.code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
          return data({ error: actionError(res) }, { status: 502 });
        }
        current = res.data.lines.find((l) => l.skuId === skuId)?.qty ?? 0;
      }
      qty = Math.min(999, current + add);
      before = current;
    }
  } else {
    return data(
      { error: { code: 'BAD_REQUEST', message: 'Permintaan tidak dikenal.', fieldErrors: {} } },
      { status: 400 },
    );
  }
  if (qty === null) {
    return data(
      { error: { code: 'VALIDATION_FAILED', message: 'Jumlah harus 1–999.', fieldErrors: {} } },
      { status: 422 },
    );
  }
  const res = await context.api.call<{ cartToken: string | null; cart: Cart }>(
    context.host,
    'cart.setLine',
    { ...(token === null ? {} : { cartToken: token }), skuId, qty },
    context.forwardedFor === undefined ? {} : { forwardedFor: context.forwardedFor },
  );
  if (!res.ok) {
    if (res.code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
    return data({ error: actionError(res) }, { status: res.status >= 400 ? res.status : 422 });
  }
  const headers = new Headers();
  if (res.data.cartToken !== null && res.data.cartToken !== token) {
    headers.append(
      'set-cookie',
      setCookie(CART_COOKIE, res.data.cartToken, {
        maxAgeSeconds: CART_MAX_AGE,
        secure: context.secureCookies,
      }),
    );
  }
  if (qty > before && tracksEvents(request)) {
    headers.append(
      'set-cookie',
      eventCookie(`c.${skuId}.${String(qty - before)}`, context.secureCookies),
    );
  }
  return redirect('/keranjang', { status: 303, headers });
}

/** Halaman per pengunjung: jangan pernah di-cache (server.ts menolak menyimpannya). */
export function headers() {
  return { 'Cache-Control': 'no-store' };
}

export function meta() {
  return [{ title: 'Keranjang' }, { name: 'robots', content: 'noindex' }];
}

export default function CartPage({ loaderData, actionData }: Route.ComponentProps) {
  const { cart, cdnBaseUrl, added } = loaderData;
  useEffect(() => {
    track(() => {
      const line = cart.lines.find((l) => l.skuId === added?.skuId);
      if (added === null || line === undefined) return null;
      return addToCart(
        item(line.skuCode, line.productName, line.unitPrice, added.quantity),
        added.id,
      );
    });
    // Penanda ini milik satu penambahan; perubahan keranjang sesudahnya tidak mengulangnya.
  }, [added?.id]);
  const busy = useNavigation().state !== 'idle';
  const error = actionData?.error;
  return (
    <section className="cart">
      <h1>Keranjang</h1>
      {error !== undefined && (
        <p role="alert" className="alert">
          {error.message}
          {Object.values(error.fieldErrors).flat().length > 0 &&
            ` ${Object.values(error.fieldErrors).flat().join(' ')}`}
        </p>
      )}
      {cart.lines.length === 0 ? (
        <p>
          Keranjang masih kosong. <Link to="/">Lihat produk</Link>
        </p>
      ) : (
        <>
          <ul className="cart-lines">
            {cart.lines.map((l) => (
              <li key={l.skuId} className="cart-line">
                {l.image === null ? (
                  <div className="thumb" aria-hidden="true" />
                ) : (
                  <img
                    className="thumb"
                    src={mediaUrl(cdnBaseUrl, l.image.objectKey)}
                    alt={l.image.altText}
                    width={80}
                    height={80}
                    loading="lazy"
                  />
                )}
                <div className="cart-line-body">
                  <Link to={`/produk/${l.productSlug}`}>{l.productName}</Link>
                  <div className="muted">{l.skuName}</div>
                  {l.sellable ? (
                    <div>
                      {formatPrice(l.unitPrice)}
                      {l.availability === 'OUT_OF_STOCK' && (
                        <span className="stock-out"> · stok habis</span>
                      )}
                    </div>
                  ) : (
                    <div className="stock-out">Tidak tersedia lagi — hapus untuk melanjutkan.</div>
                  )}
                </div>
                <Form method="post" className="cart-qty">
                  <input type="hidden" name="intent" value="set" />
                  <input type="hidden" name="before" value={l.qty} />
                  <input type="hidden" name="skuId" value={l.skuId} />
                  <label htmlFor={`qty-${l.skuId}`} className="sr-only">
                    Jumlah {l.productName}
                  </label>
                  <input
                    id={`qty-${l.skuId}`}
                    name="qty"
                    type="number"
                    min={1}
                    max={999}
                    defaultValue={l.qty}
                    inputMode="numeric"
                    required
                  />
                  <button type="submit" disabled={busy}>
                    Ubah
                  </button>
                </Form>
                <div className="cart-line-total">
                  {l.lineTotal === null ? '—' : formatPrice(l.lineTotal)}
                </div>
                <Form method="post">
                  <input type="hidden" name="intent" value="remove" />
                  <input type="hidden" name="skuId" value={l.skuId} />
                  <button type="submit" disabled={busy} aria-label={`Hapus ${l.productName}`}>
                    Hapus
                  </button>
                </Form>
              </li>
            ))}
          </ul>
          <p className="cart-subtotal">
            Subtotal: <strong>{formatPrice(cart.subtotal)}</strong>
          </p>
          {cart.hasUnsellable ? (
            <p className="alert">Hapus produk yang tidak tersedia sebelum checkout.</p>
          ) : (
            <Link className="button" to="/checkout">
              Lanjut ke checkout
            </Link>
          )}
        </>
      )}
    </section>
  );
}
