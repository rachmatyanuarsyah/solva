# Kontrak R1a — 12 Refund sebelum handover (S9)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.11.4](../../requirements/11-retur-refund.md), [3.1.2.4](../../requirements/02-identity-akses.md), [3.1.9.4](../../requirements/09-pembayaran.md), [3.1.15.4 P-04, P-07, S-03](../../requirements/15-akuntansi.md), [3.1.10.5](../../requirements/10-fulfillment-pengiriman.md), [3.1.17](../../requirements/17-notifikasi.md), [security 12.x](../../security.md), matriks R0 [`05`](../r0/05-matriks-permission.md) §5, kontrak [`06`](06-erd-akuntansi.md), [`10`](10-kontrak-pembayaran.md), [`11`](11-kontrak-fulfillment.md). FR: FR-018, FR-082, FR-086. Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **draf kontrak S9**. Keputusan pemilik produk 2026-12-25:
>
> - DEC-R1A-52: refund selalu melibatkan dua orang. Pembuat tidak boleh menyetujui; bila refund dibuat sistem atau customer, pembayar harus berbeda dari penyetuju. Satu-satunya pemegang hak boleh melakukan keduanya, ditandai `SELF_APPROVED` (§4).
> - DEC-R1A-53: rekening tujuan customer diisi staf setelah menghubungi customer, sebelum refund disetujui (§3).
> - DEC-R1A-54: permintaan refund tidak dapat dibatalkan di R1a. Transfer yang gagal ditandai `FAILED` dan dapat diproses ulang (§2.1).

## 0. Lingkup

| Bagian | S9 | Lain |
|---|---|---|
| Rekening tujuan, persetujuan, jurnal P-04 (termasuk S-03), titipan `REFUNDED` | ✔ | |
| Pembayaran manual dengan bukti transfer, jurnal P-07, gagal dan proses ulang | ✔ | |
| Status payment `PARTIALLY_REFUNDED`/`REFUNDED` | ✔ | |
| Email "refund dibayar", status refund di halaman customer, layar refund | ✔ | |
| Retur dan refund setelah handover, credit note (P-05) | | R1b |
| Pembalikan PPN (`VAT_OUTPUT`), kode unik (`UNIQUE_CODE_CLEARING`) | | R1b (DEF-R1A-66, DEC-R1A-25) |
| Refund lewat gateway | | R3 |

Refund hanya dibuat otomatis oleh alur S5 dan S7a (`OVERPAYMENT`, `LATE_PAYMENT_*`, `ORDER_CANCELLED`, `LINE_CANCELLED`). S9 tidak menambah cara membuat refund, dan jumlahnya tidak dapat diubah staf.

## 1. Batas modul dan urutan lock

`refunds` dan tabel barunya milik Payment. Payment memanggil Order untuk mengunci order dan membaca statusnya, dan Order meneruskan titipan `REFUNDED` ke Fulfillment (pola `11` §8.7). Accounting dipanggil lewat `postSystemJournal`.

Urutan lock: `orders` → `payments` → `refunds` → periode dan `assertPolicyApproved` → mapping akun → counter jurnal. Tidak ada lock inventory.

## 2. Data (migration `0024_refunds`)

### 2.1 `refunds` (kolom baru)

| Kolom | Aturan |
|---|---|
| `shipping_amount` | `NUMERIC(19,4)` ≥ 0 dan ≤ `amount`; porsi ongkir (S-03). Diisi saat refund dibuat dan tidak berubah (§2.4) |
| `destination_id` | Rekening tujuan (§2.2); wajib sejak `APPROVED` |
| `approved_by`, `approved_at`, `approval_flag` | Persetujuan terakhir; `approval_flag` NULL atau `SELF_APPROVED` |
| `approval_journal_id` | Jurnal P-04; diisi sekali pada persetujuan pertama |
| `cash_bank_account_id`, `transferred_on`, `proof_id` | Rekening sumber, tanggal transfer, bukti (§2.3); terisi tepat saat `PAID` |
| `paid_by`, `paid_at`, `payment_flag`, `payment_journal_id` | Pembayar, `SELF_APPROVED` atau NULL, dan jurnal P-07; terisi tepat saat `PAID` (`payment_flag` boleh NULL) |
| `failure_reason` | 3–500 karakter; terisi tepat saat `FAILED` |
| `updated_at` | Versi untuk `expectedUpdatedAt` |

