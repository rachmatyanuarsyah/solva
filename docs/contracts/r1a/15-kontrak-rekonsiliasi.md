# Kontrak R1a — 15 Rekonsiliasi, rebuild proyeksi, dan laporan deposit (S10b)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.12.2 dan 3.1.12.10](../../requirements/12-inventory.md), [3.1.14.3 dan 3.1.14.10](../../requirements/14-costing.md), [3.1.15.5, 3.1.15.6, 3.1.15.8](../../requirements/15-akuntansi.md), [3.1.17](../../requirements/17-notifikasi.md), ADR-009, ADR-019, ADR-025, NFR-012, matriks R0 [`05`](../r0/05-matriks-permission.md), kontrak [`04`](04-erd-inventory.md), [`06`](06-erd-akuntansi.md), [`12`](12-kontrak-refund.md), [`13`](13-kontrak-purchasing.md), [`14`](14-kontrak-saldo-awal.md). FR: FR-094, FR-116. Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **disetujui pemilik** 2026-12-28 (#210); §8 disetujui sebagai DEC-R1A-96–106, berurutan dengan nomor barisnya.

## 0. Lingkup

| Bagian | S10b | Lain |
|---|---|---|
| Rekonsiliasi R-01–R-09 dan R-11 atas seluruh riwayat: terjadwal, atas permintaan, dan setelah rebuild | ✔ | |
| Rebuild proyeksi per pool | ✔ | |
| Laporan deposit customer terbuka dan valuasi persediaan saat ini | ✔ | |
| Checkpoint, AT-INV-25, dan R-10 (valuasi vs GL) | | R1b (DEC-R1A-82, 3.1.12.10) |
| Penolakan period close bila rekonsiliasi tidak `PASSED` | | R1b, bersama period close; S10b menyediakan status run terakhir |
| Valuasi per periode, riwayat average cost, laporan COGS | | R1b, bersama R-10 |

## 1. Modul

Modul baru **Rekonsiliasi** memiliki `inventory_reconciliation_runs` dan `inventory_reconciliation_exceptions`. Ia memanggil Inventory, Costing, Order, Payment, Fulfillment, Purchasing, dan Accounting lewat service masing-masing, dan tidak dipanggil modul lain. Inventory tidak dapat memilikinya, karena R-11 membutuhkan Purchasing dan Payment, yang sudah memanggil Inventory (DEF-R1A-122; architecture 7.4 diperbarui).

Penulisan ulang proyeksi (§5) adalah service Inventory, karena hanya modul itu yang boleh menulis proyeksi stok. Procedure-nya milik Rekonsiliasi: ia memanggil service itu dan menulis run `REBUILD` dalam satu transaksi, sehingga Inventory tidak perlu memanggil Rekonsiliasi.

## 2. Data (migration `0029_reconciliation`)

RLS company `FORCE`, FK komposit, grant minimal; tanpa `BYPASSRLS`, `SECURITY DEFINER`, atau permission baru.

| Tabel | Isi dan aturan |
|---|---|
| `inventory_reconciliation_runs` | Kolom data-model 9.6, ditambah `scheduled_for` (unik per company untuk `SCHEDULED`), `requested_by`, `claimed_until`, `attempts`, `error_code`, dan `exceptions_by_check` (jumlah per kode). `trigger`: `SCHEDULED`, `MANUAL`, `REBUILD`. `status`: `RUNNING → PASSED/FAILED`; hasil akhir tidak dapat diubah [K]. `PASSED` hanya bila `exception_count = 0` dan `error_code` kosong [K] |
| `inventory_reconciliation_exceptions` | Kolom data-model 9.6; `warehouse_id` dan `sku_id` NULL untuk R-11. Hanya dapat ditambah [K] |
| `inventory_projection_rebuilds` (Inventory) | Satu baris per rebuild: pool, id ledger biaya terakhir saat itu, nilai sebelum dan sesudah, alasan, pelaku. Hanya dapat ditambah [K]. Dipakai R-06 (§3) |
| `refunds.deposit_amount` | Porsi barang refund yang mendebit `CUSTOMER_DEPOSIT` di P-04, termasuk sisa pembulatan, bertanda; 0 bila P-04 tidak punya baris itu. Selama ini nilainya hanya ada di jurnal, sehingga subledger deposit tidak dapat dihitung tanpa membaca GL |

