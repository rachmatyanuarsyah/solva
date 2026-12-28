# Kebutuhan 3.1.12 Inventory
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Inventory

#### 3.1.12 Inventory

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-088 | Warehouse `PHYSICAL`/`IN_TRANSIT` dengan flag `is_sellable` dan lokasi | Must | R1a |
| FR-089 | `inventory_movements` sebagai satu-satunya sumber quantity; proyeksi sinkron | Must | R1a |
| FR-090 | Reservasi stok atomik saat order `PLACED` | Must | R1a |
| FR-091 | Adjustment dengan alasan dan approval | Must | R1a |
| FR-092 | Stock opname (count sheet) | Must | R1a |
| FR-093 | Transfer antar-gudang melalui `IN_TRANSIT` (dispatch, receipt, discrepancy, recall) | Must | R1b |
| FR-094 | Rekonsiliasi berbasis checkpoint dan rebuild proyeksi terkontrol (R1a: seluruh riwayat; checkpoint R1b, DEC-R1A-82) | Must | R1a |
| FR-095 | Reservasi order marketplace dan `STOCK_EXCEPTION` | Should | R3 |
| FR-096 | Larangan stok negatif tanpa pengecualian | Must | R1a |
| FR-097 | Alert transfer in-transit yang menua | Should | R1b |

Sub-bagian ini adalah satu-satunya acuan untuk quantity, reservasi, warehouse, transfer, dan rekonsiliasi inventory. Aturan nilai (WAC) ada di 3.1.14, jurnal di 3.1.15, skema di 9.6, procedure di 10.6, event di 7.7.5, dan acceptance test di 17.4.

##### 3.1.12.1 Aturan umum

- Warehouse bertipe `PHYSICAL` atau `IN_TRANSIT`. Warehouse `PHYSICAL` memiliki `is_sellable` (default `true`); warehouse non-sellable (misalnya karantina) tidak dihitung dalam ketersediaan jual dan tidak dapat direservasi.
- Setiap warehouse memiliki minimal satu lokasi default (`warehouse_locations`).
- **Stok negatif tidak pernah diizinkan** di v1.
- **Adjustment** mensyaratkan permission `inventory.adjust`, alasan (`COUNT_DIFFERENCE`, `DAMAGE`, `EXPIRED`, `FOUND`, `OTHER`), dan approval bila `inventory.adjustment_requires_approval = true` (default), mengikuti maker-checker 3.1.2.4.
- **Stock opname:** count sheet per warehouse `DRAFT → COUNTING → SUBMITTED → APPROVED → POSTED`. Saat `POSTED`, selisih per SKU/lokasi/lot diposting sebagai adjustment `COUNT_DIFFERENCE`. Selisih dihitung terhadap on-hand saat `COUNTING` dimulai ditambah movement sesudahnya. Opname akhir periode boleh diposting ke periode `CLOSING` (3.1.14.8).
- **Saldo awal** stok hanya masuk lewat dokumen saldo awal (3.1.16), bukan adjustment.
- **Lot dan expiry [R2]:** picking FEFO untuk SKU `track_expiry`, FIFO lot untuk `track_lot`. Ini aturan pengambilan fisik, bukan metode valuasi.

##### 3.1.12.2 Peran setiap tabel

**Prinsip wajib:** quantity persediaan hanya punya **satu** sumber kebenaran, yaitu `inventory_movements`. Semua tabel lain yang memuat angka quantity adalah proyeksi atau bukti, dan harus dapat dibangun ulang serta direkonsiliasi dari sumber tersebut.

