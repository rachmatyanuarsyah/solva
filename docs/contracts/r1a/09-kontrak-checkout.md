# Kontrak R1a — 09 Cart, checkout guest, order `PLACED` (S4)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.3.3–3.1.3.5](../../requirements/03-storefront-customer.md), [3.1.5.5](../../requirements/05-pricing.md), [3.1.7.1](../../requirements/07-pajak.md), [3.1.8](../../requirements/08-order.md), [3.1.9.1–3.1.9.3](../../requirements/09-pembayaran.md), [3.1.10.4](../../requirements/10-fulfillment-pengiriman.md), [3.1.15.11](../../requirements/15-akuntansi.md), [parameters](../../requirements/parameters.md), [architecture 7.5, 7.7](../../architecture.md), [api.md 10.3–10.5](../../api.md), data-model 9.x. Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **draf kontrak S4** (PR docs). Keputusan pemilik produk 2026-12-22: DEC-R1A-19 (metode kirim di S4), DEC-R1A-20 (payment `PENDING` + instruksi di S4), DEC-R1A-21 (port captcha, penyedia menyusul), DEC-R1A-22 (S4 dipecah S4a/S4b).

## 0. Lingkup

| Bagian                                                                                                           | S4a | S4b | Slice lain                                                      |
| ---------------------------------------------------------------------------------------------------------------- | --- | --- | --------------------------------------------------------------- |
| Migration: customer guest, cart, metode kirim, order, line, riwayat status, payment `PENDING`, rekening transfer | ✔   |     |                                                                 |
| Cart server (`cart.*`) dan checkout guest (`order.checkout`)                                                     | ✔   |     |                                                                 |
| Repricing server + `PRICE_CHANGED`, batas guest, advisory lock, reservasi, estimasi cost, snapshot               | ✔   |     |                                                                 |
| Payment `PENDING`, batas waktu bayar, instruksi transfer (mode kode unik `NONE`)                                 | ✔   |     | Bukti, review, expiry, `ADD_1_999`: S5                          |
| Metode kirim `PICKUP` + `FLAT_RATE` per order per storefront (admin)                                             | ✔   |     | Tier berat: DEF-R1A-59; shipment/titipan: S7                    |
| Admin: daftar + detail order, metode kirim, tanda rekening transfer                                              | ✔   |     | Pembatalan: S5                                                  |
| Port captcha (`CaptchaVerifier`)                                                                                 | ✔   |     | Penyedia: DEF-R1A-57                                            |
| Halaman keranjang, checkout, dan halaman order (instruksi bayar) di `apps/storefront`                            |     | ✔   |                                                                 |
| Akun customer, login, klaim order guest, batas customer terdaftar (FR-028)                                       |     |     | S2b                                                             |
| Order manual admin (FR-063)                                                                                      |     |     | Setelah S5 (DEF-R1A-60)                                         |
| Promosi/voucher (R1b), pajak `tax.vat` (R1b)                                                                     |     |     | Mesin pajak inti tetap dipanggil dan menghasilkan nol (3.1.7.1) |

## 1. Batas modul

| Modul pemilik                | Tabel                                                                    | Fungsi publik dipakai checkout                                                        |
| ---------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Customer (`customer/`)       | `customer_accounts`, `carts`, `cart_lines`                               | `upsertGuestCustomer`, `loadCartForCheckout`, `convertCart`                           |
| Fulfillment (`fulfillment/`) | `shipping_methods`                                                       | `getCheckoutShippingMethod`, `listCheckoutShippingMethods`                            |
| Order (`order/`)             | `orders`, `order_lines`, `order_status_history`, `order_number_counters` | pemilik alur checkout                                                                 |
| Pembayaran (`payment/`)      | `payments`                                                               | `createPendingManualTransfer`, `transferInstructions`                                 |
| Akuntansi                    | `cash_bank_accounts` (kolom baru §2.8)                                   | `listTransferAccounts`, `assertPolicyApproved` (S6a)                                  |
| Pricing                      | —                                                                        | `resolvePricesInTx`                                                                   |
| Inventory                    | —                                                                        | `reserve` (S3a), `getDefaultSellableWarehouseId`, fungsi baru `getEstimatedUnitCosts` |
| Pajak                        | —                                                                        | kalkulator pajak inti (`tax/calculator.ts`)                                           |

Tidak ada modul yang mengquery tabel modul lain (ADR-001).

## 2. Database (migration 0016)

