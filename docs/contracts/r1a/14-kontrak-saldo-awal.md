# Kontrak R1a — 14 Saldo awal (S10a)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.16](../../requirements/16-saldo-awal.md), [3.1.14.6 dan 3.1.14.8](../../requirements/14-costing.md), [3.1.15.4 P-16, 3.1.15.5, 3.1.15.7](../../requirements/15-akuntansi.md), [3.1.2.4](../../requirements/02-identity-akses.md), ADR-017, matriks R0 [`05`](../r0/05-matriks-permission.md), kontrak [`04`](04-erd-inventory.md), [`06`](06-erd-akuntansi.md), [`10`](10-kontrak-pembayaran.md), [`11`](11-kontrak-fulfillment.md), [`12`](12-kontrak-refund.md), [`13`](13-kontrak-purchasing.md). FR: FR-121–FR-124. Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **disetujui pemilik** (#206); §9 disetujui sebagai DEC-R1A-84–95, berurutan dengan nomor barisnya. Keputusan pemilik produk 2026-12-25:
>
> - DEC-R1A-77: S10 dipecah S10a (saldo awal), S10b (rekonsiliasi, rebuild proyeksi, laporan deposit customer), S10c (audit log dan ekspor data).
> - DEC-R1A-78: pesanan lama yang sudah dibayar diketik lewat form order manual dengan harga lama; CSV saldo awal hanya memuat nomor order dan jumlah (§4).
> - DEC-R1A-79: porsi ongkir pesanan itu masuk titipan ongkir (§4.3).
> - DEC-R1A-80: selama saldo awal masih mungkin, layar transaksi pertama memperingatkan tanpa menahan (§7).
> - DEC-R1A-81: penyetuju berbeda dari pembuat; pemosting boleh siapa pun yang berizin; satu-satunya pemegang izin boleh menyetujui sendiri dan ditandai `SELF_APPROVED` (§3.2).
> - DEC-R1A-82: S10b merekonsiliasi seluruh riwayat; checkpoint dan AT-INV-25 pindah ke R1b.
> - DEC-R1A-83: `export.create` mengikuti matriks, tetapi setiap orang hanya mengekspor jenis data yang boleh ia baca (S10c).

## 0. Lingkup

Satu dokumen per company yang memindahkan posisi sistem lama ke Solva pada tanggal cut-over: stok, utang supplier, barang diterima yang belum ditagih, deposit customer, kas/bank, dan akun neraca lain. Tidak termasuk: lot (R2), PPN pada deposit (R1b, company R1a non-PKP), dan pesanan lama yang baru dibayar sebagian (diselesaikan di sistem lama).

## 1. Modul dan urutan lock

Modul baru **Saldo awal** memiliki `opening_balances` dan `opening_balance_lines`. Ia mengorkestrasi Catalog, Inventory, Purchasing, Order, Payment, dan Accounting lewat service masing-masing dan tidak dipanggil modul lain, kecuali pembacaan status §7 oleh API. Accounting tidak dapat memilikinya, karena Inventory dan Purchasing sudah memanggil Accounting (DEF-R1A-116; architecture 7.4 diperbarui).

| Alur | Urutan lock |
|---|---|
| Posting | `opening_balances` → **kunci company** → order `DRAFT` (urut id) → supplier dan kas/bank `FOR SHARE` (urut id) → seluruh mapping P-16 → `postInventory` (`04` §5.3) → jurnal P-16 lain → bill, GRNI, reservasi, payment, fulfillment (baris baru, atau pool yang sudah dikunci) |
| Pembalikan | `opening_balances` → order → fulfillment → payment → `supplier_bills` (masing-masing urut id) → **kunci company** → mapping → `postInventory` `REVERSAL` → counter jurnal |

**Kunci company** = advisory lock `accounting_period:<company>` (yang sudah dipakai `resolvePeriod` saat membentuk periode), lalu semua `accounting_periods` company `FOR UPDATE`; semuanya sampai commit. Kunci ini menjaga "belum ada transaksi operasional" [K]: setiap posting mengunci periodenya `FOR SHARE` sebelum menulis (`06` §5.2) atau, bila periodenya belum ada, mengambil advisory lock itu. Posting lain yang bersamaan karena itu sudah commit dan terlihat pemeriksaan §3.3, atau menunggu. `FOR UPDATE` saja tidak cukup, karena periode tahun buku berikutnya mungkin belum ada barisnya.