Penjaga transisi (trigger, [K]) menggantikan `refunds_immutable`:

| Dari | Ke |
|---|---|
| `REQUESTED` | `APPROVED` |
| `APPROVED` | `PAID`, `FAILED` |
| `FAILED` | `APPROVED` |

- `PAID` terminal. `CANCELLED` ada di 3.1.11.4 dan di CHECK status, tetapi trigger menolaknya di R1a (DEC-R1A-54, DEF-R1A-97).
- `amount`, `shipping_amount`, `reason`, sumber, dan pembuat tidak dapat diubah. `DELETE` ditolak.
- `refunds_within_received` menjumlah semua refund non-`CANCELLED`, bukan hanya `REQUESTED`.
- CHECK dua orang: `approved_by = created_by_user_id` mensyaratkan `approval_flag`; untuk refund tanpa pembuat staf, `paid_by = approved_by` mensyaratkan `payment_flag`.

`refund_events` (append-only): `refund_id`, `event_type` (`DESTINATION_SET`, `STATUS`), `from_status`, `to_status`, `actor_type`, `actor_id`, `reason`, `data` (tanpa nomor rekening), `occurred_at`.

### 2.2 `refund_destinations` (append-only)

`id`, `refund_id`, `bank_name` (2–60), `account_number` (5–34 angka setelah spasi, titik, dan strip dibuang), `account_holder` (2–120), `set_by`, `created_at`. Setiap perubahan membuat baris baru, sehingga rekening yang disetujui selalu dapat ditelusuri. Nilainya data finansial sensitif (security 12.x): tidak pernah masuk audit, event, outbox, log, atau `idempotency_records`.

### 2.3 `refund_proofs` (append-only)

`id`, `refund_id`, `object_key` (`refund-proofs/<tenant>/<company>/<refund>/<id>`), `sha256`, `content_type`, `size_bytes`, `uploaded_by`, `created_at`. Aturan isi, ukuran, dan penyimpanan sama dengan bukti pembayaran (`10` §3, §4.1). Maksimal 10 bukti per refund.

### 2.4 Porsi ongkir

- `OVERPAYMENT`: 0.
- Refund penutup (`ORDER_CANCELLED`, `LATE_PAYMENT_*`): seluruh titipan order yang masih terbuka, yaitu Σ `COLLECTED` − Σ `shipping_amount` refund order lainnya.
- `LINE_CANCELLED`: sama dengan refund penutup bila pembatalan itu membuat order `CANCELLED` (`11` §6); selain itu 0.
- Migration mengisi refund lama dengan aturan yang sama. Untuk `LINE_CANCELLED`, porsi itu jatuh ke refund terakhir order yang `CANCELLED` dengan alasan `ALL_LINES_CANCELLED`.

### 2.5 `payments`

`payments_transition` ditambah `EXPIRED → REFUNDED` (DEC-R1A-32). Setelah sebuah refund `PAID`:

- payment `PAID`/`PARTIALLY_REFUNDED`: Σ refund `PAID` = `amount_received` → `REFUNDED`, selain itu `PARTIALLY_REFUNDED`;
- payment `EXPIRED`: Σ refund `PAID` = `amount_received` → `REFUNDED`, selain itu tetap `EXPIRED`;
- payment `CANCELLED` (order dibatalkan sebelum lunas) tetap `CANCELLED`; refund-nya dilacak di `refunds`.

`PARTIALLY_REFUNDED` diperlakukan sama dengan `PAID` untuk pembatalan qty, pembatalan order, dan handover. Status order tidak berubah karena refund.

### 2.6 Keamanan

RLS company dan FK komposit untuk semua tabel baru. `app_rw`: `SELECT, INSERT` untuk tabel append-only, dan `UPDATE` per kolom untuk `refunds`. `notification_deliveries.refund_id` (NULL, FK komposit) wajib untuk `refund_paid`. Tanpa `BYPASSRLS`, `SECURITY DEFINER`, atau permission baru.

## 3. Procedure

