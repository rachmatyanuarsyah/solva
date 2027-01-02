# Kontrak R1a — 08 Storefront publik (S2a)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.3](../../requirements/03-storefront-customer.md), [3.1.18](../../requirements/18-cms-seo-customer-care.md), [Bagian 15 SEO](../../seo.md), [architecture 7.4, 7.7, 7.8](../../architecture.md), ADR-001, ADR-012, ADR-015, ADR-023, [data-model 9.x](../../data-model.md), kontrak R1a [`01`](01-erd-katalog-pricing.md)/[`02`](02-kontrak-trpc-katalog-pricing.md). Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **draf kontrak S2a** (PR docs). Pembagian S2 diputuskan pemilik produk 2026-12-22 (DEC-R1A-15); urutan **S2a → S4 → S2b/S2c/S2d** (DEC-R1A-16).

## 0. Lingkup

| Bagian                                                                                                                                      | S2a | S2b | S2c | S2d |
| ------------------------------------------------------------------------------------------------------------------------------------------- | --- | --- | --- | --- |
| `apps/storefront` (React Router v7 framework mode, SSR)                                                                                     | ✔   |     |     |     |
| Resolver host → storefront, redirect domain non-primer (FR-021 sebagian)                                                                    | ✔   |     |     |     |
| Beranda, listing kategori, detail produk, pencarian (FR-023 sebagian, FR-024)                                                               | ✔   |     |     |     |
| SEO teknis: metadata, Open Graph/Twitter, canonical, JSON-LD, sitemap, robots template (FR-130 sebagian)                                    | ✔   |     |     |     |
| Redirect 301 otomatis saat slug produk berubah (FR-131); port redirect hapus                                                                | ✔   |     |     |     |
| Produk habis stok, diarsipkan, dan tanpa harga (FR-132)                                                                                     | ✔   |     |     |     |
| Cache HTML Redis + invalidasi lewat event; `apps/worker` minimal (relay outbox)                                                             | ✔   |     |     |     |
| Akun customer, verifikasi email, reset password, klaim order guest, batas customer terdaftar (FR-025, FR-026 sisa, FR-028, FR-030 sebagian) |     | ✔   |     |     |
| Custom domain: verifikasi DNS, TLS on-demand, verifikasi ulang harian (FR-021 sisa, FR-022)                                                 |     |     | ✔   |     |
| Halaman statis dan blog (FR-129, FR-023 sisa), optimasi gambar (FR-133), pengaturan SEO/robots per storefront (FR-130 sisa)                 |     |     |     | ✔   |

Di luar S2a: cart dan checkout (S4), halaman akun (S2b), `/blog` dan `/halaman` (S2d). Rute itu belum ada di S2a (404).

## 1. Batas modul (ADR-001, architecture 7.4)

Modul `storefront` (`packages/domain/src/storefront/`) **tidak** mengquery tabel modul lain. Ia menyusun halaman dari fungsi publik baru milik modul pemilik tabel, semuanya berjalan di dalam transaksi pemanggil (`tx` dengan konteks tenant/company terpasang):