Pada pembalikan, dokumen sumber dikunci sebelum kunci company karena handover, pembayaran, dan pembayaran supplier memakai urutan itu.

## 2. Data (migration `0027_opening_balances`; bagian order, payment, dan titipan di `0028`)

RLS company `FORCE`, FK komposit, grant minimal per kolom; tanpa `BYPASSRLS`, `SECURITY DEFINER`, atau permission baru.

| Tabel | Isi dan aturan |
|---|---|
| `opening_balances` | `cut_over_date`, `status`, `last_editors` (pengubah terakhir per bagian, §3.2), `created_by`, `validated_by`/`_at`, `approved_by`/`_at`, `self_approved`, `posted_by`/`_at`, `inventory_posting_id` (NULL bila tanpa stok), `journal_entry_id` (jurnal P-16 lain; NULL bila dokumen hanya berisi stok), pelaku, waktu, dan alasan pembalikan atau pembatalan, `updated_at`. Unik parsial [K]: satu dokumen `DRAFT`/`VALIDATED`/`APPROVED`, dan satu `POSTED`, per company |
| `opening_balance_lines` | Kolom data-model 9.7 tanpa `lot_id`, ditambah `location_id`, `document_date` (tanggal bill), dan `imported_by`. CHECK per `line_type`: kolom wajib terisi, kolom lain NULL. Hanya dapat ditulis saat dokumen `DRAFT` [K] |
| `opening_grni_items` (Purchasing) | `supplier_id` tipe `GOODS`, `reference` 1–60, `value` > 0, `document_date` = cut-over, `opening_balance_id`, `reversed_at`. Menjadi bagian subledger GRNI; ditutup bill barang di R1b |
| `opening_deposits` (Payment) | Satu per payment: `payment_id`, `order_id`, `goods_amount`, `shipping_amount`, `opening_balance_id`, `journal_entry_id`, `reversed_at`. Pengganti `payment_receipts` untuk order saldo awal, karena tidak ada bukti transfer |

Perubahan tabel lain:

- `orders`: `is_opening` (default `false`, tidak dapat berubah), `opening_locked` (§4.1), dan `opening_editors` (semua pengguna yang membuat atau mengubah draft); `orders_immutable` dan grant kolom diperluas.
- `order_lines.price_source` ditambah `TYPED`, hanya untuk order `is_opening`.
- `inventory_posting_gl_links` menerima purpose `P-16`.
- Kolom batas waktu bayar yang wajib terisi memakai aturan order manual; payment sudah `PAID`, sehingga tidak ada job yang membacanya.
- `payments.method` ditambah `OPENING_DEPOSIT`. Penjaga `amount_received` = Σ receipt diperluas: untuk metode ini = jumlah `opening_deposits` yang belum dibalik, lewat constraint trigger tertunda yang juga berjalan saat `INSERT`, karena payment ini langsung dibuat `PAID` [K]. Transisi `PAID → CANCELLED` hanya untuk metode ini, saat dokumen dibalik atau order di-`.voidOrder` (§6).
- `shipping_pass_through_entries`: `COLLECTED` menerima `source_type = 'OPENING_DEPOSIT'`; tipe baru `COLLECTION_REVERSED` (−) dengan `reversal_of_id` wajib ke entri `COLLECTED` itu.
- `supplier_bills` tipe `OPENING`: tanpa baris; `journal_entry_id` = jurnal P-16. Tipe supplier `GOODS` atau `COURIER`.

## 3. Dokumen

### 3.1 Status

| Dari | Ke | Permission `accounting.openingBalance.*` | Aturan |
|---|---|---|---|
| — | `DRAFT` | `.import` | Saldo awal masih mungkin (§7), selain itu `OPENING_BALANCE_NOT_ALLOWED`; `cut_over_date` ≤ hari ini dan paling lama 12 bulan sebelumnya |
| `DRAFT` | `VALIDATED` | `.import` | Semua pemeriksaan §3.3 lulus; minimal satu baris |
| `VALIDATED`, `APPROVED` | `DRAFT` | `.import` atau `.approve` | Untuk memperbaiki isi atau menolak; persetujuan hilang |
| `VALIDATED` | `APPROVED` | `.approve` | §3.2 |
| `APPROVED` | `POSTED` | `.post` | §5 |
| `DRAFT`, `VALIDATED`, `APPROVED` | `CANCELLED` | `.import` | Alasan wajib |
| `POSTED` | `REVERSED` | `.approve` | §6 |