Semua tabel: `tenant_id`, `company_id`, FK komposit ke induk, `UNIQUE (tenant_id, company_id, id)`, RLS FORCE dengan predikat standar, grant `app_rw`. Uang `numeric(19,4)`, qty `numeric(20,6)` (ADR-011).

### 2.1 `customer_accounts`

| Kolom                         | Aturan                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `email_normalized`            | huruf kecil, trim; unik `(tenant_id, company_id, email_normalized)` (data-model 9.5) |
| `email`, `full_name`, `phone` | nilai terakhir yang diisi; `phone` format E.164 `+62…`                               |
| `kind`                        | `GUEST` (S4); `REGISTERED` ditambahkan S2b                                           |
| `created_at`, `updated_at`    |                                                                                      |

Guest checkout membuat atau memperbarui record tanpa kredensial (3.1.3.3). Tidak ada `created_by` (dibuat oleh customer, bukan staf; dicatat di `CREATED_BY_EXEMPT` schema-lint).

### 2.2 `carts` dan `cart_lines`

| Kolom                            | Aturan                                                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `carts.storefront_id`            | FK komposit ke `storefronts`                                                                                  |
| `carts.token_hash`               | SHA-256 dari token acak 32 byte; unik global. Token mentah hanya di cookie `httpOnly` milik `apps/storefront` |
| `carts.customer_account_id` NULL | diisi S2b saat login (penggabungan)                                                                           |
| `carts.status`                   | `ACTIVE`, `CONVERTED`                                                                                         |
| `carts.expires_at`               | `updated_at + 30 hari` (3.1.3.5); cart kedaluwarsa diperlakukan tidak ada                                     |
| `cart_lines.sku_id`, `qty`       | qty bilangan bulat 1–999 dalam UOM dasar; unik `(cart_id, sku_id)`; maks. 50 baris per cart                   |

Cart tidak menyimpan harga: harga selalu dihitung ulang saat dibaca dan saat checkout.

### 2.3 `shipping_methods`

| Kolom                                                            | Aturan                                                   |
| ---------------------------------------------------------------- | -------------------------------------------------------- |
| `storefront_id`                                                  | FK komposit                                              |
| `code`, `name`                                                   | `code` `^[A-Z0-9][A-Z0-9_-]{0,31}$`, unik per storefront |
| `method_type`                                                    | `PICKUP`, `FLAT_RATE` (3.1.10.4)                         |
| `flat_fee`                                                       | `FLAT_RATE`: ≥ 0, wajib; `PICKUP`: NULL                  |
| `pickup_note` NULL                                               | alamat/instruksi ambil sendiri (wajib untuk `PICKUP`)    |
| `status`, `sort_order`, `created_by`, `created_at`, `updated_at` | `ACTIVE`/`INACTIVE`                                      |

### 2.4 `orders`