| Modul pemilik                           | Fungsi publik baru (S2a)                                                                                                            | Isi                                                                                                                                                                               |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Katalog (`catalog/public.ts`)           | `listPublicCategories(tx)`                                                                                                          | Kategori `ACTIVE` tidak dihapus, dengan parent                                                                                                                                    |
|                                         | `findPublicCategoryBySlug(tx, slug)`                                                                                                | `Found` \| `Inactive` \| `NotFound`                                                                                                                                               |
|                                         | `listPublicProducts(tx, { categoryId?, sort, page, channelId, at })`                                                                | Produk dapat dijual (§4), total, paginasi                                                                                                                                         |
|                                         | `findPublicProductBySlug(tx, { slug, channelId, at })`                                                                              | `Sellable{ … }` \| `NotSellable{ primaryCategory? }` \| `NotFound`                                                                                                                |
|                                         | `searchPublicProducts(tx, { q, categoryId?, sort, page, channelId, at })`                                                           | §7                                                                                                                                                                                |
|                                         | `listPublicSitemapEntries(tx, { channelId, at, offset, limit })`                                                                    | Path dan `updated_at`                                                                                                                                                             |
| Pricing (`pricing/pricing.ts`)          | `resolvePricesInTx` (sudah ada)                                                                                                     | Harga per SKU                                                                                                                                                                     |
|                                         | fungsi SQL `pricing_sku_has_price(tenant_id, company_id, sku_id, channel_id, at) RETURNS boolean STABLE` (0015, `SECURITY INVOKER`) | Sama dengan "ada harga" di `resolvePricesInTx`: list channel → list default → `base_price`. Dipakai katalog untuk menyaring produk dapat dijual di SQL tanpa memuat seluruh hasil |
| Inventory (`inventory/reservations.ts`) | `getAvailability` (sudah ada), `getDefaultSellableWarehouseId(tx)`                                                                  | §4.3                                                                                                                                                                              |
| CMS & SEO (`seo/redirects.ts`)          | `recordSlugRedirect(tx, …)`, `recordGoneRedirect(tx, …)`, `findRedirect(tx, { storefrontId, path })`                                | §2.2                                                                                                                                                                              |

- Uji paritas wajib: `pricing_sku_has_price` = `resolvePricesInTx(...).source ≠ NOT_SELLABLE` untuk matriks kasus 02 §3 (AT-SF-11).
- Fungsi publik katalog tidak mengembalikan cost, `created_by`, atau kolom internal.

## 2. Database (migration 0015)

### 2.1 Pencarian

- Ekstensi `unaccent` dan `pg_trgm` di schema `public` (migrator superuser).
- Pembungkus `public.storefront_unaccent(text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT SET search_path = pg_catalog, public` dengan badan `SELECT public.unaccent('public.unaccent'::regdictionary, $1)`. Kamus dan fungsi ditulis lengkap dengan schema supaya index tetap benar saat restore/reindex. Pembungkus wajib ada karena `unaccent(text)` tidak `IMMUTABLE`, sehingga tidak dapat dipakai di index.
- Kolom `products.search_document tsvector` NULL, diisi trigger `products_search_document` (BEFORE INSERT/UPDATE OF `name`, `description`, `primary_category_id`, `brand_id`, `search_document`; nilai yang ditulis langsung selalu dihitung ulang): bobot A = nama, B = nama kategori utama + nama brand, C = deskripsi; tiap bagian `to_tsvector('simple', storefront_unaccent(lower(…)))`. Trigger ini milik katalog (tabel katalog membaca tabel katalog).
- Ganti nama kategori/brand menyegarkan `search_document` produk terkait (trigger AFTER UPDATE OF `name` di `categories`/`brands`).
- Index: GIN `products_search_document_idx`; GIN trigram `products_name_trgm_idx` pada `storefront_unaccent(lower(name)) gin_trgm_ops`. Backfill semua produk.

### 2.2 `redirects` (data-model 9.x, milik CMS & SEO)

| Kolom                                            | Aturan                                                                                                                                          |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `tenant_id`, `company_id`, `storefront_id` | FK komposit `(tenant_id, company_id, storefront_id)` → `storefronts`                                                                            |
| `from_path`                                      | Path absolut tanpa query, cocok `^/(produk\|kategori)/[a-z0-9]+(-[a-z0-9]+)*$` di R1a; unik `(tenant_id, company_id, storefront_id, from_path)` |
| `to_path` NULL                                   | Wajib untuk 301, NULL untuk 410; CHECK `to_path IS DISTINCT FROM from_path`                                                                     |
| `status_code`                                    | `301` atau `410`                                                                                                                                |
| `source`                                         | `AUTO_SLUG`, `AUTO_DELETE`, `MANUAL` (MANUAL: UI di R2, FR-134)                                                                                 |
| `created_at`, `updated_at`                       |                                                                                                                                                 |