Aturan `refunds.deposit_amount`: `refunds_guard` mengizinkannya hanya pada persetujuan pertama, bersama `approval_journal_id`, dan CHECK mewajibkan keduanya terisi atau kosong bersama [K]. Migration mengisi baris lama dari jurnal P-04-nya dengan trigger itu dinonaktifkan di dalam transaksi migration saja. Persetujuan refund oleh server versi lama di antara migration dan restart ditolak CHECK tanpa menulis apa pun, dan berhasil saat diulang sesudahnya.

## 3. Pemeriksaan

Satu run membaca semua pemeriksaan dalam **satu transaksi `REPEATABLE READ`**. Setiap posting menulis subledger dan jurnalnya dalam satu transaksi, jadi transaksi yang sedang berjalan tidak menimbulkan selisih palsu dan tidak perlu ditahan. Run tidak mengunci baris bisnis dan tidak memperbaiki apa pun.

Per pool, kecuali disebut lain; toleransi 0:

| Kode | Pemeriksaan di R1a |
|---|---|
| R-01 | Saldo stok = Σ movement; pool yang hanya ada di salah satu sisi ikut dilaporkan |
| R-02 | Σ saldo per lokasi = saldo stok, dan saldo setiap lokasi = Σ movement di lokasi itu (DEF-R1A-123) |
| R-03 | Stok dipesan = Σ sisa reservasi `ACTIVE` |
| R-04 | 0 ≤ dipesan ≤ stok; `IN_TRANSIT` dipesan = 0 |
| R-05 | Nilai persediaan = Σ `value_delta` |
| R-06 | Σ `quantity_delta` ledger biaya = saldo stok; qty setiap baris = movement-nya; `balance_quantity_after` dan `balance_value_after` = jumlah berjalan sampai baris itu, untuk baris sesudah rebuild terakhir pool itu (3.1.12.2 butir 5, AT-INV-02) |
| R-07 | Setiap movement punya tepat satu baris ledger biaya |
| R-08 | Stok 0 → nilai 0; stok > 0 → average = `ROUND(nilai / stok, 8)`. Ditambah: average saat stok 0 dan `last_cost_ledger_id` = hasil §5.2 (DEF-R1A-123) |
| R-09 | Pool `IN_TRANSIT` kosong, karena transfer baru ada di R1b |
| R-11 | Per purpose, §3.1 |

Batas "sesudah rebuild terakhir" pada R-06 diperlukan karena mesin posting mengisi kedua kolom itu dari proyeksi. Bila proyeksi sempat rusak dan ada posting sebelum ketahuan, kolom di baris itu salah selamanya, karena ledger tidak dapat diubah. Kolom itu hanya bukti; delta-nya tetap benar dan tetap diperiksa penuh.

### 3.1 R-11: subledger = GL

Saldo GL satu purpose = Σ semua baris jurnal `POSTED` ber-purpose itu, ditambah baris tanpa purpose yang diposting **selama** akunnya dipetakan ke purpose itu (`valid_from` ≤ waktu posting < `valid_to`). Supaya urutannya pasti, persetujuan jurnal manual dan perubahan mapping mengunci akunnya lebih dulu, lalu mengambil waktu sesudah kunci itu didapat. Dengan ini memindahkan mapping, juga ke akun yang sudah punya jurnal manual (DEF-R1A-38), tidak menimbulkan selisih, dan baris manual yang lolos penjaga control account tetap tertangkap.

| Purpose | Subledger |
|---|---|
| `CUSTOMER_DEPOSIT` | Σ receipt dan `opening_deposits` yang belum dibalik − Σ titipan `COLLECTED` bersih − Σ invoice (`subtotal_net + rounding_settlement`) − Σ `refunds.deposit_amount` |
| `SHIPPING_PASS_THROUGH` | Saldo entri titipan (`13` §8) |
| `REFUND_PAYABLE` | Σ refund yang sudah punya jurnal P-04 dan belum `PAID`, termasuk yang `FAILED` |
| `ACCOUNTS_PAYABLE` | Σ sisa bill `POSTED`/`PARTIALLY_PAID` |
| `GRNI` | Σ penerimaan `POSTED` dan GRNI saldo awal (`13` §8, `14` §6) |
| `UNIQUE_CODE_CLEARING` | 0; kode unik baru ada di R1b (DEC-R1A-24–32) |

