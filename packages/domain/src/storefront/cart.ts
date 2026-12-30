/**
 * Cart storefront (application service) — kontrak R1a `09` §3.1.
 *
 * Merakit cart dari modul pemiliknya: baris dari Customer (`customer/carts.ts`), detail SKU
 * dari katalog, harga dari pricing, ketersediaan dari inventory. Harga tidak disimpan di
 * cart: selalu dihitung ulang saat dibaca (K-S4-4). Tidak ada cost atau angka stok.
 *
 * Batas laju (ADR-0046) ditegakkan router sebelum fungsi ini dipanggil.
 */
import type { PoolClient } from 'pg';
import { AppError, fromScaledInteger, isUuid, toScaledInteger } from '@solva/shared';
import { describeCartSkus } from '../catalog/public.js';
import type { PublicMedia } from '../catalog/public.js';
import {
  CART_MAX_LINES,
  CART_MAX_QTY,
  createCart,
  findAccountCart,
  findActiveCart,
  lockAccountCart,
  isCartTokenShape,
  pruneCarts,
  setCartLineQty,
} from '../customer/carts.js';
import type { CartRecord } from '../customer/carts.js';
import { listTransferAccounts } from '../accounting/admin.js';
import { listCheckoutShippingMethods } from '../fulfillment/shipping-methods.js';
import type { CheckoutShippingMethod } from '../fulfillment/shipping-methods.js';
import { readCheckoutParameters, readCustomerCheckoutParameters } from '../registry/parameters.js';
import { hasPaidOrder } from '../order/checkout.js';
import type { CaptchaMode } from '../registry/parameters.js';
import { effectiveCaptchaMode } from './captcha.js';
import type { CaptchaVerifier } from './captcha.js';
import { withStorefrontContext, withStorefrontWriteContext } from './sites.js';
import { offersFor } from './storefront.js';
import type { Availability, StorefrontCall } from './storefront.js';

export interface CartLineView {
  readonly skuId: string;
  readonly productId: string;
  readonly productName: string;
  readonly productSlug: string;
  readonly skuCode: string;
  readonly skuName: string;
  readonly image: PublicMedia | null;
  readonly qty: number;
  /** Harga satuan terkini (string desimal); `null` bila SKU tidak lagi dapat dijual. */
  readonly unitPrice: string | null;
  readonly lineTotal: string | null;
  readonly sellable: boolean;
  readonly availability: Availability;
}

export interface CartView {
  readonly lines: readonly CartLineView[];
  /** Jumlah baris yang dapat dijual (string desimal). */
  readonly subtotal: string;
  /** Ada baris yang tidak lagi dapat dijual: checkout akan menolaknya. */
  readonly hasUnsellable: boolean;
  readonly expiresAt: string | null;
}

const EMPTY_CART: CartView = {
  lines: [],
  subtotal: '0.0000',
  hasUnsellable: false,
  expiresAt: null,
};

function validation(call: StorefrontCall, field: string, message: string): AppError {
  return new AppError('VALIDATION_FAILED', 'Input tidak lolos validasi', call.correlationId, {
    fieldErrors: { [field]: [message] },
  });
}

/** Token opsional: bentuk salah diperlakukan seperti tidak ada (cart baru / cart kosong). */
function tokenOf(raw: unknown): string | null {
  return isCartTokenShape(raw) ? raw : null;
}

export async function cartView(
  tx: PoolClient,
  call: StorefrontCall,
  cart: CartRecord | null,
): Promise<CartView> {
  if (cart === null || cart.lines.length === 0) {
    return { ...EMPTY_CART, expiresAt: cart?.expiresAt.toISOString() ?? null };
  }
  const at = call.at ?? new Date();
  const skus = await describeCartSkus(tx, {
    channelId: call.site.channelId,
    at,
    skuIds: cart.lines.map((l) => l.skuId),
  });
  const byId = new Map(skus.map((s) => [s.id, s]));
  const offers = await offersFor(
    tx,
    call,
    skus.filter((s) => s.sellable).map((s) => ({ id: s.id, trackInventory: s.trackInventory })),
  );
  let subtotal = 0n;
  let hasUnsellable = false;
  const lines: CartLineView[] = [];
  for (const l of cart.lines) {
    const s = byId.get(l.skuId);
    if (s === undefined) continue; // SKU dihapus/tidak terlihat: tidak ditampilkan
    const o = offers.get(s.id);
    const sellable = o !== undefined;
    if (!sellable) hasUnsellable = true;
    let lineTotal: string | null = null;
    if (o !== undefined) {
      const scaled = toScaledInteger(o.price) * BigInt(l.qty);
      subtotal += scaled;
      lineTotal = fromScaledInteger(scaled);
    }
    lines.push({
      skuId: s.id,
      productId: s.productId,
      productName: s.productName,
      productSlug: s.productSlug,
      skuCode: s.code,
      skuName: s.name,
      image: s.image,
      qty: l.qty,
      unitPrice: o?.price ?? null,
      lineTotal,
      sellable,
      availability: o?.availability ?? 'OUT_OF_STOCK',
    });
  }
  return {
    lines,
    subtotal: fromScaledInteger(subtotal),
    hasUnsellable,
    expiresAt: cart.expiresAt.toISOString(),
  };
}

/**
 * `cart.get` — cart akun bila `accountId` (sesi, `18` §5; token diabaikan), selain itu cart
 * token. Kosong bila token tidak ada, salah bentuk, kedaluwarsa, atau sudah order.
 */
