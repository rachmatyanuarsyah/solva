# Kontrak R1a — 09 Cart, checkout guest, order `PLACED` (S4)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.3.3–3.1.3.5](../../requirements/03-storefront-customer.md), [3.1.5.5](../../requirements/05-pricing.md), [3.1.7.1](../../requirements/07-pajak.md), [3.1.8](../../requirements/08-order.md), [3.1.9.1–3.1.9.3](../../requirements/09-pembayaran.md), [3.1.10.4](../../requirements/10-fulfillment-pengiriman.md), [3.1.15.11](../../requirements/15-akuntansi.md), [parameters](../../requirements/parameters.md), [architecture 7.5, 7.7](../../architecture.md), [api.md 10.3–10.5](../../api.md) (procedure baru di §3 belum tercantum di 10.5: DEF-R1A-62), [ADR-0045](../../adr/0045-throttle-login-per-ip-dan-reauth-enrolment-mfa-pertama.md), [ADR-0046](../../adr/0046-alamat-klien-lewat-storefront-dan-batas-laju-checkout.md), data-model 9.x. Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **draf kontrak S4** (PR docs). Keputusan pemilik produk 2026-12-22: DEC-R1A-19 (metode kirim di S4), DEC-R1A-20 (payment `PENDING` + instruksi di S4), DEC-R1A-21 (port captcha, penyedia menyusul), DEC-R1A-22 (S4 dipecah S4a/S4b), DEC-R1A-23 (ADR-0046 diterima).

## 0. Lingkup

| Bagian                                                                                                           | S4a | S4b | Slice lain                                                      |
| ---------------------------------------------------------------------------------------------------------------- | --- | --- | --------------------------------------------------------------- |
| Migration: customer guest, cart, metode kirim, order, line, riwayat status, payment `PENDING`, rekening transfer | ✔   |     |                                                                 |
| Cart server (`cart.*`) dan checkout guest (`order.checkout`)                                                     | ✔   |     |                                                                 |
| Repricing server + `PRICE_CHANGED`, batas guest, advisory lock, reservasi, estimasi cost, snapshot               | ✔   |     |                                                                 |
| Payment `PENDING`, batas waktu bayar, instruksi transfer (mode kode unik `NONE`)                                 | ✔   |     | Bukti, review, expiry, `ADD_1_999`: S5                          |
| Metode kirim `PICKUP` + `FLAT_RATE` per order per storefront (admin)                                             | ✔   |     | Tier berat: §2.3.1 (DEF-R1A-59); shipment/titipan: S7                    |
| Admin: daftar + detail order, metode kirim, tanda rekening transfer                                              | ✔   |     | Pembatalan: S5                                                  |
| Port captcha (`CaptchaVerifier`)                                                                                 | ✔   |     | Penyedia: DEF-R1A-57                                            |
| Alamat klien lewat `apps/storefront` + batas laju cart/checkout (ADR-0046)                                       | ✔   | ✔   | S4b: storefront menambahkan `X-Forwarded-For`                   |
| Pembersihan cart kedaluwarsa (oportunistik, DEF-R1A-63)                                                          | ✔   |     |                                                                 |
| Halaman keranjang, checkout, dan halaman order (instruksi bayar) di `apps/storefront`                            |     | ✔   |                                                                 |
| Akun customer, login, klaim order guest, batas customer terdaftar (FR-028)                                       |     |     | S2b                                                             |
| Order manual admin (FR-063)                                                                                      |     |     | Setelah S5 (DEF-R1A-60)                                         |
| Promosi/voucher (R1b), pajak `tax.vat` (R1b)                                                                     |     |     | Mesin pajak inti tetap dipanggil dan menghasilkan nol (3.1.7.1) |

## 1. Batas modul

| Modul pemilik                | Tabel                                           | Fungsi publik dipakai checkout                                                        |
| ---------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------- |
| Customer (`customer/`)       | `customer_accounts`, `carts`, `cart_lines`      | `getOrCreateGuestCustomer`, `findActiveCart`, `convertCart`                           |
| Fulfillment (`fulfillment/`) | `shipping_methods`                              | `getCheckoutShippingMethod`, `listCheckoutShippingMethods`                            |
| Order (`order/`)             | `orders`, `order_lines`, `order_status_history` | pemilik alur checkout; nomor dari `document_sequences` (R0, ADR-035)                  |
| Pembayaran (`payment/`)      | `payments`                                      | `createPendingManualTransfer`, `getPaymentsForOrders`                                 |
| Akuntansi                    | `cash_bank_accounts` (kolom baru §2.8)          | `listTransferAccounts`, `assertPolicyApproved` (S6a)                                  |
| Pricing                      | —                                               | `resolvePricesInTx`                                                                   |
| Registry                     | `config_parameters`, `idempotency_records`      | pembaca parameter (baru, §4.4), `claimIdempotencyKey`, `recordIdempotentResult`       |
| Inventory                    | —                                               | `reserve` (S3a), `getDefaultSellableWarehouseId`, fungsi baru `getEstimatedUnitCosts` |
| Pajak                        | —                                               | kalkulator pajak inti (`tax/calculator.ts`)                                           |

Tidak ada modul yang mengquery tabel modul lain (ADR-001).

## 2. Database (migration 0016)

Semua tabel: `tenant_id`, `company_id`, FK komposit ke induk, `UNIQUE (tenant_id, company_id, id)`, RLS FORCE dengan predikat standar, grant `app_rw`. Uang `numeric(19,4)`, qty `numeric(20,6)` (ADR-011).

Pembaruan schema-lint di PR migration yang sama:

| Daftar                | Tabel                                                                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRANSACTION_TABLES`  | `customer_accounts`, `carts`, `cart_lines`, `shipping_methods`, `orders`, `order_lines`, `order_status_history`, `payments`                                                                       |
| `APPEND_ONLY_TABLES`  | `order_status_history`                                                                                                                                                                            |
| `CREATED_BY_REQUIRED` | `shipping_methods`                                                                                                                                                                                |
| `CREATED_BY_EXEMPT`   | `customer_accounts`, `carts`, `cart_lines`, `payments` (dibuat lewat checkout customer, tanpa user staf); `orders` memakai `created_actor_type` + `created_by` NULL hanya bila `CUSTOMER` (CHECK) |

`CREATED_BY_EXEMPT` sebelumnya hanya berisi tabel sistem. Tabel di atas dimasukkan karena pembuatnya customer tanpa akun staf; alasan ini ditulis sebagai komentar di daftar schema-lint.

Penjaga lain di migration 0016:

- Grant `app_rw` di S4a: SELECT + INSERT untuk semua tabel baru; UPDATE hanya `carts`, `cart_lines`, `shipping_methods`; DELETE hanya `carts`, `cart_lines`. UPDATE untuk `orders`, `payments`, `customer_accounts` diberikan di migration S5/S2b yang membutuhkannya.
- `order_lines` memakai trigger immutable dengan daftar kolom yang boleh berubah (kosong di S4a; S5 menambah kolom pembatalan), bukan daftar append-only schema-lint.
- `orders`: checkout customer wajib `total_amount > 0` (payment transfer selalu > 0); status `DRAFT` boleh mendapat `order_number`, `placed_at`, `payment_deadline_at` saat ditempatkan (order manual, setelah S5).
- `payments.deadline_at` immutable seperti `orders.payment_deadline_at`; keduanya dibuka bersama bila S5 perlu.
- `order_lines.price_list_item_id` wajib milik `price_list_id` line (FK komposit ke constraint baru `price_list_items_list_id_uq`).
- Baris cart dari cart `CONVERTED` tidak dapat ditambah, diubah, atau dihapus (kecuali cascade saat cart dihapus). Batas 50 baris mengandalkan transaksi READ COMMITTED; upsert SKU yang sudah ada tidak dihitung.

### 2.0 Hash identitas dan token

- **Hash identitas** (email, perangkat, IP) = HMAC-SHA256 dengan kunci rahasia server `CHECKOUT_IDENTITY_HASH_KEY` (env, tepat 32 byte (base64), beda per lingkungan), pesan `{tenant_id}:{storefront_id}:{dimensi}:{nilai ternormalisasi}`. `tenant_id` bukan rahasia, jadi tidak dipakai sebagai salt. Kunci tidak diputar di R1a: rotasi mengosongkan batas order belum lunas yang sedang berjalan (hash lama tidak cocok) dan dapat membuat notifikasi yang diproses ulang terkirim sekali lagi (hash penerima `10` §7.1), jadi dilakukan hanya saat insiden dan dicatat di runbook. Api dan worker gagal start bila kunci kosong di production; worker memakai kunci yang sama untuk hash penerima dan tautan notifikasi (`10` §7.1).
- **Token order** = `base64url(HMAC-SHA256(ORDER_ACCESS_TOKEN_KEY, "{tenant_id}:{order_id}"))`. Token tidak disimpan; `orders.access_token_hash` = SHA-256 token untuk pencarian. Karena dapat diturunkan ulang, replay idempotency mengembalikan token yang sama tanpa menyimpannya di `idempotency_records`. Masa berlaku dan pencabutan: §3.3.
- Kedua kunci masuk `.env.example` tanpa nilai.

### 2.1 `customer_accounts`

| Kolom                         | Aturan                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------- |
| `email_normalized`            | huruf kecil, trim; unik `(tenant_id, company_id, email_normalized)` (data-model 9.5)   |
| `email`, `full_name`, `phone` | nilai saat record **dibuat**; tidak pernah ditimpa oleh checkout; `phone` E.164 `+62…` |
| `kind`                        | `GUEST` (S4); `REGISTERED` ditambahkan S2b                                             |
| `created_at`, `updated_at`    |                                                                                        |

Guest checkout membuat record tanpa kredensial bila email belum ada (3.1.3.3), dan **tidak memperbarui** record yang sudah ada: siapa pun yang mengetahui sebuah email tidak dapat menimpa nama atau telepon pemiliknya. Identitas yang diisi pada checkout disimpan di snapshot order. Mulai S2b, order guest untuk email `REGISTERED` tetap ditautkan ke record itu, tetapi tampil di akun customer hanya setelah klaim (S2b). Tidak ada `created_by` (§2).

### 2.2 `carts` dan `cart_lines`

| Kolom                            | Aturan                                                                                                                                                                                                                                 |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `carts.storefront_id`            | FK komposit ke `storefronts`                                                                                                                                                                                                           |
| `carts.token_hash`               | SHA-256 dari token acak 32 byte; unik global. Token mentah hanya di cookie `httpOnly` milik `apps/storefront`                                                                                                                          |
| `carts.customer_account_id` NULL | diisi S2b saat login (penggabungan); `converted_at` wajib terisi tepat saat `CONVERTED`; cart `CONVERTED` tidak dapat diubah (trigger)                                                                                                 |
| `carts.status`                   | `ACTIVE`, `CONVERTED`                                                                                                                                                                                                                  |
| `carts.expires_at`               | `updated_at + 30 hari` (3.1.3.5); cart kedaluwarsa diperlakukan tidak ada; dihapus saat cart baru dibuat di company yang sama (oportunistik, maks. 20 per pembuatan; DEF-R1A-63) (cart `ACTIVE` kedaluwarsa dan `CONVERTED` > 30 hari) |
| `cart_lines.sku_id`, `qty`       | qty bilangan bulat 1–999 dalam UOM dasar; unik `(cart_id, sku_id)`; maks. 50 baris per cart                                                                                                                                            |

Cart tidak menyimpan harga: harga selalu dihitung ulang saat dibaca dan saat checkout.

### 2.3 `shipping_methods`

| Kolom                                                            | Aturan                                                   |
| ---------------------------------------------------------------- | -------------------------------------------------------- |
| `storefront_id`                                                  | FK komposit                                              |
| `code`, `name`                                                   | `code` `^[A-Z0-9][A-Z0-9_-]{0,31}$`, unik per storefront |
| `method_type`                                                    | `PICKUP`, `FLAT_RATE` (3.1.10.4)                         |
| `flat_fee`                                                       | `FLAT_RATE`: ≥ 0, wajib kecuali `weight_tiers` terisi (§2.3.1); `PICKUP`: NULL|
| `pickup_note` NULL                                               | alamat/instruksi ambil sendiri (wajib untuk `PICKUP`)    |
| `status`, `sort_order`, `created_by`, `created_at`, `updated_at` | `ACTIVE`/`INACTIVE`                                      |

#### 2.3.1 Tarif per tier berat (DEF-R1A-59, DEC-R1A-177–179)

Tier berat adalah bentuk tarif `FLAT_RATE`, bukan jenis metode baru (3.1.10.4). Karena itu alamat, shipment, ongkir titipan, dan penyelesaian order tidak berubah.

- **Data (migration `0041`):** kolom `shipping_methods.weight_tiers` jsonb NULL. `FLAT_RATE` mengisi tepat satu dari `flat_fee` atau `weight_tiers`; `PICKUP` keduanya NULL (CHECK `shipping_methods_fee_ck` diganti).
- **Bentuk:** 1–20 baris `{ maxGrams, fee }`. `maxGrams` bilangan bulat 1–10.000.000, naik ketat; `fee` rupiah bulat ≥ 0 (string desimal). Tarif tidak wajib naik.
- **Berat order:** jumlah `skus.weight_grams × qty` semua line, termasuk line SKU non-stok (`track_inventory = false`), dihitung desimal tanpa pembulatan (ADR-011). Tarif = tier pertama dengan `maxGrams` ≥ berat order (batas atas inklusif).
- **SKU tanpa berat** adalah `weight_grams` NULL. Nilai 0 dianggap berat nol yang disengaja.
- **Tidak tersedia:** berat order melebihi tier tertinggi, atau ada line SKU tanpa berat. Metode tidak muncul di `checkout.options`, dan `order.checkout` yang memilihnya → `VALIDATION_FAILED` (`shippingMethodId`). Bila tidak ada metode tersedia, checkout menjelaskan bahwa belum ada metode kirim untuk isi keranjang ini.
- **Perubahan di tengah checkout:** tarif dihitung ulang server (§4.2 butir 7); berbeda dari `expected.shippingAmount` → `PRICE_CHANGED`.
- **Order manual staf** memakai aturan yang sama. Pengecualian: pesanan lama saldo awal (`opening`) tidak diperiksa berat maupun tier; ongkirnya diketik (`14` §4) dan semua metode `ACTIVE` dapat dipilih.
- **Bentuk keluaran:** `checkout.options` menghitung `fee` dari isi cart dan hanya memuat metode yang tersedia. `order.manualContext` memuat semua metode `ACTIVE`; metode bertier `fee = null` dengan `weightTiers`, dan layar menampilkan "menurut berat". Server menghitung tarifnya saat order manual disimpan dan ditempatkan; tidak tersedia → `VALIDATION_FAILED` (`shippingMethodId`). Data halaman produk memuat `fee: null` dan `weightTiers`.
- **Isian berat:** form SKU (buat dan ubah) di `apps/web` mendapat kolom berat (gram per satuan dasar, opsional). Tanpa ini berat hanya dapat diisi lewat API.
- **Snapshot order** menambah `shippingMethod.weightGrams` (string desimal) dan `.tierMaxGrams`; tidak ada pada tarif tetap, `PICKUP`, dan pesanan lama. Keduanya tidak ikut ekspor, sama dengan bagian `shippingMethod` lainnya. Perubahan tier atau berat SKU tidak mengubah order lama.
- **Admin:** `shipping.method.create` / `.update` menerima `flatFee` atau `weightTiers`, tidak keduanya; mengirim salah satu di `.update` mengganti bentuk tarif. `shipping.method.list` menambah `skusWithoutWeight`: jumlah SKU company ber-`status = 'ACTIVE'`, `deleted_at` NULL, `weight_grams` NULL. Layar memperingatkan bila angkanya > 0 dan ada metode bertier `ACTIVE`.
- **Audit dan ekspor:** audit `shipping.method.*` mencatat tier sebagai teks ringkas (`≤1000 g: 10000; …`) dan membandingkan menurut isi. Ekspor `shipping_methods` menambah kolom `weight_tiers`.
- **Halaman produk** menampilkan daftar tier di HTML awal (seo.md 15.4), sama di semua produk termasuk yang tanpa berat; perubahan membersihkan cache lewat `shipping_method.changed`.

### 2.4 `orders`

| Kolom                                                                                                                                                  | Aturan                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `storefront_id`, `channel_id`                                                                                                                          | dari storefront (ADR-012); FK komposit `(storefront_id, channel_id)` ke constraint baru `storefronts_channel_uq`, `shipping_method_id` FK komposit bersama `storefront_id` (metode kirim wajib milik storefront order)                                                                                                                                                                                       |
| `order_number`                                                                                                                                         | `SO-{YYYY}-{000001}` dari `document_sequences` (`doc_type = 'SO'`, `period_key = YYYY`, ADR-035; sama dengan dokumen inventory); `YYYY` = tahun `placed_at` di `Asia/Jakarta`; tidak wajib tanpa celah (3.1.8.5); unik `(tenant_id, company_id, order_number)`                                                                                                                                               |
| `customer_account_id`                                                                                                                                  | FK komposit                                                                                                                                                                                                                                                                                                                                                                                                  |
| `status`                                                                                                                                               | `DRAFT`, `PLACED`, `CONFIRMED`, `IN_FULFILLMENT`, `PARTIALLY_FULFILLED`, `FULFILLED`, `COMPLETED`, `EXPIRED`, `CANCELLED` (3.1.8.1); S4 hanya menulis `PLACED`                                                                                                                                                                                                                                               |
| `placed_at`, `payment_deadline_at`                                                                                                                     | `payment_deadline_at = placed_at + checkout.guest.payment_deadline_hours` (default 6)                                                                                                                                                                                                                                                                                                                        |
| `currency`                                                                                                                                             | `IDR`                                                                                                                                                                                                                                                                                                                                                                                                        |
| `subtotal_amount`, `discount_amount` (0), `tax_amount`, `prices_include_tax`, `shipping_amount`, `unique_code_amount` (0 untuk `NONE`), `total_amount` | `subtotal` = Σ `line_gross_amount` (harga × qty sesuai harga tampil). `total = subtotal − discount + shipping`, ditambah `tax_amount` **hanya** bila `prices_include_tax = false`. Pajak dihitung dari baris barang saja; ongkir di luar dasar pajak (3.1.7.3, ADR-018). `tax_amount` order = estimasi; pajak final ditetapkan di tax point (3.1.7.5, ADR-016). Kode unik **bukan** bagian tagihan (ADR-024) |
| `checkout_email_hash`, `checkout_device_hash`, `checkout_ip_hash`                                                                                      | HMAC §2.0 untuk batas guest; IP mentah tidak disimpan                                                                                                                                                                                                                                                                                                                                                        |
| `access_token_hash`                                                                                                                                    | SHA-256 dari token order §2.0; unik; NULL setelah dicabut (§3.3)                                                                                                                                                                                                                                                                                                                                             |
| `snapshot` jsonb                                                                                                                                       | 3.1.8.4: identitas customer, alamat, metode kirim + tarif, metode bayar, mode kode unik, batas waktu, versi kebijakan pricing/pajak/posting, channel/storefront; data atribusi menyusul S11                                                                                                                                                                                                                  |
| `created_at`, `updated_at`                                                                                                                             | `created_actor_type` (`CUSTOMER`, `STAFF`); CHECK `created_by` NULL ⇔ `CUSTOMER`                                                                                                                                                                                                                                                                                                                             |

Index parsial untuk batas: `(tenant_id, company_id, storefront_id, checkout_email_hash)`, `… checkout_device_hash`, `… checkout_ip_hash` `WHERE status = 'PLACED'`.

### 2.5 `order_lines`

`id` (dibuat domain sebelum insert, dipakai sebagai `sourceId` reservasi), `line_no`, `sku_id`, `product_id`, `sku_code`, `product_name`, `sku_name` (snapshot), `track_inventory` (snapshot), `qty`, `unit_price`, `price_source` (`CHANNEL`, `DEFAULT`, `SKU_BASE` — enum `PriceSource` pricing, kontrak `02`) + `price_list_id` NULL + `price_list_item_id` NULL (kontrak `02` §snapshot), `line_gross_amount`, `discount_amount` (0), `tax_amount`, `line_net_amount`, `estimated_unit_cost` NULL (3.1.5.5), `warehouse_id` (NULL untuk `track_inventory = false`). Immutable setelah insert (trigger), kecuali kolom pembatalan S5.

### 2.6 `order_status_history`

Append-only (trigger menolak UPDATE/DELETE): `order_id`, `from_status` NULL, `to_status`, `reason` NULL, `actor_type` (`CUSTOMER`, `STAFF`, `SYSTEM`), `actor_id` NULL, `occurred_at`. Checkout menulis `NULL → PLACED`.

### 2.7 `payments`

| Kolom                             | Aturan                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `order_id`                        | unik (satu payment per order di R1a)                                                                                      |
| `method`                          | `MANUAL_TRANSFER`                                                                                                         |
| `status`                          | `PENDING`, `UNDER_REVIEW`, `PAID`, `EXPIRED`, `CANCELLED`, `PARTIALLY_REFUNDED`, `REFUNDED` (3.1.9.4); S4 hanya `PENDING` |
| `partially_received`              | boolean, default `false` (3.1.9.3); diisi S5                                                                              |
| `amount_due`                      | = `orders.total_amount`                                                                                                   |
| `unique_code_mode`, `unique_code` | snapshot `payments.manual_transfer.unique_code_mode`; S4 hanya `NONE` → `unique_code` NULL (`ADD_1_999` di S5)            |
| `deadline_at`                     | = `orders.payment_deadline_at`                                                                                            |

### 2.8 `cash_bank_accounts` (kolom baru, milik akuntansi)

`show_for_transfer boolean NOT NULL DEFAULT false`, `account_holder text NULL`; CHECK `show_for_transfer` hanya untuk `kind = 'BANK'`, `status = 'ACTIVE'`, dengan `bank_name`, `account_number`, `account_holder` terisi (3.1.9.1). `accounting.cashBank.update` yang menonaktifkan rekening sekaligus mengosongkan `show_for_transfer` dalam update yang sama, jadi CHECK tidak memblokir penonaktifan. Perubahan `show_for_transfer`, `bank_name`, `account_number`, atau `account_holder` dicatat di audit log (rekomendasi: rekening tujuan uang customer; tidak ada di daftar 3.1.2.4).

### 2.9 Katalog event

`order.placed` (architecture 7.7.3) ditambahkan ke `EVENT_CATALOG`: `{ orderId, orderNumber, storefrontId, totalAmount, paymentDeadlineAt }`.

## 3. Procedure tRPC

### 3.1 Storefront (`storefrontProcedure`, konteks dari Host)

| Procedure                     | Input                                              | Output                                                                                                            |
| ----------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `storefront.cart.get`         | `{ cartToken? }`                                   | `Cart` (baris dengan harga terkini, ketersediaan, `sellable`), atau cart kosong                                   |
| `storefront.cart.setLine`     | `{ cartToken?, skuId, qty }` (`qty = 0` menghapus) | `{ cartToken, cart }`; token baru bila belum ada/kedaluwarsa/`CONVERTED`; `cartToken: null` bila qty 0 tanpa cart |
| `storefront.checkout.options` | `{ cartToken }`                                    | metode kirim `ACTIVE` storefront, mode captcha efektif                                                            |
| `storefront.order.checkout`   | §4                                                 | `{ orderId, orderNumber, orderToken, totals, paymentDeadlineAt, instructions }`                                   |
| `storefront.order.view`       | `{ orderToken }`                                   | §3.3                                                                                                              |

- Semua procedure di bawah namespace `storefront.` (Caddy dev/production hanya meneruskan `/api/trpc/storefront.*` untuk host toko, kontrak `08` §3.2).
- `cartToken`/`orderToken` dikirim `apps/storefront` dari cookie `httpOnly` (server ke server); browser tidak memegang token di JavaScript.
- Batas laju (ADR-0046): `cart.setLine` per alamat klien dan per cart token; `order.checkout` per alamat klien. Melewati batas → `RATE_LIMITED` (kontrak R0 `03`).
- `cart.setLine` menolak SKU yang tidak dapat dijual di storefront (`VALIDATION_FAILED`), qty di luar 1–999, dan lebih dari 50 baris. `checkout.guest.max_qty_per_sku` ditegakkan di checkout, bukan di cart (cart tetap dapat diedit).

### 3.2 Admin (`companyProcedure`)

| Procedure                            | Permission          | Catatan                                                                                                                                                 |
| ------------------------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `order.list`                         | `order.read`        | filter status, storefront, tanggal, nomor; paginasi kursor                                                                                              |
| `order.get`                          | `order.read`        | line (termasuk id, qty batal, dan qty yang belum diserahkan), snapshot, riwayat status; payment hanya dengan `payment.read`; email/telepon/alamat customer hanya dengan `customer.read` (selain itu disamarkan) |
| `shipping.method.list`               | `storefront.read`   |                                                                                                                                                         |
| `shipping.method.create` / `.update` | `storefront.manage` | idempotency; perubahan tarif tidak mengubah order lama; `code` dan `method_type` tidak dapat diubah; tarif rupiah bulat                                 |
| `accounting.cashBank.update`         | (S6a, sudah ada)    | ditambah `showForTransfer`, `accountHolder`                                                                                                             |
| `shipping.storefrontList`            | `storefront.read`   | storefront company (id, nama, status) untuk pemilih di layar metode kirim                                                                               |

Scope `order.read` mengikuti matriks R0 `05`: `T`/`C` melihat semua order company; **`W`** (Warehouse Operator) hanya order yang punya minimal satu line dengan `warehouse_id` di gudang yang ditugaskan kepadanya, dan line gudang lain tidak ditampilkan. Filter diterapkan di query domain, bukan di UI. Scope gudang tidak melihat total order (`totals`/`totalAmount` = `null`), karena total memuat line gudang lain; jumlah line tersembunyi dilaporkan (`hiddenLineCount`). `payment.read` dan `customer.read` hanya dihitung bila company-wide (TENANT/COMPANY, sesuai matriks R0 `05`); grant yang lebih sempit gagal tertutup. Catatan S7: sejak S7a, scope gudang juga mencocokkan `fulfillments.warehouse_id` (kontrak `11` §4.1). Alamat lengkap untuk scope gudang hanya lewat `shipment.recipient` (kontrak `11` §8.5, DEC-R1A-49); `order.get` tanpa `customer.read` tetap hanya kota/provinsi.

### 3.3 Token order guest

- Berlaku sampai order mencapai status akhir (`COMPLETED`, `EXPIRED`, `CANCELLED`) + 30 hari; setelah itu `order.view` → `NOT_FOUND`.
- Dicabut dengan mengosongkan `access_token_hash` (tindakan admin di S5; klaim akun tidak mencabutnya, kontrak `18` §6.3, DEF-R1A-152). Token tidak dapat dipakai ulang karena hash dicari dengan kecocokan persis.
- S4b menyimpan token di cookie `httpOnly`. S5 (tautan email, unggah bukti dari perangkat lain) memakai token yang sama di URL `/order/{token}` lewat `apps/storefront`; tidak ada token kedua.
- `order.view` mengembalikan: id order (untuk `order_placed`, DEC-R1A-158), nomor order, status order dan payment, tanggal, line (nama, qty, harga), subtotal/ongkir/pajak/total, metode kirim, instruksi bayar (§4.3), batas waktu. Email dan telepon disamarkan (`ra***@gmail.com`, `+62***1234`); alamat hanya kota/provinsi. Tidak ada `companyId`, estimasi cost, atau hash identitas.

## 4. `order.checkout`

### 4.1 Input

`{ cartToken, idempotencyKey (UUID, per sesi checkout, api.md 10.4), customer: { email, fullName, phone }, shippingMethodId, address? (wajib untuk FLAT_RATE: recipientName, phone, line1, line2?, district, city, province, postalCode, note?), expected: { lines: [{ skuId, unitPrice }], shippingAmount, total }, deviceId (UUID dari cookie perangkat), captchaToken? }`. Uang dikirim sebagai string desimal skala IDR 0 (`"125000"`).

Alamat klien diambil server dari request, bukan dari input, dengan aturan ADR-0045 yang diperluas ADR-0046: `apps/storefront` masuk `TRUSTED_PROXY_CIDRS` dan **menambahkan** alamat socket yang ia lihat ke `X-Forwarded-For` (tidak meneruskan header klien apa adanya). Server mengambil entri paling kanan yang bukan proxy tepercaya. Rantai production: klien → Caddy (menambahkan alamat klien) → storefront (menambahkan alamat Caddy) → server; hasilnya alamat klien.

### 4.2 Urutan

Captcha (butir 6) diverifikasi lebih dulu, di luar transaksi. Butir lain berjalan dalam satu transaksi.

1. Idempotency lewat `claimIdempotencyKey` R0 (`idempotency_records`, operasi `order.checkout`, `companyId` dari storefront; hash payload mencakup `storefrontId` dan seluruh input kecuali `captchaToken` dan data atribusi, kontrak `17` §4.3). Key + payload sama setelah sukses → hasil asal (token order diturunkan ulang, §2.0); payload berbeda → `IDEMPOTENCY_CONFLICT`; permintaan paralel dengan key sama menunggu kunci baris klaim, lalu mendapat hasil asal. Klaim berada di transaksi checkout, jadi kegagalan bisnis (`PRICE_CHANGED`, batas, stok) me-rollback klaim juga, jadi klien boleh mengulang dengan key yang sama dan `expected` baru. Tidak ada kolom idempotency di `orders`.
2. `checkout.guest.enabled` (default `true`); tidak aktif → `FORBIDDEN`.
3. Gerbang kebijakan posting (3.1.15.11, DEC-R1A-07): `assertPolicyApproved` berlaku di **semua** lingkungan. Pengesahan `INTERNAL` selalu diterima; `PRE_SIGNOFF_TEST` hanya di staging/development/test dengan `ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST=true`. Tanpa pengesahan yang diterima → `POLICY_APPROVAL_REQUIRED`. Ke caller publik, `details` hanya `{ reason: 'STORE_NOT_READY' }`; `policyVersionId`/`policyVersionNo` dibuang (dicatat di log server).
4. Cart `ACTIVE`, milik storefront, tidak kosong, belum kedaluwarsa; selain itu `VALIDATION_FAILED`.
5. Qty per SKU ≤ `checkout.guest.max_qty_per_sku` (default 10; 0 = tanpa batas) → `QTY_LIMIT_EXCEEDED` dengan SKU dan batasnya.
6. Captcha (§6; diverifikasi sebelum transaksi).
7. Repricing (3.1.3.5): `resolvePricesInTx` channel storefront pada waktu checkout; SKU tidak dapat dijual → `VALIDATION_FAILED` (baris disebut); metode kirim `ACTIVE` milik storefront; ongkir; pajak lewat kalkulator inti untuk baris barang saja, `taxPointDate` = tanggal checkout `Asia/Jakarta` (estimasi; nol tanpa modul aktif). `TaxCalculationError` → `INTERNAL_ERROR`. Harga satuan line mana pun, ongkir, atau total berbeda dari `expected` → `PRICE_CHANGED` dengan rincian baru, tanpa perubahan apa pun.
8. Batas order belum lunas, **setelah** repricing (permintaan dengan `expected` salah berhenti di `PRICE_CHANGED` tanpa menyentuh batas; DEF-R1A-65): `pg_advisory_xact_lock(hashtextextended('{storefront_id}:{dimensi}:{hash}', 0))` (bigint) per identitas dengan urutan tetap email → perangkat → IP, lalu hitung `orders` `PLACED` milik storefront dengan hash yang sama. Invarian: order `PLACED` ⇒ payment belum `PAID` (S5 memindahkan order ke `CONFIRMED` dalam transaksi yang sama dengan `PAID`), jadi modul order tidak membaca `payments` (ADR-001). Batas: email dan perangkat masing-masing ≥ `checkout.guest.max_unpaid_orders` (default 2), IP ≥ `checkout.guest.max_unpaid_orders_per_ip` (default 5; 0 = tanpa batas) → `UNPAID_ORDER_LIMIT_REACHED`. Ke caller publik `details` tidak menyebut dimensi (supaya keberadaan order untuk sebuah email tidak terungkap); dimensi dicatat di log server. Kunci IP tidak diambil bila batas IP 0. Transaksi memakai `lock_timeout` 3 s; lock/statement timeout → `CONFLICT` (coba lagi). Banyak pembeli dapat berbagi satu IP (CGNAT), jadi batas IP sengaja longgar.
9. Rekening transfer: tidak ada rekening `show_for_transfer` → `INTEGRATION_NOT_CONFIGURED` (§4.3).
10. `customer_accounts`: ambil record email; buat `GUEST` bila belum ada (tidak memperbarui, §2.1).
11. Alokasi gudang: gudang default sellable (DEF-R1A-51); tidak ada gudang sellable → `INTEGRATION_NOT_CONFIGURED` (toko belum siap). `reserve()` hanya line `track_inventory = true`, `sourceType = 'ORDER_LINE'`, `sourceId` = `order_lines.id` yang dibuat lebih dulu, `expiresAt = payment_deadline_at` → stok kurang = `INSUFFICIENT_STOCK` dengan SKU. Line `track_inventory = false` tidak direservasi dan `warehouse_id` NULL. Setelah alokasi, semua SKU order (termasuk tanpa stok) dikunci `FOR SHARE` (`lockSkusForInventory`); `track_inventory` berbeda dari yang dipakai saat repricing → `VALIDATION_FAILED` (`cartToken`), sama dengan produk yang sedang tidak dapat dipesan (DEC-R1A-45).
12. Estimasi cost per line ber-gudang: average cost pool `(warehouse, sku)` (NULL bila belum ada cost atau tanpa gudang).
13. Nomor order; insert `orders` (+ snapshot), `order_lines`, `order_status_history`, `payments` (`PENDING`); cart → `CONVERTED`.
14. Event `order.placed` di outbox (transaksi yang sama); `recordIdempotentResult` dengan body tanpa token.

Tidak ada panggilan provider di dalam transaksi (AGENTS §4). Email instruksi bayar menyusul S5/S2b lewat event.

### 4.3 Instruksi bayar

Jumlah = `total_amount` (mode `NONE`), batas waktu, nomor order sebagai berita transfer, dan rekening `show_for_transfer` company (bank, nomor, atas nama). Tanpa rekening transfer → checkout ditolak `INTEGRATION_NOT_CONFIGURED` di butir 9 (toko belum siap menerima transfer). Kode ini dipakai ulang dari katalog R0 (konfigurasi wajib belum ada).

### 4.4 Parameter

Parameter `checkout.guest.*` dibaca dari `config_parameters` (R0, scope `STOREFRONT`; definisi sudah ada di `registry/parameters.ts`) dengan fallback ke default [parameters.md](../../requirements/parameters.md). S4a menambah fungsi baca di modul registry; API ubah parameter tetap di luar S4 (DEF-R1A-48). Nilai efektif `payment_deadline_hours` = min(nilai storefront, `payments.manual_transfer.deadline_hours`) sesuai batas di parameters.md (3.1.3.4).

### 4.5 Catatan implementasi S4a

- Telepon customer dan penerima diterima sebagai `+62…`, `62…`, atau `0…`, lalu disimpan E.164 `+62…`.
- Field error memakai jalur titik (`customer.email`, `address.postalCode`, `expected.lines.0.unitPrice`).
- SKU yang tidak lagi dapat dijual → `VALIDATION_FAILED` dengan `details.unsellableSkuIds`.
- `PRICE_CHANGED`: `details` berisi `lines` (`skuId`, `unitPrice`, `qty`), `subtotal`, `shipping`, `tax`, `total`, `pricesIncludeTax`.
- `INSUFFICIENT_STOCK`: `details` hanya `skuId` (tanpa id gudang).
- Total ≤ 0 → `VALIDATION_FAILED` (CHECK `orders_customer_total_ck`).
- Event `order.placed` memakai aktor `SYSTEM` (checkout customer tanpa user staf).
- Pajak dibaca dengan resolver modul di transaksi checkout (`resolveActiveTaxModulesInTx`). Koneksi pool tanpa konteks tidak dipakai, karena akan membaca nol modul.
- Snapshot order memuat juga `pricing.priceListIds` dan `tax.modules` (modul pajak yang menghasilkan pajak); id item price list per baris ada di `order_lines`.
- Replay idempotency mengembalikan hasil asal dengan rekening transfer terkini (bukan salinan lama), dan dicek **sebelum** captcha: token captcha sekali pakai, jadi retry setelah timeout dengan token yang sama tetap mendapat hasil asal. Hash permintaan tidak memuat `captchaToken`, dan baris `expected` diurut per SKU.
- Penyedia captcha error/timeout → `PROVIDER_UNAVAILABLE`.
- Kedua kunci checkout wajib berbeda (server gagal start bila sama).
- `order.view` menghitung masa tenggang 30 hari dari `occurred_at` transisi ke status akhir di `order_status_history`.
- Cart dan `checkout.options` belum memuat pajak: R1a memakai `tax.prices_include_tax = true` (default), jadi total = subtotal + ongkir. Saat R1b membuka `false`, view cart wajib menampilkan pajak dan total.
- `storefront.checkout.options` mengembalikan `guestCheckoutEnabled`, `captchaMode` (efektif), `transferReady`, `shippingMethods` (`fee`, `requiresAddress`), `maxQtyPerSku`, `paymentDeadlineHours`, dan `cart`.

## 5. Antarmuka

### 5.1 Admin S4a (apps/web)

- **Order**: daftar (nomor, tanggal, customer, total, status order/payment, batas waktu) dan detail (line dengan harga, sumber harga, estimasi cost hanya untuk `inventory.cost.read`, snapshot alamat dan metode kirim, riwayat status).
- **Metode kirim** per storefront: daftar, tambah, ubah tarif/status.
- **Kas/bank**: tanda "tampil di instruksi transfer" + nama pemilik rekening.
- Implementasi: layar "Pesanan" (tab Pesanan dan Metode kirim) dan form kas/bank di Akuntansi. `order.list` difilter status, storefront, rentang tanggal (zona waktu company), dan awalan nomor, dengan paginasi kursor; order belum ditempatkan (DRAFT) tidak masuk daftar. Order dengan scope gudang hanya terlihat bila punya line di gudang tersebut; order tanpa line ber-stok tidak terlihat oleh scope gudang.

### 5.2 Storefront S4b (apps/storefront)

- **Rute**: `/keranjang` (lihat, ubah jumlah, hapus), `/checkout` (data pembeli, metode kirim, alamat untuk `FLAT_RATE`, ringkasan), `/pesanan` (status, instruksi transfer, rincian). Halaman produk memuat form "Tambah ke keranjang" (POST ke `/keranjang`, menambah jumlah yang sudah ada). Semua form berfungsi tanpa JavaScript.
- **Cookie** (`HttpOnly`, `SameSite=Lax`, `Secure` di HTTPS): `solva_cart` (token cart, 30 hari, Path `/`), `solva_device` (UUID perangkat untuk batas order belum lunas, 365 hari, dibuat saat checkout pertama), `solva_order` (token order, 30 hari). Semua cookie `Path=/`, karena navigasi klien React Router mengambil `/pesanan.data`, yang tidak cocok dengan `Path=/pesanan`. Token tidak pernah masuk URL atau HTML. Checkout sukses menghapus `solva_cart`, lalu redirect 303 ke `/pesanan`. Membuka `/pesanan` tanpa cookie yang sah → 404 yang sama dengan token salah/dicabut/kedaluwarsa.
- **Cache**: `/keranjang`, `/checkout`, `/pesanan` (termasuk `.data`) tidak memakai cache HTML dan selalu `Cache-Control: no-store`. Halaman produk tetap di-cache; form tambah tidak memuat data per pengunjung, dan header tidak menampilkan jumlah isi keranjang.
- **CSRF**: POST dengan header `Origin` yang bukan origin publik toko (skema + host + port) atau `null` → 403 sebelum render; React Router juga mencocokkan `Origin` dengan origin request (storefront menyamakan skema request dengan skema publik di belakang Caddy). Skema publik dari `STOREFRONT_PUBLIC_SCHEME` (default `https` di production, `http` di lingkungan lain; `http` ditolak di production); skema yang sama menentukan cookie `Secure`.
- **Alamat klien** (ADR-0046): `main.ts` menimpa header internal `x-solva-client-addr` dengan alamat socket; panggilan `cart.setLine` dan `order.checkout` membawa `X-Forwarded-For` = rantai masuk + alamat socket. Compose memberi Caddy dan storefront alamat tetap (`172.28.0.10`, `172.28.0.11`) dan mengisi `TRUSTED_PROXY_CIDRS` api dengan keduanya.
- **`expected` dan `PRICE_CHANGED`**: form menghitung `expected` per metode kirim dari harga cart (subtotal + ongkir). Pajak di luar harga hanya diketahui server, jadi bila ada pajak atau harga berubah, kiriman pertama mendapat `PRICE_CHANGED`; form tampil lagi dengan ringkasan server (subtotal, ongkir, pajak, total) dan `expected` baru, dengan `idempotencyKey` yang sama, dan pembeli menekan "Konfirmasi total & buat pesanan". Order tidak dibuat tanpa total yang cocok dengan yang ditampilkan (AT-CHK-11).
- **Pesan error**: ditulis storefront per kode (`VALIDATION_FAILED` dengan pesan per field, `PRICE_CHANGED`, `UNPAID_ORDER_LIMIT_REACHED` tanpa menyebut dimensi, `QTY_LIMIT_EXCEEDED`, `INSUFFICIENT_STOCK`, `POLICY_APPROVAL_REQUIRED`/`INTEGRATION_NOT_CONFIGURED` sebagai "toko belum siap", `RATE_LIMITED`, `CONFLICT`, `PROVIDER_UNAVAILABLE`, `IDEMPOTENCY_CONFLICT`); pesan API tidak diteruskan.
- **Captcha**: sampai penyedia dipilih (DEF-R1A-57) storefront mengirim `captchaToken: null` dan tidak menampilkan widget (mode efektif `OFF`, §6).

## 6. Captcha (DEC-R1A-21)

- Port `CaptchaVerifier { verify(token, remoteIp): Promise<boolean> }` (penyedia seperti Turnstile/hCaptcha butuh IP mentah; IP tidak disimpan); implementasi penyedia belum ada (DEF-R1A-57).
- Captcha wajib tetapi `captchaToken` kosong atau ditolak penyedia → `VALIDATION_FAILED` dengan field `captchaToken`. Penyedia tidak dapat dihubungi → `PROVIDER_UNAVAILABLE`; panggilan dilakukan **sebelum** transaksi dibuka (AGENTS §4), jadi butir 6 dijalankan di luar transaksi.
- Mode efektif = `checkout.guest.captcha` bila penyedia terpasang; tanpa penyedia mode efektif `OFF` (dilaporkan di `checkout.options`), dan batas §4.2 butir 5 dan 7 tetap berlaku.
- Sampai penyedia dipilih (DEF-R1A-57), verifier yang terpasang diperlakukan wajib untuk `ADAPTIVE` dan `ALWAYS`; tanpa verifier mode efektif `OFF`.
- `ADAPTIVE` (setelah penyedia ada): wajib bila salah satu dimensi tinggal satu order dari batas, atau alamat klien sudah memakai ≥ 50% bucket checkout ADR-0046 di jendela berjalan.

## 7. Acceptance test

| ID            | Uji                                                                                                                                                                                                                                                                                                                                                                                                        | Slice |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| AT-CHK-01 [K] | Checkout lewat host company A tidak dapat memakai cart, SKU, metode kirim, atau rekening company B; `order.view` dengan token order company lain → NOT_FOUND                                                                                                                                                                                                                                               | S4a   |
| AT-CHK-02 [K] | Checkout atomik: order + line + riwayat + payment + reservasi + outbox dalam satu transaksi; stok kurang → tidak ada apa pun yang tersimpan, reservasi lain tidak berubah                                                                                                                                                                                                                                  | S4a   |
| AT-CHK-03 [K] | Idempotency: key sama → order sama dan token sama tanpa reservasi ganda; payload berbeda → `IDEMPOTENCY_CONFLICT`; `PRICE_CHANGED` lalu ulang dengan key sama dan `expected` baru → berhasil                                                                                                                                                                                                               | S4a   |
| AT-CHK-04     | Repricing: harga berubah setelah item masuk cart → `PRICE_CHANGED`, tidak ada order; dua line berubah saling menutup (total sama) → tetap `PRICE_CHANGED`; sama → berhasil; snapshot line menyimpan `price_source`, `price_list_item_id`, estimasi cost; `prices_include_tax` tidak menghitung pajak dua kali                                                                                              | S4a   |
| AT-CHK-05 [K] | Batas guest: email/perangkat/IP melewati batas → `UNPAID_ORDER_LIMIT_REACHED` tanpa menyebut dimensi; dua checkout paralel untuk identitas yang sama tidak sama-sama lolos (advisory lock); qty per SKU → `QTY_LIMIT_EXCEEDED`; dua alamat klien berbeda lewat storefront (`X-Forwarded-For` ditambahkan storefront) dihitung terpisah; header `X-Forwarded-For` palsu dari klien tidak memindahkan bucket | S4a   |
| AT-CHK-06     | Metode kirim: `FLAT_RATE` menambah ongkir dan mewajibkan alamat; `PICKUP` tanpa ongkir; metode `INACTIVE`/storefront lain ditolak; ubah tarif tidak mengubah order lama                                                                                                                                                                                                                                    | S4a   |
| AT-CHK-07 [K] | Order tanpa payment gateway: payment `PENDING`, `amount_due = total`, batas waktu = `placed_at + 6 jam`, reservasi `expires_at` = batas waktu; instruksi hanya rekening `show_for_transfer`; tanpa rekening → `INTEGRATION_NOT_CONFIGURED`                                                                                                                                                                 | S4a   |
| AT-CHK-08 [K] | Gerbang kebijakan: company tanpa pengesahan → `POLICY_APPROVAL_REQUIRED` di semua lingkungan; staging dengan `PRE_SIGNOFF_TEST` + flag → lolos; tanpa flag → ditolak; `details` publik tanpa ID versi                                                                                                                                                                                                      | S4a   |
| AT-CHK-09     | Riwayat status append-only; line order immutable; nomor order unik per company                                                                                                                                                                                                                                                                                                                             | S4a   |
| AT-CHK-10     | Admin: `order.list/get` hanya dengan `order.read`; scope `W` hanya melihat order/line gudangnya; payment tersembunyi tanpa `payment.read`; PII customer disamarkan tanpa `customer.read`; estimasi cost tersembunyi tanpa `inventory.cost.read`; metode kirim hanya dengan `storefront.manage`                                                                                                             | S4a   |
| AT-CHK-12     | Customer guest: checkout dengan email yang sudah ada tidak mengubah `full_name`/`phone` record; snapshot order memuat identitas yang diisi                                                                                                                                                                                                                                                                 | S4a   |
| AT-CHK-13     | SKU `track_inventory = false` dapat di-checkout tanpa reservasi (`warehouse_id` NULL); tanpa gudang sellable → `INTEGRATION_NOT_CONFIGURED`                                                                                                                                                                                                                                                                | S4a   |
| AT-CHK-14     | Batas laju: `cart.setLine` dan `order.checkout` melewati bucket ADR-0046 → `RATE_LIMITED`; pembersihan oportunistik menghapus cart kedaluwarsa dan cart `CONVERTED` > 30 hari (DEF-R1A-63)                                                                                                                                                                                                                 | S4a   |
| AT-CHK-15     | `order.view`: field tersamar sesuai §3.3; token order setelah status akhir + 30 hari atau dicabut → `NOT_FOUND`                                                                                                                                                                                                                                                                                            | S4a   |
| AT-CHK-16     | `storefront.checkout.options` (metode kirim, captcha efektif, `transferReady`); captcha wajib dengan verifier → `VALIDATION_FAILED`; penyedia error → `PROVIDER_UNAVAILABLE`; retry dengan token captcha bekas → hasil asal                                                                                                                                                                                | S4a   |
| AT-CHK-17     | Pajak modul aktif: harga belum termasuk pajak → pajak ditambahkan; termasuk pajak → total tetap (tanpa pajak ganda); ongkir di luar DPP                                                                                                                                                                                                                                                                    | S4a   |
| AT-CHK-18     | Probe batas: `expected` salah dengan email di batas → `PRICE_CHANGED`; urutan baris `expected` tidak mengubah hash idempotency                                                                                                                                                                                                                                                                             | S4a   |
| AT-CHK-19 [K] | Tier berat: tarif dihitung server dari berat SKU × qty; tepat di batas memakai tier itu, di atasnya tier berikut; melebihi tier tertinggi atau ada SKU tanpa berat → metode tidak ditawarkan dan checkout menolaknya; tarif berubah → `PRICE_CHANGED` | DEF-R1A-59 |
| AT-CHK-20 | Tier berat: input tidak sah ditolak per field (`flatFee` dan `weightTiers` sekaligus, batas tidak naik, lebih dari 20 tier); ubah tier tidak mengubah order lama; order manual memakai aturan sama; halaman produk memuat daftar tier | DEF-R1A-59 |
| AT-CHK-11     | Storefront: keranjang, checkout, halaman order (instruksi bayar), cookie `httpOnly`, `PRICE_CHANGED` ditampilkan sebelum order ditempatkan                                                                                                                                                                                                                                                                 | S4b   |

## 8. Keputusan kontrak

| ID     | Keputusan                                                                                                 | Rujukan                        |
| ------ | --------------------------------------------------------------------------------------------------------- | ------------------------------ |
| K-S4-1 | Batas guest dihitung dari order `PLACED` ber-index, bukan tabel `checkout_identity_counters`              | DEF-R1A-58                     |
| K-S4-2 | Identitas batas disimpan sebagai HMAC dengan kunci rahasia server; IP mentah tidak disimpan               | NFR privasi                    |
| K-S4-3 | Reservasi `expires_at` = batas waktu bayar; expiry dijalankan S5                                          | 3.1.8.1                        |
| K-S4-4 | Cart tanpa harga tersimpan; `PRICE_CHANGED` membandingkan harga per line, ongkir, dan total dari klien    | 3.1.3.5                        |
| K-S4-5 | Gudang alokasi = gudang default sellable sampai prioritas gudang punya penyimpanan                        | DEF-R1A-51                     |
| K-S4-6 | Parameter checkout dibaca dari `config_parameters` dengan fallback default; API ubah parameter di luar S4 | §4.4, DEF-R1A-48               |
| K-S4-7 | Idempotency checkout memakai `idempotency_records` R0; token order diturunkan dengan HMAC, tidak disimpan | api.md 10.4                    |
| K-S4-8 | Nomor order memakai `document_sequences` (`SO`)                                                           | ADR-035                        |
| K-S4-9 | Alamat klien lewat storefront dan batas laju cart/checkout mengikuti ADR-0046                             | ADR-0045, ADR-0046, DEF-R1A-54 |