| Tabel | Peran | Otoritatif untuk | Mutabilitas | Dapat dibangun ulang dari |
|---|---|---|---|---|
| `inventory_movements` | **Immutable quantity ledger** | Seluruh perubahan quantity (historis) | Insert-only | — (sumber) |
| `inventory_balances` | **Operational quantity balance** (proyeksi) | Tidak otoritatif; proyeksi sinkron untuk operasi | Update hanya oleh posting service | `inventory_movements` + `inventory_reservations` |
| `inventory_balance_details` | Proyeksi quantity per lokasi/lot/transfer | Tidak otoritatif | Update hanya oleh posting service | `inventory_movements` |
| `inventory_reservations` | Detail reservasi per sumber (order, dsb.) | Status setiap reservasi | Status berubah via state machine 3.1.12.5 | — (sumber untuk reserved) |
| `inventory_cost_ledger` | **Immutable valuation ledger** | Seluruh perubahan nilai persediaan | Insert-only | — (sumber nilai) |
| `inventory_cost_balances` | **Valuation balance** (proyeksi) | Tidak otoritatif; proyeksi nilai dan average cost | Update hanya oleh posting service | `inventory_cost_ledger` |
| `stock_transfer_lines` | Dokumen transfer: qty dan nilai dispatched/received/discrepancy/recalled | Nilai per baris transfer yang sedang in-transit | Update kolom akumulasi hanya oleh posting service | `inventory_movements` + `inventory_cost_ledger` yang bereferensi ke baris tersebut |

Ketentuan:

1. Setiap receipt, issue, transfer (dispatch, receipt, recall), adjustment, discrepancy, return, dan reversal **wajib** menghasilkan baris `inventory_movements`. Tidak ada jalur lain yang boleh mengubah quantity.
2. Movement yang sudah diposting dilarang diubah atau dihapus. Koreksi hanya melalui movement baru (reversal atau adjustment) yang mereferensikan movement asal.
3. `inventory_balances.quantity_reserved` adalah `SUM(quantity_remaining)` reservasi berstatus `ACTIVE` di `inventory_reservations` (3.1.12.5), bukan sumber independen.
4. `inventory_cost_balances` **tidak memiliki kolom quantity**. Quantity sebuah cost pool adalah `inventory_balances.quantity_on_hand` pada key `(tenant_id, company_id, warehouse_id, sku_id)` yang sama.
5. `inventory_cost_ledger.quantity_delta` dan `balance_quantity_after` hanya bukti; nilainya wajib sama dengan movement terkait dan saldo `inventory_balances` setelah posting. Ketidaksamaan adalah exception rekonsiliasi, bukan sumber koreksi. Setelah rebuild sebuah pool, `balance_quantity_after` hanya diperiksa untuk baris sesudah rebuild itu, karena bukti lama tidak dapat diubah (DEF-R1A-126).
6. **Larangan untuk fase berikutnya:** jika kelak quantity ditambahkan ke `inventory_cost_balances` demi performa, kolom itu wajib bernama `quantity_cache`, ditandai derived di schema comment, diperbarui dalam transaksi posting yang sama, tercakup rekonsiliasi R-06, dan dilarang dibaca oleh logika posting. Penambahan kolom tersebut memerlukan ADR.

##### 3.1.12.3 Grain (tingkat rincian) proyeksi

| Tabel | Grain (unique key) |
|---|---|
| `inventory_balances` | `(tenant_id, company_id, warehouse_id, sku_id)` — **sama persis dengan cost pool** |
| `inventory_cost_balances` | `(tenant_id, company_id, warehouse_id, sku_id)` — FK 1:1 ke `inventory_balances` |
| `inventory_balance_details` | `(tenant_id, company_id, warehouse_id, location_id, sku_id, lot_id, stock_transfer_id)` dengan `NULLS NOT DISTINCT` |

Aturan:

- `lot_id` NULL untuk SKU tanpa lot tracking.
- `stock_transfer_id` **wajib terisi** untuk baris di warehouse bertipe `IN_TRANSIT` dan **wajib NULL** untuk warehouse fisik. Dengan begitu setiap unit in-transit dapat ditelusuri ke transfer asalnya.
- `location_id` untuk warehouse `IN_TRANSIT` adalah lokasi sistem tunggal `IN_TRANSIT` milik warehouse tersebut.
- Invariant: `SUM(inventory_balance_details.quantity_on_hand)` per pool = `inventory_balances.quantity_on_hand`.
- SKU dengan `track_inventory = false` tidak memiliki movement, balance, maupun cost pool.
- PostgreSQL minimum versi 15 (dibutuhkan untuk `NULLS NOT DISTINCT`).

