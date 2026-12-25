# Kontrak R1a — 14 Saldo awal (S10a)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.16](../../requirements/16-saldo-awal.md), [3.1.14.6 dan 3.1.14.8](../../requirements/14-costing.md), [3.1.15.4 P-16, 3.1.15.5, 3.1.15.7](../../requirements/15-akuntansi.md), [3.1.2.4](../../requirements/02-identity-akses.md), ADR-017, matriks R0 [`05`](../r0/05-matriks-permission.md), kontrak [`04`](04-erd-inventory.md), [`06`](06-erd-akuntansi.md), [`10`](10-kontrak-pembayaran.md), [`11`](11-kontrak-fulfillment.md), [`12`](12-kontrak-refund.md), [`13`](13-kontrak-purchasing.md). FR: FR-121–FR-124. Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **menunggu persetujuan pemilik** untuk §9. Keputusan pemilik produk 2026-12-25:
>
> - DEC-R1A-77: S10 dipecah S10a (saldo awal), S10b (rekonsiliasi, rebuild proyeksi, laporan deposit customer), S10c (audit log dan ekspor data).
> - DEC-R1A-78: pesanan lama yang sudah dibayar diketik lewat form order manual dengan harga lama; CSV saldo awal hanya memuat nomor order dan jumlah (§4).
> - DEC-R1A-79: porsi ongkir pesanan itu masuk titipan ongkir (§4.3).
> - DEC-R1A-80: selama saldo awal masih mungkin, layar transaksi pertama memperingatkan tanpa menahan (§7).
> - DEC-R1A-81: penyetuju berbeda dari pembuat; pemosting boleh siapa pun yang berizin; satu-satunya pemegang izin boleh menyetujui sendiri dan ditandai `SELF_APPROVED` (§3.2).
> - DEC-R1A-82: R1a merekonsiliasi seluruh riwayat; checkpoint dan AT-INV-25 pindah ke R1b (S10b).
> - DEC-R1A-83: `export.create` mengikuti matriks, tetapi setiap orang hanya mengekspor jenis data yang boleh ia baca (S10c).

## 0. Lingkup

Satu dokumen per company yang memindahkan posisi sistem lama ke Solva pada tanggal cut-over: stok, utang supplier, barang diterima yang belum ditagih, deposit customer, kas/bank, dan akun neraca lain. Tidak termasuk: lot (R2), PPN pada deposit (R1b, company R1a non-PKP), dan pesanan lama yang baru dibayar sebagian (diselesaikan di sistem lama).

## 1. Modul dan urutan lock

Modul baru **Saldo awal** memiliki `opening_balances` dan `opening_balance_lines`. Ia mengorkestrasi Inventory, Purchasing, Order, dan Accounting lewat service masing-masing dan tidak dipanggil modul lain, kecuali pembacaan status §7 oleh API. Accounting tidak dapat memilikinya, karena Inventory dan Purchasing sudah memanggil Accounting (DEF-R1A-116; architecture 7.4 diperbarui).

Urutan lock posting dan pembalikan: `opening_balances` → semua `accounting_periods` company `FOR UPDATE` → order (urut id) → payment → supplier (urut id) → seluruh mapping P-16 → urutan `postInventory` (`04` §5.3) → reservasi → counter jurnal.

**Lock periode adalah penjaga "belum ada transaksi operasional" [K].** Setiap posting mengunci periodenya `FOR SHARE` sebelum menulis (`06` §5.2). Dengan `FOR UPDATE` atas semua periode company, posting lain yang bersamaan sudah commit sehingga terlihat pemeriksaan §3.3, atau menunggu sampai saldo awal selesai.

## 2. Data (migration `0027_opening_balances`)

RLS company `FORCE`, FK komposit, grant minimal per kolom; tanpa `BYPASSRLS`, `SECURITY DEFINER`, atau permission baru.