### 3.2 Dua orang (DEC-R1A-81)

Pembuat = setiap orang yang membuat dokumen, terakhir mengubah tanggal cut-over atau satu jenis baris (termasuk mengosongkannya), memvalidasinya, atau mengetik order saldo awal yang ada di dalamnya. Penyetuju tidak boleh salah satu dari mereka → `FORBIDDEN` `MAKER_CHECKER`, kecuali ia satu-satunya pemegang aktif `accounting.openingBalance.approve` di company (`countActivePermissionHolders` selain dirinya = 0); dalam hal itu `self_approved = true` dan audit ber-flag `SELF_APPROVED`.

Bila semua pemegang izin ikut mengisi, pesan galat menyebut bagian mana yang terakhir diubah siapa. Jalan keluarnya: buka kembali, lalu satu orang mengisi ulang bagian orang yang akan menyetujui.

### 3.3 Pemeriksaan

Dijalankan saat validasi dan diulang di bawah lock saat posting. Kegagalan saat posting tidak mengubah status, dan pesannya sama.

1. **Belum ada dokumen `POSTED` dan belum ada transaksi operasional**, selain itu `OPENING_BALANCE_NOT_ALLOWED` dengan jenis transaksi pertamanya: ada `payment_receipts`; ada posting inventory; atau ada jurnal `SYSTEM`. Posting dan jurnal yang ditulis posting (§5) atau pembalikan seluruh dokumen (§6) tidak dihitung; void satu bill dan pembatalan satu order saldo awal **dihitung**. Order yang belum dibayar, PO, dan jurnal manual tidak menghalangi.
2. **Tanggal:** `first_period_start` disamakan dengan bulan cut-over selama tahun buku belum terkunci (3.1.15.7). Bila sudah terkunci, karena ada jurnal `POSTED`, cut-over sebelum `first_period_start` ditolak `BEFORE_FIRST_PERIOD`. Periode cut-over `OPEN`. Perubahan `first_period_start` hanya ditulis saat posting.
3. **Per baris:** aturan §3.4; referensi yang ada dan aktif.
4. **Deposit:** §4.2. Stok awal cukup untuk semua order saldo awal menurut alokasi gudang (`11` §3), selain itu `INSUFFICIENT_STOCK` dengan SKU dan kekurangannya.

**Pratinjau** (`.preview`, tanpa menulis) menampilkan jumlah baris dan nilai per jenis, total debit, total kredit, selisih ke Ekuitas Saldo Awal, seluruh galat, dan peringatan: jurnal manual yang sudah `POSTED` (saldo bank atau akun dapat terhitung dua kali), order saldo awal yang belum masuk dokumen, dan unit cost 0.

### 3.4 Jenis baris dan CSV

| Jenis | Kolom CSV | Aturan | Batas |
|---|---|---|---|
| `STOCK` | `kode_gudang`, `kode_lokasi` (opsional), `kode_sku`, `qty`, `harga_per_satuan` | Gudang `PHYSICAL` `ACTIVE`; lokasi kosong = lokasi default; SKU `track_inventory`; qty > 0 dalam base UOM; harga ≥ 0; nilai = `ROUND(qty × harga, 4)`; gudang + lokasi + SKU tidak ganda | 1.000 |
| `AP_OPEN` | `tipe_supplier`, `nama_supplier`, `nomor_tagihan`, `tanggal_tagihan`, `jatuh_tempo`, `sisa` | Supplier `ACTIVE` sudah terdaftar; tanggal ≤ cut-over; jatuh tempo ≥ tanggal; sisa > 0; nomor unik per supplier (`13` §2.2) | 500 |
| `GRNI_OPEN` | `nama_supplier`, `referensi_penerimaan`, `nilai` | Supplier `GOODS`; nilai > 0; referensi tidak ganda per supplier | 500 |
| `CUSTOMER_DEPOSIT` | `nomor_order`, `jumlah` | §4 | 200 order, 1.000 baris order seluruhnya |
| `CASH_BANK` | `kode_kas_bank`, `saldo` | Kode kas/bank di Solva (mis. `BANK-1`, bukan kode akun COA), `ACTIVE`, satu baris per kode; tidak 0; negatif hanya untuk bank | 50 |
| `OTHER` | `kode_akun`, `debit`, `kredit` | Kode akun COA; akun detail `ACTIVE` bertipe aset, liabilitas, atau ekuitas; bukan control account, bukan akun kas/bank, bukan Ekuitas Saldo Awal; tepat satu sisi terisi dan > 0, sisi lain kosong; satu baris per akun | 200 |