| Procedure | Permission | Aturan |
|---|---|---|
| `refund.list` | `refund.read` | Filter status, awalan nomor order, `orderId`; kursor; terlama dulu untuk yang belum `PAID` |
| `refund.get` | `refund.read` | Jumlah, porsi ongkir, alasan, status, pelaku, riwayat, bukti; rekening tujuan **disamarkan** (bank, empat digit terakhir, nama pemilik disamarkan) |
| `refund.setDestination` | `refund.markPaid` | Status `REQUESTED` atau `FAILED`. Input `bankName`, `accountNumber`, `accountHolder`. Respons disamarkan |
| `refund.destination` | `refund.markPaid` atau `refund.approve` | Rekening lengkap; mutation tRPC tanpa `idempotencyKey`, setiap panggilan menulis audit `refund.destination_viewed` (pola `11` §8.5) |
| `refund.approve` | `refund.approve` | `REQUESTED`/`FAILED → APPROVED`; input `destinationId` yang dilihat penyetuju (§4) |
| `refund.markPaid` | `refund.markPaid` | `APPROVED → PAID`; input `cashBankAccountId`, `transferredOn`, `proofId`, `confirmDuplicate?` (§5) |
| `refund.markFailed` | `refund.markPaid` | `APPROVED → FAILED` dengan alasan |
| `refund.proof.viewUrl` | `refund.read` | Signed GET 5 menit; audit `refund.proof_viewed` |

- **`POST /uploads/refund-proof`**: sesi staf dengan `refund.markPaid`, header `X-Refund-Id` dan `Idempotency-Key`. Pemeriksaan Origin, pembacaan body, magic bytes, dan bucket `admin.upload.user` (ADR-0048) sama dengan unggah bukti oleh staf (`10` §7.3). Hanya saat `APPROVED`.
- Mutation selain `refund.destination` membawa `idempotencyKey` dan `expectedUpdatedAt` (`CONFLICT` `STALE_REFUND`). Permission diperiksa sebelum validasi. Refund company lain → `NOT_FOUND`.
- Status lain → `INVALID_STATE_TRANSITION` `REFUND_STATE`.
- Permission refund hanya berlaku pada scope company ke atas (matriks R0 `05`).
- Audit: `refund.destination_set`, `refund.approved`, `refund.paid`, `refund.failed` (status, jumlah, ID; tanpa rekening dan teks alasan). `flags` memuat `SELF_APPROVED` bila berlaku.
- Event outbox (7.7.3): `refund.approved` (`{refundId, orderId, paymentId, amount}`) dan `refund.paid` (sama). `FAILED` tidak menerbitkan event.

## 4. Persetujuan (`refund.approve`)

Satu transaksi dengan urutan lock §1:

1. Refund `REQUESTED` atau `FAILED`, versi cocok, dan `destinationId` = rekening tujuan terbaru. Belum ada rekening → `VALIDATION_FAILED` `DESTINATION_REQUIRED`; rekening sudah diganti → `CONFLICT` `DESTINATION_CHANGED`.
2. **Dua orang (DEC-R1A-52).** Penyetuju bukan `created_by_user_id`, dan bukan pengisi rekening tujuan yang disetujui (§8). Pelanggaran → `FORBIDDEN` `details.reason = 'SAME_PERSON'`. Pengecualian: tidak ada pemegang aktif lain `refund.approve` di luar kedua orang itu → boleh, dengan `approval_flag = 'SELF_APPROVED'`.
3. Persetujuan pertama memposting **P-04** (`sourceType = 'REFUND'`, `sourceId` = refund) pada periode `CURRENT`:

   | Baris | Nilai |
   |---|---|
   | Debit `CUSTOMER_DEPOSIT` | `amount − shipping_amount` |
   | Debit `SHIPPING_PASS_THROUGH` (S-03) | `shipping_amount`, dihilangkan bila 0 |
   | Kredit `REFUND_PAYABLE` | `amount` |
   | `CUSTOMER_DEPOSIT` dan `ROUNDING_DIFFERENCE` | sisa pembulatan (butir 4) |

   Titipan `REFUNDED` sebesar `shipping_amount` ditulis dalam transaksi yang sama (`source_type = 'REFUND'`).
