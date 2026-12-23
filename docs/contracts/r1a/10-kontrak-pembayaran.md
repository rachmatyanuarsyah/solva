# Kontrak R1a — 10 Pembayaran transfer manual, expiry, notifikasi (S5)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.8](../../requirements/08-order.md), [3.1.9](../../requirements/09-pembayaran.md), [3.1.7.5](../../requirements/07-pajak.md), [3.1.15.4 P-01](../../requirements/15-akuntansi.md), [3.1.17](../../requirements/17-notifikasi.md), [3.1.3.4](../../requirements/03-storefront-customer.md), [parameters](../../requirements/parameters.md), [architecture 7.6–7.7](../../architecture.md), [security.md](../../security.md), [api.md 10.5, 10.7](../../api.md), [integrations/email.md](../../integrations/email.md), [ADR-0046](../../adr/0046-alamat-klien-lewat-storefront-dan-batas-laju-checkout.md), kontrak [`09`](09-kontrak-checkout.md). Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **draf kontrak S5** (PR docs). Keputusan pemilik produk 2026-12-23:
>
> - DEC-R1A-24: S5 dipecah S5a/S5b/S5c (§0).
> - DEC-R1A-25: mode kode unik `ADD_1_999` (FR-067) ditunda ke R1b bersama impor mutasi (FR-071); R1a hanya `NONE`.
> - DEC-R1A-26: S5 hanya membuat refund `REQUESTED`; persetujuan dan pembayaran refund tetap S9.
> - DEC-R1A-27: file bukti di object storage privat (Spaces, S3-compatible).
> - DEC-R1A-28: penyedia captcha Cloudflare Turnstile (menutup DEF-R1A-57).

## 0. Lingkup

| Bagian                                                                                                                                  | S5a                            | S5b | S5c | Slice lain                                  |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | --- | --- | ------------------------------------------- |
| Migration: `payment_proofs`, `payment_receipts`, `payment_events`, `refunds` (`REQUESTED`), kolom payment baru, penjaga transisi status | ✔                              |     |     |                                             |
| Port object storage + adapter S3 (Spaces), signed upload/download                                                                       | ✔                              |     |     |                                             |
| Unggah bukti (storefront, token order)                                                                                                  | ✔                              |     |     | Admin mengunggah: S5c                       |
| Antrean review, checklist, receipt, tolak bukti, hash duplikat                                                                          | ✔                              |     |     |                                             |
| Jurnal P-01, alokasi barang/ongkir                                                                                                      | ✔                              |     |     | `tax_point_entries` + PPN: R1b (DEF-R1A-66) |
| `PAID` → order `CONFIRMED`, reservasi tidak kedaluwarsa, kelebihan bayar → refund `REQUESTED`                                           | ✔                              |     |     | Persetujuan/pembayaran refund: S9           |
| Job terjadwal di worker + job SLA review (event, tanda di antrean)                                                                      | ✔                              |     |     |                                             |
| Job expiry order, late payment, pembatalan order penuh                                                                                  |                                | ✔   |     | Batal per line/qty: S7 (DEF-R1A-68)         |
| Alert rasio order kedaluwarsa (DEF-R1A-61)                                                                                              |                                | ✔   |     |                                             |
| Modul notifikasi + email Resend + notifikasi admin + pengingat bayar                                                                    |                                |     | ✔   | Email akun customer: S2b memakai modul ini  |
| Order manual admin (FR-063), unggah bukti oleh admin                                                                                    |                                |     | ✔   |                                             |
| Captcha Turnstile di storefront + verifier server                                                                                       | PR tersendiri setelah S5a (§9) |     |     |                                             |
| `ADD_1_999`, impor mutasi, toleransi kurang bayar                                                                                       |                                |     |     | R1b (DEC-R1A-25, FR-071, FR-072)            |
| Penyelesaian otomatis `COMPLETED` (FR-062)                                                                                              |                                |     |     | S7: butuh shipment `DELIVERED` (DEF-R1A-69) |

## 1. Batas modul