- Impor **mengganti semua baris jenis itu** dan bersifat semua-atau-tidak: bila ada galat, tidak ada yang disimpan. Balasan memuat nomor baris seperti di Excel (judul = 1), kolom, dan alasan (100 galat pertama dan jumlah seluruhnya). Judul kolom yang tidak dikenal dan baris yang jumlah selnya berbeda dari judul ditolak, supaya desimal koma tanpa tanda kutip tidak menggeser kolom diam-diam.
- UTF-8 dengan atau tanpa BOM; pemisah koma, titik koma, atau tab dikenali dari baris judul; judul wajib lengkap, urutannya bebas.
- **Angka** tanpa pemisah ribuan; desimal memakai titik atau koma. Satu pemisah yang diikuti tepat tiga angka, seperti `1.500`, ditolak sebagai ambigu, kecuali bagian depannya `0`; pesannya menunjukkan kedua cara tulis yang diterima (`1500` atau `1.5000`). Tidak ada angka yang ditebak.
- Tanggal `YYYY-MM-DD` atau `DD/MM/YYYY`, sejak tahun 2000. Nomor dan referensi tidak boleh memuat karakter tak terlihat.
- Template per jenis dapat diunduh, berisi judul dan satu baris contoh. Kode SKU dicocokkan persis termasuk huruf besarnya, karena dua SKU boleh berbeda hanya di situ; kode dan nama lain tanpa beda huruf besar.

## 4. Deposit customer (DEC-R1A-78, DEC-R1A-79)

### 4.1 Order saldo awal

- Form order manual mendapat pilihan "Pesanan lama yang sudah dibayar". Draft-nya ber-`is_opening = true`; harga per baris dan ongkir **diketik** (rupiah bulat, harga ≥ 0, total > 0) dan tidak dihitung ulang dari price list. Ongkir untuk metode `PICKUP` wajib 0. Permission tetap `order.createManual`. Data customer dan alamat mengikuti `10` §7.3.
- Harga ketikan hanya diterima untuk draft ini. `order.place` menolaknya (`CONFLICT` `OPENING_ORDER`), sehingga harga bebas tidak dapat dipakai untuk penjualan biasa. Draft baru hanya dapat dibuat selama saldo awal masih mungkin (§7).
- Draft dapat diubah atau dibuang selama tidak ada di dokumen `VALIDATED`/`APPROVED` → `CONFLICT` `ORDER_IN_OPENING_BALANCE`. Order menyimpan tanda kunci itu sendiri (`opening_locked`); modul Saldo awal memasang dan melepasnya lewat service Order.

### 4.2 Pemeriksaan

Order `DRAFT` `is_opening` milik company; satu baris per order; `jumlah` = total order dibulatkan ke atas ke rupiah, sama dengan `amount_due` (DEC-R1A-33), selain itu `AMOUNT_MISMATCH` dengan kedua angkanya.

### 4.3 Saat posting

Setelah stok masuk, untuk setiap order dalam transaksi yang sama:

1. Reservasi sesuai alokasi `11` §3, tanpa kedaluwarsa.
2. `DRAFT → PLACED → CONFIRMED` dengan riwayat `OPENING_BALANCE`; `placed_at` waktu server; snapshot lengkap; fulfillment dibuat seperti biasa (DEC-R1A-42).
3. Payment `OPENING_DEPOSIT` langsung `PAID`, `amount_received = amount_due`, dan satu `opening_deposits`: `shipping_amount` = ongkir order, sisanya `goods_amount`.
4. Entri titipan `COLLECTED` sebesar ongkir bila > 0.

Event hanya `order.confirmed`, tanpa `order.placed`, `payment.paid`, atau email konfirmasi: customer sudah menerima konfirmasi dari sistem lama, dan pesanan ini bukan penjualan baru untuk analytics. Email pengiriman tetap dikirim.

