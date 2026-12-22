# Kontrak R1a — 08 ERD Storefront publik (S2a)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.3](../../requirements/03-storefront-customer.md), [3.1.18](../../requirements/18-cms-seo-customer-care.md), [Bagian 15 SEO](../../seo.md), [architecture 7.8](../../architecture.md), ADR-015, ADR-023, [data-model 9.x](../../data-model.md). Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **draf kontrak S2a** (PR docs). Pembagian S2 (DEC-R1A-15, 2026-12-22): **S2a** → S4 → S2b/S2c/S2d (DEC-R1A-16).

## 0. Lingkup

| Bagian | S2a | S2b | S2c | S2d |
|---|---|---|---|---|
| `apps/storefront` (React Router v7 framework mode, SSR) | ✔ | | | |
| Resolver host → storefront, redirect domain non-primer | ✔ | | | |
| Beranda, listing kategori, detail produk, pencarian (FR-023, FR-024) | ✔ | | | |
| SEO teknis: metadata, canonical, JSON-LD, sitemap, robots (FR-130) | ✔ | | | |
| Redirect 301 otomatis saat slug berubah / produk dihapus (FR-131) | ✔ | | | |
| Produk habis stok dan tidak dapat dijual (FR-132) | ✔ | | | |
| Cache HTML Redis + invalidasi lewat event; `apps/worker` minimal (relay outbox) | ✔ | | | |
| Akun customer, verifikasi email, reset password (FR-025, FR-030 sebagian) | | ✔ | | |
| Custom domain: verifikasi DNS, TLS on-demand, verifikasi ulang harian (FR-022) | | | ✔ | |
| Halaman statis dan blog (FR-129), optimasi gambar (FR-133), pengaturan SEO/robots per storefront | | | | ✔ |

Di luar S2a dan tetap tidak dibangun: cart dan checkout (S4), halaman akun (S2b), `/blog` dan `/halaman` (S2d). Rute itu belum ada di S2a (404).

## 1. Tabel dan objek database (migration 0015)

### 1.1 Ekstensi

`unaccent` dan `pg_trgm` dibuat di schema `public` oleh migrator (superuser), plus fungsi pembungkus `storefront_unaccent(text) RETURNS text IMMUTABLE` yang memanggil `unaccent('unaccent'::regdictionary, $1)`. Pembungkus wajib ada karena `unaccent(text)` tidak `IMMUTABLE`, sehingga tidak dapat dipakai di kolom ter-generate atau index (ADR-023).

### 1.2 `products.search_document` (FTS)

| Kolom | Aturan |
|---|---|
| `search_document tsvector` NULL | Diisi trigger `products_search_document` (BEFORE INSERT/UPDATE OF `name`, `description`, `primary_category_id`, `brand_id`): `setweight(to_tsvector('simple', storefront_unaccent(lower(name))), 'A') ‖ setweight(…kategori utama + brand…, 'B') ‖ setweight(…description…, 'C')` |

- Ganti nama kategori atau brand memperbarui `search_document` produk terkait (trigger AFTER UPDATE OF `name` di `categories`/`brands`).
- Index: GIN `products_search_document_idx` (`search_document`); GIN trigram `products_name_trgm_idx` pada `storefront_unaccent(lower(name)) gin_trgm_ops`.
- Backfill 0015: semua produk yang ada.

### 1.3 `redirects` (data-model 9.x)

| Kolom | Aturan |
|---|---|
| `id`, `tenant_id`, `company_id`, `storefront_id` | FK komposit `(tenant_id, company_id, storefront_id)` → `storefronts` |
| `from_path` | Path absolut tanpa query (`/produk/kopi-lama`); unik `(tenant_id, company_id, storefront_id, from_path)` |
| `to_path` NULL | Wajib untuk 301, NULL untuk 410 |
| `status_code` | `301` atau `410` |
| `source` | `AUTO_SLUG`, `AUTO_DELETE`, `MANUAL` (MANUAL: UI di R2, FR-134) |
| `created_at`, `updated_at` | |