| Modul pemilik                     | Tabel                                                                         | Fungsi publik yang dipakai modul lain                                                           |
| --------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Pembayaran (`payment/`)           | `payments`, `payment_proofs`, `payment_receipts`, `payment_events`, `refunds` | `getPaymentsForOrders` (S4a), `expirePaymentInTx`, `cancelPaymentInTx`                          |
| Order (`order/`)                  | `orders`, `order_status_history`                                              | `confirmOrderInTx`, `expireOrderInTx`, `cancelOrderInTx`, `getOrderForPayment`                  |
| Inventory                         | —                                                                             | `release` (S3a), `confirmReservations` (baru: kosongkan `expires_at`), `reserve` (late payment) |
| Akuntansi                         | —                                                                             | `postSystemJournal`, `getMapping` (S6a), `listTransferAccounts` (S4a), `getCashBankAccount`     |
| Storage (`storage/`, baru)        | —                                                                             | port `ObjectStore`                                                                              |
| Notifikasi (`notification/`, S5c) | `notification_deliveries`                                                     | consumer outbox                                                                                 |

`payment/` tidak mengquery `orders`. Order dibaca lewat `getOrderForPayment`, dan transisi status order lewat fungsi `order/` di transaksi yang sama (ADR-001).

## 2. Data (migration `0017_payments`, S5a)

Semua tabel memakai `tenant_id`, `company_id`, RLS `FORCE`, dan FK komposit `(tenant_id, company_id, …)`, sama dengan `0016`. `app_rw` hanya mendapat `SELECT`/`INSERT`, kecuali kolom yang disebut "dapat diubah".

### 2.1 `payments` (kolom baru)

| Kolom                                   | Tipe                               | Aturan                                                                |
| --------------------------------------- | ---------------------------------- | --------------------------------------------------------------------- |
| `amount_received`                       | `numeric(19,4)` NOT NULL default 0 | Jumlah receipt; hanya naik                                            |
| `under_review_since`                    | `timestamptz` NULL                 | Disetel saat masuk `UNDER_REVIEW`, dikosongkan saat keluar; dasar SLA |
| `paid_at`, `expired_at`, `cancelled_at` | `timestamptz` NULL                 | Disetel sekali saat transisi                                          |

Penjaga transisi (trigger `payments_transition`, [K]):

```text
PENDING → UNDER_REVIEW | EXPIRED | CANCELLED | PAID
UNDER_REVIEW → PENDING | PAID | CANCELLED
EXPIRED → PAID (late payment, S5b)
PAID → PARTIALLY_REFUNDED | REFUNDED (S9)
```

Transisi lain ditolak. `PENDING → PAID` hanya terjadi bila receipt dicatat dari bukti yang sudah ada saat payment `PENDING`. `partially_received` hanya dapat berubah `false → true`. `payments_immutable` (S4a) diperluas: kolom di atas dan `status` dapat diubah, kolom lain tetap immutable.

### 2.2 `payment_proofs`

| Kolom                                                   | Aturan                                                                                        |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `id`, `payment_id` (FK), `object_key` (unik per tenant) | `object_key` = `proofs/<tenant>/<company>/<payment>/<uuid>`; dibuat server                    |
| `sha256`                                                | hex 64, dihitung server dari isi object (bukan dari klien)                                    |
| `content_type`                                          | `image/jpeg`, `image/png`, `application/pdf`; dicek dari magic bytes                          |
| `size_bytes`                                            | 1–5.242.880 (5 MiB). Batas ini konstanta (security.md 7.x "validasi ukuran"), bukan parameter |
| `uploaded_by`                                           | `CUSTOMER` (token order) atau `USER` (+ `uploaded_by_user_id`, S5c)                           |
| `status`                                                | `SUBMITTED` → `ACCEPTED` \| `REJECTED` (sekali; dapat diubah)                                 |
| `reject_reason`                                         | wajib 3–500 karakter bila `REJECTED`                                                          |
| `reviewed_by_user_id`, `reviewed_at`                    | disetel bersama status akhir                                                                  |
| `duplicate_of_proof_id`                                 | bukti lain (order lain, company sama) dengan hash sama, diisi saat unggah                     |
| `duplicate_override_reason`                             | wajib 10–500 karakter bila bukti duplikat `ACCEPTED`; diaudit                                 |

Satu payment paling banyak 10 bukti (`PAYMENT_PROOF_LIMIT`), dan paling banyak satu bukti `SUBMITTED` sekaligus.

### 2.3 `payment_receipts` (append-only)