export function getCart(
  call: StorefrontCall,
  input: { cartToken?: unknown },
  accountId: string | null = null,
): Promise<CartView> {
  const token = tokenOf(input.cartToken);
  if (accountId === null && token === null) return Promise.resolve(EMPTY_CART);
  return withStorefrontContext(call.pool, call.site, call.correlationId, async (tx) => {
    const storefrontId = call.site.storefrontId;
    const cart =
      accountId === null
        ? await findActiveCart(tx, { storefrontId, token: token as string })
        : await findAccountCart(tx, { storefrontId, accountId });
    return cartView(tx, call, cart);
  });
}

/**
 * `cart.setLine` — qty 0 menghapus baris. Token baru dibuat bila belum ada, kedaluwarsa,
 * atau cart sudah menjadi order; `cartToken: null` bila qty 0 tanpa cart (tidak ada yang
 * dibuat). SKU yang tidak dapat dijual di storefront ditolak saat
 * ditambah; `checkout.guest.max_qty_per_sku` ditegakkan di checkout, bukan di sini.
 */
export async function setCartLine(
  call: StorefrontCall,
  input: { cartToken?: unknown; skuId: unknown; qty: unknown },
  accountId: string | null = null,
): Promise<{ cartToken: string | null; cart: CartView }> {
  const { skuId: rawSku, qty } = input;
  if (typeof rawSku !== 'string' || !isUuid(rawSku)) {
    throw validation(call, 'skuId', 'UUID');
  }
  if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 0 || qty > CART_MAX_QTY) {
    throw validation(call, 'qty', `Bilangan bulat 0–${CART_MAX_QTY}`);
  }
  const skuId = rawSku.toLowerCase();
  const token = tokenOf(input.cartToken);
  return withStorefrontWriteContext(call.pool, call.site, call.correlationId, async (tx) => {
    const storefrontId = call.site.storefrontId;
    let cart: CartRecord | null = null;
    if (accountId !== null) cart = await lockAccountCart(tx, { storefrontId, accountId });
    else if (token !== null) {
      cart = await findActiveCart(tx, { storefrontId, token, lock: true });
    }
    let cartToken = accountId === null ? token : null;
    if (qty > 0) {
      const [sku] = await describeCartSkus(tx, {
        channelId: call.site.channelId,
        at: call.at ?? new Date(),
        skuIds: [skuId],
      });
      if (sku === undefined || !sku.sellable) {
        throw validation(call, 'skuId', 'Produk tidak dapat dibeli di toko ini');
      }
    }
    if (cart === null) {
      if (qty === 0) return { cartToken: null, cart: EMPTY_CART };
      await pruneCarts(tx);
      const created = await createCart(tx, { storefrontId });
      cartToken = created.token;
      cart = { id: created.id, expiresAt: new Date(), lines: [] };
    }
    const outcome = await setCartLineQty(tx, { cartId: cart.id, skuId, qty });
    if (outcome === 'MAX_LINES') {
      throw validation(call, 'skuId', `Maksimal ${CART_MAX_LINES} produk berbeda per keranjang`);
    }
    const fresh =
      accountId === null
        ? await findActiveCart(tx, { storefrontId, token: cartToken as string })
        : await findAccountCart(tx, { storefrontId, accountId });
    return { cartToken, cart: await cartView(tx, call, fresh) };
  });
}

// ---------------------------------------------------------------------------
// `storefront.checkout.options` (kontrak R1a `09` §3.1)
// ---------------------------------------------------------------------------

export interface CheckoutOptions {
  readonly guestCheckoutEnabled: boolean;
  readonly captchaMode: CaptchaMode;
  /** Site key publik widget (`null` bila mode efektif `OFF`), kontrak `10` §10. */
  readonly captchaSiteKey: string | null;
  /** Ada rekening transfer bertanda: tanpa itu checkout ditolak `INTEGRATION_NOT_CONFIGURED`. */
  readonly transferReady: boolean;
  readonly shippingMethods: readonly CheckoutShippingMethod[];
  readonly maxQtyPerSku: number;
  readonly paymentDeadlineHours: number;
  readonly cart: CartView;
}

export function getCheckoutOptions(
  call: StorefrontCall & { readonly captcha?: CaptchaVerifier },
  input: { cartToken?: unknown },
  accountId: string | null = null,
): Promise<CheckoutOptions> {
  const token = tokenOf(input.cartToken);
  return withStorefrontContext(call.pool, call.site, call.correlationId, async (tx) => {
    const storefrontId = call.site.storefrontId;
    const params = await readCheckoutParameters(tx, storefrontId);
    const own = accountId === null ? null : await readCustomerCheckoutParameters(tx, storefrontId);
    const cart =
      accountId !== null
        ? await findAccountCart(tx, { storefrontId, accountId })
        : token === null
          ? null
          : await findActiveCart(tx, { storefrontId, token });
    // Customer tanpa captcha; batas tamu per SKU lepas sesudah satu pesanan dibayar (18 §6.1).
    const captchaMode =
      accountId === null ? effectiveCaptchaMode(params.captcha, call.captcha) : 'OFF';
    const maxQtyPerSku =
      accountId !== null && (await hasPaidOrder(tx, accountId)) ? 0 : params.maxQtyPerSku;
    return {
      guestCheckoutEnabled: accountId !== null || params.guestEnabled,
      captchaMode,
      captchaSiteKey: captchaMode === 'OFF' ? null : (call.captcha?.siteKey ?? null),
      transferReady: (await listTransferAccounts(tx)).length > 0,
      shippingMethods: await listCheckoutShippingMethods(tx, storefrontId),
      maxQtyPerSku,
      paymentDeadlineHours: own?.paymentDeadlineHours ?? params.paymentDeadlineHours,
      cart: await cartView(tx, call, cart),
    };
  });
}