- **Dibuat trigger, bukan service** (supaya semua jalur ubah slug tertangkap): `products`/`categories` AFTER UPDATE OF `slug` → untuk setiap storefront company itu, upsert `from = /produk/{slug lama}` (atau `/kategori/…`) → `to = /produk/{slug baru}`, `AUTO_SLUG`.
- Produk dihapus (`deleted_at` diisi): `from = /produk/{slug}` → `/kategori/{slug kategori utama}` (301) bila kategori utama ada dan tidak dihapus, selain itu 410; `AUTO_DELETE`. Kategori dihapus: `/kategori/{slug}` → 410.
- **Rantai diratakan** (15.1): saat redirect A → B ditulis, baris lain X → A diubah menjadi X → B. Path yang dipakai lagi oleh produk/kategori aktif (slug dikembalikan) menghapus redirect dengan `from_path` itu, supaya halaman baru tidak dialihkan.
- RLS FORCE seperti tabel company lain; `app_rw` SELECT/INSERT/UPDATE/DELETE (trigger berjalan sebagai pemanggil).

### 1.4 Tidak ada tabel baru lain

- Nama toko dari `storefronts.name`. Pengaturan SEO per storefront (judul/deskripsi beranda, blokir crawler AI) dibangun di S2d; sampai itu template default berlaku dan robots mengizinkan semua crawler yang diizinkan 15.4.
- `fulfillment.warehouse_priority` (3.1.10.2) belum punya penyimpanan nilai: ketersediaan di storefront = stok tersedia di **gudang default** company (default parameter itu) (DEF-R1A-51).

## 2. Resolver dan konteks

- Host request (lower-case, tanpa port) → `resolve_storefront_by_host(host)` (0001, SECURITY DEFINER, tidak diubah). Tidak ada baris → 404 generik.
- Konteks `storefrontProcedure`: `{ tenantId, companyId, storefrontId, channelId }`; transaksi baca memasang `app.tenant_id`/`app.company_id` lalu membaca lewat `app_rw` (RLS aktif).
- Domain `ACTIVE` yang bukan `is_primary` → 301 ke domain primer storefront itu (path dan query dipertahankan).
- Tenant `SUSPENDED`/`OFFBOARDING` → seharusnya 503 (3.1.3.1). Resolver 0001 menyaring tenant `ACTIVE` saja, jadi S2a mengembalikan 404; membedakan 503 butuh perubahan fungsi SECURITY DEFINER yang mensyaratkan approval pemilik (AGENTS §6) (DEF-R1A-50).
- Host yang diteruskan dari `apps/storefront` ke API: header `X-Forwarded-Host` dibaca **hanya** dari alamat di `TRUSTED_PROXY_CIDRS` (ADR-0045); dari alamat lain `Host` asli yang dipakai.

## 2.1 Procedure tRPC (`storefrontProcedure`, query saja)

`apps/storefront` memanggil API lewat tRPC HTTP dari loader SSR, meneruskan host asli di `X-Forwarded-Host` (§2). Router tipis; logika di `packages/domain/src/storefront/`, yang membaca tabel katalog/pricing/inventory hanya lewat fungsi publik modul itu (`resolvePricesInTx`, `getAvailability`).

| Procedure | Input | Output | Cache HTML |
|---|---|---|---|
| `storefront.context.get` | — | `{ storefrontId, name, primaryDomain, isPrimaryHost }` | ya |
| `storefront.catalog.home` | — | kategori akar aktif, produk terbaru yang dapat dijual (maks. 24) | ya |
| `storefront.catalog.category` | `{ slug, sort?, page? }` | `Found{ category, breadcrumb, products, total }` \| `Redirect{ to, status: 301 }` \| `Gone` \| `NotFound` | ya |
| `storefront.catalog.product` | `{ slug }` | `Found{ product }` \| `Redirect` \| `Gone` \| `NotFound` | ya |
| `storefront.catalog.search` | `{ q, categorySlug?, sort?, page? }` | `{ products, total }` | ya (kunci memuat query kanonis) |
| `storefront.catalog.sitemap` | `{ page? }` | daftar `{ path, updatedAt }`, atau indeks bila > 10.000 | ya |
| `storefront.catalog.availability` | `{ skuIds }` (1–50) | `[{ skuId, status: 'IN_STOCK' \| 'OUT_OF_STOCK' }]` | **tidak** (data volatil, 7.8) |

