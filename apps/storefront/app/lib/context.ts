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
}

declare module 'react-router' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- augmentasi modul react-router
  interface AppLoadContext extends StorefrontLoadContext {}
}