RLS FORCE seperti tabel company lain; `app_rw` SELECT/INSERT/UPDATE/DELETE.

**Penulisan lewat port CMS & SEO, di transaksi yang sama dengan perubahan katalog** (bukan trigger; tabel `redirects` bukan milik katalog). Untuk setiap storefront company:

`recordSlugRedirect(tx, { oldPath, newPath, source })`, berurutan:

1. Hapus baris dengan `from_path = newPath` (path dipakai lagi; mencegah siklus A → B → A).
2. Ratakan rantai: baris `to_path = oldPath` diubah menjadi `to_path = newPath`.
3. Upsert `oldPath → newPath`, 301.

`recordGoneRedirect(tx, { path, fallbackPath | null, source })`: fallback ada → seperti di atas dengan 301; tidak ada → upsert `path` 410, dan baris lain `to_path = path` ikut menjadi 410 (`to_path` NULL).

Dipanggil oleh katalog:

| Kejadian katalog                                                                       | Panggilan                                                                                                                          | Catatan                                                                                                                                                                               |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slug produk berubah, produk pernah `ACTIVE` (status sekarang `ACTIVE` atau `ARCHIVED`) | `recordSlugRedirect('/produk/{lama}', '/produk/{baru}', AUTO_SLUG)` + event `product.slug_changed { productId, oldSlug, newSlug }` | S2a mencabut penolakan INV-C3 (`01` §INV-C3, `02` `catalog.product.update`). Produk `DRAFT` tidak pernah publik: tanpa redirect, tanpa event                                          |
| Produk menjadi `ACTIVE` dengan slug yang pernah dipakai                                | Hapus baris `from_path` path itu (`clearRedirectFrom`)                                                                             | Saat dibuat (DRAFT) redirect lama dibiarkan: produk DRAFT tidak publik, jadi alamat lama tetap dialihkan sampai produk baru aktif. Resolusi path juga mendahulukan objek aktif (§3.2) |
| Produk dihapus (`deleted_at`), kategori dihapus, slug kategori berubah                 | Port tersedia; **belum ada jalurnya** di layanan katalog R1a (`02` tidak punya hapus produk/kategori atau ubah slug kategori)      | Disambungkan saat jalur itu dibuat (DEF-R1A-53)                                                                                                                                       |

Produk `ARCHIVED` atau tanpa harga tidak ditulis ke `redirects`; diputuskan saat render (§4.2).

### 2.4 Resolver dan antrean outbox (SECURITY DEFINER baru, disetujui pemilik 2026-12-22)

Keduanya mengikuti pola `resolve_storefront_by_host` 0001/0007: `LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp`, dimiliki role NOLOGIN BYPASSRLS `solva_resolver`, `REVOKE ALL … FROM PUBLIC`, `GRANT EXECUTE … TO app_rw` (dibungkus guard keberadaan role).

| Fungsi                                                    | Mengembalikan                                                                                                                          | Aturan                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `resolve_storefront_by_host_v2(p_host text)` (DEC-R1A-18) | `TABLE (tenant_id, company_id, storefront_id, channel_id, is_primary, tenant_status)` (`is_primary` untuk 301 domain non-primer, §3.1) | Sama dengan 0001 (domain `ACTIVE`, storefront `ACTIVE`, company `ACTIVE`, cocok `lower(p_host)`), kecuali filter tenant: tenant `ACTIVE`, `SUSPENDED`, atau `OFFBOARDING` dikembalikan beserta statusnya; status tenant lain tidak. Konteks dari baris `storefronts` (ADR-012). Fungsi 0001 tidak diubah (expand/contract); pemakainya dipindah ke v2 dan 0001 dicabut di migration kontrak terpisah setelah tidak ada pemakai |
| `outbox_pending_tenants(p_limit int)` (DEC-R1A-17)        | `SETOF uuid`                                                                                                                           | Tenant dengan event `PENDING`/`FAILED` jatuh tempo, urut event jatuh tempo tertua per tenant (adil antar-tenant), `LIMIT least(greatest(p_limit, 1), 1000)`. Hanya ID tenant; pemilik fungsi hanya punya SELECT kolom `tenant_id, status, next_attempt_at, recorded_at`, bukan payload                                                                                                                                         |