##### 3.1.12.4 Batas transaksi, idempotency, dan locking

Setiap posting inventory (receipt, issue, dispatch, transfer receipt, discrepancy, recall, adjustment, return, reversal) adalah **satu transaksi database** dengan urutan langkah wajib berikut:

1. **Klaim idempotency.** Insert header ke `inventory_postings` dengan unique `(tenant_id, company_id, posting_type, idempotency_key)` dan `request_hash` (SHA-256 dari payload yang dinormalisasi).
   - Jika key sudah ada dengan `request_hash` sama → kembalikan hasil posting asal tanpa memposting ulang.
   - Jika key sudah ada dengan `request_hash` berbeda → tolak dengan `IDEMPOTENCY_CONFLICT`.
   - Request bersamaan dengan key sama akan tertahan oleh unique index sampai transaksi pertama selesai, lalu diperlakukan sesuai dua aturan di atas.
2. **Validasi:** permission, status dokumen sumber (state machine), periode efektif yang boleh menerima posting (`OPEN`, atau `CLOSING` untuk posting cut-off berizin, 3.1.14.8), dan mapping akun lengkap.
3. **Siapkan baris saldo** yang belum ada dengan `INSERT … ON CONFLICT DO NOTHING` untuk `inventory_balances` dan `inventory_cost_balances`.
4. **Kunci saldo** dengan `SELECT … FOR UPDATE` pada `inventory_balances` lalu `inventory_cost_balances` untuk semua pool yang terlibat, **diurutkan naik berdasarkan `(warehouse_id, sku_id)`**. Urutan ini wajib untuk mencegah deadlock (misalnya transfer A→B dan B→A bersamaan).
5. **Validasi stok:** quantity keluar ≤ `quantity_on_hand − quantity_reserved`, kecuali issue yang mengonsumsi reservasinya sendiri (reserved dikurangi dalam transaksi yang sama). Stok negatif ditolak dengan `INSUFFICIENT_STOCK`.
6. **Tulis ledger:** insert `inventory_movements` dan `inventory_cost_ledger`.
7. **Perbarui proyeksi:** `inventory_balances`, `inventory_balance_details`, `inventory_cost_balances` (naikkan `version`), dan kolom akumulasi `stock_transfer_lines` jika relevan.
8. **Tulis jurnal internal** melalui application service Accounting Basic dalam transaksi yang sama (3.1.15.6). Jika mapping akun tidak lengkap, seluruh posting ditolak dengan `ACCOUNT_MAPPING_MISSING`.
9. **Perbarui status dokumen sumber** dan tulis **outbox event** (7.7.5).
10. Commit.

Ketentuan tambahan:

- Kegagalan di langkah mana pun → rollback penuh, termasuk header idempotency. Klien boleh mengulang dengan key yang sama. Tidak boleh ada hasil parsial.
- Panggilan ke provider eksternal dilarang di dalam transaksi ini.
- `lock_timeout` = 5 detik, `statement_timeout` = 30 detik untuk transaksi posting.
- Deadlock (`40P01`) atau lock timeout (`55P03`) diulang otomatis oleh server hingga 3 kali dengan backoff + jitter memakai key yang sama. Setelah itu kembalikan `CONCURRENCY_RETRY_EXHAUSTED`.
- `posted_at` diisi waktu server; `effective_period_id` dan pengecualiannya (saldo awal, cut-off periode `CLOSING`) mengikuti 3.1.14.8.
- Hak database role aplikasi pada `inventory_movements`, `inventory_cost_ledger`, dan `inventory_postings` hanya `SELECT` dan `INSERT`. Trigger `BEFORE UPDATE OR DELETE` pada ketiga tabel menolak perubahan apa pun, termasuk dari role lain selain role migrasi yang disetujui.


