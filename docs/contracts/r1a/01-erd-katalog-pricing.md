# ERD Fisik — Slice 1: Katalog & UOM + Pricing

> Bagian dari [R1a Technical Contract Pack](README.md) · Kontrak R1a-01 · Status: DRAFT
> Sumber: requirements [3.1.4](../../requirements/04-katalog-uom.md), [3.1.5](../../requirements/05-pricing.md); data-model 9.1, 9.3, 9.5; SEO 15.1.
> Materialisasi: `packages/db/migrations/0006_catalog_pricing.sql` (R1a-02).

`data-model.md` 9.3 hanya mendaftar **nama** tabel katalog dan pricing; bentuk fisiknya belum ada. Berkas ini menetapkannya (DEF-R1A-01).

## 1. Tabel

| Tabel | Isi | Scope | Soft delete | `created_by` |
|---|---|---|---|---|
| `uoms` | Satuan (PCS, BOX, KG) | Company | — (status `INACTIVE`) | ya |
| `categories` | Kategori pohon (`parent_id`) | Company | `deleted_at` | ya |
| `brands` | Merek | Company | `deleted_at` | ya |
| `products` | Produk: nama, slug, deskripsi, kategori utama, brand, atribut, SEO | Company | `deleted_at` | ya |
| `product_categories` | Kategori tambahan (many-to-many) | Company | — | ya |
| `product_variants` | Varian produk (`option_values` JSON) | Company | — (status) | ya |
| `skus` | Unit jual & stok: kode, base UOM, `track_inventory`, `base_price`, `tax_category`, berat/dimensi | Company | `deleted_at` | ya |
| `sku_barcodes` | Barcode per SKU | Company | — | ya |
| `sku_uom_conversions` | Konversi UOM pembelian default per SKU; menyimpan salinan `base_uom_id` SKU | Company | — | ya |
| `product_media` | Media produk/SKU dengan `alt_text` wajib | Company | — | ya |
| `price_lists` | Price list default (`channel_id` NULL) atau per channel | Company | — (status `ARCHIVED`) | ya |
| `price_list_items` | Harga per SKU dengan rentang efektif | Company | — | ya |

Tipe mengikuti 9.1: uang `NUMERIC(19,4)`, quantity/konversi/dimensi `NUMERIC(20,6)`, status `TEXT` + `CHECK`, PK UUIDv7 diisi aplikasi.

## 2. Kunci dan FK

Setiap tabel: `UNIQUE (tenant_id, company_id, id)` (L-7) dan FK komposit `(tenant_id, company_id, …)` (L-3, ADR-008).

| Aturan | Penegakan |
|---|---|
| SKU unik per company, termasuk SKU terhapus (kode tidak dipakai ulang) | `skus_code_uq (tenant_id, company_id, sku_code)` |
| Barcode unik per company | `sku_barcodes_uq (tenant_id, company_id, barcode)` |
| Slug produk/kategori/brand unik per company di antara baris aktif | Partial unique index `WHERE deleted_at IS NULL` |
| Varian SKU milik produk yang sama | FK `(tenant_id, company_id, product_id, variant_id)` → `product_variants (tenant_id, company_id, product_id, id)` |
| SKU memakai UOM company sendiri | FK komposit `skus_base_uom_fk` |
| Konversi > 0 dan bukan base UOM, termasuk saat base UOM SKU diganti | `CHECK (conversion_to_base > 0)`; kolom `base_uom_id` dijaga FK `(tenant_id, company_id, sku_id, base_uom_id)` → `skus (…, id, base_uom_id)` `ON UPDATE CASCADE` + `CHECK (uom_id <> base_uom_id)` |
| Media yang menunjuk SKU: SKU milik produk yang sama | FK `(tenant_id, company_id, product_id, sku_id)` → `skus (tenant_id, company_id, product_id, id)` |
| Price list default ACTIVE maks. satu per company | Partial unique `WHERE status='ACTIVE' AND channel_id IS NULL` |
| Price list ACTIVE maks. satu per channel | Partial unique `WHERE status='ACTIVE' AND channel_id IS NOT NULL` |
| Rentang efektif item tidak tumpang tindih per `(price_list_id, sku_id, min_qty)` | `EXCLUDE USING gist (… tstzrange(effective_from, effective_until, '[)') WITH &&)` — butuh `btree_gist` |
| Price list `ACTIVE` wajib `activated_at`; `DRAFT` boleh langsung `ARCHIVED` | `CHECK (status <> 'ACTIVE' OR activated_at IS NOT NULL)` |
| Riwayat harga tidak dapat dihapus (INV-P2) | `price_list_items → price_lists` `ON DELETE RESTRICT`; `app_rw` tanpa hak `DELETE` pada `price_lists` dan `price_list_items` |
| Mata uang price list = base currency | `CHECK (currency = 'IDR')` — sama dengan `companies_currency_ck` |
| Tier harga (`min_qty > 1`) belum ada di R1a | `CHECK (min_qty = 1)`; dilonggarkan migration R2 (FR-045) |
| Harga ≥ 0 | `CHECK (price >= 0)`, `CHECK (base_price IS NULL OR base_price >= 0)` |
| Alt text wajib (FR-133) | `CHECK (length(btrim(alt_text)) > 0)` |