### 2.3 Tidak ada tabel lain

- Nama toko dari `storefronts.name`. Pengaturan SEO per storefront (judul/deskripsi beranda, blokir crawler AI) di S2d; sampai itu template default berlaku.
- `fulfillment.warehouse_priority` belum punya penyimpanan nilai: S2a memakai nilai default parameter itu, yaitu gudang default company (DEF-R1A-51).

## 3. Resolver, routing, dan konteks

### 3.1 Host

- Host request (lower-case, tanpa port, tanpa titik di akhir) → `resolve_storefront_by_host_v2(host)` (0015, §2.4). Tidak ada baris → 404 generik.
- `Host` memang dipilih klien; yang dilindungi adalah bahwa resolver hanya melayani domain `ACTIVE` dan isinya publik. Karena itu tidak ada header host terusan yang perlu dipercaya: `apps/storefront` memanggil API dengan header `Host` = host request asli, dan Caddy meneruskan `Host` apa adanya. `X-Forwarded-Host` tidak dibaca. `TRUSTED_PROXY_CIDRS` (ADR-0045) tidak berubah.
- Konteks diambil dari baris `storefronts` (ADR-012), bukan dari kolom baris domain: `{ tenantId, companyId, storefrontId, channelId }`. Transaksi baca memasang `app.tenant_id`/`app.company_id` lalu membaca sebagai `app_rw` (RLS aktif).
- Domain `ACTIVE` yang bukan `is_primary` → 301 ke domain primer storefront itu (path dan query dipertahankan).
- Tenant `SUSPENDED`/`OFFBOARDING` → 503 halaman generik tanpa nama toko (3.1.3.1); procedure → `TENANT_SUSPENDED` (kontrak R0 `03` §2). Tidak ada data tenant dibaca. Respons 503 tidak di-cache (DEC-R1A-18, DEF-R1A-50).

### 3.2 Procedure tRPC (`storefrontProcedure`, query saja)

Loader SSR `apps/storefront` memanggil API lewat tRPC HTTP jaringan internal. Browser memanggil procedure volatil lewat `/api/trpc/…` di **domain storefront itu sendiri** (same-origin); Caddy hanya meneruskan `/api/trpc/storefront.*` pada host storefront ke API dengan `Host` asli (prefiks `/api` dilepas); `/api/*` lain di host storefront dibalas 404. Router tipis; logika di modul `storefront` (§1).

| Procedure                      | Input                                | Output                                                                                                                                    | Cache HTML                           |
| ------------------------------ | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `storefront.context.get`       | —                                    | `{ storefrontId, name, primaryDomain, isPrimaryHost }`                                                                                    | ya                                   |
| `storefront.catalog.home`      | —                                    | kategori akar aktif, produk terbaru dapat dijual (maks. 24)                                                                               | ya                                   |
| `storefront.catalog.category`  | `{ slug, sort?, page? }`             | `Found{ category, breadcrumb, products, total }` \| `Redirect{ to }` \| `Gone` \| `NotFound`                                              | ya                                   |
| `storefront.catalog.product`   | `{ slug }`                           | `Found{ product }` \| `Redirect{ to }` \| `Gone` \| `NotFound`                                                                            | ya                                   |
| `storefront.catalog.search`    | `{ q, categorySlug?, sort?, page? }` | `{ products, total }`                                                                                                                     | tidak (q bebas → kunci tak terbatas) |
| `storefront.catalog.sitemap`   | `{ page? }`                          | indeks atau daftar `{ path, updatedAt }`                                                                                                  | ya                                   |
| `storefront.content.shell`     | —                                    | `{ policies, blockAiCrawlers }` (footer, robots.txt)                                                                                      | ya                                   |
| `storefront.content.articles`  | `{ page? }`                          | `{ articles, total, page, pageSize }` (`20` §4)                                                                                           | ya                                   |
| `storefront.content.article`   | `{ slug }`                           | konten terbit, atau 301/410/404                                                                                                           | ya                                   |
| `storefront.content.page`      | `{ slug }`                           | konten terbit, atau 301/410/404                                                                                                           | ya                                   |
| `storefront.catalog.liveOffer` | `{ skuIds }` (1–50, unik)            | `[{ skuId, price, status: 'IN_STOCK' \| 'OUT_OF_STOCK' }]`; SKU bukan milik company storefront atau tidak dapat dijual tidak dikembalikan | **tidak** (data volatil, 7.8)        |