##### 3.1.12.5 Reservasi

1. Reservasi dibuat saat order `PLACED`, dalam transaksi yang sama dengan pembuatan order, mengikuti alokasi Bagian 3.1.10.2. Baris `inventory_balances` dikunci sesuai urutan 3.1.12.4; reservasi ditolak dengan `INSUFFICIENT_STOCK` jika `quantity_available < qty`.
2. Tabel `inventory_reservations`:
   - Kolom: `id`, `tenant_id`, `company_id`, `warehouse_id`, `sku_id`, `source_type` (`ORDER_LINE`, `MARKETPLACE_ORDER_LINE` [R3], `PRODUCTION_ORDER` [R5]), `source_id`, `quantity`, `quantity_consumed`, `quantity_released`, `quantity_remaining` (generated = quantity − consumed − released), `status` (`ACTIVE`, `CLOSED`), `expires_at` (nullable), `created_at`.
   - Check: `quantity > 0`, `quantity_remaining >= 0`; status `CLOSED` jika dan hanya jika `quantity_remaining = 0`.
   - Unique `(tenant_id, company_id, source_type, source_id, warehouse_id)` hanya untuk status `ACTIVE` (partial unique index), sehingga late payment dapat membuat reservasi baru setelah reservasi lama `CLOSED`.
3. `inventory_balances.quantity_reserved` selalu sama dengan `SUM(quantity_remaining)` reservasi `ACTIVE` pada pool tersebut dan diperbarui dalam transaksi yang sama dengan perubahan reservasi.
4. **Konsumsi:** saat handover (3.1.10.1), `quantity_consumed` bertambah sebesar qty yang di-issue, dalam transaksi posting issue.
5. **Pelepasan:** saat pembatalan line/order atau expiry, `quantity_released` bertambah sebesar sisa yang dilepas. Update memakai kondisi `WHERE status = 'ACTIVE' AND quantity_remaining >= :qty`, sehingga pelepasan ganda tidak mungkin terjadi.
6. **Expiry:** `expires_at` = batas waktu bayar order selama `PLACED`; dikosongkan saat `CONFIRMED`. Reservasi hanya dilepas oleh job expiry order (3.1.8.3), yang tidak memproses order dengan payment `UNDER_REVIEW`; `expires_at` reservasi bukan pemicu pelepasan tersendiri. Pelepasan terjadi tepat satu kali.
7. **Marketplace [R3]:** reservasi dibuat saat order diimpor. Jika stok tidak cukup, order ditandai `STOCK_EXCEPTION` dan masuk antrean admin; tidak ada reservasi negatif dan tidak ada oversell diam-diam.
8. Reservasi pada warehouse `IN_TRANSIT` atau warehouse `is_sellable = false` ditolak.

##### 3.1.12.6 Virtual warehouse `IN_TRANSIT`

1. Barang yang sudah di-dispatch tetapi belum diterima **tetap persediaan milik company yang sama**. Tidak terjadi perpindahan kepemilikan.
2. Tabel `warehouses` memiliki kolom `warehouse_type` dengan nilai `PHYSICAL` atau `IN_TRANSIT`.
3. Setiap company memiliki **tepat satu** warehouse `IN_TRANSIT` (partial unique index). Warehouse ini dibuat otomatis oleh service provisioning company (3.1.1.5), bersama satu lokasi sistem `IN_TRANSIT`.
4. Warehouse `IN_TRANSIT` adalah lokasi logis: tidak punya alamat fisik, tidak dapat dihapus, diubah tipenya, atau dinonaktifkan selama masih punya saldo, dan tidak muncul sebagai pilihan gudang di UI transfer, penerimaan pembelian, maupun fulfillment.
5. Barang in-transit memiliki cost pool sendiri: `(tenant_id, company_id, in_transit_warehouse_id, sku_id)`. Pool ini terpisah dari pool gudang asal dan tujuan.
6. Larangan pada warehouse `IN_TRANSIT`:
   - Reservasi ditolak (`quantity_reserved` selalu 0; ditegakkan trigger dan validasi aplikasi).
   - Tidak termasuk dalam availability storefront, marketplace, maupun alokasi fulfillment.
   - Issue penjualan, adjustment biasa, penerimaan pembelian, dan stock opname ditolak.
   - Satu-satunya movement yang diizinkan: `TRANSFER_DISPATCH_IN`, `TRANSFER_RECEIPT_OUT`, `TRANSFER_DISCREPANCY_OUT`, `TRANSFER_RECALL_OUT`, dan reversal dari movement tersebut.
