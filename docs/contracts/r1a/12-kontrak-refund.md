# Kontrak R1a — 12 Refund sebelum handover (S9)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.11.4](../../requirements/11-retur-refund.md), [3.1.2.4](../../requirements/02-identity-akses.md), [3.1.9.4](../../requirements/09-pembayaran.md), [3.1.15.4 P-04, P-07, S-03](../../requirements/15-akuntansi.md), [3.1.10.5](../../requirements/10-fulfillment-pengiriman.md), [3.1.17](../../requirements/17-notifikasi.md), [security 12.x](../../security.md), matriks R0 [`05`](../r0/05-matriks-permission.md) §5, kontrak [`06`](06-erd-akuntansi.md), [`10`](10-kontrak-pembayaran.md), [`11`](11-kontrak-fulfillment.md). FR: FR-018, FR-082, FR-086. Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **disetujui pemilik** (#195, #196). Keputusan pemilik produk 2026-12-25:
>
> - DEC-R1A-52: refund selalu melibatkan dua orang. Pembuat tidak boleh menyetujui; bila refund dibuat sistem atau customer, pembayar harus berbeda dari penyetuju. Satu-satunya pemegang hak boleh melakukan keduanya, ditandai `SELF_APPROVED` (§4).
> - DEC-R1A-53: rekening tujuan customer diisi staf setelah menghubungi customer, sebelum refund disetujui (§3).
> - DEC-R1A-54: permintaan refund tidak dapat dibatalkan di R1a. Transfer yang gagal ditandai `FAILED` dan dapat diproses ulang (§2.1).
> - DEC-R1A-55: pengisi rekening tujuan tidak boleh menyetujui refund yang sama, dengan pengecualian sempit untuk company berstaf sedikit (§4.1).
> - DEC-R1A-56: rekening tujuan diisi pemegang `refund.markPaid` (Owner, Finance).
> - DEC-R1A-57: setelah transfer gagal, refund wajib disetujui ulang.
> - DEC-R1A-58: bukti transfer refund hanya dapat dibuka pemegang `refund.markPaid` atau `refund.approve`, sama dengan rekening lengkap.
> - DEC-R1A-59: sisa pembulatan tanpa refund yang menunggu tetap di `CUSTOMER_DEPOSIT` (DEF-R1A-100).
> - DEC-R1A-60: dua CHECK `payments` dilonggarkan khusus `EXPIRED → REFUNDED`, dan penjaga baru menggantikan `refunds_immutable` (§2.1, §2.5).
> - DEC-R1A-61: `refund.setDestination` tanpa `idempotencyKey` (DEF-R1A-102).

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
| `shipping_amount` | `NUMERIC(19,4)` ≥ 0 dan ≤ `amount`; porsi ongkir (S-03). NULL untuk refund dari kode lama, atau bila titipan `COLLECTED` order belum lengkap saat refund dibuat. NULL → nilai boleh sekali; setelah itu tidak berubah (§2.4) |
| `destination_id` | Rekening tujuan yang **disetujui** (§2.2). NULL sampai persetujuan pertama; hanya berubah pada transisi ke `APPROVED` |
| `approved_by`, `approved_at`, `approval_flag` | Persetujuan terakhir; `approval_flag` NULL atau `SELF_APPROVED` |
| `approval_journal_id` | Jurnal P-04; diisi sekali pada persetujuan pertama |
| `cash_bank_account_id`, `transferred_on`, `proof_id` | Rekening sumber, tanggal transfer, bukti (§2.3); terisi tepat saat `PAID` |
| `duplicate_override_reason` | 3–500 karakter; hanya saat `PAID` dengan bukti duplikat (§5) |
| `paid_by`, `paid_at`, `payment_flag`, `payment_journal_id` | Pembayar, `SELF_APPROVED` atau NULL, dan jurnal P-07; terisi tepat saat `PAID` (`payment_flag` boleh NULL) |
| `failure_reason` | 3–500 karakter; terisi tepat saat `FAILED` |
| `updated_at` | Versi untuk `expectedUpdatedAt` |

`refunds_status_ck` menjadi `REQUESTED`, `APPROVED`, `PAID`, `FAILED`, `CANCELLED`. Penjaga berikut (trigger, [K]) menggantikan `refunds_immutable`:

| Dari | Ke |
|---|---|
| `REQUESTED` | `APPROVED` |
| `APPROVED` | `PAID`, `FAILED` |
| `FAILED` | `APPROVED` |

- `PAID` terminal. `CANCELLED` ada di 3.1.11.4 dan CHECK status, tetapi trigger menolaknya di R1a (DEC-R1A-54, DEF-R1A-97).
- `INSERT` wajib `REQUESTED` dengan semua kolom persetujuan, pembayaran, dan kegagalan NULL.
- `amount`, `reason`, sumber, pembuat, dan `created_at` tidak dapat diubah. `DELETE` ditolak.
- Tanpa perubahan status, hanya `updated_at` dan `shipping_amount` (NULL → nilai) yang boleh berubah.
- Kolom persetujuan dan `destination_id` hanya berubah pada transisi ke `APPROVED`. `approval_journal_id` diisi pada persetujuan pertama dan tidak berubah lagi. Kolom pembayaran hanya diisi pada transisi ke `PAID`. Baris `PAID` tidak dapat diubah.
- Transisi ke `APPROVED` mensyaratkan `shipping_amount`, `destination_id`, dan `approval_journal_id` terisi.
- FK komposit `(tenant_id, company_id, id, destination_id)` dan `(tenant_id, company_id, id, proof_id)` ke tabel §2.2 dan §2.3, sehingga rekening atau bukti milik refund lain ditolak. FK komposit company juga berlaku untuk `approval_journal_id`, `payment_journal_id`, dan `cash_bank_account_id`; `approved_by` dan `paid_by` ke `users`.
- `refunds_within_received` menjumlah semua refund non-`CANCELLED`, bukan hanya `REQUESTED`.
- Dua orang, diperiksa trigger yang sama karena pengisi rekening ada di tabel lain: penyetuju = pembuat atau = pengisi rekening yang disetujui mensyaratkan `approval_flag`; pembayar = penyetuju mensyaratkan `payment_flag` bila refund tidak punya pembuat staf atau penyetuju = pengisi rekening. Jumlah pemegang hak diperiksa domain (§4.1).
- AT-PAY-04 [K] menguji `refunds_immutable` pada skema sampai `0017` dan tidak berubah. Pada skema `0024`, AT-RFD-01 [K] menguji penjaga baru (DEC-R1A-60): setiap `UPDATE` jumlah dan setiap `DELETE` tetap ditolak.

`refund_events` (append-only): `refund_id`, `event_type` (`DESTINATION_SET`, `STATUS`), `from_status`, `to_status`, `actor_type`, `actor_id`, `reason`, `data` (tanpa nomor rekening), `occurred_at`.

### 2.2 `refund_destinations` (append-only)

`id`, `refund_id`, `version` (mulai 1, unik per refund), `bank_name` (2–60), `account_number` (5–34 angka setelah spasi, titik, dan strip dibuang), `account_holder` (2–120), `set_by`, `created_at`. Setiap perubahan membuat baris baru, sehingga rekening yang disetujui selalu dapat ditelusuri. Rekening "terbaru" adalah `version` tertinggi; versi dihitung dengan refund terkunci. `refund.setDestination` juga memperbarui `refunds.updated_at`, tetapi tidak mengubah `destination_id`. Nilainya data finansial sensitif (security 12.x): tidak pernah masuk audit, event, outbox, log, atau `idempotency_records`.

### 2.3 `refund_proofs` (append-only)

`id`, `refund_id`, `object_key` (`refund-proofs/<tenant>/<company>/<refund>/<id>`), `sha256`, `content_type`, `size_bytes`, `uploaded_by`, `created_at`. Aturan isi, ukuran, dan penyimpanan sama dengan bukti pembayaran (`10` §3, §4.1). Maksimal 10 bukti sejak persetujuan terakhir, sehingga percobaan yang gagal tidak menghabiskan jatah percobaan berikutnya.

### 2.4 Porsi ongkir