| Kolom                                                                                                                            | Aturan                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storefront_id`, `channel_id`                                                                                                    | dari storefront (ADR-012)                                                                                                                                                                   |
| `order_number`                                                                                                                   | `SO-{YYYY}-{000001}` dari `order_number_counters` per company per tahun (3.1.8.5; tidak wajib tanpa celah); unik `(tenant_id, company_id, order_number)`                                    |
| `customer_account_id`                                                                                                            | FK komposit                                                                                                                                                                                 |
| `status`                                                                                                                         | `DRAFT`, `PLACED`, `CONFIRMED`, `IN_FULFILLMENT`, `PARTIALLY_FULFILLED`, `FULFILLED`, `COMPLETED`, `EXPIRED`, `CANCELLED` (3.1.8.1); S4 hanya menulis `PLACED`                              |
| `placed_at`, `payment_deadline_at`                                                                                               | `payment_deadline_at = placed_at + checkout.guest.payment_deadline_hours` (default 6)                                                                                                       |
| `currency`                                                                                                                       | `IDR`                                                                                                                                                                                       |
| `subtotal_amount`, `discount_amount` (0), `tax_amount`, `shipping_amount`, `unique_code_amount` (0 untuk `NONE`), `total_amount` | `total = subtotal − discount + tax + shipping`; kode unik **bukan** bagian tagihan (ADR-024)                                                                                                |
| `checkout_email_hash`, `checkout_device_hash`, `checkout_ip_hash`                                                                | SHA-256 berkunci per tenant (`tenant_id` sebagai salt) untuk batas guest; IP mentah tidak disimpan                                                                                          |
| `access_token_hash`                                                                                                              | SHA-256 token acak untuk halaman order guest (S4b); unik                                                                                                                                    |
| `snapshot` jsonb                                                                                                                 | 3.1.8.4: identitas customer, alamat, metode kirim + tarif, metode bayar, mode kode unik, batas waktu, versi kebijakan pricing/pajak/posting, channel/storefront; data atribusi menyusul S11 |
| `checkout_idempotency_key`                                                                                                       | unik `(tenant_id, company_id, checkout_idempotency_key)`                                                                                                                                    |
| `created_at`, `updated_at`                                                                                                       | tanpa `created_by` staf: `created_actor_type` (`CUSTOMER`, `STAFF`) + `created_by` NULL untuk customer                                                                                      |

Index parsial untuk batas: `(tenant_id, company_id, storefront_id, checkout_email_hash)`, `… checkout_device_hash`, `… checkout_ip_hash` `WHERE status = 'PLACED'`.

### 2.5 `order_lines`

`line_no`, `sku_id`, `product_id`, `sku_code`, `product_name`, `sku_name` (snapshot), `qty`, `unit_price`, `price_source` (`CHANNEL_LIST`, `DEFAULT_LIST`, `BASE_PRICE`) + `price_list_id` NULL, `discount_amount` (0), `tax_amount`, `line_net_amount`, `estimated_unit_cost` NULL (3.1.5.5), `warehouse_id` (alokasi). Immutable setelah insert (trigger), kecuali kolom pembatalan S5.

### 2.6 `order_status_history`

Append-only (trigger menolak UPDATE/DELETE): `order_id`, `from_status` NULL, `to_status`, `reason` NULL, `actor_type` (`CUSTOMER`, `STAFF`, `SYSTEM`), `actor_id` NULL, `occurred_at`. Checkout menulis `NULL → PLACED`.

### 2.7 `payments`

| Kolom                             | Aturan                                                                                                         |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `order_id`                        | unik (satu payment per order di R1a)                                                                           |
| `method`                          | `MANUAL_TRANSFER`                                                                                              |
| `status`                          | `PENDING`, `UNDER_REVIEW`, `PAID`, `PARTIALLY_REFUNDED`, `REFUNDED` (3.1.9.3); S4 hanya `PENDING`              |
| `amount_due`                      | = `orders.total_amount`                                                                                        |
| `unique_code_mode`, `unique_code` | snapshot `payments.manual_transfer.unique_code_mode`; S4 hanya `NONE` → `unique_code` NULL (`ADD_1_999` di S5) |
| `deadline_at`                     | = `orders.payment_deadline_at`                                                                                 |

### 2.8 `cash_bank_accounts` (kolom baru, milik akuntansi)

`show_for_transfer boolean NOT NULL DEFAULT false`, `account_holder text NULL`; CHECK `show_for_transfer` hanya untuk `kind = 'BANK'`, `status = 'ACTIVE'`, dengan `bank_name`, `account_number`, `account_holder` terisi (3.1.9.1).

### 2.9 Katalog event

`order.placed` (architecture 7.7.3) ditambahkan ke `EVENT_CATALOG`: `{ orderId, orderNumber, storefrontId, totalAmount, paymentDeadlineAt }`.

## 3. Procedure tRPC

### 3.1 Storefront (`storefrontProcedure`, konteks dari Host)

| Procedure          | Input                                              | Output                                                                          |
| ------------------ | -------------------------------------------------- | ------------------------------------------------------------------------------- |
| `cart.get`         | `{ cartToken? }`                                   | `Cart` (baris dengan harga terkini, ketersediaan, `sellable`), atau cart kosong |
| `cart.setLine`     | `{ cartToken?, skuId, qty }` (`qty = 0` menghapus) | `{ cartToken, cart }`; token baru bila belum ada/kedaluwarsa                    |
| `checkout.options` | `{ cartToken }`                                    | metode kirim `ACTIVE` storefront, mode captcha efektif                          |
| `order.checkout`   | §4                                                 | `{ orderId, orderNumber, orderToken, totals, paymentDeadlineAt, instructions }` |
| `order.view`       | `{ orderToken }`                                   | ringkasan order guest + instruksi bayar (tanpa data company lain)               |

- `cartToken`/`orderToken` dikirim `apps/storefront` dari cookie (server ke server); browser tidak memegang token di JavaScript.
- `cart.setLine` menolak SKU yang tidak dapat dijual di storefront (`VALIDATION_FAILED`), qty di luar 1–999, dan lebih dari 50 baris. `checkout.guest.max_qty_per_sku` ditegakkan di checkout, bukan di cart (cart tetap dapat diedit).

### 3.2 Admin (`companyProcedure`)

| Procedure                            | Permission          | Catatan                                                    |
| ------------------------------------ | ------------------- | ---------------------------------------------------------- |
| `order.list`                         | `order.read`        | filter status, storefront, tanggal, nomor; paginasi kursor |
| `order.get`                          | `order.read`        | line, snapshot, riwayat status, payment                    |
| `shipping.method.list`               | `storefront.read`   |                                                            |
| `shipping.method.create` / `.update` | `storefront.manage` | idempotency; perubahan tarif tidak mengubah order lama     |
| `accounting.cashBank.update`         | (S6a, sudah ada)    | ditambah `showForTransfer`, `accountHolder`                |

## 4. `order.checkout`

### 4.1 Input

`{ cartToken, idempotencyKey (UUID, per sesi checkout, api.md 10.4), customer: { email, fullName, phone }, shippingMethodId, address? (wajib untuk FLAT_RATE: recipientName, phone, line1, line2?, district, city, province, postalCode, note?), expectedTotal, deviceId (UUID dari cookie perangkat), captchaToken? }`. Alamat IP diambil server dari request (ADR-0045), bukan dari input.

### 4.2 Urutan dalam satu transaksi

1. Idempotency: key yang sama + payload sama → hasil asal; payload berbeda → `IDEMPOTENCY_CONFLICT`.
2. `checkout.guest.enabled` (default `true`); tidak aktif → `FORBIDDEN`.
3. Gerbang kebijakan posting (3.1.15.11): di deployment production, company tanpa pengesahan internal → `POLICY_APPROVAL_REQUIRED` (`assertPolicyApproved`, mode gerbang S6a).
4. Cart `ACTIVE`, milik storefront, tidak kosong, belum kedaluwarsa; selain itu `VALIDATION_FAILED`.
5. Qty per SKU ≤ `checkout.guest.max_qty_per_sku` (default 10; 0 = tanpa batas) → `QTY_LIMIT_EXCEEDED` dengan SKU dan batasnya.
6. Captcha (§6).
7. `pg_advisory_xact_lock` per identitas (email, perangkat, IP; urutan tetap) lalu hitung order belum lunas di storefront (order `PLACED` dengan payment `PENDING`/`UNDER_REVIEW`, 3.1.3.4): email ≥ `checkout.guest.max_unpaid_orders` (2), perangkat ≥ 2, IP ≥ `checkout.guest.max_unpaid_orders_per_ip` (5; 0 = tanpa batas) → `UNPAID_ORDER_LIMIT_REACHED` dengan dimensi yang melewati batas.
8. Repricing (3.1.3.5): `resolvePricesInTx` channel storefront pada waktu checkout; SKU tidak dapat dijual → `VALIDATION_FAILED` (baris disebut); metode kirim `ACTIVE` milik storefront; ongkir; pajak lewat kalkulator inti (nol tanpa modul aktif). `total ≠ expectedTotal` → `PRICE_CHANGED` dengan rincian baru, tanpa perubahan apa pun.
9. Upsert `customer_accounts` (guest).
10. Alokasi gudang: gudang default sellable (DEF-R1A-51); `reserve()` semua line dengan `expiresAt = payment_deadline_at` → stok kurang = `INSUFFICIENT_STOCK` dengan SKU.
11. Estimasi cost per line: average cost pool `(warehouse, sku)` (NULL bila belum ada cost).
12. Nomor order; insert `orders` (+ snapshot), `order_lines`, `order_status_history`, `payments` (`PENDING`); cart → `CONVERTED`.
13. Event `order.placed` di outbox (transaksi yang sama).

Tidak ada panggilan provider di dalam transaksi (AGENTS §4). Email instruksi bayar menyusul S5/S2b lewat event.

### 4.3 Instruksi bayar

Jumlah = `total_amount` (mode `NONE`), batas waktu, nomor order sebagai berita transfer, dan rekening `show_for_transfer` company (bank, nomor, atas nama). Tanpa rekening transfer → checkout ditolak `INTEGRATION_NOT_CONFIGURED` (toko belum siap menerima transfer).

## 5. Admin S4a (apps/web)

- **Order**: daftar (nomor, tanggal, customer, total, status order/payment, batas waktu) dan detail (line dengan harga, sumber harga, estimasi cost hanya untuk `inventory.cost.read`, snapshot alamat dan metode kirim, riwayat status).
- **Metode kirim** per storefront: daftar, tambah, ubah tarif/status.
- **Kas/bank**: tanda "tampil di instruksi transfer" + nama pemilik rekening.

## 6. Captcha (DEC-R1A-21)

- Port `CaptchaVerifier { verify(token, ipHash): Promise<boolean> }`; implementasi penyedia belum ada (DEF-R1A-57).
- Mode efektif = `checkout.guest.captcha` bila penyedia terpasang; tanpa penyedia mode efektif `OFF` (dilaporkan di `checkout.options`), dan batas §4.2 butir 5 dan 7 tetap berlaku.
- `ADAPTIVE` (setelah penyedia ada): wajib bila salah satu dimensi tinggal satu order dari batas, atau laju checkout per IP tinggi.

## 7. Acceptance test

| ID            | Uji                                                                                                                                                                                                           | Slice |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| AT-CHK-01 [K] | Checkout lewat host company A tidak dapat memakai cart, SKU, metode kirim, atau rekening company B; `order.view` dengan token order company lain → NOT_FOUND                                                  | S4a   |
| AT-CHK-02 [K] | Checkout atomik: order + line + riwayat + payment + reservasi + outbox dalam satu transaksi; stok kurang → tidak ada apa pun yang tersimpan, reservasi lain tidak berubah                                     | S4a   |
| AT-CHK-03     | Idempotency: key sama → order sama tanpa reservasi ganda; payload berbeda → `IDEMPOTENCY_CONFLICT`                                                                                                            | S4a   |
| AT-CHK-04     | Repricing: harga berubah setelah item masuk cart → `PRICE_CHANGED` dengan total baru, tidak ada order; total sama → berhasil; snapshot line menyimpan sumber harga dan estimasi cost                          | S4a   |
| AT-CHK-05 [K] | Batas guest: email/perangkat/IP melewati batas → `UNPAID_ORDER_LIMIT_REACHED`; dua checkout paralel untuk identitas yang sama tidak sama-sama lolos (advisory lock); qty per SKU → `QTY_LIMIT_EXCEEDED`       | S4a   |
| AT-CHK-06     | Metode kirim: `FLAT_RATE` menambah ongkir dan mewajibkan alamat; `PICKUP` tanpa ongkir; metode `INACTIVE`/storefront lain ditolak; ubah tarif tidak mengubah order lama                                       | S4a   |
| AT-CHK-07     | Payment `PENDING`, `amount_due = total`, batas waktu = `placed_at + 6 jam`, reservasi `expires_at` = batas waktu; instruksi hanya rekening `show_for_transfer`; tanpa rekening → `INTEGRATION_NOT_CONFIGURED` | S4a   |
| AT-CHK-08     | Gerbang kebijakan: production + company tanpa pengesahan → `POLICY_APPROVAL_REQUIRED`                                                                                                                         | S4a   |
| AT-CHK-09     | Riwayat status append-only; line order immutable; nomor order unik per company                                                                                                                                | S4a   |
| AT-CHK-10     | Admin: `order.list/get` hanya dengan `order.read`; estimasi cost tersembunyi tanpa `inventory.cost.read`; metode kirim hanya dengan `storefront.manage`                                                       | S4a   |
| AT-CHK-11     | Storefront: keranjang, checkout, halaman order (instruksi bayar), cookie `httpOnly`, `PRICE_CHANGED` ditampilkan sebelum order ditempatkan                                                                    | S4b   |

## 8. Keputusan kontrak

| ID     | Keputusan                                                                                    | Rujukan     |
| ------ | -------------------------------------------------------------------------------------------- | ----------- |
| K-S4-1 | Batas guest dihitung dari order `PLACED` ber-index, bukan tabel `checkout_identity_counters` | DEF-R1A-58  |
| K-S4-2 | Identitas batas disimpan sebagai hash bersalt tenant; IP mentah tidak disimpan               | NFR privasi |
| K-S4-3 | Reservasi `expires_at` = batas waktu bayar; expiry dijalankan S5                             | 3.1.8.1     |
| K-S4-4 | Cart tanpa harga tersimpan; `PRICE_CHANGED` membandingkan `expectedTotal` dari klien         | 3.1.3.5     |
| K-S4-5 | Gudang alokasi = gudang default sellable sampai prioritas gudang punya penyimpanan           | DEF-R1A-51  |
| K-S4-6 | Parameter checkout memakai nilai default sampai penyimpanan parameter ada                    | DEF-R1A-48  |