7. Nilai pool `IN_TRANSIT` selalu sama dengan jumlah nilai outstanding seluruh baris transfer yang belum selesai untuk SKU tersebut (rekonsiliasi R-09). Average cost pool `IN_TRANSIT` hanya informatif.

##### 3.1.12.7 Lifecycle dan costing transfer antar-gudang

###### 3.1.12.7.1 Status dokumen

```text
DRAFT ──dispatch──▶ DISPATCHED ──receipt sebagian──▶ PARTIALLY_RECEIVED
  │                     │                                   │
  └─cancel─▶ CANCELLED  └──semua baris selesai──▶ COMPLETED ◀┘
```

- `DRAFT`: belum ada movement. Dapat diedit atau dibatalkan (`CANCELLED`).
- `DISPATCHED`: dispatch sudah diposting; belum ada receipt.
- `PARTIALLY_RECEIVED`: minimal satu receipt, discrepancy, atau recall sudah diposting, tetapi masih ada quantity outstanding.
- `COMPLETED`: setiap baris memenuhi `received_qty + discrepancy_qty + recalled_qty = dispatched_qty`. Saldo in-transit untuk transfer ini wajib 0.
- `CANCELLED` hanya dari `DRAFT`. Pembatalan setelah dispatch hanya melalui **recall** (3.1.12.7.5).
- Barang masuk ke `IN_TRANSIT` hanya saat dispatch berhasil diposting, bukan saat dokumen dibuat.

###### 3.1.12.7.2 Validasi dokumen

- Gudang asal dan tujuan wajib bertipe `PHYSICAL`, berbeda satu sama lain, dan milik company yang sama dengan dokumen transfer. Kesamaan company ditegakkan composite FK `(tenant_id, company_id, warehouse_id)` ke `warehouses(tenant_id, company_id, id)`, sehingga transfer lintas company **tidak dapat disimpan** di database.
- Satu baris transfer = satu SKU dan satu lot (jika lot-tracked). Dispatch harus mengirim seluruh `planned_qty` setiap baris; dispatch sebagian tidak didukung di v1 (buat dokumen terpisah).

###### 3.1.12.7.3 Dispatch (`DRAFT → DISPATCHED`)

Untuk setiap baris, dalam satu transaksi posting:

1. Hitung `dispatch_value` dari cost pool asal sesuai 3.1.14.3 butir 3 (carrying value saat dispatch).
2. Movement `TRANSFER_DISPATCH_OUT` di gudang asal (`−qty`) dan `TRANSFER_DISPATCH_IN` di `IN_TRANSIT` (`+qty`, `stock_transfer_id` terisi).
3. Cost ledger: `−dispatch_value` di pool asal, `+dispatch_value` di pool `IN_TRANSIT`.
4. Simpan `dispatched_qty` dan `dispatched_value` di `stock_transfer_lines`. Nilai ini tidak berubah setelah dispatch.
5. Total nilai persediaan company tidak berubah. Dispatch tidak boleh menghasilkan laba, rugi, atau selisih nilai.

###### 3.1.12.7.4 Receipt (penuh atau sebagian)

Receipt diposting per baris dengan `received_qty > 0`.

