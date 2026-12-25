# Kebutuhan 3.1.14 Costing (Perpetual WAC)
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1.1 · Sumber kebenaran untuk: FR dan aturan normatif Costing (Perpetual WAC)

#### 3.1.14 Costing (Perpetual WAC)

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-104 | Perpetual WAC per cost pool `(tenant, company, warehouse, SKU)` | Must | R1a |
| FR-105 | Aturan nilai per jenis transaksi | Must | R1a |
| FR-106 | Aturan reversal dan koreksi | Must | R1a |
| FR-107 | Posting cut-off ke periode `CLOSING` untuk stock opname dan goods receipt | Must | R1b |
| FR-108 | Cost snapshot dan COGS saat handover | Must | R1a |
| FR-109 | Landed cost termasuk late landed cost | Should | R2 |

##### 3.1.14.1 Metode dan cost pool

Perpetual WAC. Cost pool `(tenant_id, company_id, warehouse_id, sku_id)`; biaya antar-warehouse tidak pernah digabung kecuali lewat transfer (3.1.12.7). Quantity pool dari `inventory_balances` (3.1.12.2); nilai dan average cost dari `inventory_cost_balances`.

##### 3.1.14.2 Nilai per jenis transaksi

| Transaksi | Arah | Nilai | Rilis |
|---|---|---|---|
| Saldo awal | Masuk | `qty × unit cost` dari dokumen saldo awal (3.1.16) | R1a |
| Goods receipt | Masuk | `qty × harga PO` | R1a |
| Issue penjualan (handover) | Keluar | Rumus issue 3.1.14.3 | R1a |
| Retur customer `RESTOCK`/`QUARANTINE` | Masuk | Unit cost issue asal × qty | R1b |
| Retur ke supplier | Keluar | Rumus issue 3.1.14.3 | R1b |
| Adjustment/opname masuk | Masuk | Average cost pool saat ini; bila pool belum pernah punya average cost, unit cost diinput user dengan `inventory.cost.set` | R1a |
| Adjustment/opname keluar | Keluar | Rumus issue 3.1.14.3 | R1a |
| Transfer | Keluar/masuk | 3.1.12.7 | R1b |
| Landed cost | Nilai saja | 3.1.14.9 | R2 |
| Produksi | Keluar/masuk | 3.1.20 | R5 |
| Reversal | Kebalikan | Nilai sama persis dengan transaksi asal (3.1.14.6) | R1a |

##### 3.1.14.3 Quantity untuk Perpetual WAC

1. Quantity yang dipakai rumus WAC adalah `inventory_balances.quantity_on_hand` pada key cost pool yang sama, dibaca **di bawah row lock dalam transaksi posting**.
2. Rumus receipt atau transfer-in:
   `new_value = inventory_value + in_value`
   `new_qty = quantity_on_hand + in_qty`
   `average_cost = ROUND(new_value / new_qty, 8)`