| Tabel | Isi dan aturan |
|---|---|
| `opening_balances` | `cut_over_date`, `status`, `created_by`, `validated_by`/`_at`, `approved_by`/`_at`, `self_approved`, `posted_by`/`_at`, `inventory_posting_id` (NULL bila tanpa stok), `journal_entry_id`, pelaku, waktu, dan alasan pembalikan atau pembatalan, `updated_at`. Unik parsial [K]: satu dokumen `DRAFT`/`VALIDATED`/`APPROVED`, dan satu `POSTED`, per company |
| `opening_balance_lines` | Kolom data-model 9.7 tanpa `lot_id`, ditambah `location_id`, `document_date` (tanggal bill), dan `imported_by`. CHECK per `line_type`: kolom wajib terisi, kolom lain NULL. Hanya dapat ditulis saat dokumen `DRAFT` [K] |
| `opening_grni_items` (Purchasing) | `supplier_id` tipe `GOODS`, `reference` 1–60, `value` > 0, `opening_balance_id`, `reversed_at`. Menjadi bagian subledger GRNI; ditutup bill barang di R1b |
| `opening_deposits` (Payment) | Satu per payment: `payment_id`, `order_id`, `goods_amount`, `shipping_amount`, `opening_balance_id`, `journal_entry_id`, `reversed_at`. Pengganti `payment_receipts` untuk order saldo awal, karena tidak ada bukti transfer |

Perubahan tabel lain:

- `orders.is_opening` (default `false`, tidak dapat berubah).
- `payments.method` ditambah `OPENING_DEPOSIT`. Penjaga `amount_received` = Σ receipt diperluas: untuk metode ini = jumlah `opening_deposits` yang belum dibalik [K]. Transisi `PAID → CANCELLED` hanya untuk metode ini dan hanya saat dibalik.
- `shipping_pass_through_entries`: `COLLECTED` menerima `source_type = 'OPENING_DEPOSIT'`; tipe baru `COLLECTION_REVERSED` (−) dengan `reversal_of_id` wajib ke entri `COLLECTED` itu.
- `supplier_bills` tipe `OPENING`: tanpa baris; `journal_entry_id` = jurnal P-16. Tipe supplier `GOODS` atau `COURIER`.

## 3. Dokumen

### 3.1 Status

| Dari | Ke | Permission `accounting.openingBalance.*` | Aturan |
|---|---|---|---|
| — | `DRAFT` | `.import` | `cut_over_date` ≤ hari ini |
| `DRAFT` | `VALIDATED` | `.import` | Semua pemeriksaan §3.3 lulus; minimal satu baris |
| `VALIDATED`, `APPROVED` | `DRAFT` | `.import` atau `.approve` | Untuk memperbaiki isi atau menolak; persetujuan hilang |
| `VALIDATED` | `APPROVED` | `.approve` | §3.2 |
| `APPROVED` | `POSTED` | `.post` | §5 |
| `DRAFT`, `VALIDATED`, `APPROVED` | `CANCELLED` | `.import` | Alasan wajib |
| `POSTED` | `REVERSED` | `.approve` | §6 |

### 3.2 Dua orang (DEC-R1A-81)

Pembuat = setiap orang yang membuat dokumen, mengimpor atau mengisi baris yang masih ada di dalamnya, atau memvalidasinya. Penyetuju tidak boleh salah satu dari mereka → `FORBIDDEN` `MAKER_CHECKER`, kecuali tidak ada pemegang aktif lain `accounting.openingBalance.approve` di luar mereka (`countActivePermissionHolders`); dalam hal itu `self_approved = true` dan audit ber-flag `SELF_APPROVED`.

### 3.3 Pemeriksaan

Dijalankan saat validasi dan diulang di bawah lock saat posting. Kegagalan saat posting tidak mengubah status, dan pesannya sama.

1. **Belum ada transaksi operasional**, selain itu `OPENING_BALANCE_NOT_ALLOWED` dengan jenis transaksi pertamanya: ada `payment_receipts`; ada posting inventory; atau ada jurnal `SYSTEM`. Posting dan jurnal milik saldo awal beserta pembaliknya tidak dihitung. Order yang belum dibayar, PO, dan jurnal manual tidak menghalangi.
2. **Tanggal:** `first_period_start` disamakan dengan bulan cut-over selama tahun buku belum terkunci (3.1.15.7). Bila sudah terkunci, karena ada jurnal `POSTED`, cut-over sebelum `first_period_start` ditolak `BEFORE_FIRST_PERIOD`. Periode cut-over `OPEN`. Perubahan `first_period_start` hanya ditulis saat posting.
3. **Per baris:** aturan §3.4; referensi yang ada dan aktif.
4. **Deposit:** §4.2. Stok awal cukup untuk semua order saldo awal menurut alokasi gudang (`11` §3), selain itu `INSUFFICIENT_STOCK` dengan SKU dan kekurangannya.