Selisih dilaporkan per purpose dengan kedua angkanya. Sisa pembulatan < Rp1 per order (DEC-R1A-59) ada di kedua sisi, jadi bukan selisih; ia tampil di laporan deposit (§6.1).

### 3.2 Hasil

- `PASSED` bila tidak ada selisih; selain itu `FAILED`. Paling banyak 200 selisih per kode disimpan dengan rinciannya; jumlah sebenarnya selalu dihitung penuh.
- `detail` memuat kode bagian yang gagal dan id movement atau baris ledger yang berbeda, tanpa data customer.
- Audit `inventory.reconciliation.requested` untuk run manual. Event `inventory.reconciliation.completed` atau `.failed` (`{runId, status, exceptionCount}`), ditulis bersama hasil akhirnya.

## 4. Menjalankan

- **Antrean.** `.run`, jadwal, dan rebuild menulis baris `RUNNING`; worker mengerjakannya, satu per company, urut waktu permintaan. Run "menunggu" = `RUNNING` yang belum pernah diklaim. `.run` mengembalikan run manual yang masih menunggu bila ada; run yang sudah berjalan tidak dipakai ulang, karena mungkin membaca keadaan sebelum perbaikan. Run setelah rebuild selalu baru, karena run yang sedang berjalan membaca keadaan sebelum rebuild.
- **Terpisah dari job lain.** Rekonsiliasi berjalan di loop worker sendiri, dengan pool koneksi sendiri, sehingga run panjang tidak menahan kedaluwarsa pesanan atau email. Batas waktu di database dan di klien 10 menit; pool worker biasa tetap 30 dan 35 detik. Seluruh transaksi dihentikan setelah 12 menit.
- **Proses mati.** Klaim berlaku 15 menit, lalu run diulang dari awal. Selisih, hasil akhir, dan event ditulis dalam satu transaksi yang hanya berlaku bila `attempts` masih sama dengan saat diklaim, sehingga percobaan lama yang ternyata masih hidup tidak dapat menulis hasil [K]. Setelah 3 percobaan gagal: `FAILED` dengan `error_code = 'INTERNAL'` dan tanpa daftar selisih; layar menyebutnya "Pemeriksaan tidak selesai", bukan selisih data.
- **Jadwal** `inventory.reconciliation.schedule` (default `0 1 * * *`, zona waktu company). Format yang diterima: cron lima kolom dengan menit satu angka, jam satu angka, daftar, atau `*/n`, dan tiga kolom terakhir `*`, sehingga jarak antar-run tidak pernah lebih dari 24 jam. Nilai lain ditolak saat disimpan; bila nilai tersimpan tetap tidak sah, default dipakai dan galatnya dicatat. Setelah worker mati, hanya jadwal terakhir yang dikejar; jadwal sebelum company dibuat dilewati.
- **Email** `reconciliation_failed` ke semua pemegang aktif `inventory.reconciliation.run` di company itu (role bawaan: Owner, Finance, Inventory Manager). Dikirim untuk setiap run terjadwal yang `FAILED`, dan untuk run lain hanya bila run selesai sebelumnya `PASSED` atau belum ada. `INTERNAL` dihitung sebagai `FAILED`. Isinya tanpa angka dan tanpa nama barang.
- **NFR-012:** 1 juta movement ≤ 10 menit, diukur lokal dan dicatat di PR; CI menjaga 100 ribu movement ≤ 60 detik.

## 5. Rebuild proyeksi

### 5.1 Aturan

`inventory.admin.rebuildProjections` untuk **satu pool** (gudang + SKU), dengan alasan 3–500 karakter dan `idempotencyKey`. Izin `inventory.projection.rebuild`, bawaan hanya Owner; pratinjau dan hasilnya memuat nilai, jadi juga butuh `inventory.cost.read`. Satu transaksi:

1. Kunci `inventory_balances` pool itu `FOR UPDATE`, lalu saldo biaya dan saldo lokasinya, urutan yang sama dengan mesin posting (`04` §5.3). Baris saldo biaya atau lokasi yang hilang dibuat.
2. Periksa delta ledger pool itu: qty setiap baris ledger biaya = movement-nya, dan R-07. Bila gagal → `CONFLICT` `LEDGER_INCONSISTENT`. Kolom `balance_*_after` tidak ikut menolak (§3).
   Hasil hitungan yang negatif, atau stok yang lebih kecil dari reservasi, juga ditolak → `CONFLICT` `REBUILD_BELOW_ZERO` atau `REBUILD_BELOW_RESERVED`, dengan kekurangannya dan langkah §5.3. Tidak ada yang ditulis.
3. Tulis ulang proyeksi menurut §5.2. Lokasi yang tidak punya movement menjadi 0. Ledger, reservasi, dan jurnal tidak berubah.
4. Catat `inventory_projection_rebuilds`, audit `inventory.projection.rebuilt` dengan nilai sebelum dan sesudah serta alasannya, event `inventory.projection.rebuilt` (`{warehouseId, skuId, before, after}`), dan run `REBUILD`.

Bila proyeksi sudah benar **dan** tidak ada bukti saldo berjalan yang salah sejak rebuild terakhir pool itu, balasannya `changed: false`, tanpa catatan, event, atau run. Bila hanya buktinya yang salah, rebuild tetap dicatat dan run tetap dibuat, supaya R-06 dapat lulus lagi. `inventory.admin.previewRebuild` menampilkan nilai sebelum dan sesudah tanpa menulis.

### 5.2 Nilai yang ditulis

| Proyeksi | Sumber |
|---|---|
| Stok, stok per lokasi | Σ movement |
| Stok dipesan | Σ sisa reservasi `ACTIVE` |
| Nilai persediaan | Σ `value_delta` |
| Average cost | Stok > 0: `ROUND(nilai / stok, 8)`. Stok 0: `average_cost_after` baris ledger terakhir, yang sudah memuat pemulihan `13` §5.3 |
| `last_cost_ledger_id` | Baris ledger terakhir pool. NULL bila baris itu pembalikan yang mengosongkan pool dan tidak ada baris yang **bukan pembalikan dan belum dibalik** (`13` §5.3), supaya adjustment masuk berikutnya tetap meminta unit cost |

Average saat stok 0 mengikuti baris terakhir walau average itu sempat rusak; keterbatasan ini diterima di R1a (DEF-R1A-128, DEC-R1A-107).

### 5.3 Setelah barang terjual dari proyeksi yang salah

Bila proyeksi terlalu besar dan sempat ada penjualan, ledger dapat menjadi negatif. Koreksinya lewat adjustment biasa, dengan persetujuannya; layar menampilkan langkah dan angkanya:

| Hasil hitungan | Langkah |
|---|---|
| Stok pool atau stok satu lokasi < 0 | Adjustment masuk sebesar kekurangan di lokasi yang disebut, lalu hitung ulang |
| Stok < reservasi | Batalkan pesanan yang memesannya, atau adjustment masuk bila barangnya memang ada, lalu hitung ulang |
| Nilai < 0 | Adjustment masuk sebanyak yang menutup kekurangan nilai pada average saat ini, hitung ulang, lalu adjustment keluar untuk kelebihannya |
| Stok 0 tetapi nilai > 0 | Hitung ulang diterima; lalu adjustment masuk 1 dan keluar 1. Mesin mengeluarkan seluruh sisa nilai saat stok habis (3.1.14.3 butir 3) |

Bila average saat ini 0 dan nilainya negatif, tidak ada langkah di layar: "hubungi dukungan" dengan nomor run.

## 6. Laporan

### 6.1 Deposit customer terbuka (FR-116)