1. Tolak jika `received_qty > outstanding_qty` (over-receipt). Kelebihan fisik dicatat sebagai adjustment terpisah di gudang tujuan dengan alasan dan approval.
2. Nilai yang dipindahkan diambil dari **nilai baris transfer**, bukan average cost pool `IN_TRANSIT` maupun gudang tujuan:
   - Jika posting ini membuat `outstanding_qty` menjadi 0: `receipt_value = outstanding_value` (seluruh sisa).
   - Selain itu: `receipt_value = ROUND(dispatched_value × received_qty / dispatched_qty, 4)`.
3. Movement `TRANSFER_RECEIPT_OUT` di `IN_TRANSIT` (`−qty`) dan `TRANSFER_RECEIPT_IN` di gudang tujuan (`+qty`).
4. Cost ledger: `−receipt_value` di pool `IN_TRANSIT`, `+receipt_value` di pool tujuan.
5. Average cost gudang tujuan dihitung ulang sesuai 3.1.14.3 butir 2.
6. Lot dari baris transfer dibawa ke gudang tujuan.

Definisi: `outstanding_qty = dispatched_qty − received_qty − discrepancy_qty − recalled_qty` dan `outstanding_value = dispatched_value − received_value − discrepancy_value − recalled_value`. Keduanya kolom generated di `stock_transfer_lines` dan wajib ≥ 0 (check constraint).

###### 3.1.12.7.5 Discrepancy, recall, dan reversal

**Discrepancy** (barang hilang atau tidak sampai):

- Dilaporkan per baris dengan `quantity` dan `reason` (`LOST`, `SHORT_SHIPPED`, `DAMAGED_IN_TRANSIT`), lalu disetujui. Selama belum disetujui, quantity tetap outstanding di `IN_TRANSIT`.
- Saat disetujui: movement `TRANSFER_DISCREPANCY_OUT` dari `IN_TRANSIT`; nilai dihitung dengan aturan proporsional/sisa yang sama seperti receipt; jurnal ke akun `INVENTORY_TRANSFER_LOSS` (3.1.12.8).
- Barang yang tiba dalam kondisi rusak **tetap diterima** lewat receipt, lalu diproses dengan adjustment atau disposition di gudang tujuan. Kode `DAMAGED_IN_TRANSIT` hanya untuk barang yang tidak dapat diterima sama sekali.

**Recall** (pengiriman dibatalkan setelah dispatch):

- Memindahkan outstanding qty dan nilai baris kembali ke gudang **asal** dengan aturan nilai yang sama seperti receipt. Average cost gudang asal dihitung ulang.
- Recall penuh atas transfer yang belum pernah diterima adalah satu-satunya cara "membatalkan" dispatch. Dispatch tidak pernah dihapus.

**Reversal receipt** (receipt salah input):

- Hanya diizinkan jika sejak receipt tersebut **tidak ada movement keluar** dari pool tujuan (diperiksa terhadap urutan `inventory_cost_ledger.id` pool tersebut) dan `quantity_on_hand − quantity_reserved` pool tujuan ≥ quantity receipt.
- Reversal mengembalikan quantity dan `receipt_value` yang sama persis ke `IN_TRANSIT`, dengan `reversal_of_id` ke movement dan cost ledger asal.
- Jika syarat tidak terpenuhi, tolak dengan `REVERSAL_NOT_ALLOWED`; koreksi dilakukan dengan adjustment baru di gudang tujuan. Aturan ini mencegah nilai pool tujuan menjadi negatif.

###### 3.1.12.7.6 Contoh numerik

Kondisi awal: Gudang A 100 unit, nilai Rp1.100.000 (avg Rp11.000). Gudang B 50 unit, nilai Rp500.000 (avg Rp10.000). Total Rp1.600.000.