- HTML di-cache (§5), sedangkan stok dan harga terjadwal (`effective_from`/`effective_until`) berubah tanpa event. Karena itu harga dan status stok di halaman produk diperbarui di klien dari `liveOffer` setelah hydration (7.8); HTML awal tetap memuat nilai saat render untuk SEO (15.4).
- Resolusi `/produk/{slug}`: produk tidak dihapus dengan slug itu (`Sellable` → `Found`, `NotSellable` → §4.2) → `findRedirect` (`301` → `Redirect`, `410` → `Gone`) → `NotFound`. `/kategori/{slug}` sama, dengan kategori `INACTIVE` → `NotFound` (dapat aktif lagi).
- Error: host tak dikenal `NOT_FOUND`; input tidak valid `BAD_REQUEST`. Tidak ada pesan yang mengungkap keberadaan tenant lain.
- Batas laju per IP untuk procedure publik belum ada di S2a. Saat ditambahkan, alamat klien dari loader SSR butuh keputusan proxy tepercaya terpisah (ADR-0045 hanya mengizinkan alamat Caddy) (DEF-R1A-54).

## 4. Model baca publik

### 4.1 Objek

| Objek               | Tampil bila                                                                                     | Isi                                                                                                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kategori            | `status = ACTIVE`, tidak dihapus                                                                | nama, slug, deskripsi, parent, produk dapat dijual (paginasi 24)                                                                                     |
| Produk dapat dijual | `status = ACTIVE`, tidak dihapus, ≥ 1 SKU `ACTIVE` tidak dihapus dengan `pricing_sku_has_price` | nama, slug, deskripsi, brand, kategori utama, atribut, media (URL + alt), SKU (kode, nama varian, harga, ketersediaan, `gtin13` bila barcode EAN-13) |
| Harga               | `resolvePricesInTx` dengan `channelId` storefront, `at` = waktu render                          | harga **apa adanya** sesuai 02 §3 (mode `tax.prices_include_tax`, tanpa pembulatan); **tanpa** cost                                                  |

### 4.2 Produk tidak dapat dijual (15.1)

- `ARCHIVED`, atau `ACTIVE` tanpa SKU berharga: 301 ke `/kategori/{slug}` kategori utama bila kategori itu `ACTIVE` dan tidak dihapus; selain itu 410.
- `DRAFT`: `NotFound` (tidak pernah publik).
- Habis stok: 200 dengan `OutOfStock`; tombol beli nonaktif.

### 4.3 Ketersediaan

Ada gudang di daftar gudang efektif storefront (`fulfillment.warehouse_priority` difilter `PHYSICAL`, `is_sellable`, `ACTIVE`; tanpa nilai atau semua terlewati → gudang default company) dengan `quantity_available > 0` (lewat `getAvailability`; pool negatif dihitung 0) → `InStock`, selain itu `OutOfStock`. Hanya status, bukan angka. Sejak S7a (kontrak `11` §3; sebelumnya gudang default saja, DEF-R1A-51).

### 4.4 Gambar

`product_media.object_key` → `${CDN_BASE_URL}/${object_key}`. Rendition dan dimensi nyata baru ada di S2d, jadi S2a memakai rasio 1:1 lewat `aspect-ratio` CSS dan `width`/`height` atribut 1:1 (DEF-R1A-52). Gambar utama produk di-preload, tidak lazy.