| Kolom                                                        | Aturan                                                                               |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `id`, `payment_id`, `proof_id` (FK, NOT NULL di mode `NONE`) | satu receipt per bukti (unik `proof_id`)                                             |
| `amount`                                                     | > 0, sesuai jumlah pada bukti                                                        |
| `cash_bank_account_id`                                       | rekening tujuan: `cash_bank_accounts` company, `kind='BANK'`, `ACTIVE`               |
| `transfer_date`                                              | tanggal mutasi menurut bukti; ≤ hari ini (zona company) dan ≥ tanggal order − 1 hari |
| `sender_name`                                                | 1–120 karakter                                                                       |
| `checklist`                                                  | `jsonb` `{amount, date, account, sender}`: semuanya `true` (3.1.9.2)                 |
| `late_payment`                                               | `true` bila dicatat untuk payment `EXPIRED` (S5b)                                    |
| `journal_entry_id`                                           | jurnal P-01                                                                          |
| `recorded_by_user_id`, `recorded_at`                         |                                                                                      |

### 2.4 `payment_events` (append-only)

Kolom: `payment_id`, `event_type` (`PROOF_SUBMITTED`, `PROOF_REJECTED`, `RECEIPT_RECORDED`, `PAID`, `PARTIALLY_RECEIVED`, `REVIEW_SLA_BREACHED`, `EXPIRED`, `LATE_PAYMENT_RECOVERED`, `LATE_PAYMENT_REFUND`, `CANCELLED`), `from_status`, `to_status`, `actor_type`/`actor_id`, `data` jsonb (tanpa PII), `occurred_at`. `REVIEW_SLA_BREACHED` paling banyak satu per periode `UNDER_REVIEW` (unik parsial `(payment_id, under_review_since)`).

### 2.5 `refunds` (minimal, DEC-R1A-26)

Kolom: `id`, `order_id`, `payment_id`, `amount` > 0, `reason` (`OVERPAYMENT`, `LATE_PAYMENT_UNRESERVABLE`, `LATE_PAYMENT_OUT_OF_WINDOW`, `ORDER_CANCELLED`), `status` (`REQUESTED` saja di S5, CHECK diperluas S9), `source_receipt_id` NULL, `created_at`. Invarian: total refund aktif per payment ≤ `amount_received` (dicek di domain dengan `FOR UPDATE` payment; S9 menambah pemeriksaan DB). S5 tidak memposting P-04; jurnal refund dibuat saat disetujui (S9).

### 2.6 `orders`

Penjaga transisi `orders_transition` ([K]): `PLACED → CONFIRMED | EXPIRED | CANCELLED`, `EXPIRED → CONFIRMED` (late payment), `CONFIRMED → CANCELLED | IN_FULFILLMENT` (S7). Transisi lain dari slice berikutnya ditambahkan migration slice itu. Setiap transisi wajib punya baris `order_status_history` dengan alasan (`PAYMENT_CONFIRMED`, `PAYMENT_EXPIRED`, `LATE_PAYMENT`, `CANCELLED_BY_CUSTOMER`, `CANCELLED_BY_ADMIN`).

## 3. Object storage (S5a, DEC-R1A-27)

- Port `ObjectStore { presignPut(key, contentType, sizeBytes, ttl), presignGet(key, ttl), head(key), getRange(key, 0, n), getStream(key), delete(key) }` di `storage/`. Adapter `S3ObjectStore` (`@aws-sdk/client-s3`), dan adapter memori untuk tes.
- Env: `OBJECT_STORAGE_ENDPOINT`, `OBJECT_STORAGE_REGION`, `OBJECT_STORAGE_BUCKET_PRIVATE`, `OBJECT_STORAGE_ACCESS_KEY_ID`, `OBJECT_STORAGE_SECRET_ACCESS_KEY`. Production gagal start tanpanya; selain production tanpa env → adapter memori dan peringatan di log. Compose dev: MinIO (profil `app`).
- Bucket privat; tidak ada ACL publik. Signed PUT berlaku 10 menit, signed GET ≤ 5 menit (security.md). Setiap signed GET untuk bukti dicatat di `audit_logs` (`payment.proof.viewed`).
- Panggilan storage tidak pernah dilakukan di dalam transaksi DB (AGENTS §4).

## 4. Procedure