| Langkah | Gudang A | IN_TRANSIT (transfer T-01) | Gudang B | Total persediaan | Beban |
|---|---|---|---|---|---|
| Dispatch 30 unit | 70 unit / Rp770.000 / avg 11.000 | 30 unit / Rp330.000 | 50 unit / Rp500.000 | Rp1.600.000 | — |
| Receipt 20 unit | 70 / Rp770.000 | 10 / Rp110.000 | 70 / Rp720.000 / avg 10.285,71428571 | Rp1.600.000 | — |
| Discrepancy 10 unit `LOST` disetujui | 70 / Rp770.000 | 0 / Rp0 → T-01 `COMPLETED` | 70 / Rp720.000 | Rp1.490.000 | Transfer loss Rp110.000 |

Perhitungan receipt: `ROUND(330.000 × 20 / 30, 4) = 220.000`. Discrepancy terakhir membuat outstanding qty = 0, sehingga nilainya = sisa `110.000`.

###### 3.1.12.7.7 Biaya transfer

Ongkos kirim antar-gudang dicatat sebagai **beban periode** dan tidak dikapitalisasi ke nilai persediaan di v1. Kapitalisasi biaya transfer memerlukan ADR dan perubahan blueprint.

##### 3.1.12.8 Accounting posting dan mapping akun

Identitas lokasi (`warehouse_id` bertipe `IN_TRANSIT`) dan akun akuntansi (`Inventory In-Transit`) adalah dua hal terpisah. Hubungannya hanya melalui mapping akun per company.

| Mapping purpose | Scope | Wajib sebelum | Default COA template |
|---|---|---|---|
| `INVENTORY` | Company, opsional override per warehouse fisik | Posting inventory apa pun | "Persediaan Barang Dagang" |
| `INVENTORY_IN_TRANSIT` | Company | Dispatch transfer pertama | "Persediaan dalam Perjalanan" |
| `INVENTORY_TRANSFER_LOSS` | Company | Approval discrepancy pertama | "Beban Selisih/Kehilangan Persediaan" |

Jurnal (nilai = `value_delta` dari cost ledger):

| Peristiwa | Debit | Kredit |
|---|---|---|
| Dispatch | `INVENTORY_IN_TRANSIT` | `INVENTORY` (gudang asal) |
| Receipt | `INVENTORY` (gudang tujuan) | `INVENTORY_IN_TRANSIT` |
| Discrepancy disetujui | `INVENTORY_TRANSFER_LOSS` | `INVENTORY_IN_TRANSIT` |
| Recall | `INVENTORY` (gudang asal) | `INVENTORY_IN_TRANSIT` |
| Reversal | Kebalikan jurnal asal, tertaut ke jurnal asal | |

Aturan:

- Jika akun debit dan kredit hasil mapping adalah akun yang sama, jurnal tidak dibuat dan `inventory_postings.journal_skip_reason = 'NO_GL_IMPACT'` dicatat. Ini berlaku misalnya jika perusahaan memetakan `INVENTORY_IN_TRANSIT` ke akun persediaan yang sama.
- Jurnal memakai source posting key `(tenant_id, company_id, 'INVENTORY_POSTING', inventory_posting_id, posting_purpose)` sesuai 3.1.15.6.
- Perubahan mapping hanya berlaku untuk posting berikutnya dan tidak mengubah jurnal historis.

##### 3.1.12.9 Parameter dan aturan tetap transfer

Parameter transfer dan rekonsiliasi (default dan validasi) terdaftar di 3.3: `transfer.allow_partial_receipt`, `transfer.discrepancy_requires_approval`, `transfer.in_transit_aging_alert_days`, `inventory.reconciliation.schedule`.

Aturan tetap (bukan parameter): over-receipt selalu ditolak; dispatch sebagian tidak didukung di v1; transfer lintas company dilarang; `IN_TRANSIT` tidak dapat direservasi; ongkos transfer antar-gudang selalu beban periode; presisi dan pembulatan 3.1.14.4; metode locking 3.1.12.4.

##### 3.1.12.10 Rekonsiliasi otomatis