## 5. Cache HTML (architecture 7.8, ADR-015)

- Di `apps/storefront`: kunci `html:{storefrontId}:{host}:{path}?{query kanonis}`; TTL 60 detik, stale-while-revalidate 10 menit; Redis (`REDIS_URL`). Respons 200/301/410 di-cache; 404 dan 5xx tidak.
- Query kanonis: parameter diurutkan; `utm_*`, `gclid`, `fbclid`, `ttclid` dibuang.
- **Invalidasi lewat event** (ADR-015): `product.updated`, `product.slug_changed`, `price_list.activated` → hapus semua kunci setiap storefront company event itu (K-S2-4). `content.published` (S2d) dan `storefront_domain.status_changed` (S2c) menyusul.
- `setPriceListItems` pada list `ACTIVE` sudah menerbitkan `price_list.activated` (02 §4, `pricing.ts`).
- Celah yang tetap: perubahan kategori (buat, pindah, status) dan harga terjadwal tidak punya event (katalog event 7.7.3 tidak memuat event kategori). Halaman memperbaruinya paling lambat setelah TTL ditambah satu request SWR; harga dan stok di halaman produk sudah dikoreksi klien oleh `liveOffer` (DEF-R1A-55).
- Kunci hanya dari parameter yang dibaca halaman (`/kategori/*`: `page`, `sort`); halaman `/cari` tidak di-cache karena Redis berbagi memori `noeviction` dengan antrean (deployment.md 13.3.3).
- Redis tidak tersedia → render tanpa cache (fail-open untuk baca publik) dan log peringatan.

### 5.1 `apps/worker` minimal

- Relay outbox polling (`PENDING`/`FAILED` → handler → `PUBLISHED`, at-least-once, kontrak R0 `04`), satu consumer `storefront.cache.invalidate`, dedup lewat `inbox_processed_events (consumer, event_id)`.
- Consumer memeriksa ulang di transaksi berkonteks: `company_id` event milik `tenant_id` event (dibaca sebagai `app_rw` dengan konteks tenant event). Tidak cocok → event `DEAD_LETTER`, tidak ada cache dihapus (roadmap 17.x, R0 [K]).
- **Peran database relay** — `outbox_events` berada di bawah RLS FORCE, sehingga `app_rw` tanpa `app.tenant_id` tidak melihat satu baris pun. Worker login sebagai `app_rw`, memanggil `outbox_pending_tenants` (§2.4, DEC-R1A-17), lalu menjalankan `runRelayOnce(pool, transport, limit, tenantId)` per tenant dengan `app.tenant_id` terpasang. Tidak ada role login baru dan tidak ada `BYPASSRLS` pada koneksi.
- Relay menolak (DEAD_LETTER langsung, `PoisonEventError`) baris outbox yang envelope-nya tidak sama dengan kolom baris (`tenant_id`, `company_id`, `event_id`), karena consumer memakai envelope sedangkan RLS/FK menjaga kolom. Galat consumer yang pasti tidak akan berhasil (pasangan tenant/company tidak cocok, id bukan UUID) juga langsung DEAD_LETTER; `attempt_count` tetap jumlah percobaan nyata.
- Klaim memberi lease 300 detik (`next_attempt_at`) dan pencatatan hasil hanya mengubah baris `PENDING`/`FAILED`, sehingga lebih dari satu replika worker tidak saling menimpa hasil.
- Consumer cache mencatat `inbox_processed_events` **setelah** menghapus cache (menyimpang dari pola R0 `04` §4 yang mencatat sebelum efek): efeknya idempoten, dan mencatat lebih dulu membuat cache basi tidak terhapus bila penghapusan gagal.
- Penghapusan digabung per putaran relay: storefront yang sudah dihapus cache-nya di putaran itu dilewati. Satu tenant yang gagal tidak menahan tenant lain. DEAD_LETTER dicatat log level `error` untuk alerting (R0 `04` §4).
- Antrean BullMQ, job terjadwal lain, dan email masuk S2b/S5.