3. Rumus issue atau transfer-out dari warehouse fisik:
   - Jika `out_qty < quantity_on_hand`: `out_value = MIN(ROUND(out_qty × average_cost, 4), inventory_value)`. Batas `MIN` berlaku bila rumus melebihi `inventory_value`, yaitu saat sisa quantity sangat kecil dan pembulatan average membuat nilai keluar lebih besar dari sisa nilai; sisa quantity kecil lalu bernilai 0 dan `average_cost` sesudahnya 0 (keputusan pemilik produk #98, 2026-12-18).
   - Jika `out_qty = quantity_on_hand` (stok habis): `out_value = inventory_value` (seluruh sisa nilai, agar tidak ada residu pembulatan).
   - Setelah posting, jika quantity > 0: `average_cost = ROUND(inventory_value / quantity_on_hand, 8)`.
4. Average cost **dihitung ulang setelah setiap posting yang mengubah nilai**, termasuk issue. Perubahan kecil akibat pembulatan adalah perilaku yang disengaja agar invariant R-08 selalu tepat.
5. Saat quantity = 0: `inventory_value` wajib 0, dan `average_cost` menyimpan nilai terakhir sebagai referensi tampilan. Nilai ini tidak dipakai untuk posting karena issue dengan quantity 0 ditolak.
6. Pengeluaran dari warehouse `IN_TRANSIT` **tidak memakai average cost pool**, melainkan nilai per baris transfer (3.1.12.7).


##### 3.1.14.4 Presisi dan pembulatan

| Besaran | Tipe | Pembulatan |
|---|---|---|
| Quantity | `NUMERIC(20,6)` | Tidak dibulatkan; input dengan presisi lebih tinggi ditolak |
| Nilai persediaan (`inventory_value`, `value_delta`, nilai transfer) | `NUMERIC(19,4)` | `ROUND_HALF_UP` ke 4 desimal |
| Average cost dan unit cost | `NUMERIC(24,8)` | `ROUND_HALF_UP` ke 8 desimal |

- Seluruh kalkulasi domain memakai library desimal (misalnya `decimal.js`) dengan mode `ROUND_HALF_UP`, sama dengan perilaku `round()` PostgreSQL pada `numeric`. Tipe `number` JavaScript dilarang untuk quantity dan nilai.
- Journal memakai nilai `value_delta` yang sama persis; tidak boleh ada pembulatan ulang di modul accounting.


##### 3.1.14.5 Stok negatif

Dilarang tanpa pengecualian. Posting keluar yang membuat on-hand < 0 ditolak `INSUFFICIENT_STOCK`.

##### 3.1.14.6 Reversal dan koreksi

- Transaksi posted tidak pernah dihapus atau diedit; koreksi lewat reversal (`reversal_of_id`) atau adjustment baru.
- Reversal transaksi **keluar** mengembalikan qty dan nilai yang sama persis ke pool asal.
- Reversal transaksi **masuk** hanya diizinkan bila sejak transaksi itu tidak ada movement keluar dari pool yang sama dan `quantity_available` ≥ qty yang dibalik; selain itu `REVERSAL_NOT_ALLOWED` dan koreksi lewat adjustment. Movement `REVERSAL` atas transaksi masuk lain tidak dihitung sebagai movement keluar, karena mengeluarkan qty dan nilai persis sebesar yang dimasukkannya. Bila pembalikan mengosongkan pool, average cost dipulihkan ke nilai sebelum transaksi yang dibalik (kontrak R1a `13` §5.3).
- Reversal goods receipt yang sudah ditagih ditolak; bill harus di-void atau dibuat retur supplier.
- Dokumen saldo awal hanya dapat dibalik seluruhnya, dan hanya sebelum ada transaksi operasional (3.1.16).

##### 3.1.14.7 Cost snapshot dan COGS

Estimasi cost per line saat `PLACED` (3.1.5.5). Saat handover, `cost_snapshots` jenis `ACTUAL` per line berisi qty, unit cost, nilai issue, serta referensi movement dan cost ledger; COGS diakui dari nilai ini dan tidak pernah berubah.

##### 3.1.14.8 Tanggal posting dan periode (ADR-017)

- Setiap posting menyimpan `document_date`, `occurred_at`, `posted_at` (waktu server), dan `effective_period_id`.
- **Aturan umum:** `effective_period_id` = periode dari `posted_at`. Backdating dilarang.
- **Pengecualian 1 — saldo awal:** dokumen saldo awal diposting ke periode tanggal cut-over (3.1.16).
- **Pengecualian 2 — cut-off periode:** stock opname `POSTED` dan goods receipt boleh diposting ke periode sebelumnya **hanya jika** periode itu berstatus `CLOSING`, oleh user dengan permission `inventory.post_to_closing_period`, dengan `document_date` di dalam periode tersebut.
- Average cost selalu dihitung menurut **urutan posting**, bukan urutan tanggal. Akibatnya posting cut-off memakai dan memengaruhi average cost terkini; laporan valuasi per periode memakai `effective_period_id`. Perilaku ini disengaja dan termasuk cakupan review kebijakan posting (3.1.15.11, Lampiran C.2).
- Jurnal untuk posting cut-off memakai periode yang sama, sehingga R-10 per periode tetap seimbang.

##### 3.1.14.9 Landed cost [R2]

- Jenis biaya yang dikapitalisasi: `landed_cost.capitalizable_cost_types`. Biaya lain adalah beban periode.
- **Dasar alokasi ditentukan per jenis biaya** (OD-05, diputuskan v.1.1) lewat `landed_cost.allocation_basis_by_cost_type`. Default: ongkos angkut pembelian → `WEIGHT`; bea masuk → `VALUE`; asuransi pengiriman → `VALUE`. Jenis biaya yang tidak terdaftar di peta memakai `landed_cost.allocation_basis` (default `VALUE`).
- Rumus pembagian ke baris receipt untuk satu baris biaya bernilai `T`: `A_i = ROUND(T × b_i / Σb, 4)`, dengan `b_i` = nilai baris receipt (`VALUE`), `qty_base` (`QUANTITY`), atau `qty_base × berat SKU` (`WEIGHT`). Sisa pembulatan `T − ΣA_i` ditambahkan ke baris dengan `b_i` terbesar (bila seri, baris dengan nomor terkecil), sehingga `ΣA_i = T` tepat.
- **Fallback `WEIGHT`:** berat SKU opsional sejak R1a (3.1.4). Bila satu atau lebih baris receipt tidak memiliki berat, alokasi baris biaya tersebut memakai `VALUE`. Sistem menampilkan peringatan `LANDED_COST_WEIGHT_MISSING` sebelum posting; posting **tidak** diblokir.
- **Override per dokumen:** user yang berhak memposting landed cost BOLEH mengganti dasar alokasi per baris biaya selama dokumen landed cost masih draft. Override tercatat di audit log.
- Dasar yang benar-benar dipakai (setelah fallback/override) disimpan per baris alokasi di `landed_cost_allocations.allocation_basis_used`. Perubahan parameter sesudahnya tidak mengubah alokasi yang sudah diposting; reversal memakai nilai tersimpan.
- Saat posting, untuk setiap baris receipt dengan bagian biaya `A`: `r = MIN(1, quantity_on_hand pool / qty_base baris receipt)`; bagian persediaan `= ROUND(A × r, 4)` sebagai entri cost ledger value-only; sisanya ke `COGS_LANDED_COST_ADJUSTMENT`. Bila on-hand = 0, seluruhnya ke `COGS_LANDED_COST_ADJUSTMENT`.
- `quantity_on_hand pool` mencakup stok dari receipt lain di cost pool yang sama. Akibatnya `r` dapat bernilai 1 walaupun unit dari receipt ini sudah terjual, selama stok lain masih ada. Perilaku ini konsisten dengan Perpetual WAC (nilai satu pool dirata-rata) dan disengaja; termasuk cakupan review kebijakan posting (Lampiran C.2).

##### 3.1.14.10 Laporan

Valuasi persediaan per warehouse/SKU per periode, riwayat average cost, COGS per order/SKU/periode, dan rekonsiliasi valuasi vs GL (R-10).