## 3. RLS dan hak akses

Pola company-scoped migration `0001` (ADR-0029): `ENABLE` + `FORCE ROW LEVEL SECURITY`, policy `<tabel>_tenant_isolation` dengan `nullif(current_setting(...), '')`. **Lebih ketat dari `0001`:** `WITH CHECK` juga membatasi `company_id` bila konteks company di-set, sehingga konteks company A1 tidak dapat menulis baris company A2 dalam tenant yang sama. `app_rw` mendapat `SELECT, INSERT, UPDATE, DELETE`, kecuali `DELETE` pada `price_lists` dan `price_list_items`. Tidak ada `SECURITY DEFINER` atau `BYPASSRLS` baru.

Celah yang sama pada tabel R0 (`WITH CHECK` hanya `tenant_id`) dicatat sebagai DEF-R1A-08, tidak diubah di slice ini.

## 4. Invariant yang ditegakkan aplikasi (bukan database)

| ID | Invariant | Alasan tidak di DB |
|---|---|---|
| INV-C1 | `track_inventory` tidak dapat diubah setelah SKU punya movement (3.1.4) | Tabel `inventory_movements` baru ada di slice S3. Saat S3, aturan ini **wajib** dipindah ke trigger. |
| INV-C1 (DEC-R1A-45) | `track_inventory` juga tidak dapat diubah selama SKU ada di order `PLACED`, `CONFIRMED`, `IN_FULFILLMENT`, atau `PARTIALLY_FULFILLED`. `catalog.sku.update` → `CONFLICT`, `details.reason = 'SKU_IN_OPEN_ORDER'` | Trigger database yang sama (`04` §4), karena Catalog tidak memanggil Order (architecture 7.4). Order `DRAFT` tidak menghalangi (baris ditulis ulang saat `order.place`); `EXPIRED` tidak menghalangi, tetapi late payment-nya diperiksa ulang (`10` §6.2). Checkout dan `order.place` mengunci semua SKU order `FOR SHARE` (`lockSkusForInventory`) sebelum menulis `order_lines`, lalu menolak bila `track_inventory` berbeda dari yang dipakai saat harga dihitung |
| INV-C2 | `base_uom_id` tidak dapat diubah setelah SKU punya movement atau dipakai baris PO | Sama dengan INV-C1. |
| INV-C3 | Perubahan slug produk/kategori membuat redirect 301 `AUTO_SLUG` (FR-131) dan event `product.slug_changed` | Tabel `redirects` milik slice S2 (CMS & SEO). Sampai S2, perubahan slug produk yang `ACTIVE` **ditolak** `INVALID_STATE_TRANSITION`. Sejak S2a: diizinkan, redirect lewat port CMS & SEO ([`08`](08-erd-storefront.md) §2.2). |
| INV-C4 | Produk `ACTIVE` wajib punya minimal satu SKU `ACTIVE` | Lintas baris; diperiksa saat aktivasi. |
| INV-C5 | Pohon kategori tanpa siklus (A→B→A ditolak `VALIDATION_FAILED`) | Database hanya menolak induk = diri sendiri; deteksi siklus butuh penelusuran pohon. |
| INV-P1 | Aktivasi price list: semua item valid; status `DRAFT → ACTIVE` menyetel `activated_at`; price list ACTIVE lama di slot yang sama di-`ARCHIVED` **lebih dulu**, lalu list baru diaktifkan, dalam satu transaksi (partial unique index diperiksa seketika) | Butuh dua baris dalam satu transaksi. |
| INV-P2 | Item price list `ACTIVE` tidak diedit di tempat: perubahan harga = tutup item lama (`effective_until`) + item baru; harga berbatas waktu menambah item lanjutan dengan harga lama (DEC-R1A-01) | Riwayat harga harus utuh untuk audit dan snapshot. |