**Semua pembaca penerimaan order** menjumlahkan receipt **dan** `opening_deposits`: `goodsDeposit` (deposit penutup invoice handover terakhir; tanpa ini handover penutup gagal `ROUNDING_EXCEEDED`), `readShippingBasis`, `shippingAllocatedByOrder`, pemeriksaan `PASS_THROUGH_MISMATCH`, serta tampilan payment (`getPaymentsForOrders`, `getPaymentProofSummary`, `loadPaymentDetail`) yang juga menampilkan metode sebenarnya. Porsi per order dibaca dari `opening_deposits`, bukan dari jurnal, karena satu jurnal P-16 memuat semua order. Dengan itu handover, pembatalan, refund, tagihan kurir, dan penutupan titipan berjalan seperti order biasa.

## 5. Posting

Satu transaksi; gerbang kebijakan posting berlaku (`POLICY_APPROVAL_REQUIRED`), dan contoh staging memakai `PRE_SIGNOFF_TEST`.

1. Lock §1, lalu pemeriksaan §3.3 diulang di bawah lock itu. Isi yang berubah sejak validasi tidak mungkin, karena baris dan order terkunci.
2. `first_period_start` disesuaikan bila perlu, dan `companies.cut_over_date` diisi.
3. Stok: satu `postInventory` `OPENING_BALANCE` dengan `OPENING_IN`; `documentDate` = cut-over, `occurredAt` = akhir hari cut-over atau waktu server bila itu lebih awal. Batas baris mesin dinaikkan ke 1.000 khusus jenis ini. Port produksi menulis jurnal **P-16 stok**: Debit `INVENTORY` per gudang, Kredit `OPENING_BALANCE_EQUITY`.
4. Jurnal **P-16 lain** (`sourceType = 'OPENING_BALANCE'`); dilewati bila dokumen hanya berisi stok. Isinya satu baris per kas/bank dan per akun `OTHER`, serta total per control account:

| Jenis | Sisi |
|---|---|
| `CASH_BANK` | Debit `BANK`; Kredit bila negatif |
| `OTHER` | Sesuai isian |
| `AP_OPEN` | Kredit `ACCOUNTS_PAYABLE` |
| `GRNI_OPEN` | Kredit `GRNI` |
| `CUSTOMER_DEPOSIT` | Kredit `CUSTOMER_DEPOSIT` Σ `goods_amount`; Kredit `SHIPPING_PASS_THROUGH` Σ `shipping_amount` |
| Selisih | `OPENING_BALANCE_EQUITY` di sisi yang menyeimbangkan |

5. Bill `OPENING` (`DRAFT → POSTED` membawa `journal_entry_id`), `opening_grni_items`, dan order §4.3. Ditulis setelah jurnalnya, karena bill tidak dapat diberi jurnal sesudah `POSTED`. Counter jurnal karena itu dipegang sampai akhir; posting lain memang sudah menunggu kunci company.

- Mesin jurnal menerima baris dengan `accountId` langsung hanya untuk `OTHER` pada P-16; akunnya diperiksa ulang bukan control account di bawah lock mapping.
- Kedua jurnal memakai periode dan `accounting_date` cut-over (`resolvePeriod` `OPENING_BALANCE`, ADR-017). Saldo `OPENING_BALANCE_EQUITY` = jumlah keduanya, yaitu selisih seluruh dokumen.
- Average cost setiap pool dihitung mesin; beberapa lokasi satu gudang dengan harga berbeda menghasilkan rata-rata tertimbang.
- Event `opening_balance.posted` (`{openingBalanceId, cutOverDate}`); `inventory.cost.updated` seperti biasa. Audit `opening_balance.*` untuk setiap transisi, berisi jumlah baris dan total per jenis, tanpa data customer.

## 6. Koreksi

**Pembalikan seluruh dokumen** hanya bila sejak posting belum ada transaksi operasional (§3.3 butir 1), semua order saldo awal masih `CONFIRMED` dengan fulfillment yang belum dikerjakan, tidak ada refund, dan stok awal tidak sedang direservasi order lain; selain itu `REVERSAL_NOT_ALLOWED` dengan sebabnya (untuk reservasi: SKU dan nomor ordernya). Alasan 3–500 karakter. Satu transaksi:

- order → `CANCELLED` (`OPENING_BALANCE_REVERSED`), reservasi dan fulfillment dilepas, payment → `CANCELLED`, `opening_deposits` dibalik, entri `COLLECTION_REVERSED`; tanpa refund dan tanpa email;
- bill `OPENING` → `VOID`, `opening_grni_items` dibalik;
- stok lewat `postInventory` `REVERSAL`, dan kedua jurnal dibalik dengan periode dan `accounting_date` **cut-over**, supaya posisi pada setiap tanggal sejak cut-over kembali seperti sebelum dokumen itu.

Tanpa event baru: `journal.reversed` sudah terbit untuk kedua jurnal. Setelah itu dokumen baru dapat dibuat, juga dengan **salin dari dokumen yang dibalik** (`.copyFromReversed`): baris disalin ke `DRAFT` baru dan setiap order disalin menjadi draft `is_opening` baru, supaya tidak diketik ulang. Tahun buku tetap terkunci, sehingga cut-over pengganti tidak boleh sebelum bulan cut-over pertama; konfirmasi posting menyebutkannya.

**Setelah transaksi operasional ada** (3.1.16):

| Yang salah | Jalur |
|---|---|
| Stok | Adjustment |
| Utang supplier | Void bill `OPENING` yang belum dibayar: jurnal P-16 baru (`sourceType = 'SUPPLIER_BILL_VOID'`), Debit `ACCOUNTS_PAYABLE`, Kredit `OPENING_BALANCE_EQUITY`, periode berjalan. Memerlukan `purchasing.payment.record` selain `purchasing.bill.manage`. Bila jumlah yang benar tetap harus dibayar, pembayarannya dicatat dengan jurnal manual Debit `OPENING_BALANCE_EQUITY`, Kredit bank |
| Kas/bank, akun lain | Jurnal manual ke Ekuitas Saldo Awal |
| Deposit customer: customer memang sudah membayar | Pembatalan dan refund biasa |
| Deposit customer: uangnya tidak pernah ada, atau order salah ketik | `.voidOrder` (izin `.approve`, alasan wajib): order saldo awal yang masih `CONFIRMED`, fulfillment-nya belum dikerjakan, tanpa refund → `CANCELLED` seperti pada pembalikan. Jurnal P-16 baru (`sourceType = 'OPENING_DEPOSIT_VOID'`): Debit `CUSTOMER_DEPOSIT` dan `SHIPPING_PASS_THROUGH`, Kredit `OPENING_BALANCE_EQUITY`, periode berjalan |
| GRNI | Tidak ada jalur di R1a, sama dengan DEF-R1A-115 |

`purchasing.payment.record` untuk bill `OPENING` mensyaratkan `paid_on` ≥ cut-over; laporan utang dan GRNI terbuka memuat baris saldo awal dengan tanda "Saldo awal"; di laporan GRNI nomor PO kosong, nomor penerimaan diganti referensi lama, dan umur dihitung dari cut-over. `purchasing.bill.void` menerima tipe `OPENING`; `saveDraft` dan `post` tetap hanya `COURIER`.

## 7. Peringatan sebelum transaksi pertama (DEC-R1A-80)

Saldo awal **masih mungkin** bila belum ada dokumen `POSTED` dan §3.3 butir 1 terpenuhi. `accounting.openingBalance.notice` mengembalikan hanya boolean itu, tanpa isi dokumen, kepada pemegang salah satu izin ini (scope apa pun): `payment.proof.review`, `purchasing.receipt.post`, `purchasing.bill.manage`, `inventory.adjustment.create`, `inventory.adjustment.approve`, `inventory.stockCount.post`, `accounting.journal.approve`, `accounting.openingBalance.*`, dan `order.createManual` (untuk pilihan di §4.1). Selama `true`, konfirmasi verifikasi pembayaran, penerimaan barang, adjustment, stock opname, serta posting tagihan kurir menampilkan: "Saldo awal belum diposting. Setelah transaksi ini, saldo awal tidak dapat dimasukkan lagi." Transaksi tidak ditahan, dan peringatan hilang sendiri setelah transaksi pertama.

Persetujuan **jurnal manual** menampilkan peringatan lain selama nilai itu `true` dan tahun buku belum terkunci: "Jurnal pertama mengunci awal pembukuan. Setelah ini saldo awal tidak dapat bertanggal sebelum <bulan periode pertama>." Jurnal manual tidak menutup saldo awal, tetapi menutup cut-over bulan sebelumnya.