Error mengikuti api.md 10.3. Semua mutation membawa `idempotencyKey` (UUID, `claimIdempotencyKey` di transaksi tulis). Permission dari matriks R0 `05`.

### 4.1 Storefront (token order, S5a)

| Procedure                           | Input                                       | Output                                                 | Aturan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------- | ------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storefront.payment.proofUploadUrl` | `orderToken`, `contentType`, `sizeBytes`    | `{ uploadUrl, objectKey, requiredHeaders, expiresAt }` | Order dari token (404 seragam). Payment `PENDING` dan sebelum `deadline_at`, atau `EXPIRED` dalam jendela late payment (S5b; di S5a → `PAYMENT_NOT_ACCEPTING_PROOF`). Belum ada bukti `SUBMITTED`, dan total bukti < 10. Batas laju memakai bucket `storefront.checkout.ip` (ADR-0046; tanpa bucket baru).                                                                                                                                                                                                                                     |
| `storefront.payment.submitProof`    | `orderToken`, `objectKey`, `idempotencyKey` | `{ proofId, paymentStatus }`                           | `objectKey` harus berawalan kunci payment ini. Di luar transaksi: `head` (ukuran ≤ 5 MiB, cocok dengan yang diminta), baca 16 byte pertama (magic bytes cocok `content_type`), hitung SHA-256 lewat stream. Di transaksi: aturan unggah diulang dengan `FOR UPDATE` payment, insert bukti (`duplicate_of_proof_id` dari hash yang sama di order lain), payment `PENDING → UNDER_REVIEW` (`under_review_since = now()`), event `payment.proof_uploaded` (outbox). Tipe/ukuran salah → `VALIDATION_FAILED` dan object dihapus setelah transaksi. |

`storefront.order.view` (S4a) ditambah `payment.proofs[]` `{ status, uploadedAt, rejectReason }` dan `payment.canUploadProof`. Isi bukti tidak pernah ditampilkan ke storefront.

Unggah dari `apps/storefront` (`/pesanan`) berjalan di server SSR: form multipart ke action `/pesanan`, lalu server meminta `proofUploadUrl`, mengirim file ke URL itu (server-ke-storage, tanpa CORS bucket dan tanpa JavaScript), lalu memanggil `submitProof`. Body form dibatasi 5 MiB + 64 KiB sebelum diteruskan.

### 4.2 Admin (S5a)

| Procedure               | Permission              | Aturan                                                                                                                                                                                                                                                      |
| ----------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `payment.reviewQueue`   | `payment.proof.review`  | Payment `UNDER_REVIEW` (dan `EXPIRED` dengan bukti `SUBMITTED`, S5b), urut `under_review_since`. Per item: nomor order, storefront, total, diterima, umur review, `slaBreached`, `hasDuplicate`. Filter storefront, kursor.                                 |
| `payment.get`           | `payment.read`          | Payment + bukti + receipt + event + refund. PII customer mengikuti aturan masking `order.get` (S4a).                                                                                                                                                        |
| `payment.proof.viewUrl` | `payment.proof.review`  | Signed GET ≤ 5 menit, dicatat di `audit_logs`.                                                                                                                                                                                                              |
| `payment.recordReceipt` | `payment.recordReceipt` | §5                                                                                                                                                                                                                                                          |
| `payment.rejectProof`   | `payment.rejectProof`   | Bukti `SUBMITTED` → `REJECTED` + alasan. Payment `UNDER_REVIEW → PENDING` (`under_review_since = NULL`), event `payment.proof_rejected`. Bila `deadline_at` sudah lewat, payment tetap `PENDING`, dan job expiry berikutnya meng-expire-nya (3.1.8.3, S5b). |

`order.get` (S4a) ditambah ringkasan bukti dan receipt untuk pemegang `payment.read`.

## 5. `payment.recordReceipt` (S5a)

Input: `paymentId`, `proofId`, `amount`, `cashBankAccountId`, `transferDate`, `senderName`, `checklist`, `duplicateOverrideReason?`, `idempotencyKey`.

Dalam satu transaksi tulis:

1. `claimIdempotencyKey`, lalu payment `FOR UPDATE`. Status harus `UNDER_REVIEW`, atau `PENDING` dengan bukti `SUBMITTED`. `EXPIRED` → `PAYMENT_EXPIRED` di S5a (S5b: late payment §6.2).
2. Bukti milik payment ini dan `SUBMITTED`. Bukti duplikat tanpa `duplicateOverrideReason` → `DUPLICATE_PROOF` (details: nomor order lain). Dengan alasan, alasan disimpan dan audit log `payment.proof.duplicate_override` ditulis.
3. Checklist semua `true`; rekening tujuan sah (§2.3). `amount` desimal skala ≤ 2 (rupiah), > 0, ≤ 1.000.000.000.
4. Gerbang `assertPolicyApproved` (S6a). Periode efektif = tanggal hari ini zona company (tax point = verifikasi, 3.1.7.5).
5. Alokasi (3.1.7.5, R1a tanpa PPN):
   - `sisa = amount_due − amount_received` (sebelum receipt ini);
   - `teralokasi = MIN(amount, sisa)`, `kelebihan = amount − teralokasi`;
   - porsi ongkir: bila receipt ini melunasi → sisa ongkir yang belum dialokasikan; selain itu → `floor(teralokasi × shipping_amount / amount_due)` ke skala 4.
   - Porsi barang = `teralokasi − porsi ongkir`.
6. Jurnal P-01 (`postSystemJournal`, `source_type='payment_receipt'`, `source_id = receipt id`, purpose `P-01`): Debit `BANK` (rekening tujuan) `amount`; Kredit `CUSTOMER_DEPOSIT` porsi barang + `kelebihan`; Kredit `SHIPPING_PASS_THROUGH` porsi ongkir (baris dihilangkan bila 0).
7. Insert receipt; bukti → `ACCEPTED`; `amount_received += amount`.
8. Hasil:
   - `amount_received ≥ amount_due` → payment `PAID` (`paid_at`), order `CONFIRMED` (`confirmOrderInTx`, alasan `PAYMENT_CONFIRMED`), `confirmReservations` (kosongkan `expires_at`), event `payment.paid`. Kelebihan > 0 → refund `REQUESTED` (`OVERPAYMENT`, `source_receipt_id`).
   - Kurang → payment `PENDING`, `partially_received = true`, `under_review_since = NULL`, event `PARTIALLY_RECEIVED`. Customer melunasi sebelum `deadline_at` dengan bukti baru.
9. Event outbox `payment.receipt_recorded` (+ `payment.paid`), `recordIdempotentResult`.

Galat lock/timeout (`55P03`, `57014`, `40P01`) → `CONFLICT`, sama dengan checkout.

## 6. S5b — expiry, late payment, pembatalan

### 6.1 Job expiry (setiap menit, architecture 7.7.4)

- Per company: order `PLACED` dengan payment `PENDING` dan `deadline_at < now()`, batch ≤ 200, `FOR UPDATE SKIP LOCKED`.
- Per order (transaksi sendiri, idempotency key `order-expire:<order_id>`): payment `EXPIRED`, order `EXPIRED` (alasan `PAYMENT_EXPIRED`), `release` semua reservasi order tepat sekali, event `order.expired`/`payment.expired`.
- Payment `UNDER_REVIEW` tidak pernah di-expire.

### 6.2 Late payment (di `recordReceipt`)

Untuk payment `EXPIRED`:

- Dalam `payments.manual_transfer.late_payment_window_days` sejak `expired_at`: coba `reserve` ulang semua line (aturan 3.1.10.2) di transaksi yang sama.
  - Berhasil → payment `PAID`, order `CONFIRMED` (alasan `LATE_PAYMENT`). Receipt `late_payment = true`.
  - Gagal untuk satu line → order tetap `EXPIRED`, receipt tetap dicatat (P-01), refund `REQUESTED` sebesar seluruh penerimaan (`LATE_PAYMENT_UNRESERVABLE`).
- Di luar jendela → receipt + P-01, lalu refund `REQUESTED` seluruh penerimaan (`LATE_PAYMENT_OUT_OF_WINDOW`).
- Receipt parsial untuk payment `EXPIRED` → receipt + P-01, payment tetap `EXPIRED`. Refund baru dibuat saat jendela tertutup atau order dibatalkan (job expiry memeriksa jendela yang lewat dengan penerimaan > 0, lalu membuat refund `LATE_PAYMENT_OUT_OF_WINDOW` sekali).

Unggah bukti oleh customer diizinkan untuk payment `EXPIRED` dalam jendela (payment tetap `EXPIRED`, bukti masuk antrean).

### 6.3 Pembatalan order penuh (FR-059 sebagian)

| Procedure                 | Siapa            | Aturan                                                                             |
| ------------------------- | ---------------- | ---------------------------------------------------------------------------------- |
| `storefront.order.cancel` | Customer (token) | Order `PLACED`, payment `PENDING`/`UNDER_REVIEW` tanpa receipt                     |
| `order.cancel`            | `order.cancel`   | Order `PLACED` atau `CONFIRMED` (belum ada fulfillment, S7), alasan 3–500 karakter |

Efek (satu transaksi): `release` reservasi, payment `CANCELLED`, bukti `SUBMITTED` → `REJECTED` (alasan `ORDER_CANCELLED`), refund `REQUESTED` sebesar `amount_received` bila > 0 (`ORDER_CANCELLED`), dan event `order.cancelled`. Pembatalan per line/qty: S7 (DEF-R1A-68).

### 6.4 Alert rasio order kedaluwarsa (DEF-R1A-61, 3.1.3.4)

Job harian per storefront. Bila rasio `EXPIRED/PLACED` 24 jam terakhir > 3 × rata-rata rasio 14 hari sebelumnya (dan ≥ 5 order expired di 24 jam itu, supaya toko kecil tidak berisik), event `storefront.expired_ratio_spiked`. Pengali dan jendela adalah konstanta 3.1.3.4, bukan parameter.

## 7. S5c — notifikasi, order manual

### 7.1 Modul notifikasi (FR-125–FR-127)

- Consumer outbox di worker. Template di kode (Bahasa Indonesia), per `template_key`. Variabel diambil dari snapshot order, tanpa data dari input klien.
- `notification_deliveries`: unik `(event_id, template_key, recipient_hash)`, `status` (`PENDING`, `SENT`, `FAILED`), `attempts`, `provider_message_id`, `last_error` (di-redact), `next_attempt_at` (backoff 1, 5, 30 menit, 2 jam, 12 jam; lalu `FAILED`). Email penerima disimpan terenkripsi atau hanya sebagai hash + referensi ke `customer_accounts`; tidak ada salinan plaintext di log.
- Adapter `EmailSender` → Resend (env `RESEND_API_KEY`, `EMAIL_FROM`). Tanpa kunci di selain production → adapter log/tes. Panggilan provider di luar transaksi.
- Customer: order ditempatkan + instruksi bayar, pengingat (`notifications.payment_reminder_hours_before`, job 15 menit), bukti diterima, pembayaran dikonfirmasi, bukti ditolak, order kedaluwarsa, late payment dipulihkan/direfund. Notifikasi resi, retur, dan refund dibayar ditambahkan di S7/S9.
- Admin/Finance (pengguna company dengan `payment.proof.review`): bukti baru, SLA review terlampaui, rasio expired melonjak.

### 7.2 Order manual (FR-063, 3.1.8.5)

`order.createManual` (`DRAFT`, channel `MANUAL`), `order.updateDraft`, `order.place` (reprice server, reservasi, payment `PENDING`, batas waktu `payments.manual_transfer.deadline_hours`), `payment.proof.uploadUrl`/`payment.proof.submit` admin (`uploaded_by='USER'`). Setelah `PLACED`, alurnya sama dengan order storefront.

## 8. Layar admin

- S5a: tab "Pembayaran" di `/orders`: antrean review dengan tanda SLA dan duplikat, detail bukti (pratinjau lewat signed URL), form receipt (checklist, jumlah, rekening tujuan, tanggal, pengirim), dan tolak dengan alasan. Detail order menampilkan bukti dan receipt.
- S5b: tombol batal order + alasan; status expired/late payment di detail.
- S5c: log notifikasi per order; form order manual.

Storefront (S5a): form unggah bukti di `/pesanan`, status bukti, dan alasan penolakan. Tombol batal pesanan: S5b.

## 9. Captcha Turnstile (DEC-R1A-28, PR tersendiri)

- `TurnstileVerifier` mengimplementasikan port `CaptchaVerifier` (S4a): POST `https://challenges.cloudflare.com/turnstile/v0/siteverify` dengan `secret`, `response`, `remoteip`, dan `idempotency_key`, timeout 5 detik. `success=false` → token ditolak; galat jaringan/timeout → `PROVIDER_UNAVAILABLE`.
- Env: `TURNSTILE_SITE_KEY` (storefront), `TURNSTILE_SECRET_KEY` (api). Tanpa keduanya → tanpa verifier (mode efektif `OFF`, `09` §6).
- Storefront: widget dimuat hanya bila `checkout.options.captchaMode` efektif bukan `OFF`, dengan mode widget "Managed". CSP mengizinkan `challenges.cloudflare.com` hanya di `/checkout`. Tanpa JavaScript, checkout yang wajib captcha mendapat pesan "aktifkan JavaScript".
- Batas paket gratis (20 widget, 10 hostname per widget) cukup untuk subdomain platform. Custom domain (S2c) butuh hostname di widget atau paket Enterprise: DEF-R1A-67.