## 5. Perluasan L-10

Daftar tertutup L-10 (`12-amandemen-pasca-n15.md` A-1) diperluas dengan 12 tabel di atas: master data katalog dan harga dibuat oleh manusia dan menjadi bahan audit perubahan harga. `schema-lint.mjs` memuat daftar ini; kolom `price` dan `base_price` masuk daftar `MONEY_COLUMNS`.

## 6. Keputusan desain (dicatat agar tidak ditebak ulang)

| # | Keputusan | Alasan |
|---|---|---|
| K-1 | Slug unik **per company**, bukan per storefront | Katalog company-scoped (OD-01); satu company dapat punya >1 storefront, dan slug yang sama untuk produk berbeda di dua storefront company yang sama akan membingungkan. Lebih ketat dari 15.1, tidak melanggarnya. (DEF-R1A-02) |
| K-2 | `effective_from`/`effective_until` bertipe `timestamptz`, rentang `[)` | Perubahan harga bisa berlaku jam tertentu (flash sale R2); `date` memaksa batas tengah malam UTC. UI memasukkan tanggal dalam zona waktu company. (DEF-R1A-03) |
| K-3 | Kategori utama di `products.primary_category_id`, tambahan di `product_categories` | Redirect produk dihapus menuju "kategori utama" (15.1) butuh satu kategori yang pasti. |
| K-4 | `product_media` menyimpan `object_key`; rendisi WebP/AVIF milik `media_renditions` (slice S2) | Hindari dua pemilik data media; FR-133 dipenuhi saat S2. (DEF-R1A-04) |
| K-5 | `sku_uom_conversions` adalah **default** untuk form PO; baris PO tetap menyimpan snapshot konversinya sendiri | 3.1.4 menempatkan konversi di baris PO; snapshot mencegah perubahan master mengubah PO lama. |
| K-6 | `track_inventory` DEFAULT `true` | Barang fisik adalah kasus umum D2C; SKU jasa/digital mematikannya secara eksplisit. |
| K-7 | SKU `INACTIVE` atau terhapus tidak dapat dijual walau ada harga | Konsisten dengan "SKU tanpa harga tidak dapat dijual" (3.1.5.1). |

## 7. Acceptance test slice 1 (database)

ID baru, tidak memakai ulang ID mana pun. Berkas: `packages/db/tests/0006_catalog_pricing.test.mjs`, dijalankan di CI terhadap PostgreSQL nyata.

| ID | Yang dibuktikan |
|---|---|
| AT-CAT-01 | SKU ganda dalam satu company ditolak; kode sama di company/tenant lain diterima |
| AT-CAT-02 | SKU yang menunjuk produk atau UOM company/tenant lain ditolak FK komposit |
| AT-CAT-03 | Varian milik produk lain ditolak |
| AT-CAT-04 | Konversi ≤ 0, konversi ke base UOM, dan `base_uom_id` palsu ditolak; konversi valid diterima |
| AT-CAT-05 | Barcode ganda per company ditolak; `alt_text` kosong ditolak |
| AT-CAT-06 | RLS di 12 tabel: konteks tenant A tidak melihat/menulis tenant B; konteks company A1 tidak melihat/menulis company A2; tanpa konteks, nol baris |
| AT-CAT-12 | Mengganti base UOM SKU ke UOM yang sudah jadi konversinya ditolak; ke UOM lain diterima dan konversi ikut |
| AT-CAT-13 | Media dengan SKU milik produk lain ditolak |
| AT-PRC-01 | Rentang efektif tumpang tindih ditolak; rentang bersambung `[)` diterima |
| AT-PRC-02 | Satu ACTIVE default per company, satu ACTIVE per channel; DRAFT tidak dibatasi |
| AT-PRC-03 | Harga negatif dan `min_qty ≠ 1` ditolak |
| AT-PRC-08 | Price list `DRAFT` boleh langsung `ARCHIVED`; `ACTIVE` tanpa `activated_at` ditolak |
| AT-PRC-09 | `app_rw` tidak dapat menghapus item harga maupun price list |

Acceptance tingkat aplikasi (resolusi harga, INV-C*/INV-P*) ada di [`02-kontrak-trpc-katalog-pricing.md`](02-kontrak-trpc-katalog-pricing.md) §6.