## 6. SEO (Bagian 15)

| Halaman       | URL                                               | Index                                    | `<title>` default                                       | JSON-LD                                                                                                                                                                                   |
| ------------- | ------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Beranda       | `/`                                               | ya                                       | `{nama toko}`                                           | `Organization`, `WebSite` + `SearchAction` ke `/cari?q={search_term_string}`                                                                                                              |
| Kategori      | `/kategori/{slug}`                                | ya; sort/paginasi canonical ke URL dasar | `{nama kategori} \| {nama toko}`                        | `BreadcrumbList`                                                                                                                                                                          |
| Produk        | `/produk/{slug}` (`?varian=` canonical ke produk) | ya                                       | `{nama} – {harga} \| {nama toko}` (`seo_title` menimpa) | `Product` + `Offer` (IDR, `availability`), `BreadcrumbList`                                                                                                                               |
| Pencarian     | `/cari?q=`                                        | `noindex, follow`                        | `Hasil pencarian "{q}" \| {nama toko}`                  | —                                                                                                                                                                                         |
| `sitemap.xml` | per storefront                                    | —                                        | —                                                       | Beranda, kategori aktif, produk dapat dijual (URL 200 saja); > 10.000 URL → indeks + `/sitemaps/sitemap-{n}.xml`                                                                          |
| `robots.txt`  | per storefront                                    | —                                        | —                                                       | Template: izinkan semua crawler (15.4); `Disallow: /akun`, `/keranjang`, `/checkout`, `/api/`; `Sitemap:` absolut. `/cari` **tidak** di-disallow supaya crawler membaca `noindex, follow` |

- Setiap halaman index: canonical absolut ke domain primer, `meta description` (`seo_description`, selain itu deskripsi dipotong ±155 karakter), Open Graph (`og:title`, `og:description`, `og:url`, `og:image`, `og:type` = `product`/`website`) dan Twitter card `summary_large_image`.
- Staging (`DEPLOYMENT_ENV` ≠ `production`) mengirim `noindex` di semua halaman dan `Disallow: /` di robots.
- Informasi ongkir dan kebijakan retur di HTML awal (15.4) butuh modul pengiriman (S7) dan konten kebijakan (S2d); belum di S2a (DEF-R1A-56).

## 7. Pencarian (FR-024, ADR-023)

- Normalisasi: `qn = storefront_unaccent(lower(btrim(q)))`, dipakai di sisi FTS dan trigram.
- FTS: token `qn` dipisah spasi, karakter selain huruf/angka dibuang, lalu disusun `to_tsquery('simple', 't1 & t2 & … & tn:*')` (token terakhir prefiks). Urutan: `ts_rank(search_document, query)` lalu `similarity(storefront_unaccent(lower(name)), qn)`.
- Toleransi salah ketik: bila FTS tidak menemukan apa pun, fallback `storefront_unaccent(lower(name)) % qn` (ambang default `pg_trgm.similarity_threshold`), urut `similarity`.
- Hanya produk dapat dijual (§4.1). Filter kategori; sort `relevansi` (default), `terbaru`, `nama`. Sort harga **tidak** ada di S2a karena butuh harga per SKU di SQL; menyusul bila pricing menyediakan fungsi harga SQL (K-S2-6). `q` 1–100 karakter; paginasi 24.

## 8. Acceptance test

