# @solva/storefront

Storefront publik Solva: React Router v7 framework mode (SSR) dengan cache HTML Redis
(ADR-015, kontrak R1a `docs/contracts/r1a/08-erd-storefront.md`).

- `app/` — rute (beranda, kategori, produk, pencarian, robots, sitemap), metadata SEO, JSON-LD.
- `server/` — server Node: resolusi situs dari Host, redirect domain non-primer, cache HTML
  (`html:{storefrontId}:{host}:{path}?{query}`, segar 60 detik + SWR 10 menit), proxy
  `/api/trpc/storefront.catalog.liveOffer`, aset statis.

Variabel lingkungan: `API_INTERNAL_URL`, `CDN_BASE_URL`, `REDIS_URL` (opsional di dev),
`DEPLOYMENT_ENV` (`production` → index), `STOREFRONT_PORT`/`STOREFRONT_HOST`.

```sh
pnpm --filter @solva/storefront build
pnpm --filter @solva/storefront start
```

QA SEO (kontrak R1a `17` §7.1), hanya membaca:

```sh
pnpm seo:qa https://toko.staging.example --stok-habis=/produk/x --pindah=/produk/lama=/produk/baru --hapus=/produk/y
```

Tambahkan `--production` untuk toko yang sudah boleh di-index.