4. **Sisa pembulatan (DEF-R1A-74, `11` §2.6).** Berlaku bila order sudah ditutup (tidak ada qty yang masih dapat diserahkan) dan tidak ada refund order lain yang masih menunggu persetujuan pertama. Sisa = Σ kredit `CUSTOMER_DEPOSIT` P-01 order − Σ debit bersih `CUSTOMER_DEPOSIT` P-02 order − Σ (`amount − shipping_amount`) semua refund order. Sisa positif didebit dari `CUSTOMER_DEPOSIT` ke kredit `ROUNDING_DIFFERENCE`; sisa negatif sebaliknya. |sisa| ≥ Rp1 → `INTERNAL_ERROR` `ROUNDING_EXCEEDED`.
5. Persetujuan ulang dari `FAILED` tidak memposting jurnal atau titipan kedua, karena utang refund dari P-04 masih terbuka. Aturan butir 1 dan 2 tetap berlaku, sehingga rekening pengganti selalu disetujui orang kedua.

Refund yang pembuatnya staf: pencatat receipt (`OVERPAYMENT`, `LATE_PAYMENT_*` saat dicatat staf) atau staf yang membatalkan pesanan atau qty.

## 5. Pembayaran (`refund.markPaid`, `refund.markFailed`)

1. Refund `APPROVED`, versi cocok.
2. **Dua orang (DEC-R1A-52).** Untuk refund tanpa pembuat staf (`SYSTEM`, `CUSTOMER`), pembayar bukan `approved_by`, kecuali tidak ada pemegang aktif lain `refund.markPaid` → `payment_flag = 'SELF_APPROVED'`. Untuk refund yang dibuat staf, penyetuju boleh membayar.
3. `cashBankAccountId`: rekening `BANK` `ACTIVE` company. `transferredOn` antara tanggal persetujuan dan hari ini (zona waktu company).
4. `proofId` milik refund ini. Berkas dengan `sha256` sama sudah dipakai refund `PAID` lain → `VALIDATION_FAILED` `DUPLICATE_PROOF` dengan nomor order terkait; boleh dilanjutkan dengan `confirmDuplicate`, karena satu transfer dapat melunasi beberapa refund.
5. Jurnal **P-07**: Debit `REFUND_PAYABLE`, Kredit `BANK` (rekening sumber) sebesar `amount`, periode `CURRENT`, tanggal dokumen hari ini seperti P-01.
6. Refund → `PAID`; status payment §2.5; `payment_events` mencatat perubahan status payment; event `refund.paid`.

`refund.markFailed` hanya untuk transfer yang tidak berhasil **sebelum** ditandai dibayar. Tidak ada jurnal. Transfer yang dikembalikan bank setelah `PAID` belum punya jalur (DEF-R1A-98), sehingga layar meminta staf menandai dibayar hanya setelah transfer berhasil di mutasi rekening.

## 6. Email dan halaman customer

- `refund.paid` → `refund_paid` ke customer: nomor pesanan, jumlah, dan tanggal transfer. Tanpa data rekening.
- `refund.requested` tidak berubah: "tim kami akan menghubungi Anda untuk rekening tujuan".
- `order.view` `payment.refunds[]` ditambah `status` dan `transferredOn`. Halaman `/pesanan` menampilkan "Sedang diproses" untuk semua status sebelum `PAID` (kegagalan transfer tidak ditampilkan), dan "Sudah ditransfer {tanggal}".

## 7. Layar (SCR-015)

- **Tab "Refund"** di Pesanan (`refund.read`): antrean "Perlu diproses" (belum `PAID`) lebih dulu, dengan langkah berikutnya: isi rekening, setujui, atau bayar.
- Kartu refund: rincian, "Lihat rekening" (diaudit), setujui dengan ringkasan dampak jurnal, unggah bukti, tandai dibayar, tandai gagal.
- Aksi yang dilarang aturan dua orang menampilkan alasannya.
- Detail pesanan menampilkan status refund.

## 8. Keputusan kontrak (tanpa sumber, menunggu persetujuan pemilik di PR ini)