- Halaman di-cache sampai 60 detik + SWR, sedangkan stok berubah tanpa event invalidasi. Karena itu tombol beli dan lencana stok diperbarui di klien dari `storefront.catalog.availability` setelah hydration (7.8). HTML awal tetap memuat status saat render untuk SEO.
- Urutan resolusi path `/produk/{slug}`: produk aktif dengan slug itu → `redirects` storefront (`from_path`) → `NotFound`. Produk `ARCHIVED`/tanpa harga dengan slug itu → aturan §3.
- Error: host tak dikenal `NOT_FOUND`; input tidak valid `BAD_REQUEST`. Tidak ada pesan yang mengungkap keberadaan tenant lain.

## 3. Model baca publik

| Objek | Tampil bila | Isi |
|---|---|---|
| Kategori | `status = ACTIVE`, tidak dihapus | nama, slug, deskripsi, parent, produk tampil (paginasi) |
| Produk | `status = ACTIVE`, tidak dihapus, punya ≥ 1 SKU `ACTIVE` dengan harga | nama, slug, deskripsi, brand, kategori utama, atribut, media (URL + alt), SKU (kode, nama varian, harga, ketersediaan) |
| Harga | `resolvePricesInTx` dengan `channelId` storefront, waktu sekarang | harga list setelah pembulatan price list; **tanpa** cost |
| Ketersediaan | Σ `quantity_available` gudang default (§1.4), `> 0` → `InStock`, selain itu `OutOfStock` | status saja, bukan angka stok |

- **Produk `ARCHIVED` atau tanpa harga** (tidak dapat dijual): 301 ke kategori utama bila ada, selain itu 410 (15.1). Diputuskan saat render, bukan lewat `redirects`.
- **Produk habis stok**: 200 dengan `OutOfStock`; tombol beli nonaktif.
- Gambar: `product_media.object_key` → `${CDN_BASE_URL}/${object_key}`; `width`/`height` belum diketahui sampai S2d (rendition), sehingga S2a memakai rasio tetap 1:1 dengan `aspect-ratio` CSS (DEF-R1A-52).

## 4. Cache HTML (architecture 7.8, ADR-015)

- Di `apps/storefront`: kunci `html:{storefrontId}:{host}:{path}?{query kanonis}`; TTL 60 detik, stale-while-revalidate 10 menit; Redis (`REDIS_URL`). Respons 200/301/410 di-cache; 5xx tidak.
- Query kanonis: parameter diurutkan; `utm_*`, `gclid`, `fbclid`, `ttclid` dibuang sebelum kunci dibentuk.
- **Invalidasi lewat event** (wajib, ADR-015): `product.updated`, `product.slug_changed`, `price_list.activated` → hapus semua kunci storefront company itu (`html:{storefrontId}:*` untuk setiap storefront company). `content.published` (S2d) dan `storefront_domain.status_changed` (S2c) menyusul.
- **`apps/worker` minimal**: relay outbox polling (`outbox_events` `PENDING` → handler → `PUBLISHED`, at-least-once, kontrak R0 `04`), satu handler `storefront.cache.invalidate`. Antrean BullMQ, job terjadwal lain, dan email masuk S2b/S5.
- Redis tidak tersedia → render tanpa cache (fail-open untuk baca publik), log peringatan.

## 5. SEO (Bagian 15)

| Halaman | URL | Index | `<title>` default | JSON-LD |
|---|---|---|---|---|
| Beranda | `/` | ya | `{nama toko}` | `Organization`, `WebSite` + `SearchAction` |
| Kategori | `/kategori/{slug}` | ya; filter/sort/paginasi canonical ke URL dasar | `{nama kategori} \| {nama toko}` | `BreadcrumbList` |
| Produk | `/produk/{slug}` (`?varian=` canonical ke produk) | ya | `{nama} – {harga} \| {nama toko}` (`seo_title` menimpa) | `Product` + `Offer` (IDR, `availability`), `BreadcrumbList` |
| Pencarian | `/cari?q=` | `noindex, follow` | `Hasil pencarian "{q}" \| {nama toko}` | — |
| `sitemap.xml` | per storefront | — | — | Beranda, kategori, produk yang dapat dijual (200 saja); dipecah per 10.000 URL (`sitemap-{n}.xml` + indeks) |
| `robots.txt` | per storefront | — | — | Template: izinkan semua; `Disallow: /cari`, `/akun`, `/keranjang`, `/checkout`; `Sitemap:` absolut |

