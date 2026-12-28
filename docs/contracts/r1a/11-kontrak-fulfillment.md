# Kontrak R1a — 11 Fulfillment, handover, dan pengiriman (S7)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.10](../../requirements/10-fulfillment-pengiriman.md), [3.1.8.1–3.1.8.2](../../requirements/08-order.md), [3.1.3](../../requirements/03-storefront-customer.md), [3.1.12.4–3.1.12.5](../../requirements/12-inventory.md), [3.1.14.3, 3.1.14.7](../../requirements/14-costing.md), [3.1.15.4 P-02/P-03, 3.1.15.9](../../requirements/15-akuntansi.md), [3.1.7.6](../../requirements/07-pajak.md), [parameters](../../requirements/parameters.md), [architecture 7.4, 7.7.3](../../architecture.md), [ADR-013](../../adr/README.md), kontrak [`04`](04-erd-inventory.md), [`06`](06-erd-akuntansi.md), [`08`](08-erd-storefront.md), [`09`](09-kontrak-checkout.md), [`10`](10-kontrak-pembayaran.md). FR: FR-059 (sisa), FR-074, FR-075, FR-078 (sisa), FR-104–FR-106 (issue), FR-108; S7b (§8): FR-062, FR-076, FR-077, FR-079 (sebagian). Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **draf kontrak S7** (PR docs #171). Keputusan pemilik produk 2026-12-24:
>
> - DEC-R1A-38: S7 dipecah S7a (fulfillment sampai handover) dan S7b (shipment, `DELIVERED` otomatis, `COMPLETED` otomatis). Tagihan kurir dan penutupan titipan ongkir (FR-080, P-09, P-15) pindah ke S8 bersama supplier dan bill (§0).
> - DEC-R1A-39: alokasi gudang berprioritas (FR-075, `fulfillment.warehouse_priority`) dibangun di S7a (§3).
> - DEC-R1A-40: handover sebagian lewat **pemecahan fulfillment**; setiap fulfillment di-handover utuh (§4.3).
> - DEC-R1A-41: `PICKING` dan `PACKED` boleh dilewati; handover boleh dari `ALLOCATED`, `PICKING`, atau `PACKED` (§2.1).
> - DEC-R1A-42: fulfillment dibuat otomatis dalam transaksi yang sama saat order `CONFIRMED`, satu per gudang reservasi (§4.2).
> - DEC-R1A-43: tabel §9, arah modul Order → Fulfillment (perubahan architecture 7.4, DEF-R1A-87), dan edge `CANCELLED` DEF-R1A-88 disetujui setelah review independen PR #171.
> - DEC-R1A-44: lokasi asal stok handover: satu lokasi per baris, lokasi default dulu (§5 butir 4, #178).
> - DEC-R1A-45: `track_inventory` dikunci selama SKU ada di order yang belum selesai (`01` INV-C1, #181).
>
> S7b (§8) dirinci 2026-12-25 dengan keputusan pemilik produk:
>
> - DEC-R1A-46: satu shipment aktif per fulfillment; beberapa paket = beberapa fulfillment (§8.1).
> - DEC-R1A-47: setelah `FAILED` boleh dibuat shipment pengganti; order menunggu pengganti itu terkirim (§8.3, §8.6).
> - DEC-R1A-48: `RETURN_TO_SENDER` di R1a hanya dicatat; stok dan refund menunggu retur R1b (§8.3).
> - DEC-R1A-49: operator gudang melihat nama, telepon, dan alamat lengkap untuk order di gudangnya selama proses kirim, dengan audit per pembukaan (§8.5).
> - DEC-R1A-50: baris S7b di §9 disetujui: daftar kurir, `FAILED → RETURN_TO_SENDER`, `COMPLETED` tidak mundur.

## 0. Lingkup

| Bagian | S7a | S7b | S8 |
|---|---|---|---|
| Alokasi gudang berprioritas saat reservasi (checkout, order manual, late payment) dan ketersediaan storefront sesuai prioritas | ✔ | | |
| Fulfillment per gudang: buat, alokasikan, pecah, picking/packing, exception | ✔ | | |
| Handover: issue WAC + konsumsi reservasi, `cost_snapshots` `ACTUAL`, sales invoice, P-02, P-03 | ✔ | | |
| Pembatalan per line/qty sebelum handover (FR-059, DEF-R1A-68) | ✔ | | |
| Status order `IN_FULFILLMENT`, `PARTIALLY_FULFILLED`, `FULFILLED` | ✔ | | |
| Layar fulfillment, prioritas gudang, invoice di detail pesanan | ✔ | | |
| Shipment, resi manual, state machine, `DELIVERED` `ASSUMED` otomatis | | ✔ | |
| `COMPLETED` otomatis (FR-062, DEF-R1A-69); pickup setelah handover | | ✔ | |
| Notifikasi customer pesanan dikirim; alamat lengkap untuk scope gudang | | ✔ | |
| Tagihan kurir, pembayaran, penutupan titipan (S-02, S-05, S-06; P-09, P-15) | | | ✔ |

S7b dirinci di §8.

Di luar R1a: retur (3.1.11, R1b), PPN di invoice (`tax.vat`, R1b, DEF-R1A-66), transfer antar gudang (R1b), RajaOngkir (R3).

## 1. Batas modul dan urutan lock

### 1.1 Arah panggilan (architecture 7.4, DEF-R1A-87)

7.4 membolehkan Fulfillment memanggil Inventory, Costing, Accounting, dan Order memanggil Pricing, Tax, Inventory, Payment. Fulfillment perlu mengubah status order, dan order perlu membuat/membatalkan fulfillment; panggilan dua arah akan membentuk siklus. Kontrak ini memakai **satu arah: Order → Fulfillment** (perubahan 7.4 di PR ini, DEF-R1A-87):

- **Order mengorkestrasi** setiap use case yang mengubah status order: konfirmasi (membuat fulfillment), `fulfillment.allocate`, `fulfillment.handOver`, `order.cancelLines`, `order.cancel`. Procedure `fulfillment.*` di router memanggil application service di modul Order (`order/fulfillment-flow.ts`), yang mengunci order, memanggil service Fulfillment, lalu mengubah status order sendiri.
- **Fulfillment tidak memanggil Order.** Data order yang dibutuhkan (line, qty, `line_net_amount`, harga, deskripsi, ongkir, prioritas gudang) diteruskan sebagai input oleh orkestrator.
- Procedure yang tidak mengubah status order (`startPicking`, `markPacked`, exception, `split`) juga lewat orkestrator Order, karena §1.2 mewajibkan order dikunci lebih dulu dan Fulfillment tidak boleh membaca `orders`; orkestrator hanya mengunci order dan meneruskan ke service Fulfillment. Bacaan (`fulfillment.list`/`get`) juga lewat Order karena menampilkan nomor order dan deskripsi line (milik Order).

| Modul | Pemilik tabel | Service yang dipanggil di S7a |
|---|---|---|
| Order | `orders`, `order_lines`, `order_status_history` | Orkestrator (di atas) |
| Fulfillment | `fulfillments`, `fulfillment_lines`, `fulfillment_events` | `createFulfillments`, `allocate`, `prepareHandover`/`completeHandover`, `cancelQty`, `split`, transisi kerja |
| Inventory | reservasi, posting | `allocateReservations`, `releaseReservationQty`, `postInventory` (`ISSUE`) |
| Costing (kode di `packages/domain/src/inventory`) | `cost_snapshots` | `recordCostSnapshots` |
| Accounting | `sales_invoices`, `sales_invoice_lines`, jurnal | `issueSalesInvoice` (nomor + P-02), port jurnal inventory (P-03) |
| Payment | `payments`, `refunds` | `requestRefund` (`REQUESTED`), `getPaymentStatus` (dipanggil Order) |

### 1.2 Urutan lock satu transaksi (perluasan `10` §1, `04` §5.3, `06` §5.3)

1. `orders` (`FOR UPDATE`) — **setiap** mutation fulfillment mengunci order lebih dulu, termasuk yang tidak mengubah status order.
2. `fulfillments` milik order, urut `id` (`FOR UPDATE`), lalu `fulfillment_lines`.
3. `payments` (`FOR UPDATE`).
4. Periode (`FOR SHARE`) dan `assertPolicyApproved`.
5. Inventory sesuai mesin `04` §5.3: gudang `FOR SHARE` → lokasi `ACTIVE` gudang itu `FOR SHARE` → SKU → `inventory_balances` → `inventory_cost_balances` (urut `(warehouse_id, sku_id)`) → `inventory_reservations` (urut `id`).
6. Mapping akun **semua** purpose transaksi sekaligus (P-02 `CUSTOMER_DEPOSIT`, `SALES_REVENUE`, `ROUNDING_DIFFERENCE`; P-03 `COGS`, `INVENTORY` per gudang) lewat `lockJournalMappings`, sebelum counter jurnal pertama.
7. Counter dokumen (`document_sequences`, `journal_number_counters`).

## 2. Data (migration `0021_fulfillment`)

### 2.1 `fulfillments`

| Kolom | Aturan |
|---|---|
| `id`, `tenant_id`, `company_id` | PK + `UNIQUE (tenant_id, company_id, id)` |
| `order_id` | FK komposit ke `orders` |
| `warehouse_id` | FK komposit; `PHYSICAL` (trigger) |
| `fulfillment_number` | `FUL-{YYYY}-{6 digit}` dari `document_sequences` (`doc_type = 'FULFILLMENT'`, `period_key` = tahun pembuatan, zona waktu company); unik per company; boleh berlubang |
| `status` | `PENDING`, `ALLOCATED`, `PICKING`, `PACKED`, `HANDED_OVER`, `EXCEPTION`, `CANCELLED` |
| `split_from_id` | NULL; fulfillment asal bila dibuat lewat pemecahan (§4.3) |
| `exception_reason` | wajib saat `EXCEPTION` (3–500 karakter), NULL di status lain |
| `handed_over_at`, `handed_over_by` | Diisi saat `HANDED_OVER` |
| `inventory_posting_id` | NULL; posting `ISSUE` handover (NULL bila semua baris tanpa stok) |
| `sales_invoice_id` | NULL; invoice handover |
| `created_by`, `created_at`, `updated_at` | L-10; **setiap** perubahan fulfillment atau barisnya menaikkan `updated_at` (dipakai `expectedUpdatedAt`) |

Partial unique `fulfillments_auto_uq (tenant_id, company_id, order_id, warehouse_id) WHERE split_from_id IS NULL` (idempotensi pembuatan otomatis §4.2).

Penjaga transisi (trigger `fulfillments_transition`), pola sama dengan `orders`/`payments` (`10` §2.6):

| Dari | Ke |
|---|---|
| `PENDING` | `ALLOCATED`, `CANCELLED` |
| `ALLOCATED` | `PICKING`, `HANDED_OVER` (DEC-R1A-41), `CANCELLED` |
| `PICKING` | `PACKED`, `HANDED_OVER`, `EXCEPTION`, `CANCELLED` |
| `PACKED` | `HANDED_OVER`, `EXCEPTION`, `CANCELLED` |
| `EXCEPTION` | `PICKING`, `PACKED`, `CANCELLED` |

`HANDED_OVER` dan `CANCELLED` terminal. `CANCELLED` dari `ALLOCATED`/`PICKING`/`PACKED` (3.1.10.1 hanya menggambar dari `PENDING` dan `EXCEPTION`) terjadi hanya lewat pembatalan qty order (§6), karena 3.1.8.2 membolehkan pembatalan qty yang belum handover (DEF-R1A-88). `inventory_posting_id`, `sales_invoice_id`, `handed_over_*` hanya boleh diisi bersamaan dengan transisi ke `HANDED_OVER` dan tidak berubah sesudahnya.

### 2.2 `fulfillment_lines`

`id`, `tenant_id`, `company_id`, `fulfillment_id`, `order_line_id` (FK komposit), `sku_id`, `qty` (`NUMERIC(20,6)`, > 0), `qty_cancelled` (≥ 0, ≤ `qty`, hanya naik), `reservation_id` NULL (reservasi `ORDER_LINE` yang dikonsumsi; NULL untuk SKU tanpa `track_inventory`), `created_at`, `updated_at`. `UNIQUE (fulfillment_id, order_line_id)`. Gudang baris = `fulfillments.warehouse_id`.

- Qty efektif = `qty − qty_cancelled`. `qty` hanya berubah lewat pemecahan (§4.3); setelah `HANDED_OVER`/`CANCELLED` baris immutable (trigger).
- **Invariant Q** (diperiksa service setiap mutation, diuji [K]): untuk order yang bukan `CANCELLED`, per order line: Σ qty efektif semua fulfillment non-`CANCELLED` (termasuk `HANDED_OVER`) = `order_lines.qty − order_lines.qty_cancelled`.
- **Invariant R** (diperiksa saat handover dan pembatalan; gagal → `CONFLICT`, `details.reason = 'RESERVATION_MISMATCH'`): per reservasi `R`, Σ qty efektif baris fulfillment non-terminal yang menunjuk `R` = `R.quantity_remaining`.

### 2.3 `fulfillment_events` (append-only)

`id`, `tenant_id`, `company_id`, `fulfillment_id`, `from_status`, `to_status` (NULL untuk peristiwa tanpa transisi, mis. pecah/batal qty), `event_type` (`STATUS`, `SPLIT`, `QTY_CANCELLED`), `actor_type` (`USER`/`SYSTEM`), `actor_id`, `reason`, `data jsonb`, `occurred_at`. Riwayat yang ditampilkan di layar.

### 2.4 `order_lines` dan `orders`

- Kolom baru `order_lines.qty_cancelled NUMERIC(20,6) NOT NULL DEFAULT 0` (≥ 0, ≤ `qty`). `order_lines_immutable` mendapat daftar kolom yang boleh berubah: hanya `qty_cancelled`, dan hanya naik; `GRANT UPDATE (qty_cancelled) ON order_lines TO app_rw`; daftar schema lint diperbarui.
- `order.cancel` penuh tidak mengisi `qty_cancelled` (Invariant Q dikecualikan untuk order `CANCELLED`).
- `order_lines.warehouse_id` tetap gudang reservasi **pertama** saat `PLACED` (estimasi cost FR-042 memakai gudang ini walaupun line dipecah ke beberapa gudang). Setelah late payment atau pemecahan, sumber kebenaran gudang adalah reservasi dan fulfillment.
- `orders_transition` ditambah: `CONFIRMED → IN_FULFILLMENT`, `IN_FULFILLMENT → PARTIALLY_FULFILLED`, `IN_FULFILLMENT → FULFILLED`, `IN_FULFILLMENT → CANCELLED`, `PARTIALLY_FULFILLED → FULFILLED`. `IN_FULFILLMENT → CANCELLED` (3.1.8.1 hanya `PLACED`/`CONFIRMED`) mengikuti 3.1.8.2 untuk pembatalan semua qty sebelum handover (DEF-R1A-88).

### 2.5 `cost_snapshots` (Costing, append-only)

`id`, `tenant_id`, `company_id`, `snapshot_type` (`ACTUAL`; estimasi tetap di `order_lines.estimated_unit_cost`), `order_line_id`, `fulfillment_line_id`, `warehouse_id`, `sku_id`, `qty`, `unit_cost` (`NUMERIC(24,8)`), `issue_value` (`NUMERIC(19,4)`, = nilai absolut movement), `inventory_movement_id`, `cost_ledger_id`, `created_at`. `UNIQUE (fulfillment_line_id)`. `unit_cost = ROUND(issue_value / qty, 8)` (informasi); COGS memakai `issue_value` apa adanya (3.1.14.4, 3.1.14.7).

### 2.6 `sales_invoices`, `sales_invoice_lines` (Accounting, append-only) dan pembagian nilai

`sales_invoices`: `id`, `tenant_id`, `company_id`, `invoice_number` (`INV-{YYYY}-{6 digit}`, `doc_type = 'INVOICE'` yang sudah di-seed provisioning; `period_key` invoice memakai tahun `invoice_date`, sama dengan `SO-`), `order_id`, `fulfillment_id` (unik), `invoice_date` (tanggal handover, zona waktu company), `subtotal_net`, `tax_amount` (0 di R1a), `shipping_reimbursement`, `rounding_settlement`, `total`, `journal_entry_id` (P-02, NULL bila tanpa dampak GL), `created_by`, `created_at`.

`sales_invoice_lines`: `id`, `tenant_id`, `company_id`, `sales_invoice_id`, `order_line_id`, `fulfillment_line_id` NULL, `sku_id` NULL, `description` (snapshot nama), `qty`, `unit_price`, `line_net_amount`, `tax_amount`, `line_kind` (`GOODS`, `SHIPPING_REIMBURSEMENT`). FK komposit dan RLS seperti tabel lain.

**Pembagian nilai kumulatif per order line** (dipakai invoice §5 dan refund §6, supaya total tepat dan tidak ada pecahan yang dihitung dua kali):

- `porsi(n) = ROUND(line_net_amount × n / qty_line, 4)` untuk qty kumulatif `n`.
- Setiap peristiwa qty pada line — handover baris atau pembatalan qty — diberi qty kumulatif berurutan (urutan commit; dikunci lewat order `FOR UPDATE`). Nilai peristiwa = `porsi(sesudah) − porsi(sebelum)`. Qty kumulatif = Σ qty handover sebelumnya + Σ qty batal sebelumnya pada line itu.
- Jumlah semua peristiwa line = `line_net_amount` tepat.

**Baris "Penggantian ongkos kirim"** (`SHIPPING_REIMBURSEMENT`, 3.1.10.5) hanya di invoice pertama order, sebesar `orders.shipping_amount`; di luar pendapatan dan tanpa jurnal (sudah di `SHIPPING_PASS_THROUGH` sejak P-01). Bila ongkir sudah direfund (§6, seluruh sisa batal), tidak ada invoice lagi.

**Selisih pembulatan tagihan (DEF-R1A-74):** `amount_due` dibulatkan ke atas (DEC-R1A-33) dan refund batal qty memakai `ceil` (§6), jadi deposit barang order bisa bersisa positif atau negatif < Rp1 setelah semua qty di-invoice atau dibatalkan. Sisa = Σ porsi barang (`CUSTOMER_DEPOSIT`) P-01 order − Σ P-02 order − Σ refund `REQUESTED`/disetujui untuk barang (bukan ongkir, bukan `OVERPAYMENT`). Penyelesaiannya:

- order ditutup oleh **handover** (invoice terakhir membuat order `FULFILLED`): jurnal P-02 invoice itu memuat penyeimbang `ROUNDING_DIFFERENCE` sebesar sisa (`rounding_settlement`, bertanda), sehingga deposit barang order = 0 setelah semua refund diposting;
- order ditutup oleh **pembatalan** (order `CANCELLED`, atau `FULFILLED` karena sisa qty terakhir dibatalkan): tidak ada invoice baru; sisa diselesaikan S9 di jurnal P-04 refund terakhir order (aturan dirinci di kontrak S9).

|sisa| ≥ Rp1 → `INTERNAL_ERROR` `ROUNDING_EXCEEDED` (`06` §5 butir 6).

Invoice tidak pernah diedit atau dihapus; koreksi lewat retur/credit note (R1b).

### 2.7 Prioritas gudang (`fulfillment.warehouse_priority`)

- Disimpan di `config_parameters` per storefront (`storefront_id` terisi), tipe `JSON` array UUID; tanpa baris = default (gudang default company). Ini penyimpanan nilai parameter pertama di level storefront; aturan umum penyimpanan parameter company tetap DEF-R1A-48.
- Procedure `fulfillment.warehousePriority.get` (`config.read`) dan `fulfillment.warehousePriority.set` (`config.manage`, `expectedVersion`, idempotency): validasi saat disimpan — gudang milik company, `PHYSICAL`, `is_sellable`, `ACTIVE`, tanpa duplikat, 1–20 entri (§9), atau daftar kosong = kembali ke default, disimpan sebagai `[]` (baris tidak dihapus, supaya versi terus naik dan versi lama tidak pernah berlaku lagi). Penyimpanan compare-and-set: versi 0 → insert baru (sudah ada → `CONFLICT` `STALE_SETTING`); selain itu update hanya bila versi sama. Daftar sama dengan yang tersimpan → tanpa versi baru, audit, atau event. Nilai divalidasi oleh service ini, bukan definisi parameter di DB (definisi lama `STRING` tetap aman sampai seed registry berikutnya). Audit `config.parameter.updated` (before/after daftar id). Event `config.parameter_changed` (katalog 7.7.3) → worker menginvalidasi cache HTML storefront (consumer saat ini membersihkan cache semua storefront; `08` §5).
- Saat dipakai (§3), gudang yang tidak lagi memenuhi syarat dilewati. Bila **semua** terlewati, dipakai gudang default company; bila tidak ada gudang sellable sama sekali → checkout dan `order.place` ditolak `INTEGRATION_NOT_CONFIGURED` (toko belum siap, `09` §3.2 butir 11), late payment → refund `LATE_PAYMENT_UNRESERVABLE` (`10` §6.2), dan ketersediaan `OutOfStock`.

### 2.8 Grant dan keamanan

RLS company + FK komposit untuk semua tabel baru. `app_rw`: `SELECT, INSERT` untuk tabel append-only (`fulfillment_events`, `cost_snapshots`, `sales_invoices`, `sales_invoice_lines`); `SELECT, INSERT, UPDATE` untuk `fulfillments`, `fulfillment_lines`; `UPDATE (qty_cancelled)` untuk `order_lines`. Penjaga di atas lewat trigger. Tanpa `BYPASSRLS` atau `SECURITY DEFINER` baru. `refunds_reason_ck` ditambah `LINE_CANCELLED`; `refunds_source_ck` dan `refunds_closing_uq` tidak berubah (`LINE_CANCELLED` bukan refund penutup). `document_sequences` `FULFILLMENT` di-seed provisioning dan backfill company yang ada.

## 3. Alokasi gudang dan ketersediaan (FR-075, 3.1.10.2, 3.1.3, DEC-R1A-39)

`resolveSellableWarehouses(tx, prioritas)` lalu `allocateReservations(tx, scope, { sourceType, warehouseIds, expiresAt, lines: [{ sourceId, skuId, qty }] })` → `{ refs, firstWarehouse }` di modul Inventory (nilai parameter dibaca lewat service registry), dipakai `order.checkout`, `order.place` (manual), dan late payment (`10` §6.2):

1. Daftar gudang efektif = parameter storefront difilter syarat §2.7 (fallback §2.7).
2. Lock sesuai `04` §5.3 untuk **semua** kandidat `(gudang, SKU)` sekaligus: gudang `FOR SHARE` (syarat §2.7 diperiksa ulang di bawah lock; gudang yang berubah status dilewati) → SKU → `inventory_balances` `FOR UPDATE` urut `(warehouse_id, sku_id)`. Lalu rencana dihitung di memori, lalu reservasi di-insert lewat jalur insert `reserve` (tanpa lock ulang).
3. Per line ber-stok, urut `line_no`: gudang pertama dengan `quantity_available` ≥ qty line → satu reservasi. Tidak ada → qty dipecah mengikuti urutan prioritas (`min(sisa, available)` per gudang, available dikurangi rencana line sebelumnya). Total tidak cukup → `INSUFFICIENT_STOCK` untuk seluruh panggilan (atomik, FR-090), dengan `details.skuId` (SKU pertama yang kurang), sama dengan perilaku checkout sebelum S7a. `details.unsellableSkuIds` tetap hanya untuk SKU yang tidak dapat dijual (`09`).
4. Checkout dan order manual memanggil alokasi **sebelum** insert `order_lines` (id line dibuat lebih dulu), supaya `warehouse_id` (gudang pertama line) dan `estimated_unit_cost` ditulis sekali saat insert (`order_lines` immutable). Late payment tidak mengubah `order_lines`.

**Ketersediaan storefront** (menutup DEF-R1A-51): `08` §4.3 berubah dari "gudang default" menjadi "ada gudang di daftar efektif storefront (langkah 1) dengan `quantity_available > 0`" (pool negatif tidak menutupi stok gudang lain, sama seperti alokasi), sehingga yang tampil tersedia sama dengan yang dapat dialokasikan. `getAvailability` menerima daftar gudang; cache HTML diinvalidasi saat parameter berubah (§2.7).

## 4. Fulfillment

### 4.1 Procedure admin

| Procedure | Permission | Aturan |
|---|---|---|
| `fulfillment.list` | `fulfillment.read` | Filter status, gudang, awalan nomor order, atau `orderId`; kursor. Scope gudang (`W`) hanya gudangnya. Item memuat kode dan nama gudang serta invoice (nomor; nilai dan ongkir dengan aturan nilai `fulfillment.get`) |
| `fulfillment.get` | `fulfillment.read` | Header, baris (SKU, qty, qty batal), riwayat, nomor invoice. Nilai invoice dan COGS hanya untuk scope company (`T`/`C`) dan `inventory.cost.read`, sama dengan aturan total `09` §3.2 |
| `fulfillment.allocate` | `fulfillment.allocate` | `PENDING → ALLOCATED`; order `CONFIRMED → IN_FULFILLMENT` pada fulfillment pertama |
| `fulfillment.split` | `fulfillment.allocate` | §4.3 |
| `fulfillment.startPicking` | `fulfillment.pack` | `ALLOCATED → PICKING` |
| `fulfillment.markPacked` | `fulfillment.pack` | `PICKING → PACKED` |
| `fulfillment.markException` | `fulfillment.pack` | `PICKING`/`PACKED → EXCEPTION`, alasan 3–500 |
| `fulfillment.resolveException` | `fulfillment.pack` | `EXCEPTION → PICKING`/`PACKED` |
| `fulfillment.handOver` | `fulfillment.handOver` | §5 |
| `fulfillment.warehousePriority.get/set` | `config.read` / `config.manage` | §2.7 |
| `order.cancelLines` | `order.cancel` | §6 |
| `order.cancelLinesPreview` | `order.cancel` | §6, bacaan |

- Semua mutation: `idempotencyKey`; mutation fulfillment membawa `expectedUpdatedAt` fulfillment (`CONFLICT`, `details.reason = 'STALE_FULFILLMENT'`); permission sebelum validasi; scope gudang dari gudang fulfillment (P-05; di luar himpunan → `NOT_FOUND`).
- Status lain → `INVALID_STATE_TRANSITION` `details.reason = 'FULFILLMENT_STATE'`. Pelanggaran Invariant Q setelah mutation → `CONFLICT` `details.reason = 'FULFILLMENT_QTY_MISMATCH'` (transaksi batal). Riwayat order untuk `CONFIRMED → IN_FULFILLMENT` memakai alasan `FULFILLMENT_ALLOCATED`. Order `CANCELLED` → `INVALID_STATE_TRANSITION` `details.reason = 'ORDER_NOT_FULFILLABLE'` (kode api.md 10.3 yang ada).
- Event outbox (semua sudah ada di katalog 7.7.3, tanpa PII): `fulfillment.handed_over` (`{fulfillmentId, orderId, invoiceId}`), `order.fulfilled`, `order.lines_cancelled`. Alokasi dan pemecahan tidak menerbitkan event.
- **Scope gudang untuk order** (`09` §3.2): `order.list`/`order.get` untuk `W` mencocokkan `order_lines.warehouse_id` **atau** `fulfillments.warehouse_id` di gudangnya, dan `hiddenLineCount` dihitung dari baris fulfillment gudang lain. Order yang seluruhnya tanpa stok terlihat lewat fulfillment-nya. Line terlihat bila gudang reservasi pertamanya atau salah satu fulfillment-nya di gudang pemanggil; selebihnya dihitung di `hiddenLineCount`. Filter daftarnya memakai potongan SQL milik modul Fulfillment (`orderInWarehousesSql`) di dalam kueri Order, supaya paginasi tetap satu kueri; ini satu-satunya pengecualian aturan query antarmodul (architecture 7.4) di S7a.

### 4.2 Pembuatan otomatis (DEC-R1A-42)

Orkestrator konfirmasi Order (`confirmOrderInTx`: receipt lunas `10` §5 dan late payment `10` §6.2) memanggil `createFulfillments(tx, { orderId, reservations, untrackedLines, defaultWarehouseId })` dalam transaksi yang sama:

- satu fulfillment `PENDING` per gudang reservasi aktif order; baris = reservasi `ORDER_LINE` gudang itu (`qty` = `quantity_remaining`, `reservation_id` terisi);
- baris SKU tanpa `track_inventory` masuk fulfillment pertama yang sudah dibuat (urut prioritas gudang) yang gudangnya masih di daftar efektif (bila tidak ada, fulfillment pertama); bila order seluruhnya tanpa stok → satu fulfillment di gudang pertama daftar efektif storefront (§2.7). Uang sudah diterima, jadi bila daftar efektif kosong saat konfirmasi (semua gudang jadi tidak sellable setelah order ditempatkan) dipakai gudang `PHYSICAL` `ACTIVE` mana pun (default dulu); tidak ada sama sekali → `INTEGRATION_NOT_CONFIGURED`. Late payment tanpa gudang sellable, termasuk order tanpa stok, tidak dipulihkan dan direfund (`10` §6.2);
- Invariant Q diperiksa setelah pembuatan dan setelah setiap mutation fulfillment (line ber-stok tanpa reservasi aktif → `CONFLICT` `FULFILLMENT_QTY_MISMATCH`);
- idempotent lewat `fulfillments_auto_uq`: order yang sudah punya fulfillment tidak dibuatkan lagi;
- tanpa notifikasi; antrean menampilkan `PENDING`.

### 4.3 Pemecahan (DEC-R1A-40)

`fulfillment.split({ fulfillmentId, expectedUpdatedAt, lines: [{ fulfillmentLineId, qty }], idempotencyKey })`, status `PENDING`, `ALLOCATED`, atau `EXCEPTION` (kekurangan barang ditemukan saat picking: pecah, serahkan yang ada, batalkan atau tunggu sisanya):

- qty pindah desimal ≤ 6 digit, 0 < qty < qty efektif baris; minimal satu baris; tidak boleh memindahkan seluruh fulfillment;
- fulfillment baru `PENDING`, gudang sama, `split_from_id` = asal; fulfillment asal yang `EXCEPTION` tetap `EXCEPTION`;
- reservasi tidak dipecah: baris baru menunjuk reservasi yang sama, dan konsumsi saat handover per baris (Invariant R tetap terjaga);
- `fulfillment_events` `SPLIT` di keduanya; `updated_at` keduanya naik.

## 5. Handover (`fulfillment.handOver`, ADR-013)

Input: `fulfillmentId`, `expectedUpdatedAt`, `idempotencyKey`. Satu transaksi posting (3.1.12.4), urutan lock §1.2:

1. Orkestrator Order mengunci order lalu fulfillment-fulfillment order; fulfillment harus `ALLOCATED`/`PICKING`/`PACKED`; order `IN_FULFILLMENT` atau `PARTIALLY_FULFILLED` (cukup status order: tidak memeriksa status payment, karena payment bisa `PARTIALLY_REFUNDED` setelah refund batal qty diproses S9).
2. Invariant R untuk reservasi baris fulfillment ini; gagal → `CONFLICT RESERVATION_MISMATCH`.
3. Periode `CURRENT` (ADR-017) dan `assertPolicyApproved` (3.1.15.11) sebelum lock pool.
4. Posting inventory `ISSUE` (`sourceType = 'FULFILLMENT'`, `sourceId` = fulfillment, `idempotencyKey = 'FUL_HO:' || id`), satu baris `ISSUE_OUT` per baris ber-stok dengan qty efektif dan `consumeReservationId`; nilai rumus issue 3.1.14.3. Mesin wajib menolak bila qty baris > `quantity_remaining` reservasi (`RESERVATION_MISMATCH`), bukan mengambil sisanya dari stok bebas. Stok fisik kurang → `INSUFFICIENT_STOCK`, seluruh transaksi batal.
   **Lokasi asal (DEC-R1A-44):** baris dikirim tanpa `locationId`; mesin memilih satu lokasi per baris setelah cek reservasi dan stok gudang lolos (`04` §5.3 butir 7). Lokasi default gudang dipakai bila on-hand-nya ≥ qty baris; selain itu lokasi `ACTIVE` lain di gudang yang sama dengan on-hand ≥ qty baris, urut kode. Stok gudang cukup tetapi tidak ada satu lokasi yang cukup → `INSUFFICIENT_STOCK`, `details.reason = 'NO_SINGLE_LOCATION'`; staf memecah fulfillment (§4.3; dari `PICKING`/`PACKED` tandai `EXCEPTION` lebih dulu), atau mengonsolidasikan stok lewat adjustment. Bila stok gudang habis direservasi, baris masuk harus mendahului baris keluar di dokumen adjustment yang sama.
5. Port jurnal inventory (`04` §5.2) menerima `ISSUE`: **satu jurnal P-03 per handover** (sumber `(INVENTORY_POSTING, postingId, P-03)`), baris `COGS` debit dan `INVENTORY` kredit per gudang (dimensi override gudang), nilai = Σ `value_delta`; `inventory_posting_gl_links` seperti P-12/P-13.
6. `cost_snapshots` `ACTUAL` per baris ber-stok dari movement + cost ledger hasil posting.
7. Sales invoice §2.6 dan **P-02** (`sourceType = 'SALES_INVOICE'`, `sourceId` = invoice): `CUSTOMER_DEPOSIT` debit, `SALES_REVENUE` kredit sebesar Σ nilai baris barang (pembagian kumulatif); ditambah `rounding_settlement` bila invoice ini menutup order (§2.6). Mode kode unik R1a hanya `NONE`, jadi baris `UNIQUE_CODE_CLEARING`/`PAYMENT_UNIQUE_CODE_INCOME` tidak muncul. Total nol → invoice tetap dibuat, jurnal dilewati (`NO_GL_IMPACT`).
8. Fulfillment `HANDED_OVER`; order → `PARTIALLY_FULFILLED` bila masih ada qty efektif belum handover, selain itu `FULFILLED` (+ `order.fulfilled`).
9. Audit `fulfillment.handed_over`; event outbox §4.1.

Replay kunci yang sama → hasil asal. Output: `{ fulfillmentId, status, invoiceId, invoiceNumber, orderStatus, cogs }` (`cogs` hanya untuk scope company dengan `inventory.cost.read`, selain itu `null`).

Gudang yang dinonaktifkan setelah fulfillment dibuat: handover baris ber-stok ditolak mesin inventory (gudang tidak `ACTIVE`); fulfillment yang hanya berisi SKU tanpa stok tetap dapat di-handover (tidak ada movement).

## 6. Pembatalan per line/qty (FR-059, 3.1.8.2, DEF-R1A-68)

`order.cancelLines({ orderId, expectedUpdatedAt, lines: [{ orderLineId, qty }], reason, idempotencyKey })`, permission `order.cancel`, order `CONFIRMED`/`IN_FULFILLMENT`/`PARTIALLY_FULFILLED` (`PARTIALLY_FULFILLED` tidak tertulis di tabel 3.1.8.2, tetapi aturannya "qty yang belum handover" berlaku sama). `expectedUpdatedAt` = `orders.updated_at`; setiap perubahan fulfillment order menaikkan `orders.updated_at`.

- qty batal desimal ≤ 6 digit, > 0, ≤ qty efektif line di fulfillment yang belum `HANDED_OVER`; selebihnya → `VALIDATION_FAILED` `details.reason = 'QTY_ALREADY_HANDED_OVER'` (retur, R1b);
- qty dikurangkan dari fulfillment belum-handover milik line itu, urut gudang prioritas **terakhir** lebih dulu (§9), lalu `fulfillment_number` terbaru; fulfillment yang qty efektifnya habis → `CANCELLED`; setiap fulfillment yang tersentuh naik `updated_at` (handover yang menyiapkan versi lama mendapat `STALE_FULFILLMENT`);
- reservasi terkait dilepas sebagian lewat `releaseReservationQty(id, qty)` (`UPDATE … SET quantity_released = quantity_released + :qty WHERE status = 'ACTIVE' AND quantity_remaining >= :qty`, status `CLOSED` saat sisa 0; 3.1.12.5 butir 5); Invariant R diperiksa sesudahnya;
- `order_lines.qty_cancelled` naik;
- **refund** `REQUESTED` alasan `LINE_CANCELLED`: nilai barang = pembagian kumulatif §2.6 untuk qty batal (termasuk PPN bila nanti aktif). Refund = `ceil(Σ nilai barang batal kumulatif order) − Σ refund LINE_CANCELLED sebelumnya`, dibatasi `amount_received − refund aktif`; hasil 0 → tidak ada refund. Idempotensi refund hanya lewat kunci procedure (tanpa indeks unik);
- **ongkir** ikut direfund hanya bila pembatalan ini membatalkan seluruh sisa order sebelum shipment pertama `BOOKED` (3.1.8.2); shipment hanya ada setelah handover, jadi syaratnya tidak ada fulfillment `HANDED_OVER` (berlaku juga di S7b);
- semua qty order batal → order `CANCELLED` (alasan `ALL_LINES_CANCELLED`); sisa semuanya sudah handover → `FULFILLED`;
- sisa pembulatan deposit pada pembatalan penutup: §2.6 (diselesaikan S9);
- versi order basi → `CONFLICT` `details.reason = 'STALE_ORDER'`; status order lain → `INVALID_STATE_TRANSITION` `ORDER_NOT_CANCELLABLE`; alasan riwayat order `REMAINING_LINES_CANCELLED` bila menjadi `FULFILLED`;
- audit `order.lines_cancelled`; event `order.lines_cancelled` (`{orderId, lines, orderStatus, refundId}`), ditambah `order.cancelled` atau `order.fulfilled` bila status order berubah, dan `refund.requested` bila ada refund.

`order.cancelLinesPreview({ orderId, lines })` (bacaan, tanpa kunci dan tanpa menulis): `{ orderStatus, refundAmount, refundsShipping }` dihitung dengan fungsi yang sama dengan `order.cancelLines`; validasi qty dan status sama, tanpa `expectedUpdatedAt`. Nilai akhir tetap ditentukan saat `order.cancelLines`.

`order.cancel` penuh (`10` §6.3) untuk order `CONFIRMED`/`IN_FULFILLMENT` tanpa fulfillment `HANDED_OVER`: semua fulfillment → `CANCELLED` (`event_type = 'STATUS'`), reservasi dilepas, refund `ORDER_CANCELLED` termasuk ongkir (aturan `10` §6.3). Ada handover → `ORDER_NOT_CANCELLABLE`; gunakan `order.cancelLines`.

## 7. Layar dan audit

- **Tab "Fulfillment"** di Pesanan: antrean per status dan gudang; aksi alokasikan, pecah, mulai picking, dikemas, exception, serahkan (konfirmasi dampak: stok berkurang, invoice dibuat, tidak dapat dibatalkan).
- **Prioritas gudang** (`config.read`; ubah: `config.manage`): daftar urut gudang sellable per storefront, di tab "Metode kirim" Pesanan sampai layar pengaturan storefront ada.
- **Detail pesanan**: fulfillment + status, invoice (nomor, nilai, baris ongkir), tombol batal qty (`order.cancelLines`) dengan pratinjau refund.
- Daftar/ekspor invoice: S10.
- Audit: `fulfillment.allocated`, `fulfillment.split`, `fulfillment.exception`, `fulfillment.handed_over`, `order.lines_cancelled`, `config.parameter.updated` (before/after tanpa PII).

## 8. S7b — shipment, `DELIVERED`, dan `COMPLETED`

Berlaku untuk order bermetode `FLAT_RATE`. Order `PICKUP` tidak punya shipment; penyelesaiannya §8.6.

### 8.1 Data (migration `0023_shipments`)

**`shipments`**

| Kolom | Aturan |
|---|---|
| `id`, `tenant_id`, `company_id` | PK + `UNIQUE (tenant_id, company_id, id)` |
| `order_id`, `fulfillment_id` | FK komposit `(tenant_id, company_id, fulfillment_id, order_id)` ke `fulfillments` |
| `status` | `DRAFT`, `BOOKED`, `IN_TRANSIT`, `DELIVERED`, `FAILED`, `CANCELLED`, `RETURN_TO_SENDER`. R1a selalu insert `BOOKED`; `DRAFT` dan `IN_TRANSIT` disediakan untuk adapter R3 |
| `courier_code`, `courier_name` | Kode dari daftar §9; `courier_name` (2–60 karakter) wajib bila `OTHER`, selain itu NULL |
| `tracking_number` | 3–64 karakter `A–Z`, `a–z`, `0–9`, `-`, `/`, `.` setelah spasi tepi dibuang; wajib, kecuali `SELF` (diantar toko) boleh NULL |
| `booked_at`, `booked_by` | Diisi saat `BOOKED` |
| `delivery_basis`, `delivered_on` | `ACTUAL`/`ASSUMED` dan tanggal terkirim (zona waktu company). Keduanya terisi tepat saat status `DELIVERED`; dikosongkan bila `ASSUMED` dikoreksi (riwayatnya tetap di `shipment_events`) |
| `status_reason` | 3–500 karakter; wajib saat `FAILED`, `CANCELLED`, `RETURN_TO_SENDER`; NULL di status lain |
| `created_by`, `created_at`, `updated_at` | L-10; `updated_at` naik pada setiap perubahan (`expectedUpdatedAt`) |

- **Satu shipment aktif per fulfillment (DEC-R1A-46):** unik parsial `shipments_active_uq (tenant_id, company_id, fulfillment_id) WHERE status NOT IN ('FAILED', 'CANCELLED')`. `DELIVERED` dan `RETURN_TO_SENDER` tetap menempati slot itu, sehingga tidak ada kirim ulang sesudahnya. Barang yang dikirim dalam beberapa paket dipecah menjadi beberapa fulfillment sebelum handover (§4.3).
- **Shipment berlaku** sebuah fulfillment = shipment yang menempati slot aktif; bila tidak ada, shipment terbaru. Istilah ini dipakai di daftar, alamat, dan penyelesaian order.
- Trigger insert: fulfillment harus `HANDED_OVER` dan status awal hanya `DRAFT` atau `BOOKED`. `DELETE` ditolak. Hanya `status`, `delivery_basis`, `delivered_on`, `status_reason`, `updated_at` (dan `booked_at`/`booked_by` pada `DRAFT → BOOKED`) yang dapat berubah, lewat trigger dan grant per kolom seperti `0021`; resi yang salah diperbaiki dengan membatalkan shipment lalu mencatat yang baru.
- Isi shipment = baris fulfillment-nya, yang immutable sejak handover. Tabel `shipment_lines` (data-model 9.3) tidak dibuat di R1a karena hanya menyalin data yang sama (DEF-R1A-92).

**Penjaga transisi** (trigger `shipments_transition`, [K]):

| Dari | Ke |
|---|---|
| `DRAFT` | `BOOKED` |
| `BOOKED` | `IN_TRANSIT`, `DELIVERED`, `FAILED`, `CANCELLED`, `RETURN_TO_SENDER` |
| `IN_TRANSIT` | `DELIVERED`, `FAILED`, `RETURN_TO_SENDER` |
| `DELIVERED` dengan `ASSUMED` | `FAILED`, `RETURN_TO_SENDER` |
| `FAILED` | `RETURN_TO_SENDER` (paket gagal antar lalu kembali; hanya untuk shipment terakhir fulfillment itu yang bukan `CANCELLED`, dijaga trigger) |

`DELIVERED` dengan `ACTUAL`, `CANCELLED`, dan `RETURN_TO_SENDER` terminal. Edge yang tidak digambar 3.1.10.3 dicatat di DEF-R1A-93.

**`shipment_events`** (append-only): `id`, `tenant_id`, `company_id`, `shipment_id`, `from_status` (NULL saat dibuat), `to_status`, `delivery_basis`, `delivered_on`, `reason`, `actor_type` (`USER`/`SYSTEM`), `actor_id`, `occurred_at`. R3 menambah event provider ke tabel ini.

**`shipping_pass_through_entries`** (data-model 9.7, append-only): §8.7.

RLS company dan FK komposit untuk semua tabel. `app_rw`: `SELECT, INSERT` untuk ketiga tabel, ditambah `UPDATE` per kolom di atas untuk `shipments`. `created_by` (L-10) ada di `shipments`; dua tabel append-only memakai aktor/sumber dan masuk daftar pengecualian schema lint seperti `fulfillment_events`. Tanpa `BYPASSRLS` atau `SECURITY DEFINER` baru. `orders_transition` ditambah `FULFILLED → COMPLETED`.

### 8.2 Modul dan urutan lock

Mengikuti §1.1: Order mengorkestrasi dan Fulfillment memiliki `shipments`, `shipment_events`, `shipping_pass_through_entries`. Urutan lock: `orders` → `fulfillments` → `shipments` (`FOR UPDATE`); tidak ada lock payment atau inventory. `shipment.list` memakai satu potongan SQL milik Order (order ber-metode `FLAT_RATE`) di dalam kueri halaman Fulfillment, supaya paginasi tetap satu kueri; ini pengecualian kedua aturan query antarmodul setelah §4.1. Mutation shipment tidak menaikkan `orders.updated_at` atau `fulfillments.updated_at`, karena tidak mengubah qty.

### 8.3 Procedure

| Procedure | Permission | Aturan |
|---|---|---|
| `shipment.list` | `fulfillment.read` | Fulfillment `HANDED_OVER` milik order `FLAT_RATE` beserta shipment berlakunya: nomor order dan fulfillment, gudang, kurir, resi, status, tanggal. Filter: tanpa shipment aktif (perlu resi), status, gudang, `orderId`, awalan nomor order; kursor |
| `shipment.get` | `fulfillment.read` | Kolom daftar ditambah baris fulfillment (SKU, qty), alasan, riwayat, dan shipment lain milik fulfillment yang sama. Seperti `shipment.list`, tanpa nama, telepon, email, atau alamat customer |
| `shipment.recipient` | `shipment.book` | §8.5 |
| `shipment.book` | `shipment.book` | Input `fulfillmentId`, `courierCode`, `courierName?`, `trackingNumber?`, `confirmDuplicate?` → `BOOKED` |
| `shipment.cancel` | `shipment.book` | `BOOKED → CANCELLED` dengan alasan; sejak S8b ditolak `CONFLICT` `SHIPMENT_BILLED` bila ada tagihan kurir yang belum di-void (`13` §6.1) |
| `shipment.markDelivered` | `shipment.markDelivered` | `BOOKED`/`IN_TRANSIT → DELIVERED` `ACTUAL`; `deliveredOn` antara tanggal handover dan hari ini (resi boleh dicatat setelah paket sampai) |
| `shipment.markFailed` | `shipment.markDelivered` | → `FAILED` dengan alasan |
| `shipment.markReturned` | `shipment.markDelivered` | → `RETURN_TO_SENDER` dengan alasan |

- Semua mutation membawa `idempotencyKey`; selain `book` juga `expectedUpdatedAt` (`CONFLICT` `STALE_SHIPMENT`). Permission diperiksa sebelum validasi. Scope `W` mengikuti gudang fulfillment; di luar himpunannya → `NOT_FOUND`.
- Form alasan mengingatkan staf untuk tidak menulis data pribadi customer.
- `shipment.book`: order harus `PARTIALLY_FULFILLED`, `FULFILLED`, atau `COMPLETED` (kirim ulang setelah koreksi, §8.6), selain itu `INVALID_STATE_TRANSITION` `ORDER_NOT_FULFILLABLE`; order `PICKUP` → `VALIDATION_FAILED` `SHIPMENT_NOT_APPLICABLE`; fulfillment belum `HANDED_OVER` → `INVALID_STATE_TRANSITION` `FULFILLMENT_STATE`; sudah ada shipment aktif → `CONFLICT` `SHIPMENT_EXISTS`.
- **Resi ganda:** kurir dan resi yang sama (tanpa membedakan huruf besar) sudah dipakai shipment non-`CANCELLED` lain di company → `VALIDATION_FAILED` `DUPLICATE_TRACKING`, dengan nomor order terkait hanya bila gudangnya di dalam scope pemanggil. Boleh dilanjutkan dengan `confirmDuplicate`, karena dua fulfillment dapat dikirim dalam satu paket. Pemeriksaan ini peringatan, bukan invarian DB.
- Status lain → `INVALID_STATE_TRANSITION` `SHIPMENT_STATE`.
- Audit: `shipment.booked`, `shipment.cancelled`, `shipment.delivered`, `shipment.failed`, `shipment.returned` (status dan ID; alasan hanya panjangnya).
- Event outbox (7.7.3): `shipment.booked` (`{shipmentId, orderId, fulfillmentId}`); `shipment.status_changed` (`{shipmentId, orderId, from, to, deliveryBasis}`) untuk setiap transisi sesudah `BOOKED`; `shipment.delivered_assumed` (`{shipmentId, orderId}`) sebagai tambahan bila `ASSUMED`.

**Gagal kirim (DEC-R1A-47):** setelah `FAILED`, staf boleh memanggil `shipment.book` lagi untuk fulfillment yang sama. Stok, invoice, dan jurnal tidak berubah: barangnya sudah keluar saat handover. Ongkir kirim ulang ditanggung penjual (S-08) dan dicatat dari tagihan kurir di S8.

**Kembali ke pengirim (DEC-R1A-48):** S7b hanya mencatat status dan alasan. Order tertahan di `FULFILLED`. Stok yang kembali dan refund-nya diproses sebagai retur `UNDELIVERABLE` di R1b. Sampai saat itu layar menampilkan bahwa stok dan refund belum tercatat, dan staf **tidak** memasukkan stoknya lewat adjustment atau opname, supaya retur R1b tidak menghitungnya dua kali. Barangnya disimpan terpisah dari stok yang dihitung.

**Paket hilang (DEF-R1A-96):** S7b tidak punya jalur khusus. Staf mencatat `FAILED` dengan alasan, dan order tertahan di `FULFILLED`. `shipment.book` ulang hanya untuk barang yang sama; barang pengganti dan refund setelah handover menunggu R1b.

### 8.4 `DELIVERED` berbasis asumsi (FR-077)

Job `shipment.auto_deliver` di worker, setiap jam (architecture 7.7.4), per company lewat `scheduled_job_companies()`:

- kandidat: `BOOKED` atau `IN_TRANSIT` dengan hari ini ≥ tanggal `booked_at` + `shipping.auto_deliver_days_after_booked` (default 7, 2–30), semua tanggal di zona waktu company;
- satu transaksi per shipment: kunci sesuai §8.2 dengan order `SKIP LOCKED`, periksa ulang, → `DELIVERED`, `delivery_basis = 'ASSUMED'`, `delivered_on` = hari ini, aktor `SYSTEM`;
- galat satu shipment dicatat, lalu job lanjut.

### 8.5 Alamat untuk gudang (DEC-R1A-49)

`shipment.recipient({ fulfillmentId })` mengembalikan nama penerima, telepon, dan alamat lengkap beserta catatan dari snapshot order. Email tidak disertakan.

- Bacaan domain tanpa `idempotencyKey`, tetapi di router tRPC berupa mutation (POST), karena setiap panggilan menulis audit dan tidak boleh di-cache atau diulang otomatis oleh klien. Hasilnya tidak pernah masuk `idempotency_records`, dan setiap panggilan memeriksa ulang syarat di bawah.
- Pemanggil: pemegang `shipment.book`. Scope `W` hanya fulfillment di gudangnya; scope company wajib juga memegang `customer.read`.
- Tersedia untuk fulfillment `ALLOCATED`, `PICKING`, `PACKED`, `EXCEPTION`, dan `HANDED_OVER`, sampai shipment berlakunya `DELIVERED` atau `RETURN_TO_SENDER`. Di luar rentang itu, untuk fulfillment `CANCELLED`, dan untuk order `PICKUP` → `INVALID_STATE_TRANSITION` `RECIPIENT_NOT_AVAILABLE`. Setelah `FAILED` atau `CANCELLED` alamat tersedia lagi untuk kirim ulang.
- Setiap panggilan menulis audit `shipment.recipient_viewed` (`{fulfillmentId, orderId}`, tanpa isi alamat) dalam transaksi yang sama; audit gagal → data tidak dikembalikan. Respons tidak di-cache dan tidak masuk log.
- Layar memuatnya hanya setelah staf menekan "Lihat alamat", tidak otomatis bersama daftar.
- `order.get` tidak berubah: tanpa `customer.read` tetap hanya kota dan provinsi (`09` §3.2).

### 8.6 `COMPLETED` otomatis (FR-062)

Job `order.complete`, setiap jam, per company. Order `FULFILLED` menjadi `COMPLETED` bila hari ini ≥ **tanggal dasar** + `order.completion_days_after_delivery` (default 7, 0–60):

- `FLAT_RATE`: setiap fulfillment `HANDED_OVER` punya shipment `DELIVERED` (`ACTUAL` atau `ASSUMED`); tanggal dasar = `delivered_on` terbaru. Fulfillment tanpa resi, atau yang shipment berlakunya `FAILED`, `CANCELLED`, atau `RETURN_TO_SENDER`, menahan order;
- `PICKUP`: tanggal dasar = tanggal `handed_over_at` terbaru;
- `PARTIALLY_FULFILLED` tidak pernah diselesaikan, walau semua paket yang sudah dikirim telah sampai.

Kandidat ditelusuri dengan kursor sampai habis, sehingga order yang tertahan tidak menghalangi order di belakangnya. Setiap order memakai transaksi sendiri: kunci order `SKIP LOCKED`, periksa ulang syarat, `FULFILLED → COMPLETED`, riwayat `SYSTEM` dengan alasan `AUTO_COMPLETED`, event `order.completed` (`{orderId}`). Status refund tidak menahan penyelesaian.

`COMPLETED` tidak mundur. Bila shipment `ASSUMED` dikoreksi menjadi `FAILED` atau `RETURN_TO_SENDER` sesudahnya, koreksi dan kirim ulang tetap boleh, tetapi order tetap `COMPLETED`. Token order guest berlaku sampai `COMPLETED` + 30 hari (`09` §3.3).

### 8.7 Titipan ongkir: `COLLECTED` (FR-079 sebagian)

- Setiap receipt yang jurnal P-01-nya memuat baris `SHIPPING_PASS_THROUGH` menulis satu entri `COLLECTED` bernilai sama, dalam transaksi yang sama (`source_type = 'PAYMENT_RECEIPT'`, `source_id` = receipt). Payment memanggil Order, dan Order meneruskan ke Fulfillment (§1.1).
- Kolom data-model 9.7: FK komposit `order_id` ke `orders` dan `shipment_id` (NULL untuk `COLLECTED`) ke `shipments`; `amount > 0`; `UNIQUE (tenant_id, company_id, entry_type, source_type, source_id)`.
- Migration `0023` mengisi `COLLECTED` untuk receipt lama dari `journal_entries` (`source_type = 'PAYMENT_RECEIPT'`, `posting_purpose = 'P-01'`) dan `journal_lines` (`posting_purpose_line = 'SHIPPING_PASS_THROUGH'`, `credit > 0`); `order_id` lewat receipt → payment. Hasilnya Σ `COLLECTED` = Σ kredit GL per company.
- Backfill idempotent (`ON CONFLICT DO NOTHING`). Karena migration berjalan sebelum layanan di-restart (deployment 13), pernyataan yang sama dijalankan sekali lagi setelah restart untuk receipt yang dicatat API lama di sela itu; lewat `packages/db/scripts/backfill-shipping-collected.sql`, yang tidak memuat DDL dan ikut membandingkan hasilnya dengan GL (deployment 13.4).
- **`REFUNDED` tidak ditulis di S7b (DEF-R1A-94).** Refund masih `REQUESTED` dan jurnal S-03 baru dibuat saat disetujui di S9. Entri yang ditulis lebih dulu membuat saldo titipan berbeda dari GL, bertentangan dengan 3.1.10.5. S9 menulis `REFUNDED` bersama jurnal P-04. `COURIER_BILLED` dan `SURPLUS_CLOSED` di S8.

### 8.8 Email dan halaman pesanan customer

- `shipment.booked` → `order_shipped` ke customer (`10` §7.1): nomor pesanan, kurir, resi, daftar barang dan qty paket itu, tautan pesanan bila token aktif. Tanpa alamat dan telepon. Kirim ulang mengirim email baru. Bila shipment sudah `CANCELLED` saat email akan dikirim, delivery menjadi `FAILED` `OBSOLETE` seperti `payment_reminder`.
- `shipment.status_changed` ke `DELIVERED` → `order_delivered` ("pesanan diterima", 3.1.17). Untuk `ASSUMED`, isinya menyatakan paket diperkirakan sudah sampai dan meminta customer menghubungi toko bila belum. Bila status sudah dikoreksi saat email akan dikirim → `FAILED` `OBSOLETE`.
- Migration `0023` menambah `notification_deliveries.shipment_id` (NULL, FK komposit), diisi consumer dari payload dan wajib untuk kedua template ini, supaya order dengan beberapa paket merender resi yang benar (DEF-R1A-81 butir a tidak terulang).
- `FAILED`, `RETURN_TO_SENDER`, dan `COMPLETED` tidak mengirim email.
- `order.view` ditambah `shipments[]` `{ courier, trackingNumber, status, bookedAt, deliveredOn, deliveryBasis }` tanpa `CANCELLED` dan tanpa alasan. `courier` berisi nama tampilan. Label di `/pesanan`: `ASSUMED` "Diperkirakan sudah sampai", `FAILED` "Pengiriman gagal", `RETURN_TO_SENDER` "Kembali ke penjual".

### 8.9 Layar (SCR-014)

- **Tab "Pengiriman"** di Pesanan: antrean "Perlu resi" lebih dulu, lalu status lain; aksi catat resi, terkirim, gagal, kembali ke pengirim, batalkan.
- `DELIVERED` `ASSUMED` ditandai "dianggap terkirim" dan masih dapat dikoreksi.
- **Detail pesanan**: shipment per fulfillment dan riwayatnya.

## 9. Keputusan kontrak (tanpa sumber, disetujui pemilik DEC-R1A-43; baris S7b DEC-R1A-50)

| Konstanta / aturan | Nilai | Alasan |
|---|---|---|
| Panjang daftar prioritas gudang | 1–20 | Jauh di atas jumlah gudang UMKM; membatasi lock per checkout |
| Urutan pengurangan qty saat batal | gudang prioritas terakhir lebih dulu | Gudang utama tetap terisi untuk fulfillment yang berjalan |
| Refund batal qty | `ceil` kumulatif per order, maks. dana diterima | Sama dengan `amount_due` (DEC-R1A-33); customer tidak dirugikan pecahan, deposit tidak pernah negatif |
| Sisa pembulatan deposit | ke `ROUNDING_DIFFERENCE` di P-02 invoice penutup, atau P-04 refund terakhir (S9) bila ditutup pembatalan (DEF-R1A-74) | Deposit barang order kembali nol |
| Baris ongkir invoice | invoice pertama order | Satu kali per order, sesuai titipan per order |
| Pemecahan dari `EXCEPTION` | boleh | Kekurangan barang saat picking ditangani tanpa membatalkan seluruh fulfillment |
| Kurir (S7b) | `JNE`, `JNT`, `SICEPAT`, `ANTERAJA`, `POS`, `TIKI`, `NINJA`, `LION`, `WAHANA`, `IDEXPRESS`, `GOSEND`, `GRAB`, `SELF` (diantar toko, resi opsional), `OTHER` (nama bebas) | Pilihan tetap mengurangi salah ketik; daftar di kode, bukan CHECK DB |
| `FAILED → RETURN_TO_SENDER` (S7b) | hanya shipment terakhir yang bukan `CANCELLED` | Paket gagal antar umumnya kembali ke pengirim |
| `COMPLETED` tidak mundur (S7b) | koreksi shipment `ASSUMED` tetap boleh | 3.1.8.1 tidak punya edge keluar dari `COMPLETED` |
| Penomoran | `FUL-` (tahunan), `INV-` (tahunan, seed `INVOICE`) | Pola `ADJ-`/`SO-` |

## 10. Acceptance test

| ID | Isi | Slice |
|---|---|---|
| AT-FUL-01 | Alokasi: satu gudang cukup → satu reservasi; tidak ada yang cukup → dipecah sesuai prioritas; total kurang → `INSUFFICIENT_STOCK` tanpa reservasi tertinggal; gudang tidak memenuhi syarat dilewati; semua terlewati → default; ketersediaan storefront = daftar efektif | S7a |
| AT-FUL-02 | Receipt lunas → fulfillment `PENDING` per gudang dalam transaksi yang sama; SKU tanpa stok masuk fulfillment pertama; idempotent (late payment, replay) | S7a |
| AT-FUL-03 | Transisi: alokasi → order `IN_FULFILLMENT`; picking/packed boleh dilewati; exception butuh alasan; penjaga DB menolak edge lain, perubahan setelah `HANDED_OVER`, dan perubahan `order_lines` selain `qty_cancelled` naik [K] | S7a |
| AT-FUL-04 | Pecah dari `PENDING`/`ALLOCATED`/`EXCEPTION`: qty pindah, reservasi bersama, Invariant Q dan R [K]; status lain ditolak | S7a |
| AT-FUL-05 | Handover: `ISSUE_OUT` nilai WAC (termasuk stok habis = sisa nilai), reservasi dikonsumsi, `cost_snapshots` = nilai movement, satu P-03, invoice + P-02 seimbang, baris ongkir hanya invoice pertama, order `PARTIALLY_FULFILLED`/`FULFILLED`; replay tanpa posting kedua | S7a |
| AT-FUL-06 | Campuran batal dan handover pada line yang dipecah (mis. 3 unit: batal 1, serahkan 1, serahkan 1): Σ nilai invoice + Σ nilai batal = `line_net_amount` tepat; refund `ceil` kumulatif; sisa deposit < Rp1 (bertanda) ke `ROUNDING_DIFFERENCE` di P-02 penutup | S7a |
| AT-FUL-07 | Stok kurang saat handover → `INSUFFICIENT_STOCK`; qty baris > sisa reservasi → `RESERVATION_MISMATCH`; tanpa invoice/jurnal/snapshot tertinggal; kebijakan posting belum disahkan → ditolak sebelum lock | S7a |
| AT-FUL-11 | Lokasi asal (DEC-R1A-44): default cukup → default; default kurang → lokasi lain yang cukup, urut kode; hanya cukup bila digabung → `NO_SINGLE_LOCATION` tanpa sisa; dua handover bersamaan tidak membuat saldo lokasi negatif; replay mengembalikan hasil asal walau saldo lokasi sudah berubah | S7a |
| AT-FUL-08 | Batal qty: reservasi dilepas sebagian, refund `LINE_CANCELLED` (≤ diterima, 0 → tanpa refund), ongkir hanya bila seluruh sisa batal tanpa handover; qty sudah handover ditolak; semua batal → `CANCELLED`; handover sesudah refund S9 (`PARTIALLY_REFUNDED`) tetap bisa | S7a |
| AT-FUL-09 | Permission dan scope gudang (`W` hanya gudangnya; gudang lain → `NOT_FOUND`; nilai invoice/COGS tersembunyi); order tanpa stok terlihat lewat fulfillment; RLS company lain [K] | S7a |
| AT-FUL-10 | Konkurensi tanpa deadlock dan tanpa issue ganda: handover bersamaan fulfillment sama; dua fulfillment order sama; `cancelLines` vs `handOver` (versi basi → `STALE_FULFILLMENT`) | S7a; late payment menunggu stok tanpa memegang counter jurnal (#179) |
| AT-SHP-01 | `shipment.book` hanya untuk fulfillment `HANDED_OVER` order `FLAT_RATE`; satu shipment aktif per fulfillment, juga saat dua panggilan bersamaan [K]; resi wajib kecuali `SELF`; resi ganda butuh konfirmasi | S7b |
| AT-SHP-02 | Penjaga DB menolak setiap edge di luar §8.1, termasuk dari `DELIVERED` `ACTUAL`, insert langsung berstatus `DELIVERED`, `DELETE`, serta perubahan kurir/resi [K]; alasan wajib; `STALE_SHIPMENT`; replay tanpa event kedua | S7b |
| AT-SHP-03 | `FAILED` → shipment pengganti boleh; `FAILED → RETURN_TO_SENDER` ditolak untuk shipment yang sudah punya pengganti, kecuali penggantinya `CANCELLED`; shipment berlaku benar setelah pengganti `CANCELLED`/`FAILED`; tidak ada movement, invoice, atau jurnal baru | S7b |
| AT-SHP-04 | Job asumsi: tepat di hari ke-N zona waktu company, tidak sebelumnya; parameter company dipakai; dijalankan dua kali atau bersamaan dengan `markDelivered` → satu transisi | S7b |
| AT-SHP-05 | `COMPLETED`: `FLAT_RATE` menunggu semua fulfillment terkirim; tanpa resi/`FAILED`/`RETURN_TO_SENDER` menahan; `PICKUP` dari handover terakhir; N = 0; `PARTIALLY_FULFILLED` tidak selesai; order tertahan tidak menghalangi order lain; koreksi `ASSUMED` setelah `COMPLETED`; `markFailed` bersamaan dengan job; `cancelLines` yang menutup order dengan paket lama terkirim | S7b |
| AT-SHP-06 | `shipment.recipient`: `W` hanya gudangnya; hanya dalam rentang §8.5; satu audit per panggilan tanpa isi alamat; tanpa `shipment.book`, atau scope company tanpa `customer.read`, ditolak; alamat tidak ada di `idempotency_records`, `audit_logs`, `outbox_events`; `order.get` tetap tersamarkan | S7b |
| AT-SHP-07 | Titipan: entri `COLLECTED` = baris P-01 untuk receipt tunggal, bertahap, dan late payment; ongkir 0 tanpa entri; backfill = GL dan aman diulang, termasuk receipt sesudah migration; append-only dan RLS company lain [K] | S7b |
| AT-SHP-08 | Email `order_shipped`/`order_delivered` sekali per shipment dengan resi yang benar untuk dua paket dan kirim ulang, tanpa alamat/telepon; `OBSOLETE` bila `CANCELLED`/dikoreksi; teks `ASSUMED` berbeda; `order.view` tanpa alasan dan tanpa shipment `CANCELLED` | S7b |
| AT-SHP-09 | Scope `W` untuk `shipment.list`/`get` dan semua mutation (gudang lain → `NOT_FOUND`); respons tanpa data customer; `DUPLICATE_TRACKING` tidak memuat nomor order gudang lain; RLS company lain [K] | S7b |

## 11. Catatan

- DEF-R1A-85: 3.1.10.1 menyebut status fulfillment `ALLOCATED` tetapi alokasi gudang (3.1.10.2) sudah terjadi saat `PLACED`. Di kontrak ini `ALLOCATED` berarti "diterima gudang untuk diproses" (antrean kerja), bukan pemilihan gudang.
- DEF-R1A-86: 3.1.13.3 menempatkan tagihan kurir di R1a, tetapi supplier bill di R1b; DEC-R1A-38 memindahkan tagihan kurir R1a ke S8 dengan bill minimal bertipe `COURIER`.
- DEF-R1A-87: architecture 7.4 tidak membolehkan Order memanggil Fulfillment, padahal konfirmasi, handover, dan pembatalan qty mengubah keduanya. 7.4 diperbarui di PR ini: Order boleh memanggil Fulfillment (§1.1).
- DEF-R1A-88: diagram 3.1.10.1 dan 3.1.8.1 tidak menggambar `CANCELLED` dari `ALLOCATED`/`PICKING`/`PACKED` dan dari `IN_FULFILLMENT`, padahal 3.1.8.2 membolehkan pembatalan qty yang belum handover (§2.1, §2.4).
- DEF-R1A-51 ditutup oleh §3 (ketersediaan sesuai prioritas gudang).
- DEF-R1A-89: porsi ongkir receipt bertahap (`10` §5) diperbaiki supaya sisa deposit barang selalu < Rp1 (§2.6).
- DEF-R1A-90: lokasi asal stok saat handover diputuskan DEC-R1A-44 (§5 butir 4).
- DEF-R1A-91: SKU tanpa stok yang diubah menjadi ber-stok sebelum handover dicegah DEC-R1A-45 (`01` INV-C1).
- `08` §4.3 diperbarui di PR ini.
- DEF-R1A-92–96: penyesuaian S7b atas data-model, 3.1.10.3, titipan `REFUNDED`, akses alamat, dan paket hilang.
- `EVENT_CATALOG` di kode belum memuat `order.completed` dan `shipment.*` (sudah ada di 7.7.3); ditambahkan di PR kode S7b.
- api.md 10.5 belum mencantumkan procedure §4.1 dan §6 (lanjutan DEF-R1A-62).