**Pratinjau** (`.preview`, tanpa menulis) menampilkan jumlah baris dan nilai per jenis, total debit, total kredit, selisih ke Ekuitas Saldo Awal, seluruh galat, dan peringatan: jurnal manual yang sudah `POSTED` (saldo bank atau akun dapat terhitung dua kali), order saldo awal yang belum masuk dokumen, dan unit cost 0.

### 3.4 Jenis baris dan CSV

| Jenis | Kolom CSV | Aturan | Batas |
|---|---|---|---|
| `STOCK` | `kode_gudang`, `kode_lokasi` (opsional), `kode_sku`, `qty`, `harga_per_satuan` | Gudang `PHYSICAL` `ACTIVE`; lokasi kosong = lokasi default; SKU `track_inventory`; qty > 0 dalam base UOM; harga ≥ 0; nilai = `ROUND(qty × harga, 4)`; gudang + lokasi + SKU tidak ganda | 2.000 |
| `AP_OPEN` | `tipe_supplier`, `nama_supplier`, `nomor_tagihan`, `tanggal_tagihan`, `jatuh_tempo`, `sisa` | Supplier `ACTIVE` sudah terdaftar; tanggal ≤ cut-over; jatuh tempo ≥ tanggal; sisa > 0; nomor unik per supplier (`13` §2.2) | 500 |
| `GRNI_OPEN` | `nama_supplier`, `referensi_penerimaan`, `nilai` | Supplier `GOODS`; nilai > 0; referensi tidak ganda per supplier | 500 |
| `CUSTOMER_DEPOSIT` | `nomor_order`, `jumlah` | §4 | 200 |
| `CASH_BANK` | `kode_akun`, `saldo` | Akun kas/bank `ACTIVE`, satu baris per akun; tidak 0; negatif hanya untuk bank | 50 |
| `OTHER` | `kode_akun`, `debit`, `kredit` | Akun detail `ACTIVE` bertipe aset, liabilitas, atau ekuitas; bukan control account, bukan akun kas/bank, bukan Ekuitas Saldo Awal; tepat satu sisi > 0; satu baris per akun | 200 |

- Impor **mengganti semua baris jenis itu** dan bersifat semua-atau-tidak: bila ada galat, tidak ada yang disimpan. Balasan memuat nomor baris berkas, kolom, dan alasan (100 galat pertama dan jumlah seluruhnya).
- UTF-8 dengan atau tanpa BOM; pemisah koma, titik koma, atau tab dikenali dari baris judul; judul wajib lengkap, urutannya bebas.
- **Angka** tanpa pemisah ribuan; desimal memakai titik atau koma. Satu pemisah yang diikuti tepat tiga angka, seperti `1.500`, ditolak sebagai ambigu, kecuali bagian depannya `0`. Tidak ada angka yang ditebak.
- Tanggal `YYYY-MM-DD` atau `DD/MM/YYYY`.
- Template per jenis dapat diunduh, berisi judul dan satu baris contoh. Kode atau nama yang ditulis di berkas dicocokkan persis tanpa beda huruf besar.

## 4. Deposit customer (DEC-R1A-78, DEC-R1A-79)

### 4.1 Order saldo awal

- Form order manual mendapat pilihan "Pesanan lama yang sudah dibayar". Draft-nya ber-`is_opening = true`; harga per baris dan ongkir **diketik** (rupiah bulat, harga ≥ 0, total > 0) dan tidak dihitung ulang dari price list. Ongkir untuk metode `PICKUP` wajib 0. Permission tetap `order.createManual`. Data customer dan alamat mengikuti `10` §7.3.
- Harga ketikan hanya diterima untuk draft ini. `order.place` menolaknya (`CONFLICT` `OPENING_ORDER`), sehingga harga bebas tidak dapat dipakai untuk penjualan biasa. Draft baru hanya dapat dibuat selama saldo awal masih mungkin (§7).
- Draft dapat diubah atau dibuang selama tidak ada di dokumen `VALIDATED`/`APPROVED` → `CONFLICT` `ORDER_IN_OPENING_BALANCE`. Order menyimpan tanda kunci itu sendiri; modul Saldo awal memasang dan melepasnya lewat service Order.

### 4.2 Pemeriksaan

Order `DRAFT` `is_opening` milik company; satu baris per order; `jumlah` = total order dibulatkan ke atas ke rupiah, sama dengan `amount_due` (DEC-R1A-33), selain itu `AMOUNT_MISMATCH` dengan kedua angkanya.

### 4.3 Saat posting

Setelah stok masuk, untuk setiap order dalam transaksi yang sama:

1. Reservasi sesuai alokasi `11` §3, tanpa kedaluwarsa.
2. `DRAFT → PLACED → CONFIRMED` dengan riwayat `OPENING_BALANCE`; `placed_at` waktu server; snapshot lengkap; fulfillment dibuat seperti biasa (DEC-R1A-42).
3. Payment `OPENING_DEPOSIT` langsung `PAID`, `amount_received = amount_due`, dan satu `opening_deposits`: `shipping_amount` = ongkir order, sisanya `goods_amount`.
4. Entri titipan `COLLECTED` sebesar ongkir bila > 0.

Event hanya `order.confirmed`, tanpa `order.placed`, `payment.paid`, atau email konfirmasi: customer sudah menerima konfirmasi dari sistem lama, dan pesanan ini bukan penjualan baru untuk analytics. Email pengiriman tetap dikirim.

**Pembaca porsi ongkir dan penerimaan** (`readShippingBasis`, `shippingAllocatedByOrder`, dan pemeriksaan `PASS_THROUGH_MISMATCH`) menjumlahkan receipt **dan** `opening_deposits`. Porsi per order dibaca dari `opening_deposits`, bukan dari jurnal, karena satu jurnal P-16 memuat semua order. Dengan itu handover, pembatalan, refund, tagihan kurir, dan penutupan titipan berjalan seperti order biasa.

## 5. Posting

Satu transaksi; gerbang kebijakan posting berlaku (`POLICY_APPROVAL_REQUIRED`), dan contoh staging memakai `PRE_SIGNOFF_TEST`.

1. Lock §1, lalu pemeriksaan §3.3 diulang. Isi yang berubah sejak validasi tidak mungkin, karena baris dan order terkunci.
2. `first_period_start` disesuaikan bila perlu.
3. Stok: satu `postInventory` `OPENING_BALANCE` dengan `OPENING_IN`; `documentDate` = cut-over, `occurredAt` = akhir hari cut-over. Batas baris mesin dinaikkan ke 2.000 khusus jenis ini. Port produksi menulis jurnal **P-16 stok**: Debit `INVENTORY` per gudang, Kredit `OPENING_BALANCE_EQUITY`.
4. Bill `OPENING` `POSTED`, `opening_grni_items`, dan order §4.3.
5. Jurnal **P-16 lain** (`sourceType = 'OPENING_BALANCE'`), satu baris per kas/bank dan per akun `OTHER`, serta total per control account:

| Jenis | Sisi |
|---|---|
| `CASH_BANK` | Debit `BANK`; Kredit bila negatif |
| `OTHER` | Sesuai isian |
| `AP_OPEN` | Kredit `ACCOUNTS_PAYABLE` |
| `GRNI_OPEN` | Kredit `GRNI` |
| `CUSTOMER_DEPOSIT` | Kredit `CUSTOMER_DEPOSIT` Σ `goods_amount`; Kredit `SHIPPING_PASS_THROUGH` Σ `shipping_amount` |
| Selisih | `OPENING_BALANCE_EQUITY` di sisi yang menyeimbangkan |

- Mesin jurnal menerima baris dengan `accountId` langsung hanya untuk `OTHER` pada P-16; akunnya diperiksa ulang bukan control account di bawah lock mapping.
- Kedua jurnal memakai periode dan `accounting_date` cut-over (`resolvePeriod` `OPENING_BALANCE`, ADR-017). Saldo `OPENING_BALANCE_EQUITY` = jumlah keduanya, yaitu selisih seluruh dokumen.
- Average cost setiap pool dihitung mesin; beberapa lokasi satu gudang dengan harga berbeda menghasilkan rata-rata tertimbang.
- Event `opening_balance.posted` (`{openingBalanceId, cutOverDate}`); `inventory.cost.updated` seperti biasa. Audit `opening_balance.*` untuk setiap transisi, berisi jumlah baris dan total per jenis, tanpa data customer.

## 6. Koreksi

**Pembalikan seluruh dokumen** hanya bila sejak posting belum ada transaksi operasional (§3.3 butir 1), semua order saldo awal masih `CONFIRMED` dengan fulfillment yang belum dikerjakan, dan tidak ada refund; selain itu `REVERSAL_NOT_ALLOWED` dengan sebabnya. Alasan 3–500 karakter. Satu transaksi:

- order → `CANCELLED` (`OPENING_BALANCE_REVERSED`), reservasi dan fulfillment dilepas, payment → `CANCELLED`, `opening_deposits` dibalik, entri `COLLECTION_REVERSED`; tanpa refund dan tanpa email;
- bill `OPENING` → `VOID`, `opening_grni_items` dibalik;
- stok lewat `postInventory` `REVERSAL`, dan kedua jurnal dibalik dengan periode dan `accounting_date` **cut-over**, supaya posisi pada setiap tanggal sejak cut-over kembali seperti sebelum dokumen itu.

Event `opening_balance.reversed`. Setelah itu dokumen baru dapat dibuat, juga dengan **salin dari dokumen yang dibalik** (`.copyFromReversed`): baris disalin ke `DRAFT` baru dan setiap order disalin menjadi draft `is_opening` baru, supaya tidak diketik ulang. Tahun buku tetap terkunci, sehingga cut-over pengganti tidak boleh sebelum bulan cut-over pertama; konfirmasi posting menyebutkannya.

**Setelah transaksi operasional ada** (3.1.16):

| Yang salah | Jalur |
|---|---|
| Stok | Adjustment |
| Utang supplier | Void bill `OPENING` yang belum dibayar: Debit `ACCOUNTS_PAYABLE`, Kredit `OPENING_BALANCE_EQUITY`, periode berjalan. Bila jumlah yang benar tetap harus dibayar, pembayarannya dicatat dengan jurnal manual Debit `OPENING_BALANCE_EQUITY`, Kredit bank |
| Kas/bank, akun lain | Jurnal manual ke Ekuitas Saldo Awal |
| Deposit customer | Pembatalan dan refund biasa |
| GRNI | Tidak ada jalur di R1a, sama dengan DEF-R1A-115 |

`purchasing.payment.record` untuk bill `OPENING` mensyaratkan `paid_on` ≥ cut-over; laporan utang dan GRNI terbuka memuat baris saldo awal dengan tanda "Saldo awal". `purchasing.bill.void` menerima tipe `OPENING`; `saveDraft` dan `post` tetap hanya `COURIER`.

## 7. Peringatan sebelum transaksi pertama (DEC-R1A-80)

Saldo awal **masih mungkin** bila belum ada dokumen `POSTED` dan §3.3 butir 1 terpenuhi. `accounting.openingBalance.notice` mengembalikan hanya boolean itu kepada anggota company mana pun yang memegang salah satu izin aksi berikut, tanpa isi dokumen. Selama `true`, konfirmasi verifikasi pembayaran, penerimaan barang, adjustment, stock opname, serta posting tagihan kurir menampilkan: "Saldo awal belum diposting. Setelah transaksi ini, saldo awal tidak dapat dimasukkan lagi." Transaksi tidak ditahan, dan peringatan hilang sendiri setelah transaksi pertama.

## 8. Procedure dan layar

| Procedure `accounting.openingBalance.*` | Permission |
|---|---|
| `.list`, `.get`, `.lines`, `.preview` | `accounting.read` |
| `.create`, `.setCutOverDate`, `.setLines`, `.validate`, `.cancel`, `.copyFromReversed` | `.import` |
| `.reopen` | `.import` atau `.approve` |
| `.approve`, `.reverse` | `.approve` |
| `.post` | `.post` |
| `.export` (laporan CSV per jenis; diaudit) | `accounting.read` dan `accounting.export.create` |
| `.notice` | §7 |

- Impor CSV lewat `POST /uploads/opening-balance` (≤ 1 MB, session staf dan pemeriksaan Origin seperti `10` §7.3, permission `.import`), karena badan tRPC dibatasi 64 KB. `.setLines` memakai pemeriksaan yang sama untuk mengetik `CASH_BANK` dan `OTHER` di layar.
- Mutation membawa `idempotencyKey` dan `expectedUpdatedAt` (`CONFLICT` `STALE_OPENING_BALANCE`). `.copyFromReversed` juga memerlukan `order.createManual` bila dokumennya memuat order.
- **SCR-025** di Akuntansi → Saldo awal: langkah per jenis dengan template, unggah, dan daftar galat per baris; pratinjau; pengajuan, persetujuan, dan posting dengan ringkasan dampak; laporan setelah posting; pembalikan. Bila saldo awal tidak mungkin lagi, layar menyebut transaksi yang menutupnya.
- Order saldo awal bertanda di daftar dan detail order; detailnya menampilkan deposit sebagai pengganti receipt.

## 9. Keputusan kontrak (tanpa sumber, menunggu persetujuan pemilik)