- Canonical selalu absolut ke domain primer.
- `meta description`: `seo_description` produk, selain itu deskripsi dipotong ±155 karakter.
- Staging (`DEPLOYMENT_ENV` ≠ `production`) mengirim `noindex` di semua halaman dan `Disallow: /` di robots.
- `gtin13` hanya bila barcode EAN-13 ada (`sku_barcodes`).

## 6. Pencarian (FR-024, ADR-023)

- Kueri: `websearch_to_tsquery('simple', storefront_unaccent(lower(q)))` ditambah prefiks kata terakhir; diurutkan `ts_rank(search_document, query)` lalu `similarity(storefront_unaccent(lower(name)), q)`.
- Toleransi salah ketik: bila FTS tidak menemukan apa pun, fallback trigram `storefront_unaccent(lower(name)) % q` (ambang default `pg_trgm.similarity_threshold`).
- Filter kategori, sort (`relevansi`, `harga-naik`, `harga-turun`, `terbaru`), paginasi 24 per halaman; `q` 1–100 karakter.

## 7. Acceptance test

| ID | Uji | Slice |
|---|---|---|
| AT-SF-01 [K] | Host company A tidak pernah menampilkan produk/kategori/sitemap company B, termasuk lewat slug yang sama; domain `VERIFIED` (belum `ACTIVE`) → 404 | S2a |
| AT-SF-02 | Domain non-primer → 301 ke primer; host tak dikenal → 404; storefront `DISABLED` → 404 | S2a |
| AT-SF-03 | Produk: HTML awal (tanpa JS) memuat nama, harga, ketersediaan, title, canonical, JSON-LD valid; habis stok → 200 `OutOfStock`; arsip/tanpa harga → 301 ke kategori atau 410; cost tidak pernah ada di HTML | S2a |
| AT-SF-04 | Redirect: ubah slug → 301 satu langkah (rantai diratakan); produk dihapus → 301 ke kategori atau 410; slug dipakai lagi → redirect lama hilang | S2a |
| AT-SF-05 | Pencarian: kata tanpa aksen cocok dengan nama beraksen; salah ketik satu huruf tetap menemukan produk; urutan nama > kategori/brand > deskripsi; `noindex, follow` | S2a |
| AT-SF-06 | Sitemap hanya URL 200 yang dapat di-index, dipecah per 10.000; robots template; staging `noindex` | S2a |
| AT-SF-07 | Cache: respons kedua dari cache; `product.updated` menghapus cache storefront company itu saja; Redis mati → tetap melayani | S2a |
| AT-SF-08 | `X-Forwarded-Host` diabaikan dari alamat di luar `TRUSTED_PROXY_CIDRS` | S2a |
| AT-SF-09 | `storefront.catalog.availability` tidak di-cache; ketersediaan klien berubah setelah stok berubah walau HTML masih dari cache; SKU company lain diabaikan | S2a |

## 8. Keputusan kontrak

| ID | Keputusan | Rujukan |
|---|---|---|
| K-S2-1 | Redirect dibuat trigger database, bukan service | 15.1 |
| K-S2-2 | Resolver 0001 dipakai apa adanya; 503 untuk tenant ditangguhkan ditunda | DEF-R1A-50 |
| K-S2-3 | Ketersediaan dari gudang default sampai prioritas gudang punya penyimpanan | DEF-R1A-51 |
| K-S2-4 | Invalidasi cache per storefront (bukan per URL) di R1a | 7.8 |
| K-S2-5 | `apps/worker` dimulai di S2a sebatas relay outbox + invalidasi cache | ADR-015 |
