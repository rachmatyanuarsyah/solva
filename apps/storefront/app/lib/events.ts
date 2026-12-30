/**
 * Kamus event browser (Bagian 16.3, kontrak R1a `17` §4.2) dan padanannya per platform. Murni, tanpa
 * akses DOM. `purchase` sengaja tidak ada: hanya dikirim server [K].
 */
import { hasContactOrNumber } from './contact.js';

export type Destination = 'GA4' | 'META' | 'TIKTOK';

export interface Item {
  readonly item_id: string;
  readonly item_name: string;
  readonly price: number;
  readonly quantity: number;
}

export interface TrackEvent {
  readonly name:
    | 'page_view'
    | 'view_item_list'
    | 'view_item'
    | 'search'
    | 'add_to_cart'
    | 'begin_checkout'
    | 'order_placed'
    | 'sign_up';
  readonly id: string;
  readonly params: {
    readonly currency?: 'IDR';
    readonly value?: number;
    readonly items?: readonly Item[];
    readonly item_list_id?: string;
    readonly search_term?: string;
    readonly order_id?: string;
    readonly payment_type?: string;
    readonly method?: 'email';
  };
}

const MAX_ITEMS = 50;
export const HIDDEN_TERM = '[disembunyikan]';

/** Desimal string API → angka untuk platform (IDR, paling banyak 2 desimal). */
export const amount = (v: string): number => Math.round(Number(v) * 100) / 100;

export function item(code: string, name: string, price: string | null, quantity = 1): Item {
  return { item_id: code, item_name: name, price: price === null ? 0 : amount(price), quantity };
}

const total = (items: readonly Item[]): number =>
  Math.round(items.reduce((sum, i) => sum + i.price * i.quantity, 0) * 100) / 100;

/** Bukan `crypto.randomUUID`: tidak ada di browser lama dan di halaman http. */
const random = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
const priced = (items: readonly Item[]): TrackEvent['params'] => ({
  currency: 'IDR',
  value: total(items),
  items,
});

/** Istilah yang mirip email atau nomor panjang disembunyikan. */
export const maskSearch = (q: string): string => (hasContactOrNumber(q) ? HIDDEN_TERM : q);

export const pageView = (): TrackEvent => ({ name: 'page_view', id: random(), params: {} });
export const viewItemList = (listId: string, items: readonly Item[]): TrackEvent => ({
  name: 'view_item_list',
  id: random(),
  params: { item_list_id: listId, items: items.slice(0, MAX_ITEMS) },
});
export const viewItem = (i: Item): TrackEvent => ({
  name: 'view_item',
  id: random(),
  params: priced([i]),
});
export const search = (q: string): TrackEvent => ({
  name: 'search',
  id: random(),
  params: { search_term: maskSearch(q) },
});
export const addToCart = (i: Item, id: string): TrackEvent => ({
  name: 'add_to_cart',
  id,
  params: priced([i]),
});
export const beginCheckout = (items: readonly Item[]): TrackEvent => ({
  name: 'begin_checkout',
  id: random(),
  params: priced(items),
});
export const orderPlaced = (
  orderNumber: string,
  value: number,
  items: readonly Item[],
): TrackEvent => ({
  name: 'order_placed',
  id: `order_placed:${orderNumber}`,
  params: { order_id: orderNumber, currency: 'IDR', value, items, payment_type: 'bank_transfer' },
});

/** Nomor pesanan tidak pernah dilaporkan ke platform (kontrak R1a `18` §8) [K]. */
export const reportedPath = (path: string): string =>
  path.replace(/^\/akun\/pesanan\/[^/]+/i, '/akun/pesanan/[nomor]');

/** Akun baru diverifikasi (kontrak R1a `18` §8): sekali, tanpa data pribadi. */
export const signUp = (): TrackEvent => ({
  name: 'sign_up',
  id: random(),
  params: { method: 'email' },
});

const PIXEL_NAMES: Readonly<Partial<Record<TrackEvent['name'], string>>> = {
  view_item: 'ViewContent',
  search: 'Search',
  add_to_cart: 'AddToCart',
  begin_checkout: 'InitiateCheckout',
  order_placed: 'AddPaymentInfo',
  sign_up: 'CompleteRegistration',
};

export interface PixelEvent {
  readonly name: string;
  readonly id: string;
  readonly params: Readonly<Record<string, unknown>>;
}

/** `null`: event ini tidak ada di platform itu (16.3). */
export function pixelEvent(destination: 'META' | 'TIKTOK', e: TrackEvent): PixelEvent | null {
  const name = PIXEL_NAMES[e.name];
  if (name === undefined) return null;
  const { items = [], value, currency, search_term: term } = e.params;
  if (e.name === 'sign_up') return { name, id: e.id, params: {} };
  const money = value === undefined ? {} : { value, currency };
  if (e.name === 'search') {
    return {
      name,
      id: e.id,
      params: destination === 'META' ? { search_string: term } : { query: term },
    };
  }
  const params =
    destination === 'META'
      ? {
          content_type: 'product',
          content_ids: items.map((i) => i.item_id),
          contents: items.map((i) => ({ id: i.item_id, quantity: i.quantity })),
        }
      : {
          content_type: 'product',
          contents: items.map((i) => ({
            content_id: i.item_id,
            content_name: i.item_name,
            quantity: i.quantity,
            price: i.price,
          })),
        };
  return { name, id: e.id, params: { ...params, ...money } };
}