- `OVERPAYMENT`: 0.
- Refund penutup (`ORDER_CANCELLED`, `LATE_PAYMENT_*`): seluruh titipan order yang masih terbuka, yaitu Σ `COLLECTED` − Σ `shipping_amount` refund order lainnya.
- `LINE_CANCELLED`: sama dengan refund penutup bila pembatalan itu membuat order `CANCELLED` (`11` §6); selain itu 0.
- **Refund tanpa porsi (NULL):** refund yang dibuat kode lama, termasuk di antara migration dan restart. Satu fungsi domain menghitung porsinya dengan aturan di atas: `LINE_CANCELLED` mendapat porsi ongkir hanya bila ia refund `LINE_CANCELLED` terakhir (urut `created_at`, `id`) dari order yang `CANCELLED` dengan alasan `ALL_LINES_CANCELLED`. `refund.approve` menyimpan hasilnya untuk semua refund NULL milik order itu sebelum jurnal; bacaan memakai fungsi yang sama tanpa menulis. Migration tidak mengisi nilai ini.
- Porsi dihitung dari titipan `COLLECTED`, sehingga skrip susulan S7b (deployment 13.4) wajib selesai sebelum refund disetujui. Bila Σ `COLLECTED` order tidak sama dengan porsi ongkir P-01: pembuatan refund tetap berhasil dengan porsi NULL (pembatalan dan job kedaluwarsa tidak boleh gagal), dan `refund.approve` ditolak `INTERNAL_ERROR` `PASS_THROUGH_MISMATCH` tanpa perubahan sampai skrip selesai.

### 2.5 `payments`

`payments_transition` ditambah `EXPIRED → REFUNDED` (DEC-R1A-32). Setelah sebuah refund `PAID`:

- payment `PAID`/`PARTIALLY_REFUNDED`: Σ refund `PAID` = `amount_received` → `REFUNDED`, selain itu `PARTIALLY_REFUNDED`;
- payment `EXPIRED`: Σ refund `PAID` = `amount_received` → `REFUNDED`, selain itu tetap `EXPIRED`;
- payment `CANCELLED` (order dibatalkan sebelum lunas) tetap `CANCELLED`; refund-nya dilacak di `refunds`.

Dua CHECK dari `0017` menolak `EXPIRED → REFUNDED`, karena payment itu tidak pernah lunas. Migration menggantinya:

- `payments_status_time_ck`: `PAID` dan `PARTIALLY_REFUNDED` tetap wajib `paid_at`; `REFUNDED` wajib `paid_at`, **atau** `expired_at` terisi.
- `payments_paid_amount_ck`: `PAID` dan `PARTIALLY_REFUNDED` tetap wajib `amount_received ≥ amount_due`; `REFUNDED` juga, **kecuali** `paid_at` NULL dan `expired_at` terisi.

`payment_events_type_ck` ditambah `REFUND_PAID`, dicatat untuk setiap refund yang dibayar dengan status payment sebelum dan sesudah, termasuk bila statusnya tetap.

`PARTIALLY_REFUNDED` diperlakukan sama dengan `PAID` untuk pembatalan qty, pembatalan order, dan handover. Status order tidak berubah karena refund.

### 2.6 Keamanan

RLS company dan FK komposit untuk semua tabel baru. `app_rw`: `SELECT, INSERT` untuk tabel append-only, dan `UPDATE` per kolom untuk `refunds`. `notification_deliveries.refund_id` memakai FK `(tenant_id, company_id, refund_id, order_id)` (unik pasangannya ditambahkan di `refunds`) dengan CHECK `(template_key = 'refund_paid') = (refund_id IS NOT NULL)` dan `refund_id` terisi mensyaratkan `order_id` terisi (tanpa itu FK komposit tidak diperiksa). Titipan `REFUNDED` mendapat CHECK `source_type = 'REFUND'` dan `shipment_id IS NULL`, setara dengan `COLLECTED`. Tanpa `BYPASSRLS`, `SECURITY DEFINER`, atau permission baru.

## 3. Procedure

