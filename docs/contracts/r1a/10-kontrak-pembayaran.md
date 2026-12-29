# Kontrak R1a — 10 Pembayaran transfer manual, expiry, notifikasi (S5)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.8](../../requirements/08-order.md), [3.1.9](../../requirements/09-pembayaran.md), [3.1.7.4–3.1.7.5](../../requirements/07-pajak.md), [3.1.15.4 P-01](../../requirements/15-akuntansi.md), [3.1.17](../../requirements/17-notifikasi.md), [3.1.3.4](../../requirements/03-storefront-customer.md), [parameters](../../requirements/parameters.md), [architecture 7.6–7.7](../../architecture.md), [security.md 12.1, 12.4](../../security.md), [api.md 10.3, 10.5, 10.7](../../api.md), [integrations/email.md](../../integrations/email.md), [ADR-0046](../../adr/0046-alamat-klien-lewat-storefront-dan-batas-laju-checkout.md), [ADR-0047](../../adr/0047-batas-laju-unggah-bukti-dan-batal-pesanan.md), [ADR-0048](../../adr/0048-batas-laju-unggah-bukti-oleh-staf.md), kontrak [`09`](09-kontrak-checkout.md). FR: FR-027 (sisa), FR-030 (unggah bukti), FR-059–FR-061, FR-063, FR-065, FR-066, FR-068–FR-070, FR-125–FR-127. Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **draf kontrak S5** (PR docs #145). Keputusan pemilik produk 2026-12-23:
>
> - DEC-R1A-24: S5 dipecah S5a/S5b/S5c (§0).
> - DEC-R1A-25: mode kode unik `ADD_1_999` (FR-067) ditunda ke R1b bersama impor mutasi (FR-071); R1a hanya `NONE`.
> - DEC-R1A-26: S5 hanya membuat refund `REQUESTED`; persetujuan, jurnal P-04, dan pembayaran refund tetap S9.
> - DEC-R1A-27: file bukti di object storage privat (Spaces, S3-compatible).
> - DEC-R1A-28: penyedia captcha Cloudflare Turnstile (menutup DEF-R1A-57).
> - DEC-R1A-29: fungsi `SECURITY DEFINER` sempit `scheduled_job_companies()` untuk job terjadwal lintas tenant (§2.7). Disetujui pemilik sesuai AGENTS §6.
> - DEC-R1A-30: ADR-0047, bucket batas laju untuk unggah bukti dan batal pesanan (§4.1).
> - DEC-R1A-31: tautan email memakai token order yang sama lewat `/pesanan/akses/<token>`, yang ditukar menjadi cookie (§7.2).
> - DEC-R1A-32: aturan late payment yang tidak diatur 3.1.8.3 (§6.2).
> - DEC-R1A-33: tagihan transfer (`amount_due`) = total order dibulatkan ke atas ke rupiah penuh (§2.1).
> - DEC-R1A-34: order manual memakai storefront internal "Order manual" per company di channel `MANUAL`, tanpa domain (§7.3).
> - DEC-R1A-35: semua aksi order manual (buat, ubah draft, buang, tempatkan) memakai permission `order.createManual`; unggah bukti oleh admin memakai `payment.proof.review` (§7.3).
> - DEC-R1A-36: receipt atas bukti yang diunggah pengguna yang sama boleh, dengan alasan wajib dan audit (§7.3).
> - DEC-R1A-37: ADR-0048, unggah bukti oleh staf dibatasi per pengguna (`admin.upload.user`), bukan bucket per order customer (§7.3).
>
> S5c (PR docs #157): alur kirim, webhook Resend, dan penjaga order `DRAFT` dirinci di §7.1 dan §7.3; DEF-R1A-78–79 mohon ditinjau pemilik.

## 0. Lingkup

| Bagian                                                                                                                                                               | S5a                             | S5b | S5c | Slice lain                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | --- | --- | ------------------------------------------------------ |
| Migration `0017`: `payment_proofs`, `payment_receipts`, `payment_events`, `refunds` (`REQUESTED`), kolom payment baru, penjaga transisi, `scheduled_job_companies()` | ✔                               |     |     |                                                        |
| Port object storage + adapter S3; unggah lewat route API, signed GET admin                                                                                           | ✔                               |     |     |                                                        |
| Penulis `audit_logs` minimal (aksi pembayaran di §8)                                                                                                                 | ✔                               |     |     | Audit log tenant lengkap: S10 (DEF-R1A-46, DEF-R1A-64) |
| Unggah bukti (storefront, token order)                                                                                                                               | ✔                               |     |     | Admin mengunggah: S5c                                  |
| Antrean review, checklist, receipt, tolak bukti, hash duplikat                                                                                                       | ✔                               |     |     |                                                        |
| Jurnal P-01, alokasi barang/ongkir                                                                                                                                   | ✔                               |     |     | `tax_point_entries` + PPN: R1b (DEF-R1A-66)            |
| `PAID` → order `CONFIRMED`, reservasi tidak kedaluwarsa, kelebihan bayar → refund `REQUESTED`                                                                        | ✔                               |     |     | Persetujuan/pembayaran refund: S9                      |
| Penjadwal job di worker + job SLA review                                                                                                                             | ✔                               |     |     |                                                        |
| Job expiry, late payment, pembatalan order penuh, sapuan refund late payment                                                                                         |                                 | ✔   |     | Batal per line/qty: S7 (DEF-R1A-68)                    |
| Alert rasio order kedaluwarsa (DEF-R1A-61)                                                                                                                           |                                 | ✔   |     |                                                        |
| Modul notifikasi + email Resend + webhook status + notifikasi admin + pengingat bayar + tautan `/pesanan/akses`                                                      |                                 |     | ✔   | Email akun customer: S2b memakai modul ini             |
| Order manual admin (FR-063), unggah bukti oleh admin                                                                                                                 |                                 |     | ✔   |                                                        |
| Captcha Turnstile di storefront + verifier server                                                                                                                    | PR tersendiri setelah S5a (§10) |     |     |                                                        |
| `ADD_1_999`, impor mutasi, toleransi kurang bayar                                                                                                                    |                                 |     |     | R1b (DEC-R1A-25, FR-071, FR-072)                       |
| Penyelesaian otomatis `COMPLETED` (FR-062)                                                                                                                           |                                 |     |     | S7 (DEF-R1A-69)                                        |

## 1. Batas modul

| Modul pemilik                     | Tabel                                                                         | Fungsi publik yang dipakai modul lain                                                                                                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pembayaran (`payment/`)           | `payments`, `payment_proofs`, `payment_receipts`, `payment_events`, `refunds` | `getPaymentsForOrders` (S4a), `expirePaymentInTx`, `cancelPaymentInTx` (baru)                                                                                                               |
| Order (`order/`)                  | `orders`, `order_status_history`                                              | `lockOrder`, `confirmOrderInTx`, `expireOrderInTx`, `cancelOrderInTx`, `getOrderForPayment`, `revokeAccessToken` (baru)                                                                     |
| Inventory                         | —                                                                             | `releaseReservations`, `clearReservationExpiry`, `reserve` (S3a, sudah ada); `listActiveReservationIdsForSource(sourceType, sourceId)` (baru, tanpa permission, untuk modul pemilik sumber) |
| Akuntansi                         | —                                                                             | `postSystemJournal` (S6a; mapping purpose di-resolve di dalamnya), `listTransferAccounts` (S4a), `getCashBankAccount` (baru)                                                                |
| Storage (`storage/`, baru)        | —                                                                             | port `ObjectStore`                                                                                                                                                                          |
| Audit (`audit/`, baru)            | `audit_logs` (R0)                                                             | `writeAudit`                                                                                                                                                                                |
| Notifikasi (`notification/`, S5c) | `notification_deliveries`                                                     | consumer outbox                                                                                                                                                                             |

`payment/` tidak mengquery `orders`; order dibaca lewat `getOrderForPayment`, dan transisi status order lewat fungsi `order/` di transaksi yang sama (ADR-001).

**Urutan lock (semua alur):** order `FOR UPDATE` → payment `FOR UPDATE` → reservasi/stok. `payment/` membaca `order_id` payment tanpa lock, mengunci order lewat `order/lockOrder`, lalu mengunci payment dan memeriksa ulang status. Job expiry memakai `FOR UPDATE OF orders SKIP LOCKED`, lalu payment.

## 2. Data (migration `0017_payments`, S5a)

Semua tabel memakai `tenant_id`, `company_id`, RLS `FORCE`, dan FK komposit `(tenant_id, company_id, …)`, sama dengan `0016`. `app_rw` hanya mendapat `SELECT`/`INSERT`, kecuali kolom yang disebut "dapat diubah".

### 2.1 `payments` (kolom baru)

| Kolom                                   | Tipe                               | Aturan                                                                |
| --------------------------------------- | ---------------------------------- | --------------------------------------------------------------------- |
| `amount_received`                       | `numeric(19,4)` NOT NULL default 0 | Jumlah receipt; hanya naik                                            |
| `under_review_since`                    | `timestamptz` NULL                 | Disetel saat masuk `UNDER_REVIEW`, dikosongkan saat keluar; dasar SLA |

`amount_due` (S4a) = `ceil(total order)` ke rupiah penuh (DEC-R1A-33), karena receipt dan refund selalu rupiah bulat (§5). Instruksi pembayaran di checkout memakai nilai yang sama. Selisih pecahan (< Rp1) masuk `CUSTOMER_DEPOSIT` bersama porsi barang dan diselesaikan saat invoice (S7, DEF-R1A-74).
| `paid_at`, `expired_at`, `cancelled_at` | `timestamptz` NULL                 | Disetel sekali saat transisi                                          |

Penjaga transisi (trigger `payments_transition`, [K]). Edge sesuai 3.1.9.4:

```text
PENDING → UNDER_REVIEW | EXPIRED | CANCELLED
UNDER_REVIEW → PENDING | PAID
EXPIRED → PAID (late payment berhasil, S5b)
PAID → PARTIALLY_REFUNDED | REFUNDED (S9)
```

Transisi lain ditolak. Pembatalan dari `UNDER_REVIEW` berjalan `UNDER_REVIEW → PENDING` (bukti ditolak sistem) lalu `PENDING → CANCELLED` di transaksi yang sama (§6.3). Payment `EXPIRED` yang penerimaannya direfund tetap `EXPIRED` di S5; S9 menambah `EXPIRED → REFUNDED` (DEC-R1A-32). `partially_received` hanya `false → true`. `payments_immutable` (S4a) diperluas: kolom di atas dan `status` dapat diubah, kolom lain tetap immutable.

### 2.2 `payment_proofs`

| Kolom                                        | Aturan                                                                                                                            |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `payment_id` (FK), `object_key` (unik) | `object_key` = `proofs/<tenant>/<company>/<payment>/<proof id>`; dibuat server setelah validasi, tidak pernah diterima dari klien |
| `sha256`                                     | hex 64, dihitung server dari byte yang diterima                                                                                   |
| `content_type`                               | `image/jpeg`, `image/png`, `application/pdf`; ditentukan dari magic bytes                                                         |
| `size_bytes`                                 | 1–5.242.880 (5 MiB, §11)                                                                                                          |
| `uploaded_by`                                | `CUSTOMER` (token order) atau `USER` (+ `uploaded_by_user_id`, S5c)                                                               |
| `status`                                     | `SUBMITTED` → `ACCEPTED` \| `REJECTED` (sekali; dapat diubah)                                                                     |
| `reject_reason`                              | wajib 3–500 karakter bila `REJECTED`                                                                                              |
| `reviewed_by_user_id`, `reviewed_at`         | disetel bersama status akhir; NULL untuk penolakan sistem (`reject_reason` `ORDER_CANCELLED` atau `PAYMENT_CLOSED`)               |
| `duplicate_override_reason`                  | wajib 10–500 karakter bila bukti duplikat (§5 butir 2) `ACCEPTED`                                                                 |

Index `(tenant_id, company_id, sha256)` untuk deteksi duplikat. Satu payment paling banyak 10 bukti, dan paling banyak satu bukti `SUBMITTED` sekaligus (unik parsial `(payment_id) WHERE status = 'SUBMITTED'`).

### 2.3 `payment_receipts` (append-only)

| Kolom                                              | Aturan                                                                                     |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `id`, `payment_id`, `proof_id` (FK NOT NULL; unik) | mode `NONE`: setiap receipt bersumber dari satu bukti ([K] DB)                             |
| `amount`                                           | rupiah bulat (skala 0), > 0, ≤ 1.000.000.000 (§11)                                         |
| `cash_bank_account_id`                             | rekening tujuan: `cash_bank_accounts` company, `kind='BANK'`, `ACTIVE`                     |
| `transfer_date`                                    | tanggal mutasi menurut bukti; ≤ hari ini (zona company) dan ≥ tanggal order − 1 hari (§11) |
| `sender_name`                                      | 1–120 karakter                                                                             |
| `checklist`                                        | `jsonb` `{amount, date, account, sender}`, semuanya `true` (3.1.9.2)                       |
| `late_payment`                                     | `true` bila dicatat untuk payment `EXPIRED` (S5b)                                          |
| `journal_entry_id`                                 | jurnal P-01                                                                                |
| `recorded_by_user_id`, `recorded_at`               |                                                                                            |

### 2.4 `payment_events` (append-only)

Kolom: `payment_id`, `event_type` (`PROOF_SUBMITTED`, `PROOF_REJECTED`, `RECEIPT_RECORDED`, `PAID`, `PARTIALLY_RECEIVED`, `REVIEW_SLA_BREACHED`, `EXPIRED`, `LATE_PAYMENT_RECOVERED`, `LATE_PAYMENT_REFUND`, `CANCELLED`), `from_status`, `to_status`, `review_period_start` (untuk `REVIEW_SLA_BREACHED`: `under_review_since`, atau waktu unggah bukti `SUBMITTED` untuk payment `EXPIRED`), `actor_type`/`actor_id`, `data` jsonb (tanpa PII), `occurred_at`. Unik parsial `(payment_id, review_period_start) WHERE event_type = 'REVIEW_SLA_BREACHED'`: satu alert per periode review.

### 2.5 `refunds` (minimal, DEC-R1A-26)

Kolom: `id`, `order_id`, `payment_id`, `amount` > 0, `created_actor_type` (`USER` + `created_by_user_id`, `SYSTEM`, `CUSTOMER`), `reason` (`OVERPAYMENT`, `LATE_PAYMENT_UNRESERVABLE`, `LATE_PAYMENT_OUT_OF_WINDOW`, `ORDER_CANCELLED`), `status` (`REQUESTED` saja di S5; CHECK diperluas S9), `source_receipt_id` NULL, `created_at`.

- **Jumlah refund baru** selalu `amount_received − SUM(refund aktif payment ini)` (untuk `OVERPAYMENT`: kelebihan receipt itu). Bila hasilnya ≤ 0, refund tidak dibuat. Dihitung dengan payment `FOR UPDATE`.
- Invarian `SUM(refund aktif) ≤ amount_received` dijaga trigger `refunds_within_received` ([K]). Trigger mengunci baris payment (`FOR UPDATE`) sebelum menjumlah, sehingga dua insert bersamaan tidak bisa melewati batas.
- **Payment tertutup:** payment yang punya refund penutup (di bawah) tidak lagi menerima bukti maupun receipt (§4.1, §5).
- Unik parsial `(payment_id) WHERE reason IN ('LATE_PAYMENT_UNRESERVABLE', 'LATE_PAYMENT_OUT_OF_WINDOW', 'ORDER_CANCELLED')`: refund penutup paling banyak satu per payment.
- S5 tidak memposting P-04; jurnal refund dibuat saat disetujui (S9).

### 2.6 `orders`

Penjaga transisi `orders_transition` ([K]): `PLACED → CONFIRMED | EXPIRED | CANCELLED`, `EXPIRED → CONFIRMED` (late payment), `CONFIRMED → CANCELLED`. `CONFIRMED → IN_FULFILLMENT` ditambahkan migration S7. `DRAFT → PLACED | CANCELLED` ditambahkan migration S5c (§7.3). Order `EXPIRED` tidak dapat dibatalkan (DEC-R1A-32). Setiap transisi wajib punya baris `order_status_history` dengan alasan (`PAYMENT_CONFIRMED`, `PAYMENT_EXPIRED`, `LATE_PAYMENT`, `CANCELLED_BY_CUSTOMER`, `CANCELLED_BY_ADMIN`).

### 2.7 `scheduled_job_companies()` (DEC-R1A-29)

```sql
scheduled_job_companies(p_after_tenant uuid, p_after_company uuid, p_limit integer)
RETURNS TABLE (tenant_id uuid, company_id uuid)
```

- `SECURITY DEFINER`, `STABLE`, `search_path` tetap. Pemilik: role baru `solva_scheduler` (`NOLOGIN`, tanpa `BYPASSRLS`) dengan `SELECT` hanya pada kolom `tenants (id, status)` dan `companies (id, tenant_id, status)`; kebijakan RLS khusus role ini pada kedua tabel itu. Pola sama dengan `outbox_pending_tenants` (0015), dengan pemilik yang lebih sempit.
- Hanya mengembalikan pasangan ID company `ACTIVE` dari tenant `ACTIVE` atau `OFFBOARDING` (bukan `SUSPENDED`, `PROVISIONING`, `CLOSED`), urut `(tenant_id, company_id)`, paging dengan kursor, `p_limit` ≤ 500. Tidak mengembalikan kolom lain.
- `EXECUTE` untuk `app_rw` (role yang dipakai worker dan API), dicabut dari `PUBLIC`. Tes negatif: role tanpa grant → ditolak; `solva_scheduler` tidak dapat membaca tabel lain.
- Persetujuan pemilik (DEC-R1A-29) dicatat di sini, tetapi PR migration `0017` tetap wajib mendapat approval pemilik di PR (AGENTS §6).
- Pekerjaan per company berjalan di transaksi dengan konteks tenant/company (RLS) biasa.

## 3. Object storage (S5a, DEC-R1A-27)

- Port `ObjectStore { put(key, bytes, contentType), presignGet(key, ttl, { contentType, contentDisposition }), delete(key) }` di `storage/`. Adapter `S3ObjectStore` (`@aws-sdk/client-s3`), dan adapter memori untuk tes.
- **Tidak ada signed PUT untuk bukti.** Byte diterima route API (§4.1), divalidasi, di-hash, lalu di-`put` server ke kunci final. Kunci itu tidak pernah terbuka untuk penulisan dari luar, jadi isi object tidak dapat diganti setelah diperiksa.
- Bila transaksi DB gagal setelah `put`, object dihapus (best effort). Bila penghapusan gagal, kuncinya dicatat di log `storage.orphan` untuk dibersihkan manual. Rekonsiliasi object yatim: R1b (DEF-R1A-125).
- Env: `OBJECT_STORAGE_ENDPOINT`, `OBJECT_STORAGE_REGION`, `OBJECT_STORAGE_BUCKET_PRIVATE`, `OBJECT_STORAGE_ACCESS_KEY_ID`, `OBJECT_STORAGE_SECRET_ACCESS_KEY`. Production gagal start tanpanya. Di selain production tanpa env dipakai adapter memori, dengan peringatan di log. Compose dev tanpa env memakai adapter memori; MinIO lokal opsional (`OBJECT_STORAGE_FORCE_PATH_STYLE=true`).
- Bucket privat tanpa ACL publik. Signed GET berlaku 5 menit (security.md 12.4) dengan `ResponseContentType` = `content_type` tersimpan dan `ResponseContentDisposition: attachment` untuk PDF (`inline` untuk gambar). Pemindaian malware ("bila tersedia", 12.1) belum ada di R1a: DEF-R1A-70.
- Panggilan storage tidak pernah dilakukan di dalam transaksi DB (AGENTS §4).

## 4. Procedure dan route

Error hanya memakai kode api.md 10.3; alasan spesifik di `details.reason`. Semua mutation membawa `idempotencyKey` (UUID, `claimIdempotencyKey` di transaksi tulis). Permission dari matriks R0 `05`.

| `details.reason`                                                                                                                                  | Kode                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `PAYMENT_NOT_ACCEPTING_PROOF` (status/batas waktu/jendela/payment tertutup), `PAYMENT_EXPIRED` (S5a), `PAYMENT_CLOSED`, `ORDER_NOT_CANCELLABLE`   | `INVALID_STATE_TRANSITION` |
| `PROOF_LIMIT`, `PROOF_PENDING_REVIEW`, `FILE_TYPE`, `FILE_SIZE`, `DUPLICATE_PROOF` (alasan override belum diisi; details memuat nomor order lain) | `VALIDATION_FAILED`        |

### 4.1 Storefront (token order, S5a)

**Route `POST /uploads/payment-proof`** (api.md 10.7). Dipanggil server `apps/storefront` dengan header `X-Order-Token` dan `Idempotency-Key`; S5c menambah varian session admin. Body: byte file mentah, `Content-Type` dari klien hanya petunjuk. Tabel 10.7 mencantumkan `POST /uploads/sign` untuk bukti; kontrak ini memakai unggah langsung (DEF-R1A-71).

0. **Sebelum body dibaca:**
   - bucket `storefront.upload.ip` (ADR-0047);
   - storefront dari `Host` (`resolveStorefrontHost`, sama dengan tRPC storefront);
   - token → order/payment, read-only (404 seragam untuk token tidak ada/salah/dicabut/milik storefront lain);
   - bucket `storefront.upload.order`;
   - pemeriksaan murah `canUploadProof` (aturan di butir 3), dilewati bila `Idempotency-Key` sudah punya hasil selesai untuk order ini (kandidat replay).
1. Body dibaca streaming dan ditolak begitu melewati 5 MiB (`FILE_SIZE`); sisa body tidak dikuras, koneksi ditutup setelah respons. Replay: operasi idempotency di-scope per order (`payment.proof.upload:<orderId>`), hash permintaan = storefront + order + SHA-256 isi. Kunci selesai dengan hash sama → hasil asal tanpa object baru; hash beda → `IDEMPOTENCY_CONFLICT` (api.md 10.4).
2. Di luar transaksi: magic bytes menentukan `content_type` (`FILE_TYPE` bila bukan JPEG/PNG/PDF), SHA-256 dihitung dari byte yang diterima, id bukti dibuat, lalu `put` ke kunci final.
3. Di transaksi (urutan lock §1): `claimIdempotencyKey`, lalu aturan diulang di bawah lock. Payment harus menerima bukti:
   - `PENDING` dan sebelum `deadline_at`; atau
   - `EXPIRED`, masih dalam jendela late payment, dan belum tertutup (§2.5) (S5b; di S5a → `PAYMENT_NOT_ACCEPTING_PROOF`).

   Belum ada bukti `SUBMITTED` (`PROOF_PENDING_REVIEW`) dan total bukti < 10 (`PROOF_LIMIT`). Bukti di-insert, payment `PENDING → UNDER_REVIEW` (`under_review_since = now()`; payment `EXPIRED` tetap `EXPIRED`), event `payment.proof_uploaded` (outbox, tanpa PII).

4. Transaksi gagal, atau idempotency mendapati hasil selesai dari permintaan bersamaan → object baru dihapus (§3).

Output: `{ proofId, paymentStatus }`.

`storefront.order.view` (S4a) ditambah `payment.proofs[]` `{ status, uploadedAt, rejectReason }` dan `payment.canUploadProof` (aturan butir 3). Isi bukti tidak pernah ditampilkan ke storefront.

`apps/storefront` `/pesanan`: form multipart (`enctype="multipart/form-data"`, tanpa JavaScript). Server SSR membatasi body 5 MiB + 64 KiB, lalu meneruskan byte file ke route di atas dengan token dari cookie dan `X-Forwarded-For` (ADR-0046).

**`storefront.order.cancel`** (S5b): §6.3.

### 4.2 Admin (S5a)

| Procedure                 | Permission              | Aturan                                                                                                                                                                                                                                                     |
| ------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `payment.reviewQueue`     | `payment.proof.review`  | Payment yang punya bukti `SUBMITTED` (`UNDER_REVIEW`, dan `EXPIRED` di S5b), urut waktu unggah bukti tertua. Per item: nomor order, storefront, total, diterima, umur review, `slaBreached`, `hasDuplicate`, `isLatePayment`. Filter storefront, kursor.   |
| `payment.get`             | `payment.read`          | Payment + bukti + receipt + event + refund. PII customer mengikuti masking `order.get` (S4a).                                                                                                                                                              |
| `payment.proof.viewUrl`   | `payment.proof.review`  | Signed GET 5 menit (§3); audit `payment.proof.viewed`.                                                                                                                                                                                                     |
| `payment.recordReceipt`   | `payment.recordReceipt` | §5                                                                                                                                                                                                                                                         |
| `order.revokeAccessToken` | `order.manage`          | Mengosongkan `access_token_hash` (`09` §3.3), misalnya saat token bocor; alasan 3–500 karakter; audit `order.access_token_revoked`. Setelah dicabut, cookie dan tautan email lama → 404, dan email berikutnya dikirim tanpa tautan (§7.2).                 |
| `payment.rejectProof`     | `payment.rejectProof`   | Bukti `SUBMITTED` → `REJECTED` + alasan; payment `UNDER_REVIEW → PENDING` (`under_review_since = NULL`; `EXPIRED` tetap); event `payment.proof_rejected`; audit. Bila `deadline_at` sudah lewat, job expiry berikutnya meng-expire payment (3.1.8.3, S5b). |

`order.get` (S4a) ditambah ringkasan bukti dan receipt untuk pemegang `payment.read`.

## 5. `payment.recordReceipt` (S5a)

Input: `paymentId`, `proofId`, `amount` (string rupiah bulat), `cashBankAccountId`, `transferDate`, `senderName`, `checklist`, `duplicateOverrideReason?`, `idempotencyKey`.

Dalam satu transaksi tulis:

1. `claimIdempotencyKey`, lalu lock (§1): order, lalu payment. Status payment harus `UNDER_REVIEW`. Untuk `EXPIRED` dengan bukti `SUBMITTED`: S5a → `PAYMENT_EXPIRED`; S5b → late payment §6.2, kecuali payment sudah tertutup (§2.5) → `PAYMENT_CLOSED`.
2. Bukti milik payment ini dan `SUBMITTED`. **Deteksi duplikat dua arah:** bila ada bukti lain di company dengan `sha256` sama milik order lain (status apa pun), receipt butuh `duplicateOverrideReason`. Tanpanya → `DUPLICATE_PROOF`, dengan details nomor order lain. Alasan disimpan, dan audit `payment.proof.duplicate_override` ditulis.
3. Checklist semua `true`; rekening tujuan sah (§2.3).
4. Gerbang `assertPolicyApproved` (S6a). Tanggal posting = hari ini zona company (tax point = verifikasi, 3.1.7.5; ADR-017).
5. Alokasi (3.1.7.5, R1a tanpa PPN; skala 0 rupiah, §11):
   - `sisa = amount_due − amount_received` (sebelum receipt ini);
   - `teralokasi = MIN(amount, sisa)`, `kelebihan = amount − teralokasi`;
   - porsi ongkir: bila receipt ini melunasi, sisa ongkir yang belum dialokasikan receipt sebelumnya; selain itu, `MAX(floor(teralokasi × shipping_amount / amount_due), teralokasi − sisa barang)`, dengan `sisa barang = amount_due − shipping_amount − Σ porsi barang receipt sebelumnya` (DEF-R1A-89);
   - porsi barang = `teralokasi − porsi ongkir`.

   Total porsi ongkir semua receipt = `shipping_amount` tepat, dan total porsi barang = `amount_due − shipping_amount`.

6. Jurnal P-01 (`postSystemJournal`, `source_type='PAYMENT_RECEIPT'`, `source_id` = id receipt): Debit `BANK` (rekening tujuan) `amount`; Kredit `CUSTOMER_DEPOSIT` porsi barang + `kelebihan`; Kredit `SHIPPING_PASS_THROUGH` porsi ongkir (baris dihilangkan bila 0).
7. Receipt di-insert, bukti → `ACCEPTED`, `amount_received += amount`.
8. Hasil:
   - **Lunas** (`amount_received ≥ amount_due`): payment `PAID` (`paid_at`), order `CONFIRMED` (`confirmOrderInTx`, alasan `PAYMENT_CONFIRMED`), `clearReservationExpiry` untuk reservasi `ACTIVE` order (`listActiveReservationIdsForSource`; dilewati bila kosong), event `payment.paid` dan `order.confirmed`. Bila `kelebihan` > 0, refund `REQUESTED` (`OVERPAYMENT`, `source_receipt_id`).
   - **Kurang:** payment `PENDING`, `partially_received = true`, `under_review_since = NULL`, event `PARTIALLY_RECEIVED`. Customer melunasi dengan bukti baru sebelum `deadline_at`.
9. Audit `payment.receipt.recorded`; event outbox `payment.receipt_recorded` (+ `payment.paid`); `recordIdempotentResult`.

Galat lock/timeout (`55P03`, `57014`, `40P01`) → `CONFLICT`, sama dengan checkout.

## 6. S5b — expiry, late payment, pembatalan

### 6.1 Job expiry (setiap menit, architecture 7.7.4)

- Per company dari `scheduled_job_companies()`: order `PLACED` dengan payment `PENDING` dan `deadline_at < now()`, batch ≤ 200, `FOR UPDATE OF orders SKIP LOCKED`.
- Per order (transaksi sendiri): status diperiksa ulang di bawah lock, lalu payment `EXPIRED` (`expired_at`) dan order `EXPIRED` (alasan `PAYMENT_EXPIRED`). Tepat sekali dijamin oleh transisi status di bawah lock baris, bukan oleh `idempotency_records`. `releaseReservations` dipanggil dengan id dari `listActiveReservationIdsForSource`, dan dilewati bila kosong. Event `order.expired` / `payment.expired`, dengan `event_id` UUIDv5 dari `order-expire:<order_id>`, sehingga consumer melihat id yang sama bila terulang.
- Payment `UNDER_REVIEW` tidak pernah di-expire.
- **Penutupan jendela late payment:** dalam job yang sama, untuk payment `EXPIRED` yang jendelanya sudah tutup dan belum tertutup: bukti `SUBMITTED` → `REJECTED` (sistem, `PAYMENT_CLOSED`); bila `amount_received > 0`, refund `REQUESTED` `LATE_PAYMENT_OUT_OF_WINDOW` sebesar sisa yang belum direfund (§2.5). Setelah itu payment tertutup. Payment tanpa penerimaan cukup ditolak buktinya.

### 6.2 Late payment (DEC-R1A-32)

Untuk payment `EXPIRED`, `recordReceipt` mencoba reservasi ulang bila lunas dan masih dalam jendela, mencatat receipt + P-01 seperti §5 (`late_payment = true`), lalu menetapkan hasilnya:

- **Lunas dan masih dalam jendela** (`payments.manual_transfer.late_payment_window_days` sejak `expired_at`): coba reservasi ulang semua line tracked lewat alokasi berprioritas storefront order (`11` §3; daftar gudang efektif saat ini, boleh berbeda dari `order_lines.warehouse_id` yang immutable), dalam transaksi yang sama. Tidak ada gudang sellable atau stok kurang → tidak dapat direservasi (butir berikut).
  - Urutan kunci: reservasi ulang dijalankan **sebelum** P-01, sesudah periode dan `assertPolicyApproved`, supaya stok selalu dikunci sebelum mapping dan counter jurnal (`06` §5.3, `11` §1.2). Hasil dan isi jurnalnya sama.
  - Berhasil → payment `PAID`, order `CONFIRMED` (alasan `LATE_PAYMENT`), event `LATE_PAYMENT_RECOVERED`. Kelebihan bayar → refund `OVERPAYMENT` seperti §5.
  - Gagal untuk satu line → savepoint dibatalkan, order tetap `EXPIRED`, refund `REQUESTED` `LATE_PAYMENT_UNRESERVABLE` sebesar seluruh penerimaan yang belum direfund; payment tertutup.
  - Sebelum dipulihkan, semua SKU order (termasuk tanpa stok) dikunci `FOR SHARE` dan `track_inventory`-nya dibandingkan dengan snapshot `order_lines`. Berbeda → dianggap tidak dapat direservasi: refund `LATE_PAYMENT_UNRESERVABLE` (DEC-R1A-45).
  - Pemeriksaan itu lolos dan order tanpa line tracked → tidak ada yang direservasi (`reserve` tidak dipanggil), langsung berhasil.
  - Berhasil juga memancarkan `order.late_payment_restored`.
- **Di luar jendela, lunas maupun parsial** (payment yang belum disapu job penutupan) → receipt + P-01, lalu refund `LATE_PAYMENT_OUT_OF_WINDOW` sebesar seluruh penerimaan yang belum direfund (3.1.8.3: "di luar jendela → selalu refund"); payment tertutup.
- **Parsial** (dalam jendela) → payment tetap `EXPIRED`. Customer boleh mengunggah bukti berikutnya. Bila jendela tutup sebelum lunas, sapuan §6.1 membuat refund.
- Order `EXPIRED` tidak dapat dibatalkan; penerimaannya selalu diselesaikan lewat refund di atas.

### 6.3 Pembatalan order penuh (FR-059 sebagian)

| Procedure                 | Siapa                                 | Aturan                                                                                            |
| ------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `storefront.order.cancel` | Customer (token; batas laju ADR-0047) | Order `PLACED` (payment `PENDING`/`UNDER_REVIEW`, termasuk yang sudah menerima sebagian, 3.1.8.2) |
| `order.cancel`            | `order.cancel`                        | Order `PLACED`, `CONFIRMED`, atau `IN_FULFILLMENT` tanpa fulfillment `HANDED_OVER` (S7a, `11` §6), alasan 3–500 karakter; audit |

Status lain → `ORDER_NOT_CANCELLABLE`. Efek dalam satu transaksi (urutan lock §1):

- `releaseReservations` untuk id dari `listActiveReservationIdsForSource` (dilewati bila kosong);
- bukti `SUBMITTED` → `REJECTED` (alasan `ORDER_CANCELLED`);
- payment `UNDER_REVIEW` → `PENDING` (karena buktinya ditolak) → `CANCELLED`; payment `PENDING` → `CANCELLED`; payment `PAID` (order `CONFIRMED`) tetap `PAID`, dan S9 memindahkannya ke `(PARTIALLY_)REFUNDED`;
- refund `REQUESTED` `ORDER_CANCELLED` sebesar `amount_received − SUM(refund aktif)` bila > 0;
- order `CANCELLED`, event `order.cancelled`.

Pembatalan per line/qty: `order.cancelLines`, S7a (`11` §6, DEF-R1A-68). Sejak S7a, pembatalan penuh juga membatalkan semua fulfillment order.

### 6.4 Alert rasio order kedaluwarsa (DEF-R1A-61, 3.1.3.4)

- Job **setiap jam** (architecture 7.7.4) per storefront.
- `rasio(jendela) = (order dengan expired_at di jendela) / (order dengan placed_at di jendela)`. Pembilang dibaca dari transisi `→ EXPIRED` di `order_status_history` (modul order, ADR-001); nilainya sama dengan `payments.expired_at` dan termasuk order yang kemudian pulih lewat late payment.
- Pembanding: rata-rata rasio harian 14 hari sebelum 24 jam terakhir; hari dengan penyebut 0 diabaikan.
- Alert bila rasio 24 jam terakhir > 3 × pembanding, dan ada ≥ 5 order expired dalam 24 jam itu. Ambang minimum ini keputusan kontrak (§11), bukan dari 3.1.3.4.
- Event `storefront.expired_ratio_spiked`, paling banyak satu per storefront per 24 jam bergulir: tabel `scheduled_alert_state (id, tenant, company, storefront_id, alert_kind, last_raised_at)` (migration 0018; `id` diwajibkan schema lint, kunci unik `(tenant, company, storefront_id, alert_kind)`) dibuat `ON CONFLICT DO NOTHING` lalu dikunci `FOR UPDATE`, dan alert dikirim hanya bila `last_raised_at` kosong atau < `now() − 24 jam`.

## 7. S5c — notifikasi, tautan email, order manual

### 7.1 Modul notifikasi (FR-125–FR-127, email.md)

- Consumer outbox di worker. Template di kode (Bahasa Indonesia) per `template_key`. Variabel diambil dari snapshot order, tidak dari input klien. Template yang dapat diedit per storefront (`notifications.template.*`, api.md 10.5) ditunda: DEF-R1A-72.

**Event, template, penerima.** Customer = `orders.customer_account_id`; order tanpa customer tidak mendapat email. Admin = setiap pengguna aktif company dengan `payment.proof.review`, satu delivery per pengguna.

| Pemicu                            | `template_key`                       | Penerima         |
| --------------------------------- | ------------------------------------ | ---------------- |
| `order.placed`                    | `order_placed` (+ instruksi bayar)   | Customer         |
| Job pengingat (di bawah)          | `payment_reminder`                   | Customer         |
| `payment.proof_uploaded`          | `payment_proof_received`             | Customer         |
| `payment.proof_uploaded`          | `payment_proof_new`                  | Admin            |
| `payment.paid`                    | `payment_confirmed`                  | Customer         |
| `payment.proof_rejected`          | `payment_proof_rejected` (+ alasan)  | Customer         |
| `order.expired`                   | `order_expired`                      | Customer         |
| `order.late_payment_restored`     | `late_payment_restored` (+ pembayaran dikonfirmasi) | Customer |
| `refund.requested`                | `refund_requested`                   | Customer         |
| `refund.paid` (S9) | `refund_paid` (`12` §6) | Customer |
| `shipment.booked` (S7b)            | `order_shipped` (`11` §8.8)          | Customer         |
| `shipment.status_changed` → `DELIVERED` (S7b) | `order_delivered` (`11` §8.8) | Customer |
| `payment.review_sla_breached`     | `review_sla_breached`                | Admin            |
| `storefront.expired_ratio_spiked` | `expired_ratio_spiked`               | Admin            |
| `customer.access_requested`, `customer.password_changed` (S2b) | `customer_activate`, `customer_reset_password`, `customer_password_changed` (`18` §7) | Email permintaan akses / customer |

`payment.paid` untuk pembayaran yang memulihkan order kedaluwarsa (§6.2; payload `latePayment: true`, dipancarkan dalam transaksi yang sama dengan `order.late_payment_restored`) tidak mengirim `payment_confirmed`, karena customer sudah menerima `late_payment_restored` dari event yang sama (DEF-R1A-81). Notifikasi resi, retur, dan refund dibayar ditambahkan S7/S9.

**Pengingat bayar.** Job 15 menit (§9) memilih payment `PENDING` dengan `deadline_at − notifications.payment_reminder_hours_before ≤ now() < deadline_at` (parameter 0 = mati). Job tidak membuat event outbox; job langsung membuat delivery dengan `event_id` = UUIDv5(`{payment_id}:{deadline_at}:reminder`), sehingga satu pengingat per batas waktu (unik `notification_deliveries_key_uq`, `ON CONFLICT DO NOTHING`).

**`notification_deliveries`** (migration `0019`):

- unik `(tenant_id, company_id, event_id, template_key, recipient_ref)`;
- `recipient_ref` = `customer:<id>:<hash>` atau `user:<id>:<hash>`, dengan `<hash>` = 64 karakter hex huruf kecil (`notification_deliveries_ref_ck`). **Tidak ada alamat plaintext** di tabel ini atau di log; alamat dibaca saat kirim dari pemiliknya, lewat fungsi modul pemilik (ADR-001);
- hash alamat = HMAC-SHA256 dengan `CHECKOUT_IDENTITY_HASH_KEY` (`09` §2.0), pesan `notification:{tenant_id}:{alamat ternormalisasi}`, normalisasi trim + huruf kecil (sama dengan `email_normalized`, `09` §2.1). Prefiks `notification:` memisahkan domain hash dari hash batas checkout, yang diawali UUID. SHA-256 polos tidak dipakai karena alamat email mudah ditebak (DEF-R1A-79);
- event yang diproses ulang setelah customer mengganti email, atau setelah rotasi kunci, menghasilkan `recipient_ref` baru, sehingga email dapat terkirim lagi. Ini diterima: idempotensi 3.1.17 per penerima;
- `status` (`PENDING`, `SENT`, `DELIVERED`, `BOUNCED`, `COMPLAINED`, `FAILED`), `attempts`, `provider_message_id`, `last_error` (kode galat saja, tanpa alamat), `next_attempt_at`;
- transisi status: `PENDING → SENT | FAILED`, `SENT → DELIVERED | BOUNCED | COMPLAINED`, `DELIVERED → BOUNCED | COMPLAINED`; selain itu ditolak trigger, sehingga email yang sudah terkirim tidak dikirim ulang.

**Pengiriman** (job kirim di worker, iterasi `scheduled_job_companies()` seperti §9):

1. Consumer outbox membuat baris `PENDING` dalam transaksi event, tanpa panggilan provider.
2. Transaksi klaim: baris `PENDING` dengan `next_attempt_at ≤ now()` diambil `FOR UPDATE SKIP LOCKED`; `attempts` naik 1 dan `next_attempt_at` = `now()` + backoff ke-`attempts` (§11), lalu commit. `next_attempt_at` itu menjadi lease: worker lain tidak mengklaim baris sampai lease habis, dan worker yang mati membuat baris diklaim lagi setelahnya. Baris dengan `attempts` sudah 6 saat diklaim → `FAILED` (`MAX_ATTEMPTS`) tanpa kirim. Jadi maksimal 6 percobaan (1 + 5 ulang).
3. Sebelum kirim, alamat dibaca dari pemiliknya dan di-HMAC ulang. Bila tidak sama dengan `recipient_hash` → `FAILED` (`RECIPIENT_CHANGED`) tanpa kirim; email tidak pernah dikirim ke alamat yang bukan milik baris itu.
4. Isi email dirender dari snapshot order, baris delivery, dan data payment, tanpa waktu kirim. `payment_proof_rejected` memakai bukti ditolak terbaru, karena delivery tidak menyimpan referensi subjek event; dengan alasan yang sama `refund_requested` menyebut nominal hanya bila payment punya tepat satu refund (`order.cancelLines` dapat membuat beberapa); retry yang isinya berubah karena itu berakhir `FAILED` (`invalid_idempotent_request`, DEF-R1A-81). Provider dipanggil di luar transaksi dengan header `Idempotency-Key` = id delivery. Resend menyimpan kunci 24 jam; total backoff ±15 jam < 24 jam, jadi retry tidak mengirim ganda. Worker yang mati lebih dari 24 jam dapat mengirim ganda; ini diterima.
5. Hasil dicatat di transaksi baru:
   - berhasil → `SENT` + `provider_message_id` + `sent_at`;
   - 409 `concurrent_idempotent_requests` → status tetap, dicoba lagi setelah lease;
   - 409 `invalid_idempotent_request` (isi berubah, mis. token dicabut di antara percobaan) → `FAILED`, karena email mungkin sudah terkirim;
   - galat validasi (400/422) → `FAILED`;
   - 429, 5xx, timeout, galat jaringan → dicoba lagi setelah lease; gagal pada percobaan ke-6 → `FAILED`;
   - 401/403 (API key atau domain) → dicoba lagi dan log level error, karena ini masalah konfigurasi, bukan masalah per email.

   Kode dan format galat dicek ke dokumentasi resmi Resend saat implementasi.

**Adapter dan env.** Adapter `EmailSender` → Resend. Nama pengirim = nama storefront order; untuk order manual (storefront `MANUAL_ORDER`) = nama tampilan company (DEF-R1A-84); email admin tanpa order (`expired_ratio_spiked`, tanpa nama storefront, DEF-R1A-81) memakai nama `Solva`. Reply-to = email kontak storefront bila ada.

- `EMAIL_FROM` satu per deployment (domain tenant pertama, email.md). Domain pengirim per tenant: sebelum SaaS GA (DEF-R1A-72).
- Secret provider dipisah per proses: worker `RESEND_API_KEY` + `EMAIL_FROM`; api `RESEND_WEBHOOK_SECRET`. Kunci checkout dibagi api dan worker: worker membaca `CHECKOUT_IDENTITY_HASH_KEY` (hash penerima) dan `ORDER_ACCESS_TOKEN_KEY` (tautan §7.2) dengan nilai **sama** dengan api, sehingga worker dapat menurunkan token order mana pun (DEF-R1A-81). Di production, proses gagal start bila env miliknya kosong.
- Di luar production tanpa env: worker memakai adapter log (tanpa alamat dan tanpa isi); route webhook 404.

**Route `POST /webhooks/resend`** (api.md 10.7, DEF-R1A-78):

- Body dibatasi 64 KiB sebelum verifikasi. Tanda tangan Svix (`svix-id`, `svix-timestamp`, `svix-signature`) diverifikasi dengan `RESEND_WEBHOOK_SECRET` atas body mentah. Timestamp di luar ±5 menit ditolak; perbandingan constant-time.
- Tenant dan company diambil dari tag email (`tenant_id`, `company_id`, `delivery_id`) yang dipasang saat kirim (DEF-R1A-79):
  - Tag dapat dipercaya karena payload bertanda tangan dan hanya pemegang API key yang dapat memasangnya. Webhook berjalan di `withTenantContext` biasa, **tanpa fungsi `SECURITY DEFINER` baru**.
  - Asumsinya satu akun dan satu API key Resend per deployment, dipegang server. Bila kelak tenant memakai akun atau API key Resend sendiri (DEF-R1A-72), keputusan ini wajib ditinjau ulang.
  - Tag diperiksa sebagai UUID sebelum dipakai. Tag hilang atau bukan UUID → log terstruktur (tanpa payload), jawab 200, tidak disimpan.
- Pemetaan:
  - `email.delivered` → `DELIVERED`;
  - `email.bounced` → `BOUNCED`;
  - `email.complained` → `COMPLAINED`;
  - `email.suppressed` → `BOUNCED` (`last_error` = `SUPPRESSED`);
  - `email.failed` → `BOUNCED` (`last_error` = `PROVIDER_FAILED`), karena mesin status `0019` tidak mengizinkan `SENT → FAILED` (DEF-R1A-80);
  - event lain → jawab 200 tanpa perubahan dan tanpa disimpan.
- Dalam satu transaksi, delivery dicari berdasarkan `delivery_id` (`FOR UPDATE`), lalu:
  - tidak ditemukan → log, 200, tanpa disimpan;
  - masih `PENDING` (webhook datang sebelum `SENT` tercatat) → 503 tanpa disimpan, sehingga Svix mengulang;
  - `provider_message_id` kosong (status `FAILED`, mis. provider menerima email tetapi hasilnya tidak tercatat) → log, 200, status tetap, tanpa disimpan; `FAILED` final (DEF-R1A-81);
  - `provider_message_id` ≠ `data.email_id` → log, 200, tanpa disimpan;
  - selain itu: insert `notification_webhook_events` (unik global `(provider, provider_event_id)`, id Svix; `ON CONFLICT DO NOTHING`). Konflik dedup → 200 tanpa perubahan. Transisi tidak sah (mis. `DELIVERED` setelah `BOUNCED`) → event tercatat, status tidak berubah, 200.
- Batas laju 600 request/menit per IP (§11). IP Svix dipakai bersama, jadi batas ini praktis berlaku global; jawaban 429 diulang Svix.
- Payload mentah tidak disimpan, hanya jenis event dan id; berbeda dengan api.md 10.7 (DEF-R1A-78).

### 7.2 Tautan email ke pesanan (DEC-R1A-31)

- Email customer memuat `https://<host storefront>/pesanan/akses/<token order>`, kecuali tokennya sudah dicabut (`access_token_hash` NULL): email dikirim tanpa tautan. Token sama dengan `09` §2.0, dan dihitung ulang consumer dari `ORDER_ACCESS_TOKEN_KEY` + `{tenant}:{order}` saat merender. Token tidak masuk payload outbox, `notification_deliveries`, atau log.
- `apps/storefront` `/pesanan/akses/:token`:
  - token dicek lewat procedure terpisah `storefront.order.redeemLink` (bucket `storefront.order_action.ip`, ADR-0047), yang hanya mengembalikan sah/tidak;
  - sah → cookie `solva_order` (Path=/) disetel, lalu redirect 303 ke `/pesanan`;
  - tidak sah → 404 yang sama.
- Respons route ini `Cache-Control: no-store` dan `Referrer-Policy: no-referrer`. Path di-redact di log akses storefront (`/pesanan/akses/[redacted]`), termasuk header `Location` redirect dari domain non-primer.
- Hanya bentuk kanonik yang diproses: GET/HEAD, `/pesanan/akses/` (huruf besar/kecil bebas) + token base64url 43 karakter tanpa percent-encoding, opsional `.data` atau `/` di akhir. Bentuk lain → 404 seragam tanpa memanggil API; bentuk itu dapat tetap tercatat tanpa redaksi di log akses (bukan tautan dari email).
- Tautan GET yang menyetel cookie dapat dipicu lewat navigasi top-level dari situs lain (apa pun nilai `SameSite`): penyerang dapat membuat browser korban memegang token order milik penyerang, menimpa cookie order korban. Risiko diterima di R1a (DEF-R1A-82).
- Route ini menggantikan `/order/{token}` di `09` §3.3 (token sama, path disesuaikan rute `/pesanan`).

### 7.3 Order manual (FR-063, 3.1.8.5)

Migration `0019` melonggarkan `orders_immutable` dan `order_lines_immutable` **hanya untuk order `DRAFT`** (line boleh diubah/dihapus, header boleh diubah), dan menambah `DRAFT → PLACED | CANCELLED` ke `orders_transition`. Setelah `PLACED` semua penjaga S4a berlaku lagi. Penjaga tambahan:

- `orders_draft_ck`: `DRAFT` hanya untuk order staf (`created_actor_type='STAFF'`) tanpa token akses. Trigger `0019` masih mengizinkan token dipasang sekali saat `DRAFT → PLACED`, tetapi `order.place` **tidak pernah** memasang token (di bawah); token yang dicabut tidak dapat dipasang lagi.
- `payments_order_not_draft`: payment dibuat saat `order.place`, tidak untuk `DRAFT`.
- Baris draft dengan reservasi `ACTIVE` tidak dapat diubah atau dihapus; reservasi dibuat saat `order.place`.
- Draft staf yang dibuang (`DRAFT → CANCELLED`) memiliki `placed_at` dan `payment_deadline_at` kosong.
- Grant `app_rw`: UPDATE kolom header `orders` yang dapat berubah saat `DRAFT`, UPDATE kolom non-identitas `order_lines` (bukan `id`, `order_id`, `tenant_id`, `company_id`, `created_at`), dan DELETE `order_lines`; semuanya dijaga trigger.
- INSERT baris ke order non-`DRAFT` belum dijaga trigger (sama dengan S4a); lapisan aplikasi (`order.updateDraft`) wajib memeriksa status `DRAFT` dengan kunci baris order.

**Storefront internal "Order manual" (DEC-R1A-34, DEF-R1A-83).** FK `orders_storefront_fk` mewajibkan channel order sama dengan channel storefront, sedangkan FR-063 meminta channel `MANUAL`. Karena itu setiap company memiliki satu channel `MANUAL` dan satu storefront internal di channel itu.

- Migration `0020`:
  - kolom `storefronts.kind` (`PUBLIC` default, `MANUAL_ORDER`);
  - indeks unik parsial: satu `MANUAL_ORDER` per company;
  - CHECK/trigger: `kind = 'MANUAL_ORDER'` ⇔ channel ber-kode `MANUAL`; trigger menolak baris `storefront_domains` untuk storefront `MANUAL_ORDER`;
  - data: channel `MANUAL` (`ON CONFLICT` pada `channels_code_uq`) dan storefront `MANUAL_ORDER` (`ON CONFLICT` pada indeks unik) untuk setiap company yang ada; id `gen_random_uuid()`, `created_by` = aktor sistem `00000000-0000-7000-8000-000000000000`.
- Provisioning company baru membuat keduanya dengan aturan yang sama (idempotent lewat `ON CONFLICT`); seed development dan verifikasi provisioning ikut diperbarui.
- Nama storefront = "Order manual"; status `ACTIVE`; **tanpa domain**, sehingga tidak pernah ditemukan resolver host (tanpa cart, checkout, sitemap, atau halaman publik). Tidak dihitung `max_storefronts`, tidak dapat dinonaktifkan atau diganti nama dari layar storefront.
- Fungsi daftar storefront company mengembalikan `kind`. Yang **memakai** storefront `MANUAL_ORDER`: layar metode kirim dan form order manual. Yang **mengabaikannya**: alert rasio expired (§6.4), redirect SEO, layar storefront dan parameter per storefront (`checkout.guest.*`, captcha), hitungan `max_storefronts`.
- Metode kirimnya dikelola di layar metode kirim seperti storefront lain; tanpa metode aktif, order manual tidak dapat dibuat.
- Harga: resolver harga yang sama dengan checkout di channel `MANUAL`: price list channel `MANUAL`, lalu price list default (channel kosong), lalu harga dasar SKU (3.1.4).
- Batas waktu bayar: parameter company `payments.manual_transfer.deadline_hours` (3.1.8.2 hanya mengatur tamu dan customer terdaftar; DEF-R1A-83). Pajak: `tax.prices_include_tax`.

**Data draft.** `orders.snapshot` (NOT NULL) menyimpan input draft: customer (email, nama, telepon yang diketik staf; record `customer_accounts` yang ada tidak ditimpa, `09` §2.1), alamat, metode kirim, dan ringkasan harga/pajak terakhir. Kolom total memenuhi `orders_total_ck` sejak draft dibuat. `order.place` menulis ulang snapshot lengkap 3.1.8.4.

**Procedure** (semua dengan permission `order.createManual`, DEC-R1A-35; idempotency api.md 10.4 dengan operasi `order.manual.create`, `order.manual.update`, `order.manual.discard`, `order.manual.place` dan hash request atas seluruh input; audit `order.manual.created`, `order.manual.updated`, `order.manual.discarded`, `order.manual.placed`):

- `order.createManual`:
  - input: customer (email, nama, telepon, validasi seperti checkout `09` §4.2), `shippingMethodId` storefront Order manual, alamat bila metode mewajibkan, baris `{ skuId, qty }` (1–100 baris, qty ≥ 1, SKU dapat dijual di channel `MANUAL`);
  - customer dicari/dibuat seperti checkout (`09` §2.1);
  - order `DRAFT` dengan nomor order dari sequence tahun berjalan (boleh bercelah bila draft dibuang, dan draft yang ditempatkan pada tahun berikutnya tetap memakai nomor tahun pembuatannya, 3.1.8.5), `created_actor_type = 'STAFF'`, `created_by` = pengguna, tanpa `placed_at`, batas waktu, token akses, hash checkout, reservasi, atau payment.
- `order.updateDraft` (input `orderId`, `expectedUpdatedAt`, isi seperti create): mengganti customer, metode kirim, alamat, dan seluruh baris; harga dihitung ulang. `updated_at` berbeda → `CONFLICT` (`reason: STALE_DRAFT`, dua staf mengedit bersamaan).
- `order.discardDraft`: `DRAFT → CANCELLED` dengan riwayat status; tanpa event outbox (tidak ada reservasi atau payment).
- `order.place` (input `orderId`, `expectedTotal`, opsional `expectedUpdatedAt`, idempotency). Urutan dalam satu transaksi:
  1. kunci order `DRAFT` (`FOR UPDATE`); `expectedUpdatedAt` diisi dan berbeda → `CONFLICT STALE_DRAFT` (staf lain mengubah draft yang sedang ditinjau);
  2. reprice di channel `MANUAL`; total berbeda dari `expectedTotal` → `PRICE_CHANGED` dengan rincian baru (draft tidak berubah);
  3. total ≤ 0 → `VALIDATION_FAILED`; rekening transfer kosong → `INTEGRATION_NOT_CONFIGURED`; gerbang kebijakan posting seperti checkout (3.1.15.11);
  4. kunci semua SKU order (termasuk tanpa stok) `FOR SHARE`; `track_inventory` berbeda dari yang dipakai saat harga dihitung → `CONFLICT` (`reason: SKU_CHANGED`) (DEC-R1A-45). Kunci ini diambil setelah alokasi butir 5 (urutan lock gudang → SKU, sama dengan `09` §4.2 butir 11), jadi stok kurang dilaporkan lebih dulu; tulis ulang baris dengan harga final;
  5. reservasi baris ber-stok (gudang jual default, kedaluwarsa = batas waktu); stok kurang → `INSUFFICIENT_STOCK`;
  6. `DRAFT → PLACED`: `placed_at`, `payment_deadline_at`, snapshot lengkap (pricing channel `MANUAL`, pajak, kebijakan posting), payment `PENDING` (`amount_due` = ceil total, DEC-R1A-33), riwayat status, event `order.placed`.
  - **Tanpa token akses**: storefront Order manual tidak punya domain, jadi email customer dikirim tanpa tautan (`10` §7.2) dan customer tidak punya halaman `/pesanan`.
- `order.updateDraft`, `order.discardDraft`, dan `order.place` pada order yang bukan `DRAFT` → `CONFLICT` (`reason: ORDER_NOT_DRAFT`). Replay dengan kunci yang sama mengembalikan hasil pertama.
- Tidak berlaku untuk order staf: `checkout.guest.enabled`, `checkout.guest.max_qty_per_sku`, batas order belum lunas, captcha, batas laju checkout tamu (`09` §5–§6).

**Notifikasi order manual (§7.1).** Order staf memakai varian teks: `order_placed`, `payment_reminder`, `payment_proof_rejected`, dan `order_expired` meminta customer membalas email atau menghubungi toko untuk mengirim bukti, tanpa tautan. Reply-to = email pengguna pembuat order bila masih aktif; bila tidak, tanpa reply-to dan teks meminta customer menghubungi toko. Reply-to dibaca ulang tiap percobaan: bila berubah di antara percobaan, delivery berakhir `FAILED` (`invalid_idempotent_request`, DEF-R1A-81). `payment_proof_new` tidak dikirim ke pengguna yang mengunggah bukti itu sendiri.

**Unggah bukti oleh admin** (3.1.8.5), route `POST /uploads/payment-proof` varian staf:

- Dipilih bila request membawa header `X-Order-Id`; varian storefront bila membawa `X-Order-Token`; keduanya atau tidak satu pun → 400.
- Session staf (cookie session), konteks company dari `X-Company-Id` seperti tRPC; Origin wajib sama dengan origin admin (CSRF, body mentah tidak dilindungi pemeriksaan JSON tRPC); header kustom `X-Order-Id` memaksa preflight. Admin dan API satu origin (deploy/Caddyfile `/api/*`), jadi pemeriksaannya: header `Origin` ada, skema http/https, dan host-nya sama dengan `Host` request; selain itu → `FORBIDDEN` sebelum session dibaca. Proxy dev Vite mempertahankan `Host` asli untuk `/api/uploads`.
- Permission `payment.proof.review`; order dicari di bawah RLS company itu (order company lain → `NOT_FOUND`).
- Batas laju per pengguna: bucket ADR-0048 `admin.upload.user` (30 / 10 menit per user id), dihitung setelah session, company, dan permission `payment.proof.review` terverifikasi, sebelum order dicari dan body dibaca. Bucket ADR-0047 (`storefront.upload.ip`, `storefront.upload.order`) tidak berlaku untuk varian staf.
- Idempotency: operasi `payment.proof.upload:<orderId>` yang sama dengan varian customer; aturan isi, ukuran, dan batas sama dengan §4.1; `uploaded_by = 'USER'` + `uploaded_by_user_id`. Berlaku untuk semua order (manual maupun storefront). Hash permintaan = company + pengguna + order + SHA-256 isi, jadi kunci yang sama dari varian lain → `IDEMPOTENCY_CONFLICT`.
- `payment_events` `PROOF_SUBMITTED` aktor `USER`; event `payment.proof_uploaded` membawa `uploadedByUserId`, dan `payment_proof_new` tidak dibuat untuk pengguna itu (penerima admin lain tetap). `payment_proof_received` ke customer tetap dikirim.

**Verifikasi oleh pengunggah (DEC-R1A-36).** `payment.recordReceipt` atas bukti yang diunggah pengguna yang sama wajib alasan `selfVerificationReason` (10–500 karakter), disimpan di `payment_proofs.self_verification_reason` (migration `0020`, aturan sama dengan `duplicate_override_reason`), dan diaudit `payment.receipt.self_verified` (panjang alasan saja, §8). `payment.get` menandai bukti seperti itu dengan `proofs[].uploadedByCaller` dan mengembalikan `proofs[].selfVerificationReason`, supaya form receipt bisa meminta alasan sebelum dikirim. Tanpa alasan → `VALIDATION_FAILED` field `selfVerificationReason`. Template role tidak berubah: Customer Support membuat/menempatkan order, Finance mengunggah bukti dan mencatat receipt.

Setelah `PLACED`, alur review, receipt, expiry, late payment, dan pembatalan sama dengan order storefront.

**Layar admin:** daftar order dapat difilter "Manual" (channel `MANUAL`); draft (tanpa `placed_at`) diurutkan menurut `created_at` di bagian atas filter itu. Form buat/ubah draft (cari SKU, qty, ringkasan harga server), tombol buang draft dan tempatkan; detail order menampilkan unggah bukti untuk staf.

## 8. Audit dan layar

Penulis `audit_logs` minimal (S5a) mencatat: `payment.receipt.recorded`, `payment.receipt.self_verified`, `order.manual.created`, `order.manual.updated`, `order.manual.discarded`, `order.manual.placed`, `payment.proof.rejected`, `payment.proof.viewed`, `payment.proof.duplicate_override`, `order.cancelled` (admin). Kolom R0: aktor, aksi, resource, before/after tanpa PII, correlation ID, `ip_hash` (`ip_hash` kosong di S5a, DEF-R1A-75). Alasan teks bebas (mis. pencabutan token) tidak disimpan di audit, hanya panjangnya.

- **S5a:**
  - Tab "Pembayaran" di `/orders`: antrean review dengan tanda SLA, duplikat, dan late payment; pratinjau bukti (signed URL); form receipt (checklist, jumlah, rekening tujuan, tanggal, pengirim, alasan override duplikat); tolak dengan alasan. Detail order menampilkan bukti dan receipt.
  - Storefront `/pesanan`: form unggah bukti, status bukti, alasan penolakan.
- **S5b:** batal pesanan di `/pesanan` dan admin; status expired/late payment/refund di detail.
- **S5c:** log notifikasi per order; form order manual.

## 9. Penjadwal job (S5a)

- Worker menjalankan job terjadwal di loop yang sama dengan relay outbox: SLA review setiap 15 menit (S5a), expiry setiap menit (S5b), alert rasio setiap jam (S5b), dan pengingat bayar setiap 15 menit (S5c).
- Setiap job iterasi `scheduled_job_companies()` dengan kursor. Satu company gagal dicatat di log, lalu job lanjut ke company berikutnya.
- Lebih dari satu proses worker boleh berjalan: setiap butir pekerjaan memakai lock baris (`SKIP LOCKED`) dan idempotency key, sehingga hasilnya tepat sekali.
- BullMQ belum dipakai di R1a; penggantian ke BullMQ tidak mengubah kontrak job.
- **Job SLA review:** payment `UNDER_REVIEW` dengan `under_review_since < now() − payments.manual_transfer.review_sla_hours`, dan payment `EXPIRED` dengan bukti `SUBMITTED` yang diunggah lebih lama dari batas itu → event `REVIEW_SLA_BREACHED` + outbox `payment.review_sla_breached`, sekali per periode review (§2.4).

## 10. Captcha Turnstile (DEC-R1A-28, PR tersendiri)

- Port `CaptchaVerifier` (`09` §6) diperluas: `verify(token, remoteIp, idempotencyKey)` → `{ ok, hostname }`.
- `TurnstileVerifier`:
  - POST siteverify Cloudflare dengan `secret`, `response`, `remoteip`, `idempotency_key`; timeout 5 detik;
  - `success=false`, atau `hostname` bukan host storefront request → token ditolak (`VALIDATION_FAILED` field `captchaToken`);
  - galat jaringan/timeout → `PROVIDER_UNAVAILABLE`;
  - endpoint dan format dicek ke dokumentasi resmi saat implementasi.
- Env `TURNSTILE_SITE_KEY` dan `TURNSTILE_SECRET_KEY`, keduanya dibaca API (DEF-R1A-76):
  - keduanya kosong → tanpa verifier (mode efektif `OFF`, `09` §6);
  - hanya salah satu → API gagal start;
  - site key (publik) dikirim ke storefront lewat `storefront.checkout.options.captchaSiteKey` (`null` bila mode efektif `OFF`).
- Storefront: widget (mode "Managed", render eksplisit) dimuat hanya bila mode captcha efektif bukan `OFF`, hanya di `/checkout`. Storefront belum memasang CSP; saat CSP dipasang, `challenges.cloudflare.com` hanya diizinkan di `/checkout` (DEF-R1A-77).
- `ADAPTIVE` (`09` §6) memakai dimensi perangkat dan IP saja, bukan email (DEF-R1A-76).
  - Pengecualian `09` §5.2 ("semua form berfungsi tanpa JavaScript"): checkout yang wajib captcha membutuhkan JavaScript, dan tanpa JS halaman menampilkan "aktifkan JavaScript untuk melanjutkan".
  - Dengan mode `ADAPTIVE`, kebanyakan checkout tidak terkena.
- Batas paket gratis (20 widget, 10 hostname per widget) cukup untuk subdomain platform. Custom domain (S2c): DEF-R1A-67.

## 11. Keputusan kontrak (tanpa sumber, mohon ditinjau pemilik)

Konstanta di bawah bukan parameter: tidak dapat diubah per company, dan perubahan lewat PR docs.

| Konstanta           | Nilai                                    | Alasan                                                                                   |
| ------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| Ukuran bukti        | ≤ 5 MiB                                  | Foto ponsel/PDF mutasi; 12.1 meminta batas ukuran tanpa angka                            |
| Bukti per payment   | ≤ 10, satu `SUBMITTED` sekaligus         | Membatasi penyimpanan dan antrean; cukup untuk beberapa cicilan + penolakan              |
| Jumlah receipt      | rupiah bulat, ≤ 1.000.000.000            | Transfer IDR tanpa sen (3.1.7.4); batas atas mencegah salah ketik                        |
| `transfer_date`     | ≥ tanggal order − 1 hari, ≤ hari ini     | Toleransi zona waktu bank                                                                |
| Alokasi ongkir      | `floor` skala 0, sisa di receipt pelunas | Tidak ada pecahan rupiah di `SHIPPING_PASS_THROUGH`                                      |
| Alert rasio expired | minimal 5 order expired / 24 jam         | Toko kecil tidak terus menerima alert                                                    |
| Backoff notifikasi  | 1, 5, 30 menit, 2 jam, 12 jam            | Total ±15 jam; cukup untuk gangguan provider sesaat tanpa mengirim email yang sudah basi |
| Webhook Resend      | timestamp ±5 menit, 600 request/menit/IP | Toleransi replay umum Svix; jauh di atas laju status email R1a, 429 diulang Svix         |
| Order manual        | 1–100 baris, qty 1–9.999 per baris       | Order penjualan langsung staf; batas mencegah input salah ketik tanpa membatasi grosir  |
| Signed GET bukti    | 5 menit                                  | security.md 12.4 (≤ 5 menit)                                                             |

## 12. Acceptance test

| ID        | Isi                                                                                                                                                                                                                                                                                                         | Slice |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| AT-PAY-01 | Unggah bukti: ukuran dibatasi saat streaming, tipe dari magic bytes, hash dari byte yang diterima, kunci dari server; `PENDING → UNDER_REVIEW`; batas 10 bukti dan satu `SUBMITTED`; token lain → 404 seragam; object dihapus bila transaksi gagal                                                          | S5a   |
| AT-PAY-02 | Receipt lunas: P-01 seimbang (bank = deposit + ongkir), payment `PAID`, order `CONFIRMED`, `expires_at` reservasi kosong, outbox, audit                                                                                                                                                                     | S5a   |
| AT-PAY-03 | Receipt parsial → `PENDING` + `partially_received`; receipt kedua melunasi; total porsi ongkir = `shipping_amount`                                                                                                                                                                                          | S5a   |
| AT-PAY-04 | Kelebihan bayar → refund `REQUESTED` sebesar kelebihan, masuk `CUSTOMER_DEPOSIT`; trigger menolak total refund > diterima [K]                                                                                                                                                                               | S5a   |
| AT-PAY-05 | Duplikat dua arah: bukti A lalu B dengan hash sama → menerima A maupun B tanpa alasan → `DUPLICATE_PROOF`; dengan alasan → audit                                                                                                                                                                            | S5a   |
| AT-PAY-06 | Tolak bukti → `PENDING` + alasan di `order.view`; idempotensi; receipt kedua untuk bukti sama ditolak DB [K]                                                                                                                                                                                                | S5a   |
| AT-PAY-07 | Penjaga transisi `payments`/`orders` menolak edge di luar §2.1/§2.6 (termasuk `PENDING → PAID`, `PAID → CANCELLED`, `EXPIRED → CANCELLED`); tabel append-only menolak UPDATE/DELETE [K]                                                                                                                     | S5a   |
| AT-PAY-08 | SLA: satu event per periode review; tanda di antrean; `scheduled_job_companies()` hanya mengembalikan ID, tanpa grant → ditolak [K]                                                                                                                                                                         | S5a   |
| AT-PAY-09 | Signed GET 5 menit + audit; tanpa permission → `FORBIDDEN`; RLS company lain [K]                                                                                                                                                                                                                            | S5a   |
| AT-PAY-10 | Expiry tepat sekali (dua worker paralel), reservasi dilepas sekali, order tanpa line tracked, `UNDER_REVIEW` tidak di-expire, tolak setelah batas waktu → expire job berikutnya; receipt vs expiry bersamaan tanpa deadlock                                                                                 | S5b   |
| AT-PAY-11 | Late payment: dalam jendela + stok ada → `CONFIRMED` `LATE_PAYMENT` + `order.late_payment_restored`; stok kurang → refund penuh dan payment tertutup (unggah/receipt berikutnya ditolak); luar jendela lunas/parsial → refund; jendela tutup dengan bukti `SUBMITTED` → bukti ditolak sistem, refund sekali | S5b   |
| AT-PAY-12 | Batal: `PLACED` dengan/ tanpa penerimaan, `CONFIRMED` (payment tetap `PAID`), kelebihan sudah direfund → refund hanya sisa; `EXPIRED` → `ORDER_NOT_CANCELLABLE`; batas laju ADR-0047                                                                                                                        | S5b   |
| AT-PAY-13 | Alert rasio expired: ambang, minimum, sekali per 24 jam                                                                                                                                                                                                                                                     | S5b   |
| AT-PAY-14 | Notifikasi idempotent, backoff, webhook bertanda tangan, tanpa alamat/token plaintext di tabel dan log; tautan `/pesanan/akses` → cookie + 303, `no-store`, `no-referrer`                                                                                                                                   | S5c   |
| AT-PAY-15 | Order manual: storefront `MANUAL_ORDER` tanpa domain (resolver 404, domain ditolak DB, satu per company), matriks permission, `DRAFT → PLACED` dengan `PRICE_CHANGED`, reservasi, payment, tanpa token/tautan; ubah (`CONFLICT` bila bersamaan) dan buang draft; bukti diunggah admin (Origin, order company lain → 404); receipt oleh pengunggah wajib alasan; alur selanjutnya sama | S5c   |

## 13. Catatan

- DEF-R1A-66: `tax_point_entries` dan komponen PPN P-01 dibangun bersama `tax.vat` di R1b; di R1a porsi PPN selalu 0.
- DEF-R1A-73: katalog event architecture 7.7.3 belum memuat `refund.requested` dan `storefront.expired_ratio_spiked`. Event order yang sudah ada di katalog (`order.confirmed`, `order.expired`, `order.cancelled`, `order.late_payment_restored`) dipancarkan sesuai §5–§6.
- Email transaksional akun customer (S2b) memakai modul notifikasi §7.1. Bila S2b dikerjakan lebih dulu, modul dibangun di S2b dengan kontrak ini.
- api.md 10.5 belum mencantumkan procedure baru di §4 (lanjutan DEF-R1A-62).
- Komentar header migration `0019` menyebut dedup webhook "per tenant"; constraint sebenarnya global `(provider, provider_event_id)` (§7.1). Komentar diperbaiki di migration berikutnya.