`accounting.report.openDeposits`: semua order dengan saldo deposit ≠ 0, terlama dulu, dengan total seluruh laporan = angka subledger §3.1. Kolom: nomor order, tanggal penerimaan pertama, umur hari, diterima (porsi barang), sudah menjadi penjualan, direfund, saldo, dan yang ditunggu. Satu order dapat menunggu lebih dari satu: pelunasan customer (pembayaran baru sebagian), penyerahan barang, refund (order batal, kedaluwarsa, atau lebih bayar), dan pembulatan (< Rp1 pada order yang sudah selesai; tidak perlu tindakan). Tanda "Saldo awal" untuk pesanan lama. Tanpa nama atau kontak customer, sama dengan laporan titipan.

Izin `accounting.read`; ekspor CSV `accounting.report.exportOpenDeposits` juga butuh `accounting.export.create`, dibatasi dan diaudit seperti `13` §8.

### 6.2 Valuasi persediaan saat ini (3.1.15.8)

Laporan ini wajib di R1a tetapi tidak ada di slice mana pun (DEF-R1A-124). `inventory.report.valuation`: per gudang dan SKU yang stok atau nilainya ≠ 0, dengan qty, average cost, nilai, total per gudang, dan total company. Izin `inventory.cost.read` pada scope company; ekspor CSV `inventory.report.exportValuation` juga butuh `accounting.export.create`. Posisi saat ini saja.

## 7. Procedure dan layar

| Procedure | Permission |
|---|---|
| `inventory.reconciliation.run` | `inventory.reconciliation.run` |
| `inventory.reconciliation.listRuns`, `.getRun`, `.listExceptions` | `inventory.reconciliation.read` |
| `inventory.admin.previewRebuild`, `.rebuildProjections` | `inventory.projection.rebuild` dan `inventory.cost.read` |
| §6 | §6 |

- **Nilai uang di daftar selisih** hanya untuk yang berhak: R-05, R-06 (nilai), dan R-08 butuh `inventory.cost.read`; R-11 butuh `accounting.read`. Tanpa izin itu, kode dan barangnya tetap terlihat dengan semua angka disembunyikan, juga di `detail`, supaya Tenant Administrator dan Inventory Manager tahu ada masalah. Audit rebuild memuat nilai persediaan; penyamarannya di layar audit log diatur kontrak S10c.
- **SCR-022** di Stok & gudang → Rekonsiliasi: status run terakhir, tombol "Periksa sekarang", riwayat, dan daftar selisih dengan penjelasan awam per kode. Setiap selisih menyebut jalan keluarnya: "Hitung ulang" untuk selisih proyeksi (bila berizin), selain itu langkah §5.3. Selisih ledger dan R-11 yang tidak punya jalur koreksi di layar menyebut "hubungi dukungan" dengan nomor run. Konfirmasi hitung ulang menampilkan nilai sebelum dan sesudah.
- **Dashboard** menampilkan status run terakhir untuk pemegang `inventory.reconciliation.read` (3.1.12.10).
- Deposit di Akuntansi → Laporan; valuasi di Stok & gudang.

## 8. Keputusan kontrak (disetujui pemilik DEC-R1A-96–106)

| # | Aturan | Nilai | Alasan |
|---|---|---|---|
| 1 | Pemilik run | Modul baru Rekonsiliasi | R-11 membaca hampir semua modul; di Inventory akan menimbulkan ketergantungan melingkar |
| 2 | Isi R-11 | Total per purpose, bukan per order | Jurnal saldo awal memuat banyak order sekaligus; laporan §6.1 membantu mencari ordernya |
| 3 | Penerima email | Pemegang `inventory.reconciliation.run` | Sumber menyebut "owner Inventory dan Finance"; izin ini tepat dipegang Owner, Finance, dan Inventory Manager |
| 4 | Frekuensi email | Setiap run terjadwal yang gagal; run lain hanya saat berubah dari lulus ke gagal | Memeriksa ulang berkali-kali saat memperbaiki tidak membanjiri email |
| 5 | Format jadwal | Cron terbatas, minimal sekali sehari | Sumber mewajibkan jarak ≤ 24 jam; cron penuh membolehkan jadwal mingguan |
| 6 | Rebuild saat ledger sendiri tidak konsisten, atau hasilnya negatif | Ditolak, dengan jalan keluar §5.3 | Menulis ulang dari ledger yang rusak menyebarkan kesalahan |
| 7 | Rebuild | Satu pool per permintaan, satu orang (Owner) | Mengikuti matriks; tidak ada rebuild massal, supaya setiap perubahan dilihat |
| 8 | Laporan valuasi | Dibangun di S10b, posisi saat ini | Wajib R1a di 3.1.15.8, datanya sudah ada |
| 9 | Object storage yatim | Dipindah ke R1b | `10` §3 menaruhnya di S10, tetapi bucket belum terpasang sehingga tidak dapat diuji; kegagalan hapus tetap tercatat di log `storage.orphan` (DEF-R1A-125) |
| 10 | Bukti saldo berjalan di ledger sebelum rebuild | Tidak diperiksa lagi setelah rebuild | Tanpa ini satu kerusakan yang sudah diperbaiki membuat rekonsiliasi gagal selamanya dan, di R1b, menahan tutup periode |
| 11 | Penyimpanan hasil | Run dan selisih tidak dihapus di R1a | Sumber tidak mengatur; jumlahnya kecil dan berguna untuk audit |