| Procedure | Permission | Aturan |
|---|---|---|
| `refund.list` | `refund.read` | Filter status, awalan nomor order, `orderId`; kursor; terlama dulu untuk yang belum `PAID` |
| `refund.get` | `refund.read` | Jumlah, porsi ongkir, alasan, status, pelaku, riwayat, daftar bukti tanpa berkasnya; rekening tujuan **disamarkan** (bank, empat digit terakhir, nama pemilik disamarkan) |
| `refund.setDestination` | `refund.markPaid` | Status `REQUESTED` atau `FAILED`. Input `bankName`, `accountNumber`, `accountHolder`, `expectedUpdatedAt`; tanpa `idempotencyKey`. Respons disamarkan |
| `refund.destination` | `refund.markPaid` atau `refund.approve` | Rekening lengkap; mutation tRPC tanpa `idempotencyKey`, setiap panggilan menulis audit `refund.destination_viewed` (pola `11` §8.5) |
| `refund.approve` | `refund.approve` | `REQUESTED`/`FAILED → APPROVED`; input `destinationId` yang dilihat penyetuju (§4) |
| `refund.markPaid` | `refund.markPaid` | `APPROVED → PAID`; input `cashBankAccountId`, `transferredOn`, `proofId`, `duplicateReason?` (§5) |
| `refund.markFailed` | `refund.markPaid` | `APPROVED → FAILED` dengan alasan |
| `refund.proof.viewUrl` | `refund.markPaid` atau `refund.approve` (DEC-R1A-58) | Signed GET 5 menit; audit `refund.proof_viewed` |

- **`POST /uploads/refund-proof`**: sesi staf dengan `refund.markPaid`, header `X-Refund-Id` dan `Idempotency-Key`. Pemeriksaan Origin, pembacaan body, magic bytes, dan bucket `admin.upload.user` (ADR-0048) sama dengan unggah bukti oleh staf (`10` §7.3). Hanya saat `APPROVED`.
- `refund.approve`, `.markPaid`, dan `.markFailed` membawa `idempotencyKey` dan `expectedUpdatedAt` (`CONFLICT` `STALE_REFUND`). `refund.setDestination` hanya membawa `expectedUpdatedAt`: `idempotency_records.request_hash` adalah hash payload tanpa kunci, sehingga nomor rekening dapat ditebak darinya. Pengiriman ulang ditolak `STALE_REFUND` dan tidak menulis versi kedua, karena `updated_at` selalu naik minimal 1 ms (DEF-R1A-102). Permission diperiksa sebelum validasi. Refund company lain → `NOT_FOUND`.
- Status lain → `INVALID_STATE_TRANSITION` `REFUND_STATE`.
- Permission refund hanya berlaku pada scope company ke atas (matriks R0 `05`).
- Audit: `refund.destination_set`, `refund.approved`, `refund.paid`, `refund.failed` (status, jumlah, ID; tanpa rekening dan teks alasan). `flags` memuat `SELF_APPROVED` dan `DUPLICATE_PROOF` bila berlaku.
- Event outbox (7.7.3; ditambahkan ke katalog kode): `refund.approved` (`{refundId, orderId, paymentId, amount}`) dan `refund.paid` (sama). `FAILED` tidak menerbitkan event.

## 4. Persetujuan (`refund.approve`)

Satu transaksi dengan urutan lock §1:

1. Refund `REQUESTED` atau `FAILED`, versi cocok, dan `destinationId` = rekening tujuan terbaru. Porsi ongkir NULL diisi lebih dulu (§2.4). Belum ada rekening → `VALIDATION_FAILED` `DESTINATION_REQUIRED`; rekening sudah diganti → `CONFLICT` `DESTINATION_CHANGED`.
2. **Dua orang:** aturan §4.1. Pelanggaran → `FORBIDDEN` `details.reason = 'SAME_PERSON'`.
3. Persetujuan pertama memposting **P-04** (`sourceType = 'REFUND'`, `sourceId` = refund) pada periode `CURRENT`:

   | Baris | Nilai |
   |---|---|
   | Debit `CUSTOMER_DEPOSIT` | `amount − shipping_amount` |
   | Debit `SHIPPING_PASS_THROUGH` (S-03) | `shipping_amount`, dihilangkan bila 0 |
   | Kredit `REFUND_PAYABLE` | `amount` |
   | `CUSTOMER_DEPOSIT` dan `ROUNDING_DIFFERENCE` | sisa pembulatan (butir 4) |

   Titipan `REFUNDED` sebesar `shipping_amount` ditulis dalam transaksi yang sama (`source_type = 'REFUND'`).