## 8. Procedure dan layar

| Procedure `accounting.openingBalance.*` | Permission |
|---|---|
| `.list`, `.get`, `.lines`, `.preview` | `accounting.read` |
| `.create`, `.setCutOverDate`, `.setLines`, `.validate`, `.cancel`, `.copyFromReversed` | `.import` |
| `.reopen` | `.import` atau `.approve` |
| `.approve`, `.reverse`, `.voidOrder` | `.approve` |
| `.post` | `.post` |
| `.export` (laporan CSV per jenis; diaudit) | `accounting.read` dan `accounting.export.create` |
| `.notice` | §7 |

- Impor CSV lewat `POST /uploads/opening-balance` (≤ 1 MB, session staf dan pemeriksaan Origin seperti `10` §7.3, permission `.import`), karena badan tRPC dibatasi 64 KB. `.setLines` memakai pemeriksaan yang sama untuk mengetik `CASH_BANK` dan `OTHER` di layar.
- Mutation membawa `idempotencyKey` dan `expectedUpdatedAt` (`CONFLICT` `STALE_OPENING_BALANCE`). `.copyFromReversed` juga memerlukan `order.createManual` bila dokumennya memuat order; dari role bawaan hanya Owner memegang keduanya, dan layar menyebutkannya.
- **SCR-025** di Akuntansi → Saldo awal: langkah per jenis dengan template, unggah, dan daftar galat per baris; pratinjau; pengajuan, persetujuan, dan posting dengan ringkasan dampak; laporan setelah posting; pembalikan. Bila saldo awal tidak mungkin lagi, layar menyebut transaksi yang menutupnya.
- Order saldo awal bertanda di daftar dan detail order; detailnya menampilkan deposit sebagai pengganti receipt.

## 9. Keputusan kontrak (tanpa sumber, disetujui pemilik DEC-R1A-84–95)

| # | Aturan | Nilai | Alasan |
|---|---|---|---|
| 1 | Jurnal P-16 | Dua jurnal: stok, dan lainnya. Versi kebijakan posting tetap 1, termasuk porsi ongkir (DEC-R1A-79) dan jurnal void ke Ekuitas Saldo Awal | Mesin stok wajib menulis jurnalnya sendiri [K]; saldo Ekuitas Saldo Awal tetap sama dengan selisih dokumen. Belum ada posting nyata, sama dengan DEC-R1A-76 |
| 2 | Pembalikan seluruh dokumen | Satu orang dengan izin menyetujui; bertanggal cut-over; ditolak bila fulfillment sudah dikerjakan | Matriks tidak punya izin membalik; penggantinya tetap melewati dua orang; tanggal hari ini membuat laporan antara cut-over dan hari ini salah |
| 3 | Order saldo awal saat dibalik | Dibatalkan tanpa refund dan email; dapat disalin | Uangnya tidak pernah diterima lewat Solva |
| 4 | Email dan analytics | Tidak ada konfirmasi pesanan atau pembayaran | Customer sudah menerimanya dari sistem lama |
| 5 | Pesanan lama yang dibayar sebagian | Tidak didukung; jumlah di CSV harus sama persis dengan total order, dan harga ketikan rupiah bulat | 3.1.16 hanya menyebut order yang sudah dibayar |
| 6 | Angka ambigu di CSV, seperti `1.500` | Ditolak | Menebak dapat menggeser nilai seribu kali |
| 7 | Utang saldo awal yang salah | Void satu per satu ke Ekuitas Saldo Awal, hanya oleh Owner atau Finance (`purchasing.payment.record`); sisa yang benar dibayar lewat jurnal manual | 3.1.16 menyebut void bill, tetapi P-16 tidak dapat dibalik sebagian; Purchasing tidak boleh mengubah ekuitas |
| 8 | Pesanan lama yang ternyata tidak pernah dibayar | Dibatalkan ke Ekuitas Saldo Awal oleh pemegang izin menyetujui, tanpa refund | Refund biasa akan memaksa pencatatan transfer yang tidak pernah terjadi |
| 9 | Batas | 1.000 baris stok, 500 utang, 500 GRNI, 200 order dengan total 1.000 baris, 50 kas/bank, 200 akun lain | Semua posting lain menunggu selama dokumen diposting (AT-OPB-10) |
| 10 | Tanggal cut-over | Paling lama 12 bulan ke belakang; penggantinya tidak boleh sebelum bulan cut-over pertama | Salah ketik tahun akan terkunci permanen; tahun buku terkunci sejak jurnal pertama |
| 11 | Pengetik harga pesanan lama | Dihitung sebagai pembuat | Ia menentukan nilai deposit yang disetujui |
| 12 | Saldo negatif | Hanya untuk bank | Kas fisik tidak dapat negatif |