## 9. Acceptance test

| ID | Isi |
|---|---|
| AT-INV-02 | `balance_quantity_after` yang dirusak → posting berikutnya tetap benar, dan R-06 melaporkannya; hitung ulang mencatat rebuild walau proyeksi sama, lalu run `PASSED` |
| AT-INV-04 | Skenario campuran R1a (penerimaan, saldo awal, reservasi, handover, adjustment, opname, semua pembalikan; tanpa transfer): proyeksi dikosongkan, dihitung ulang, hasilnya identik termasuk average dan `last_cost_ledger_id`; termasuk pool dengan dua penerimaan yang keduanya dibalik [K] |
| AT-INV-05 | Setelah skenario itu, ditambah pembayaran, refund, tagihan kurir, dan pembayaran supplier: R-01–R-09 dan R-11 `PASSED` [K] |
| AT-INV-06 | Saldo stok diubah superuser → `FAILED` dengan R-01; bagian period close diuji di R1b [K] |
| AT-REC-01 | Penjaga DB: hasil akhir tidak dapat diubah, `PASSED` dengan selisih ditolak, exception hanya dapat ditambah, RLS dan FK lintas company [K] |
| AT-REC-02 | Setiap kode R-01–R-09 dan setiap purpose R-11 punya satu perusakan yang menghasilkan tepat kode itu; mapping yang dipindah, juga ke akun berisi jurnal manual dan bersamaan dengan persetujuan jurnal manual, tidak menghasilkan selisih |
| AT-REC-03 | Posting terus-menerus selama run berjalan → tidak ada selisih palsu [K] |
| AT-REC-04 | Jadwal: sekali per jadwal walau dua worker, zona waktu company, mengejar satu jadwal terakhir, format tidak sah; klaim kedaluwarsa diulang; 3 kegagalan → `INTERNAL`; percobaan lama tidak dapat menulis hasil; run panjang tidak menahan job lain |
| AT-REC-05 | Rebuild: proyeksi rusak, lalu ada posting, lalu rebuild → `PASSED`; setiap baris §5.3, dengan dua penjualan berturut-turut, berakhir `PASSED`; ditolak bila ledger tidak konsisten; bersamaan dengan posting pada pool yang sama tanpa deadlock dan tanpa kehilangan posting; `changed: false`; hanya Owner; audit dan run baru [K] |
| AT-REC-06 | Email: penerima dan frekuensi §4; angka tersembunyi tanpa izin |
| AT-REC-07 | Laporan deposit: total = GL setelah bayar sebagian, lunas, lebih bayar, kirim sebagian, batal, refund, dan saldo awal; sisa pembulatan bertanda; halaman dan ekspor. Valuasi: total = GL persediaan |
| AT-REC-08 | Batas waktu §4 pada 100 ribu movement |

## 10. Urutan PR kode

1. Migration `0029`, pemeriksaan, antrean dan worker, email, rebuild, dan API-nya.
2. Laporan deposit dan valuasi, SCR-022, dan status di dashboard.