4. **Sisa pembulatan (DEF-R1A-74, `11` §2.6).** Berlaku bila order sudah ditutup dan tidak ada refund order lain yang masih menunggu persetujuan pertama. Sisa = Σ kredit `CUSTOMER_DEPOSIT` P-01 order − Σ debit bersih `CUSTOMER_DEPOSIT` P-02 order − Σ (`amount − shipping_amount`) semua refund order. Sisa positif didebit dari `CUSTOMER_DEPOSIT` ke kredit `ROUNDING_DIFFERENCE`; sisa negatif sebaliknya. |sisa| ≥ Rp1 → `INTERNAL_ERROR` `ROUNDING_EXCEEDED`. "Ditutup" = order `CANCELLED`, order `EXPIRED` yang punya refund penutup, atau setiap order line sudah diserahkan atau dibatalkan seluruhnya; Order menyediakan bacaannya. Debit P-02 = Σ (`subtotal_net` + `rounding_settlement`) invoice order.
5. Persetujuan ulang dari `FAILED` tidak memposting jurnal atau titipan kedua, karena utang refund dari P-04 masih terbuka. Aturan butir 1 dan 2 tetap berlaku, sehingga rekening pengganti selalu disetujui orang kedua.

Refund yang pembuatnya staf: pencatat receipt (`OVERPAYMENT`, `LATE_PAYMENT_*` saat dicatat staf) atau staf yang membatalkan pesanan atau qty.

### 4.1 Aturan dua orang (DEC-R1A-52, DEC-R1A-55)

"Pemegang" = pengguna dan membership aktif dengan permission itu pada scope company ke atas, dihitung saat aksi berjalan. Hitungan yang mengecualikan orang tertentu adalah fungsi baru di Identity/RBAC, sejalan dengan `countActivePermissionHolders`.

| Penyetuju | Boleh bila |
|---|---|
| Bukan pembuat dan bukan pengisi rekening | selalu |
| Pembuat refund (termasuk bila ia juga pengisi) | ia satu-satunya pemegang `refund.approve` → `SELF_APPROVED` |
| Pengisi rekening, bukan pembuat | tidak ada pemegang `refund.approve` lain selain pembuat → `SELF_APPROVED` |

**Pembayar** tidak boleh sama dengan penyetuju bila refund tidak punya pembuat staf, atau bila penyetuju adalah pengisi rekening yang disetujui. Pengecualian: tidak ada pemegang `refund.markPaid` lain → boleh, dengan `payment_flag = 'SELF_APPROVED'`. Selain dua keadaan itu, penyetuju boleh membayar.

Contoh company dengan dua pemegang, A dan B:

| Refund dibuat | Mengisi | Menyetujui | Membayar |
|---|---|---|---|
| Sistem atau customer | A | B (A ditolak) | A (B ditolak) |
| A | A | B (A ditolak) | A atau B |
| A | B | B, `SELF_APPROVED` (A ditolak) | A (B ditolak) |

Setelah `FAILED`, aturan dihitung ulang terhadap rekening terbaru, sehingga satu orang tidak dapat mengganti rekening, menyetujui, lalu membayar selama ada pemegang lain.

Risiko tersisa: bila role kustom memberi `refund.approve` ke dua orang tetapi `refund.markPaid` hanya ke satu orang, orang itu dapat mengisi, menyetujui, dan membayar refund buatan yang lain, dengan dua tanda `SELF_APPROVED`. Role bawaan memberi kedua permission itu bersamaan.

## 5. Pembayaran (`refund.markPaid`, `refund.markFailed`)

1. Refund `APPROVED`, versi cocok.
2. **Dua orang:** aturan pembayar §4.1. Pelanggaran → `FORBIDDEN` `SAME_PERSON`.
3. `cashBankAccountId`: rekening `BANK` `ACTIVE` company. `transferredOn` antara tanggal persetujuan **pertama** (`refund_events` paling awal dengan `to_status = 'APPROVED'`) dan hari ini (zona waktu company), supaya transfer yang keliru ditandai gagal tetap dapat dicatat dengan tanggal sebenarnya.
4. `proofId` milik refund ini dan diunggah setelah persetujuan terakhir; bukti dari percobaan sebelumnya → `VALIDATION_FAILED` `PROOF_OUTDATED`. Berkas dengan `sha256` sama sudah dipakai refund `PAID` lain → `VALIDATION_FAILED` `DUPLICATE_PROOF` dengan nomor order terkait; boleh dilanjutkan dengan `duplicateReason` (3–500 karakter, disimpan di refund), karena satu transfer dapat melunasi beberapa refund.
5. Jurnal **P-07**: Debit `REFUND_PAYABLE`, Kredit `BANK` (rekening sumber) sebesar `amount`, periode `CURRENT`, tanggal dokumen hari ini seperti P-01.
6. Refund → `PAID`; status payment dan `payment_events` `REFUND_PAID` §2.5; event `refund.paid`.