## 10. Acceptance test

| ID        | Isi                                                                                                                                                                        | Slice |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| AT-PAY-01 | Unggah bukti: tipe/ukuran/magic bytes divalidasi server; hash dari isi; `PENDING → UNDER_REVIEW`; batas 10 bukti dan satu `SUBMITTED`; token lain/order lain → 404 seragam | S5a   |
| AT-PAY-02 | Receipt lunas: P-01 seimbang (bank = deposit + ongkir), payment `PAID`, order `CONFIRMED`, `expires_at` reservasi kosong, outbox                                           | S5a   |
| AT-PAY-03 | Receipt parsial → `PENDING` + `partially_received`; receipt kedua melunasi; alokasi ongkir total tepat sama dengan `shipping_amount`                                       | S5a   |
| AT-PAY-04 | Kelebihan bayar → refund `REQUESTED` sebesar kelebihan; kelebihan masuk `CUSTOMER_DEPOSIT`                                                                                 | S5a   |
| AT-PAY-05 | Bukti duplikat (hash sama, order lain): tanpa alasan → `DUPLICATE_PROOF`; dengan alasan → audit log                                                                        | S5a   |
| AT-PAY-06 | Tolak bukti → `PENDING` + alasan tampil di `order.view`; idempotensi `recordReceipt`/`rejectProof`; receipt ganda untuk bukti yang sama ditolak DB [K]                     | S5a   |
| AT-PAY-07 | Penjaga transisi `payments`/`orders` menolak lompatan status; tabel append-only menolak UPDATE/DELETE [K]                                                                  | S5a   |
| AT-PAY-08 | SLA: `UNDER_REVIEW` > `review_sla_hours` → satu event per periode review; tanda di antrean                                                                                 | S5a   |
| AT-PAY-09 | Signed GET ≤ 5 menit dan tercatat audit; tanpa permission → `FORBIDDEN`; RLS company lain [K]                                                                              | S5a   |
| AT-PAY-10 | Expiry tepat sekali (job paralel), reservasi dilepas sekali, `UNDER_REVIEW` tidak di-expire, tolak setelah batas waktu → expire job berikutnya                             | S5b   |
| AT-PAY-11 | Late payment: dalam jendela + stok ada → `CONFIRMED` `LATE_PAYMENT`; stok tidak cukup → refund `REQUESTED` penuh; luar jendela → refund                                    | S5b   |
| AT-PAY-12 | Batal customer/admin: reservasi dilepas, refund bila ada penerimaan, bukti `SUBMITTED` ditolak                                                                             | S5b   |
| AT-PAY-13 | Alert rasio expired dengan ambang dan minimum order                                                                                                                        | S5b   |
| AT-PAY-14 | Notifikasi idempotent per `(event, template, penerima)`, retry backoff, log tanpa PII plaintext                                                                            | S5c   |
| AT-PAY-15 | Order manual `DRAFT → PLACED`, bukti diunggah admin, alur sama                                                                                                             | S5c   |

## 11. Catatan

- `tax_point_entries` dan komponen PPN P-01 dibangun bersama `tax.vat` di R1b. Di R1a modul pajak tidak aktif, jadi porsi PPN selalu 0 (DEF-R1A-66).
- Email transaksional akun customer (S2b) memakai modul notifikasi S5c. Bila S2b dikerjakan lebih dulu, modul dibangun di S2b dengan kontrak §7.1.
- api.md 10.5 belum mencantumkan procedure baru di §4 (lanjutan DEF-R1A-62).