| # | Aturan | Nilai | Alasan |
|---|---|---|---|
| 1 | Jurnal P-16 | Dua jurnal: stok, dan lainnya | Mesin stok wajib menulis jurnalnya sendiri [K]; saldo Ekuitas Saldo Awal tetap sama dengan selisih dokumen |
| 2 | Pembalikan | Satu orang dengan izin menyetujui; bertanggal cut-over | Matriks tidak punya izin membalik; penggantinya tetap melewati dua orang; tanggal hari ini membuat laporan antara cut-over dan hari ini salah |
| 3 | Order saldo awal saat dibalik | Dibatalkan tanpa refund dan email; dapat disalin | Uangnya tidak pernah diterima lewat Solva |
| 4 | Email dan analytics | Tidak ada konfirmasi pesanan atau pembayaran | Customer sudah menerimanya dari sistem lama |
| 5 | Pesanan lama yang dibayar sebagian | Tidak didukung | 3.1.16 hanya menyebut order yang sudah dibayar |
| 6 | Angka ambigu di CSV, seperti `1.500` | Ditolak | Menebak dapat menggeser nilai seribu kali |
| 7 | Bill saldo awal yang salah | Void satu per satu ke Ekuitas Saldo Awal | 3.1.16 menyebut void bill, tetapi P-16 tidak dapat dibalik sebagian |
| 8 | Batas baris | §3.4 | Satu transaksi harus selesai di bawah 30 detik; diukur AT-OPB-10 |

## 10. Acceptance test

| ID | Isi |
|---|---|
| AT-OPB-01 | Penjaga DB: transisi §3.1; baris terkunci setelah `DRAFT`; satu dokumen terbuka dan satu `POSTED`; CHECK per jenis; RLS dan FK lintas company [K] |
| AT-OPB-02 | US-016: stok 5.000 unit Rp400 juta, AP Rp120 juta, bank Rp80 juta → jurnal di tanggal cut-over, Ekuitas Saldo Awal kredit Rp360 juta [K] |
| AT-OPB-03 | Setiap jenis transaksi §3.3 butir 1 menolak validasi dan posting; order belum dibayar, PO, dan jurnal manual tidak |
| AT-OPB-04 | Konkurensi [K]: posting saldo awal bersamaan dengan verifikasi pembayaran, penerimaan barang, dan adjustment → tidak pernah keduanya berhasil dengan saldo awal sesudah transaksi; tanpa deadlock |
| AT-OPB-05 | CSV: tiap aturan §3.4, pemisah, BOM, angka ambigu, nomor baris yang tepat, semua-atau-tidak |
| AT-OPB-06 | Dua orang: pembuat, pengimpor, dan pemvalidasi ditolak menyetujui; satu-satunya pemegang izin → `SELF_APPROVED`; mengubah isi menghapus persetujuan |
| AT-OPB-07 | Deposit: harga ketikan; `order.place` menolak; jumlah berbeda ditolak; stok kurang ditolak; setelah posting order dapat diserahkan, dibatalkan sebagian, direfund, dan ditagih kurir dengan titipan tepat; tanpa email konfirmasi [K] |
| AT-OPB-08 | Σ subledger = GL untuk persediaan, utang, GRNI, deposit, dan titipan setelah posting, setelah pembalikan, dan setelah dokumen pengganti [K] |
| AT-OPB-09 | Pembalikan: semua saldo 0 pada tanggal cut-over dan hari ini; ditolak setelah transaksi operasional, fulfillment dikerjakan, atau refund; salinan lengkap; void satu bill |
| AT-OPB-10 | 2.000 baris stok, 500 bill, 200 order: selesai jauh di bawah 30 detik; kegagalan di setiap langkah membatalkan semuanya [K] |
| AT-OPB-11 | `first_period_start` mengikuti cut-over sebelum terkunci, ditolak sesudahnya; GL dan buku bank memuat saldo awal di tanggal cut-over |
| AT-OPB-12 | `.notice` hanya boolean; peringatan tampil dan hilang sesuai §7 |

## 11. Urutan PR kode

1. Migration `0027`, domain dokumen dan CSV, mesin (`OPENING_BALANCE`, `accounting_date`), stok, utang, GRNI, kas/bank, dan akun lain.
2. Order saldo awal, deposit, titipan, pembalikan, dan API beserta route unggah.
3. Layar SCR-025, pilihan di form order manual, dan peringatan §7.

Sampai PR 2 di-merge, dokumen dengan baris `CUSTOMER_DEPOSIT` ditolak dan procedure belum dibuka di router.