| Aturan | Nilai | Alasan |
|---|---|---|
| Pengisi rekening tidak boleh menyetujui | berlaku, dengan pengecualian satu pemegang | Tanpa ini, untuk refund yang dibuat staf lain, satu orang dapat mengisi rekeningnya sendiri, menyetujui, lalu membayar, bertentangan dengan maksud DEC-R1A-52 |
| Izin mengisi rekening | `refund.markPaid` (Owner, Finance) | Tidak mengubah matriks permission; Customer Support menghubungi customer, Finance yang mencatat |
| Persetujuan ulang setelah `FAILED` | wajib | Rekening tujuan dapat berubah setelah gagal |
| Batas bukti dan panjang isian | 10 bukti; bank 2–60, nomor 5–34 angka, nama 2–120 | Sama dengan bukti pembayaran; mencakup format rekening Indonesia |

## 9. Acceptance test

| ID | Isi |
|---|---|
| AT-RFD-01 | Penjaga DB: hanya transisi §2.1; `CANCELLED`, `DELETE`, perubahan jumlah/porsi ongkir ditolak; CHECK dua orang; Σ refund ≤ diterima dengan semua status aktif [K] |
| AT-RFD-02 | Porsi ongkir: setiap alasan, penerimaan sebagian, qty bertahap lalu semua batal; backfill = aturan §2.4 |
| AT-RFD-03 | Rekening: disamarkan di `list`/`get`/respons; `refund.destination` satu audit per panggilan; nomor tidak ada di `audit_logs`, `outbox_events`, `idempotency_records`, `refund_events`; diganti setelah dilihat → `DESTINATION_CHANGED` |
| AT-RFD-04 | Dua orang: pembuat, pengisi rekening, dan (refund sistem/customer) pembayar = penyetuju ditolak `SAME_PERSON`; satu pemegang → boleh + `SELF_APPROVED` di refund dan audit; pengguna nonaktif tidak dihitung |
| AT-RFD-05 | P-04 seimbang untuk setiap alasan; S-03 dan titipan `REFUNDED` sama; Σ titipan terbuka = GL [K]; kebijakan belum disahkan → ditolak tanpa sisa |
| AT-RFD-06 | Sisa pembulatan: order campuran serah dan batal ditutup pembatalan → `CUSTOMER_DEPOSIT` order 0 setelah persetujuan terakhir, urutan persetujuan mana pun; order ditutup handover tidak dibulatkan dua kali |
| AT-RFD-07 | P-07, `REFUND_PAYABLE` order 0 setelah semua `PAID`; status payment §2.5 termasuk `EXPIRED`, `CANCELLED`, dan kelebihan bayar pada order berjalan |
| AT-RFD-08 | `FAILED` → rekening baru → setujui ulang → `PAID`: satu P-04, satu titipan, satu P-07 |
| AT-RFD-09 | Setelah `PARTIALLY_REFUNDED`: batal qty, batal order, dan handover tetap berjalan dengan refund yang benar |
| AT-RFD-10 | Bukti: isi/ukuran salah, refund lain, belum `APPROVED`, Origin salah, duplikat dengan dan tanpa konfirmasi |
| AT-RFD-11 | Konkurensi: dua `approve`, dua `markPaid`, `approve` bersamaan dengan `setDestination`, `markPaid` bersamaan dengan `cancelLines` → tanpa jurnal ganda dan tanpa deadlock; replay sama |
| AT-RFD-12 | Email `refund_paid` sekali per refund dengan jumlah refund itu; `order.view` tanpa alasan gagal dan tanpa rekening; RLS company lain [K] |

## 10. Catatan

- DEF-R1A-97: `REQUESTED → CANCELLED` tidak disediakan di R1a.
- DEF-R1A-98: transfer kembali setelah `PAID`.
- DEF-R1A-99: 3.1.2.4 hanya mengatur approver ≠ pembuat, padahal banyak refund dibuat sistem atau customer.
- DEF-R1A-100: sisa pembulatan tanpa refund yang menunggu.
- 3.1.11.4 dan api.md 10.5 menulis `refunds.approve`/`refunds.markPaid`; matriks R0 `05` dan katalog permission memakai `refund.approve`/`refund.markPaid`, dan itulah yang dipakai.
