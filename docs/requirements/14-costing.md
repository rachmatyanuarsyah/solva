# Kebutuhan 3.1.14 Costing (Perpetual WAC)
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Costing (Perpetual WAC)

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
   - Jika `out_qty < quantity_on_hand`: `out_value = ROUND(out_qty × average_cost, 4)`.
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
- Reversal transaksi **masuk** hanya diizinkan bila sejak transaksi itu tidak ada movement keluar dari pool yang sama dan `quantity_available` ≥ qty yang dibalik; selain itu `REVERSAL_NOT_ALLOWED` dan koreksi lewat adjustment.
- Reversal goods receipt yang sudah ditagih ditolak; bill harus di-void atau dibuat retur supplier.
- Dokumen saldo awal hanya dapat dibalik seluruhnya, dan hanya sebelum ada transaksi operasional (3.1.16).

##### 3.1.14.7 Cost snapshot dan COGS

Estimasi cost per line saat `PLACED` (3.1.5.5). Saat handover, `cost_snapshots` jenis `ACTUAL` per line berisi qty, unit cost, nilai issue, serta referensi movement dan cost ledger; COGS diakui dari nilai ini dan tidak pernah berubah.

##### 3.1.14.8 Tanggal posting dan periode (ADR-017)

- Setiap posting menyimpan `document_date`, `occurred_at`, `posted_at` (waktu server), dan `effective_period_id`.
- **Aturan umum:** `effective_period_id` = periode dari `posted_at`. Backdating dilarang.
- **Pengecualian 1 — saldo awal:** dokumen saldo awal diposting ke periode tanggal cut-over (3.1.16).
- **Pengecualian 2 — cut-off periode:** stock opname `POSTED` dan goods receipt boleh diposting ke periode sebelumnya **hanya jika** periode itu berstatus `CLOSING`, oleh user dengan permission `inventory.post_to_closing_period`, dengan `document_date` di dalam periode tersebut.
- Average cost selalu dihitung menurut **urutan posting**, bukan urutan tanggal. Akibatnya posting cut-off memakai dan memengaruhi average cost terkini; laporan valuasi per periode memakai `effective_period_id`. Perilaku ini disengaja dan termasuk cakupan review akuntan (3.1.15.11).
- Jurnal untuk posting cut-off memakai periode yang sama, sehingga R-10 per periode tetap seimbang.

##### 3.1.14.9 Landed cost [R2]

- Jenis biaya yang dikapitalisasi: `landed_cost.capitalizable_cost_types`. Biaya lain adalah beban periode.
- Dasar alokasi ke baris receipt: `landed_cost.allocation_basis` (default `VALUE`; OD-05).
- Saat posting, untuk setiap baris receipt dengan bagian biaya `A`: `r = MIN(1, quantity_on_hand pool / qty_base baris receipt)`; bagian persediaan `= ROUND(A × r, 4)` sebagai entri cost ledger value-only; sisanya ke `COGS_LANDED_COST_ADJUSTMENT`. Bila on-hand = 0, seluruhnya ke `COGS_LANDED_COST_ADJUSTMENT`.

##### 3.1.14.10 Laporan

Valuasi persediaan per warehouse/SKU per periode, riwayat average cost, COGS per order/SKU/periode, dan rekonsiliasi valuasi vs GL (R-10).