`refund.markFailed` hanya untuk transfer yang tidak berhasil **sebelum** ditandai dibayar. Tidak ada jurnal. Transfer yang dikembalikan bank setelah `PAID` belum punya jalur (DEF-R1A-98), sehingga layar meminta staf menandai dibayar hanya setelah transfer berhasil di mutasi rekening.

## 6. Email dan halaman customer

- `refund.paid` → `refund_paid` ke customer: nomor pesanan, jumlah, dan tanggal transfer. Tanpa data rekening.
- `refund.requested` tidak berubah: "tim kami akan menghubungi Anda untuk rekening tujuan".
- `order.view` `payment.refunds[]` ditambah `status` (`PROCESSING` untuk semua status sebelum `PAID`, atau `PAID`) dan `transferredOn`, sehingga kegagalan transfer tidak terbaca dari respons. Halaman `/pesanan` menampilkan "Sedang diproses" untuk semua status sebelum `PAID` (kegagalan transfer tidak ditampilkan), dan "Sudah ditransfer {tanggal}".

## 7. Layar (SCR-015)

- **Tab "Refund"** di Pesanan (`refund.read`): antrean "Perlu diproses" (belum `PAID`) lebih dulu, dengan langkah berikutnya: isi rekening, setujui, atau bayar.
- Kartu refund: rincian, "Lihat rekening" (diaudit), setujui dengan ringkasan dampak jurnal, unggah bukti, tandai dibayar, tandai gagal.
- Aksi yang dilarang aturan dua orang menampilkan alasannya.
- Detail pesanan menampilkan status refund, termasuk label untuk semua status baru dan teks status payment setelah refund (sekarang hanya mengenal `REQUESTED` dan "Payment tetap Lunas").
- Pengguna tanpa hak membuka rekening melihat bahwa bukti ada, tanpa tautan berkas.

## 8. Keputusan kontrak (tanpa sumber)

| Aturan | Nilai | Alasan |
|---|---|---|
| Pengisi rekening tidak boleh menyetujui (DEC-R1A-55) | berlaku, dengan pengecualian §4.1 | Tanpa ini, untuk refund yang dibuat staf lain, satu orang dapat mengisi rekeningnya sendiri, menyetujui, lalu membayar, bertentangan dengan maksud DEC-R1A-52 |
| Izin mengisi rekening (DEC-R1A-56) | `refund.markPaid` (Owner, Finance) | Tidak mengubah matriks permission; Customer Support menghubungi customer, Finance yang mencatat |
| Persetujuan ulang setelah `FAILED` (DEC-R1A-57) | wajib | Rekening tujuan dapat berubah setelah gagal |
| Izin membuka bukti transfer (DEC-R1A-58) | `refund.markPaid` atau `refund.approve` | Bukti lazimnya memuat nama dan nomor rekening customer, yang disamarkan untuk peran lain |
| Sisa pembulatan tanpa refund yang menunggu (DEC-R1A-59) | tetap di `CUSTOMER_DEPOSIT`, < Rp1 per order | Tidak ada P-04 yang dapat membawanya; jurnal khusus untuk nilai di bawah Rp1 tidak sepadan |
| Isi rekening tanpa `idempotencyKey` (DEC-R1A-61) | `expectedUpdatedAt` saja | Nomor rekening dapat ditebak dari hash yang disimpan; versi ganda sudah dicegah |
| Batas bukti dan panjang isian | 10 bukti; bank 2–60, nomor 5–34 angka, nama 2–120 | Sama dengan bukti pembayaran; mencakup format rekening Indonesia |

## 9. Acceptance test