## 10. Acceptance test

| ID | Isi |
|---|---|
| AT-OPB-01 | Penjaga DB: transisi §3.1; baris terkunci setelah `DRAFT`; satu dokumen terbuka dan satu `POSTED`; CHECK per jenis; RLS dan FK lintas company [K] |
| AT-OPB-02 | US-016: stok 5.000 unit Rp400 juta, AP Rp120 juta, bank Rp80 juta → jurnal di tanggal cut-over, Ekuitas Saldo Awal kredit Rp360 juta [K] |
| AT-OPB-03 | Setiap jenis transaksi §3.3 butir 1 menolak validasi dan posting; order belum dibayar, PO, dan jurnal manual tidak |
| AT-OPB-04 | Konkurensi [K]: posting saldo awal bersamaan dengan verifikasi pembayaran, penerimaan barang, dan adjustment → saldo awal tidak pernah berhasil setelah transaksi; termasuk saat periode bulan berjalan belum ada. Pembalikan bersamaan dengan handover dan pembayaran supplier; semuanya tanpa deadlock |
| AT-OPB-05 | CSV: tiap aturan §3.4, pemisah, BOM, angka ambigu, nomor baris yang tepat, semua-atau-tidak |
| AT-OPB-06 | Dua orang: pembuat, pengimpor, dan pemvalidasi ditolak menyetujui; satu-satunya pemegang izin → `SELF_APPROVED`; dua pemegang yang sama-sama mengisi → keduanya ditolak; mengubah isi menghapus persetujuan |
| AT-OPB-07 | Deposit: harga ketikan; `order.place` menolak; jumlah berbeda ditolak; stok kurang ditolak; setelah posting order dapat diserahkan sampai habis dalam beberapa kali handover, juga setelah dibatalkan sebagian, direfund, dan ditagih kurir dengan titipan tepat; `.voidOrder` mengembalikan deposit dan titipan ke 0; tanpa email konfirmasi [K] |
| AT-OPB-08 | Σ subledger = GL untuk persediaan, utang, GRNI, deposit, dan titipan setelah posting, setelah pembalikan, dan setelah dokumen pengganti [K] |
| AT-OPB-09 | Pembalikan: semua saldo 0 pada tanggal cut-over dan hari ini; ditolak setelah transaksi operasional, fulfillment dikerjakan, refund, void satu bill, atau stok direservasi order lain; salinan lengkap; void satu bill |
| AT-OPB-10 | Dokumen pada semua batas §3.4 sekaligus (200 order × 5 baris) diposting < 10 detik di CI, supaya posting lain yang menunggu tidak kehabisan percobaan (`lock_timeout` 5 detik, 4 percobaan); bila tidak tercapai, batas §3.4 diturunkan lewat PR kontrak. Kegagalan di setiap langkah membatalkan semuanya [K] |
| AT-OPB-11 | `first_period_start` mengikuti cut-over sebelum terkunci, ditolak sesudahnya; GL dan buku bank memuat saldo awal di tanggal cut-over |
| AT-OPB-12 | `.notice` hanya boolean; peringatan tampil dan hilang sesuai §7 |

## 11. Urutan PR kode

1. Migration `0027`, domain dokumen sampai posting dan CSV, mesin (`OPENING_BALANCE`, `accounting_date`), stok, utang, GRNI, kas/bank, dan akun lain.
2. Migration `0028`, order saldo awal, deposit, titipan, seluruh §6, §7, dan API beserta route unggah.
3. Layar SCR-025, pilihan di form order manual, dan peringatan §7.

Sampai PR 2 di-merge, dokumen dengan baris `CUSTOMER_DEPOSIT` ditolak dan procedure belum dibuka di router.