Rekonsiliasi berjalan per company sesuai jadwal 3.1.12.9, setelah setiap rebuild proyeksi, dan sebelum period close. Hasil disimpan di `inventory_reconciliation_runs` (status `RUNNING`, `PASSED`, `FAILED`) dan setiap selisih di `inventory_reconciliation_exceptions`.

| Kode | Pemeriksaan (per pool, kecuali disebut lain) | Toleransi |
|---|---|---|
| R-01 | `inventory_balances.quantity_on_hand = checkpoint quantity + SUM(inventory_movements.quantity_delta sejak checkpoint)` | Tepat (0) |
| R-02 | `SUM(inventory_balance_details.quantity_on_hand) = inventory_balances.quantity_on_hand` | Tepat |
| R-03 | `quantity_reserved = SUM(quantity_remaining)` reservasi `ACTIVE` | Tepat |
| R-04 | `0 ≤ quantity_reserved ≤ quantity_on_hand`; untuk `IN_TRANSIT`: `quantity_reserved = 0` | — |
| R-05 | `inventory_cost_balances.inventory_value = checkpoint value + SUM(inventory_cost_ledger.value_delta sejak checkpoint)` | Tepat |
| R-06 | `checkpoint quantity + SUM(inventory_cost_ledger.quantity_delta sejak checkpoint) = inventory_balances.quantity_on_hand` dan setiap cost ledger ber-movement memiliki `quantity_delta` sama dengan movement-nya | Tepat |
| R-07 | Setiap movement untuk SKU ber-valuation memiliki tepat satu baris cost ledger | — |
| R-08 | Jika qty = 0 maka value = 0; jika qty > 0 maka value ≥ 0 dan `average_cost = ROUND(value / qty, 8)` | Tepat |
| R-09 | Pool `IN_TRANSIT`: qty dan value = `SUM(outstanding_qty)` dan `SUM(outstanding_value)` baris transfer belum `COMPLETED`; tiap baris `inventory_balance_details` IN_TRANSIT = outstanding baris transfernya | Tepat |
| R-10 | Saldo GL setiap akun persediaan (termasuk in-transit) per company = jumlah `inventory_value` pool yang dipetakan ke akun tersebut, per periode efektif [R1b] | Tepat |
| R-11 | Saldo GL setiap control account non-inventory (3.1.15.5) = total subledger-nya (deposit per order, titipan ongkir per order, kode unik per order, AP per bill, GRNI per receipt, refund per refund) | Tepat |

**Checkpoint (ADR-025):** saat periode `CLOSED`, sistem menyimpan saldo quantity, value, dan id ledger terakhir per pool di `inventory_period_snapshots`. Run terjadwal hanya menjumlah ledger sejak checkpoint terakhir. Rekonsiliasi seluruh histori tersedia on-demand dan wajib sebelum penutupan periode terakhir tahun fiskal. Sebelum checkpoint pertama ada (R1a, belum ada period close), run menjumlah sejak saldo awal.

Tindak lanjut:

- Run `FAILED` → alert ke owner Inventory dan Finance (run terjadwal selalu; run lain hanya bila run sebelumnya tidak gagal, DEF-R1A-127), status ditampilkan di dashboard, dan **period close diblokir** untuk company tersebut.
- Sistem **dilarang memperbaiki saldo secara otomatis atau diam-diam**.
- Jika exception berasal dari proyeksi (ledger konsisten tetapi balance berbeda), user dengan permission `inventory.projection.rebuild` dapat menjalankan rebuild per pool: proyeksi dihitung ulang dari ledger di bawah row lock dalam satu transaksi, nilai sebelum/sesudah dicatat di audit log, lalu rekonsiliasi dijalankan ulang. Ledger tidak pernah diubah.
- Jika exception berasal dari ledger atau GL (R-06, R-07, R-10, R-11), koreksi hanya melalui transaksi adjustment atau reversal yang disetujui Finance.