| ID | Isi |
|---|---|
| AT-RFD-01 | Penjaga DB: hanya transisi §2.1; `CANCELLED`, `DELETE`, perubahan jumlah ditolak; porsi ongkir hanya NULL → nilai; rekening, persetujuan, dan pembayaran terkunci di luar transisinya; rekening atau bukti refund lain ditolak; `INSERT` selain `REQUESTED` ditolak; dua orang termasuk pengisi rekening; Σ refund ≤ diterima dengan semua status aktif [K] |
| AT-RFD-02 | Porsi ongkir: setiap alasan, penerimaan sebagian, qty bertahap lalu semua batal; refund berporsi NULL dari kode lama menghasilkan porsi yang sama dengan kode baru; `COLLECTED` belum lengkap → pembatalan tetap berhasil dengan porsi NULL, persetujuan ditolak, lalu berhasil setelah skrip S7b |
| AT-RFD-03 | Rekening: disamarkan di `list`/`get`/respons; `refund.destination` satu audit per panggilan; nomor tidak ada di `audit_logs`, `outbox_events`, `refund_events`, dan `setDestination` tidak menulis `idempotency_records`; kiriman ulang → `STALE_REFUND` tanpa versi kedua; diganti setelah dilihat → `DESTINATION_CHANGED`; bukti hanya dapat dibuka pemegang hak §3, dengan audit |
| AT-RFD-04 | Dua orang: setiap baris §4.1 dengan satu, dua, dan tiga pemegang, termasuk ketiga contoh A/B; `FAILED` → pengisi mengganti rekening, menyetujui, lalu ditolak membayar; `SELF_APPROVED` di refund dan audit; pengguna dan membership nonaktif tidak dihitung |
| AT-RFD-05 | P-04 seimbang untuk setiap alasan; S-03 dan titipan `REFUNDED` sama; Σ titipan terbuka = GL [K]; kebijakan belum disahkan → ditolak tanpa sisa |
| AT-RFD-06 | Sisa pembulatan: order campuran serah dan batal ditutup pembatalan → `CUSTOMER_DEPOSIT` order 0 setelah persetujuan terakhir, urutan persetujuan mana pun; order ditutup handover tidak dibulatkan dua kali |
| AT-RFD-07 | P-07, `REFUND_PAYABLE` order 0 setelah semua `PAID`; status payment §2.5 termasuk `EXPIRED` parsial, `EXPIRED` lunas di luar jendela, `CANCELLED`, dan kelebihan bayar pada order berjalan |
| AT-RFD-08 | `FAILED` → rekening baru → setujui ulang → `PAID`: satu P-04, satu titipan, satu P-07; bukti percobaan pertama → `PROOF_OUTDATED`; tanggal transfer sebelum persetujuan ulang diterima |
| AT-RFD-09 | Setelah `PARTIALLY_REFUNDED`: batal qty, batal order, dan handover tetap berjalan dengan refund yang benar |
| AT-RFD-10 | Bukti: isi/ukuran salah, refund lain, belum `APPROVED`, Origin salah, duplikat dengan dan tanpa alasan; bukti ke-11 ditolak, tetapi diterima setelah `FAILED` dan persetujuan ulang |
| AT-RFD-11 | Konkurensi: dua `approve`, dua `markPaid`, `approve` bersamaan dengan `setDestination`, `markPaid` bersamaan dengan `markFailed` dan dengan `cancelLines`, `approve` bersamaan dengan handover penutup, unggah bukti bersamaan dengan `markFailed` → tanpa jurnal ganda dan tanpa deadlock; replay sama |
| AT-RFD-12 | Email `refund_paid` sekali per refund dengan jumlah refund itu; `order.view` tanpa alasan gagal dan tanpa rekening; RLS company lain [K] |

## 10. Catatan

- DEF-R1A-97: `REQUESTED → CANCELLED` tidak disediakan di R1a.
- DEF-R1A-98: transfer kembali setelah `PAID`.
- DEF-R1A-99: 3.1.2.4 hanya mengatur approver ≠ pembuat, padahal banyak refund dibuat sistem atau customer.
- DEF-R1A-100: sisa pembulatan tanpa refund yang menunggu.
- DEF-R1A-102: `refund.setDestination` tanpa `idempotencyKey`.
- DEF-R1A-101: 3.1.11.4 menulis `refunds.approve`/`refunds.markPaid`; matriks R0 `05` dan katalog permission memakai `refund.approve`/`refund.markPaid`, dan itulah yang dipakai.
