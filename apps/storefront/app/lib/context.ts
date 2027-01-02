import type { StorefrontApi } from './api.server';
import type { SiteInfo } from './types';

/** Konteks loader yang diisi server (server/server.ts). */
export interface StorefrontLoadContext {
  readonly api: StorefrontApi;
  /** Host request (huruf kecil, tanpa port). */
  readonly host: string;
  readonly site: SiteInfo;
  /** Origin kanonis (https://domain-primer). */
  readonly origin: string;
  readonly cdnBaseUrl: string;
  /** Selain produksi: noindex di semua halaman, robots `Disallow: /` (15.4). */
  readonly noindex: boolean;
  /**
   * `X-Forwarded-For` untuk panggilan tulis (cart/checkout, ADR-0046): header masuk + alamat
   * socket. `undefined` bila alamat socket tidak diketahui (uji).
   */
  readonly forwardedFor?: string;
  /** Sebagian data render gagal dibaca: halaman ini tidak boleh masuk cache bersama. */
  readonly markDegraded?: () => void;
  /** Cookie `Secure` (produksi/HTTPS). */
  readonly secureCookies: boolean;
}

declare module 'react-router' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- augmentasi modul react-router
  interface AppLoadContext extends StorefrontLoadContext {}
}