| ID           | Uji                                                                                                                                                                                                                                                                          | Slice |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| AT-SF-01 [K] | Host company A tidak pernah menampilkan produk/kategori/sitemap/redirect company B, termasuk lewat slug yang sama; domain `VERIFIED` (belum `ACTIVE`) → 404                                                                                                                  | S2a   |
| AT-SF-02     | Domain non-primer → 301 ke primer; host tak dikenal → 404; storefront `DISABLED` → 404; tenant `SUSPENDED`/`OFFBOARDING` → 503 tanpa nama toko dan tidak di-cache                                                                                                            | S2a   |
| AT-SF-03     | Produk: HTML awal (tanpa JS) memuat nama, harga, ketersediaan, title, canonical, OG, JSON-LD valid; habis stok → 200 `OutOfStock`; arsip/tanpa harga → 301 ke kategori `ACTIVE` atau 410; `DRAFT` → 404; cost tidak pernah ada di HTML                                       | S2a   |
| AT-SF-04     | Redirect: slug A → B → C menghasilkan A → C dan B → C (satu langkah); A → B lalu B → A tidak membentuk siklus dan `/produk/A` melayani produk; slug lama dipakai produk lain → halaman produk itu, bukan redirect; produk `DRAFT` ganti slug → tanpa redirect                | S2a   |
| AT-SF-05     | Pencarian: kata tanpa aksen cocok dengan nama beraksen dan sebaliknya, huruf besar diabaikan; prefiks kata terakhir cocok; salah ketik satu huruf tetap menemukan produk; urutan nama > kategori/brand > deskripsi; `noindex, follow`                                        | S2a   |
| AT-SF-06     | Sitemap hanya URL 200 yang dapat di-index, dipecah per 10.000; robots template; staging `noindex`                                                                                                                                                                            | S2a   |
| AT-SF-07     | Cache: respons kedua dari cache; `product.updated` dan `price_list.activated` (termasuk dari `setPriceListItems` list aktif) menghapus cache storefront company itu saja; Redis mati → tetap melayani                                                                        | S2a   |
| AT-SF-08     | `X-Forwarded-Host` dari klien tidak pernah mengubah storefront yang dilayani                                                                                                                                                                                                 | S2a   |
| AT-SF-09     | `liveOffer` tidak di-cache; nilai klien berubah setelah stok/harga berubah walau HTML dari cache; SKU company lain dan SKU tidak dapat dijual tidak dikembalikan                                                                                                             | S2a   |
| AT-SF-10 [K] | Worker: event dengan `company_id` yang bukan milik `tenant_id`-nya → `DEAD_LETTER`, tidak ada cache dihapus; event yang sama dua kali → satu efek                                                                                                                            | S2a   |
| AT-SF-12 [K] | `resolve_storefront_by_host_v2` dan `outbox_pending_tenants`: dimiliki `solva_resolver`, tidak dapat dieksekusi `PUBLIC`; `outbox_pending_tenants` tidak mengembalikan kolom selain `tenant_id`; v2 tidak mengembalikan domain non-`ACTIVE` atau company/storefront nonaktif | S2a   |
| AT-SF-11     | Paritas `pricing_sku_has_price` dengan `resolvePricesInTx` untuk matriks 02 §3                                                                                                                                                                                               | S2a   |

## 9. Keputusan kontrak

| ID     | Keputusan                                                                                            | Rujukan                |
| ------ | ---------------------------------------------------------------------------------------------------- | ---------------------- |
| K-S2-1 | Redirect ditulis port CMS & SEO dalam transaksi katalog, bukan trigger                               | 15.1, ADR-001          |
| K-S2-2 | Resolver v2 mengembalikan status tenant untuk 503; 0001 tetap sampai dicabut                         | DEC-R1A-18, DEF-R1A-50 |
| K-S2-3 | Ketersediaan dari gudang default                                                                     | DEF-R1A-51             |
| K-S2-4 | Invalidasi cache per storefront (bukan per URL) di R1a                                               | 7.8                    |
| K-S2-5 | `apps/worker` dimulai di S2a sebatas relay outbox + invalidasi cache, lewat `outbox_pending_tenants` | ADR-015, DEC-R1A-17    |
| K-S2-6 | Tanpa sort harga di S2a                                                                              | §7                     |
| K-S2-7 | Host diambil dari `Host` request; `X-Forwarded-Host` tidak dibaca                                    | ADR-012, ADR-0045      |
