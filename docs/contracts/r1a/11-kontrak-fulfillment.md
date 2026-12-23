# Kontrak R1a — 11 Fulfillment, handover, dan pengiriman (S7)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.10](../../requirements/10-fulfillment-pengiriman.md), [3.1.8.1–3.1.8.2](../../requirements/08-order.md), [3.1.12.4–3.1.12.5](../../requirements/12-inventory.md), [3.1.14.3, 3.1.14.7](../../requirements/14-costing.md), [3.1.15.4 P-02/P-03](../../requirements/15-akuntansi.md), [3.1.7.6](../../requirements/07-pajak.md), [parameters](../../requirements/parameters.md), [ADR-013](../../adr/README.md), kontrak [`04`](04-erd-inventory.md), [`06`](06-erd-akuntansi.md), [`09`](09-kontrak-checkout.md), [`10`](10-kontrak-pembayaran.md). FR: FR-059 (sisa), FR-062, FR-074, FR-075, FR-076, FR-077, FR-078 (sisa), FR-079 (sebagian), FR-104–FR-106 (issue), FR-108. Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **draf kontrak S7**. Keputusan pemilik produk 2026-12-24:
>
> - DEC-R1A-38: S7 dipecah S7a (fulfillment sampai handover) dan S7b (shipment, `DELIVERED` otomatis, `COMPLETED` otomatis). Tagihan kurir dan penutupan titipan ongkir (FR-080, P-09, P-15) pindah ke S8 bersama supplier dan bill (§0).
> - DEC-R1A-39: alokasi gudang berprioritas (FR-075, `fulfillment.warehouse_priority`) dibangun di S7a (§3).
> - DEC-R1A-40: handover sebagian lewat **pemecahan fulfillment**; setiap fulfillment di-handover utuh (§4.3).
> - DEC-R1A-41: `PICKING` dan `PACKED` boleh dilewati; handover boleh dari `ALLOCATED`, `PICKING`, atau `PACKED` (§4.1).
> - DEC-R1A-42: fulfillment dibuat otomatis dalam transaksi yang sama saat order `CONFIRMED`, satu per gudang reservasi (§4.2).

## 0. Lingkup

| Bagian | S7a | S7b | S8 |
|---|---|---|---|
| Alokasi gudang berprioritas saat reservasi (checkout, order manual, late payment) | ✔ | | |
| Fulfillment per gudang: buat, alokasikan, pecah, picking/packing, exception, batal | ✔ | | |
| Handover: issue WAC + konsumsi reservasi, `cost_snapshots` `ACTUAL`, sales invoice, P-02, P-03 | ✔ | | |
| Pembatalan per line/qty sebelum handover (FR-059, DEF-R1A-68) | ✔ | | |
| Status order `IN_FULFILLMENT`, `PARTIALLY_FULFILLED`, `FULFILLED` | ✔ | | |
| Layar fulfillment, invoice di detail pesanan | ✔ | | |
| Shipment, resi manual, state machine, `DELIVERED` `ASSUMED` otomatis | | ✔ | |
| `COMPLETED` otomatis (FR-062, DEF-R1A-69); pickup langsung setelah handover | | ✔ | |
| Notifikasi customer pesanan dikirim | | ✔ | |
| Tagihan kurir, pembayaran, penutupan titipan (S-02, S-05, S-06; P-09, P-15) | | | ✔ |

S7b dirinci di PR docs terpisah sebelum kodenya; §8 hanya memuat garis besarnya supaya bentuk data S7a tidak perlu diubah.

Di luar R1a: retur (3.1.11, R1b), PPN di invoice (`tax.vat`, R1b, DEF-R1A-66), transfer antar gudang (R1b), RajaOngkir (R3).

## 1. Batas modul (ADR-001)

| Modul | Pemilik tabel | Dipanggil lewat |
|---|---|---|
| Fulfillment | `fulfillments`, `fulfillment_lines`, `fulfillment_events` | — |
| Order | `orders`, `order_lines`, `order_status_history` | `order/fulfillment-ops.ts`: baca order + line untuk fulfillment, transisi status, pembatalan qty |
| Inventory | reservasi, posting, `cost_snapshots` | `reserve`/`release`, `postInventory` (`ISSUE`), `recordCostSnapshots` |
| Akuntansi | `sales_invoices`, `sales_invoice_lines`, jurnal | `issueSalesInvoice` (nomor + P-02), port jurnal inventory (P-03) |
| Pembayaran | `refunds` | `requestRefund` (refund `REQUESTED`, S9 memprosesnya) |

Urutan lock satu transaksi (perluasan `10` §1): order → fulfillment (urut `id`) → payment → reservasi/pool inventory (urut `(warehouse_id, sku_id)`) → mapping akun → counter dokumen.

## 2. Data (migration `0021_fulfillment`)

### 2.1 `fulfillments`

| Kolom | Aturan |
|---|---|
| `id`, `tenant_id`, `company_id` | PK + `UNIQUE (tenant_id, company_id, id)` |
| `order_id` | FK komposit ke `orders` |
| `warehouse_id` | FK komposit; `PHYSICAL` (trigger) |
| `fulfillment_number` | `FUL-{YYYY}-{6 digit}` dari `document_sequences` (`doc_type = 'FULFILLMENT'`, tahun tanggal pembuatan, zona waktu company); unik per company; boleh berlubang |
| `status` | `PENDING`, `ALLOCATED`, `PICKING`, `PACKED`, `HANDED_OVER`, `EXCEPTION`, `CANCELLED` |
| `split_from_id` | NULL; fulfillment asal bila dibuat lewat pemecahan (§4.3) |
| `exception_reason` | NULL; wajib saat `EXCEPTION` (3–500 karakter) |
| `handed_over_at`, `handed_over_by` | Diisi saat `HANDED_OVER` |
| `inventory_posting_id` | NULL; posting `ISSUE` handover (NULL bila semua baris tidak ber-stok) |
| `sales_invoice_id` | NULL; invoice handover |
| `created_by`, `created_at`, `updated_at` | L-10 |

Penjaga transisi (trigger `fulfillments_transition`), sama polanya dengan `orders`/`payments` (`10` §2.6):

```text
PENDING → ALLOCATED → PICKING → PACKED → HANDED_OVER
   │          │  └──────────┴────────┴──→ HANDED_OVER        (DEC-R1A-41)
   │          └→ EXCEPTION ⇄ (PICKING | PACKED)
   └──────────┴─────── → CANCELLED  (juga dari PICKING, PACKED, EXCEPTION)
```

`HANDED_OVER` dan `CANCELLED` terminal. `inventory_posting_id`, `sales_invoice_id`, `handed_over_*` hanya boleh diisi bersamaan dengan transisi ke `HANDED_OVER` dan tidak berubah sesudahnya.

### 2.2 `fulfillment_lines`

`id`, `tenant_id`, `company_id`, `fulfillment_id`, `order_line_id` (FK komposit), `sku_id`, `qty` (`NUMERIC(20,6)`, > 0), `qty_cancelled` (≥ 0, ≤ `qty`, hanya naik), `reservation_id` NULL (reservasi `ORDER_LINE` yang dikonsumsi; NULL untuk SKU tanpa `track_inventory`), `created_at`, `updated_at`. `UNIQUE (fulfillment_id, order_line_id)`.

- Qty efektif = `qty − qty_cancelled`. Invariant (diperiksa service, diuji [K]): untuk setiap order line, Σ qty efektif fulfillment yang belum `CANCELLED` + qty batal order line = `order_lines.qty`.
- `qty` hanya berubah lewat pemecahan (§4.3) sebelum `PICKING`; setelah `HANDED_OVER` baris immutable.

### 2.3 `fulfillment_events` (append-only)

`id`, `tenant_id`, `company_id`, `fulfillment_id`, `from_status`, `to_status`, `actor_type` (`USER`/`SYSTEM`), `actor_id`, `reason`, `data jsonb`, `occurred_at`. Riwayat status yang ditampilkan di layar.

### 2.4 `order_lines` (kolom baru)

- `qty_cancelled NUMERIC(20,6) NOT NULL DEFAULT 0` (≥ 0, ≤ `qty`, hanya naik) — pembatalan per line/qty (§6).
- `warehouse_id` tetap gudang reservasi **pertama** (estimasi cost FR-042, filter scope gudang `09` §3.2). Bila line dipecah ke beberapa gudang (§3), sumber kebenaran pembagian adalah reservasi dan `fulfillment_lines`; daftar order scope gudang juga mencocokkan `fulfillment_lines` gudangnya.

### 2.5 `cost_snapshots` (inventory, append-only)

`id`, `tenant_id`, `company_id`, `snapshot_type` (`ACTUAL`; `ESTIMATE` tetap di `order_lines.estimated_unit_cost`), `order_line_id`, `fulfillment_line_id`, `warehouse_id`, `sku_id`, `qty`, `unit_cost` (`NUMERIC(24,8)`), `issue_value` (`NUMERIC(19,4)`, = nilai movement), `inventory_movement_id`, `cost_ledger_id`, `created_at`. `UNIQUE (fulfillment_line_id)`. `unit_cost = ROUND(issue_value / qty, 8)` (informasi); COGS memakai `issue_value` apa adanya (3.1.14.4, 3.1.14.7).

### 2.6 `sales_invoices` dan `sales_invoice_lines` (akuntansi, append-only)

`sales_invoices`: `id`, `tenant_id`, `company_id`, `invoice_number` (`INV-{YYYY}-{6 digit}`, `doc_type = 'SALES_INVOICE'`, tahun tanggal invoice; unik per company), `order_id`, `fulfillment_id` (unik), `invoice_date` (tanggal handover, zona waktu company), `subtotal_net`, `tax_amount` (0 di R1a), `shipping_reimbursement`, `total`, `journal_entry_id` (P-02), `created_by`, `created_at`.

`sales_invoice_lines`: `id`, `sales_invoice_id`, `order_line_id`, `fulfillment_line_id`, `sku_id`, `description` (snapshot nama), `qty`, `unit_price`, `line_net_amount`, `tax_amount`, `line_kind` (`GOODS`, `SHIPPING_REIMBURSEMENT`).

- **Nilai baris barang** = porsi `order_lines.line_net_amount` untuk qty yang di-handover: `ROUND(line_net × qty / qty_line, 4)`; handover yang menutup sisa qty line memakai `line_net − Σ porsi invoice sebelumnya` supaya total tepat sama dengan line.
- **Baris "Penggantian ongkos kirim"** (`SHIPPING_REIMBURSEMENT`, 3.1.10.5) hanya di invoice pertama order, sebesar `orders.shipping_amount`; di luar pendapatan dan tanpa jurnal (sudah di `SHIPPING_PASS_THROUGH` sejak P-01).
- Invoice tidak pernah diedit atau dihapus; koreksi lewat retur/credit note (R1b).

### 2.7 Parameter dan grant

- `fulfillment.warehouse_priority` (Storefront, `JSON` array UUID, default `[]` = gudang default company): validasi saat disimpan — gudang milik company, `PHYSICAL`, `is_sellable`, `ACTIVE`, tanpa duplikat, ≤ 20. Saat dipakai, gudang yang tidak lagi memenuhi syarat dilewati.
- RLS company + FK komposit untuk semua tabel baru; `app_rw`: `SELECT, INSERT` (append-only) atau `SELECT, INSERT, UPDATE` (`fulfillments`, `fulfillment_lines`, `order_lines.qty_cancelled`) sesuai penjaga di atas. Tanpa `BYPASSRLS` atau `SECURITY DEFINER` baru.

## 3. Alokasi gudang (FR-075, 3.1.10.2, DEC-R1A-39)

`allocateReservations(tx, { storefrontId, lines })` di modul inventory, dipakai `order.checkout`, `order.place` (manual), dan late payment (`10` §6.2):

1. Daftar gudang = parameter storefront (difilter syarat §2.7); kosong → gudang default company.
2. Per line ber-stok, urut `line_no`: gudang pertama yang `quantity_available` ≥ qty line → satu reservasi. Tidak ada → qty dipecah mengikuti urutan prioritas (ambil `min(sisa, available)` per gudang). Total tidak cukup → `INSUFFICIENT_STOCK` untuk seluruh panggilan (atomik, FR-090).
3. Baca `inventory_balances` dengan `FOR UPDATE` urut `(warehouse_id, sku_id)` untuk semua kandidat sekaligus, supaya urutan lock tetap.
4. `order_lines.warehouse_id` = gudang pertama yang dipakai line itu (§2.4); SKU tanpa `track_inventory` tidak direservasi dan `warehouse_id` tetap NULL.

Cache storefront (`08` §6) tidak berubah: ketersediaan publik tetap Σ gudang sellable.

## 4. Fulfillment

### 4.1 Procedure admin

| Procedure | Permission | Aturan |
|---|---|---|
| `fulfillment.list` | `fulfillment.read` | Filter status, gudang, nomor order; kursor. Scope gudang (`W`) hanya gudangnya |
| `fulfillment.get` | `fulfillment.read` | Header, baris (SKU, qty, qty batal, reservasi), riwayat, invoice |
| `fulfillment.allocate` | `fulfillment.allocate` | `PENDING → ALLOCATED`; order `CONFIRMED → IN_FULFILLMENT` pada fulfillment pertama |
| `fulfillment.split` | `fulfillment.allocate` | §4.3 |
| `fulfillment.startPicking` | `fulfillment.pack` | `ALLOCATED → PICKING` |
| `fulfillment.markPacked` | `fulfillment.pack` | `PICKING → PACKED` |
| `fulfillment.markException` | `fulfillment.pack` | `PICKING`/`PACKED → EXCEPTION`, alasan wajib |
| `fulfillment.resolveException` | `fulfillment.pack` | `EXCEPTION → PICKING`/`PACKED` |
| `fulfillment.handOver` | `fulfillment.handOver` | §5 |
| `order.cancelLines` | `order.cancel` | §6 |

- Semua mutation: `idempotencyKey`, `expectedUpdatedAt` (`CONFLICT STALE_FULFILLMENT`), permission sebelum validasi, scope gudang dari gudang fulfillment (P-05; di luar himpunan → `NOT_FOUND`, sama dengan `05`).
- Status lain → `INVALID_STATE_TRANSITION` dengan `details.reason` `FULFILLMENT_STATE`. Order yang sudah `CANCELLED` → `ORDER_NOT_FULFILLABLE`.
- Event outbox: `fulfillment.allocated`, `fulfillment.handed_over` (`{fulfillmentId, orderId, invoiceId}`), `order.fulfilled` (architecture 7.7.3, tanpa PII).

### 4.2 Pembuatan otomatis (DEC-R1A-42)

`createFulfillmentsForOrder(tx, order)` dipanggil `confirmOrderInTx` (receipt lunas `10` §5, late payment `10` §6.2) dalam transaksi yang sama:

- satu fulfillment `PENDING` per gudang reservasi aktif order, baris = reservasi `ORDER_LINE` gudang itu (`qty` = `quantity_remaining`, `reservation_id` terisi);
- baris SKU tanpa `track_inventory` masuk fulfillment gudang pertama prioritas storefront (tanpa reservasi); order yang seluruhnya tanpa stok → satu fulfillment di gudang default company;
- idempotent: order yang sudah punya fulfillment tidak dibuatkan lagi (penjaga `UNIQUE` sebagian + pemeriksaan service);
- tidak ada notifikasi; antrean fulfillment menampilkan `PENDING`.

### 4.3 Pemecahan (DEC-R1A-40)

`fulfillment.split({ fulfillmentId, lines: [{ fulfillmentLineId, qty }] })`, hanya `PENDING` atau `ALLOCATED`:

- qty pindah 0 < qty < qty efektif baris (minimal satu baris; tidak boleh memindahkan seluruh fulfillment);
- fulfillment baru `PENDING`, gudang sama, `split_from_id` = asal; reservasi tidak dipecah — baris baru menunjuk reservasi yang sama, dan konsumsi saat handover per baris (`quantity_consumed` naik sebesar qty baris);
- satu `fulfillment_events` di keduanya.

### 4.4 Batal fulfillment

Tidak ada procedure batal fulfillment tersendiri: fulfillment menjadi `CANCELLED` ketika semua qty efektifnya dibatalkan lewat `order.cancelLines` (§6) atau `order.cancel` penuh.

## 5. Handover (`fulfillment.handOver`, ADR-013)

Input: `fulfillmentId`, `expectedUpdatedAt`, `idempotencyKey`. Satu transaksi posting (3.1.12.4), urutan lock §1:

1. Kunci order dan fulfillment; status harus `ALLOCATED`/`PICKING`/`PACKED`; order `IN_FULFILLMENT` atau `PARTIALLY_FULFILLED`; payment order `PAID`.
2. Gerbang `assertPolicyApproved` (3.1.15.11) sebelum lock pool.
3. Posting inventory `ISSUE` (`sourceType = 'FULFILLMENT'`, `idempotencyKey = 'FUL_HO:' || id`), satu baris `ISSUE_OUT` per baris ber-stok dengan qty efektif dan `consumeReservationId`; nilai dari rumus issue 3.1.14.3. Stok kurang (mis. adjustment keluar setelah reservasi) → `INSUFFICIENT_STOCK`, seluruh transaksi batal.
4. Port jurnal inventory (`04` §5.2) menerima `ISSUE`: jurnal **P-03** satu per gudang (`COGS` debit, `INVENTORY` gudang kredit), nilai = Σ `value_delta`; `inventory_posting_gl_links` seperti P-12/P-13.
5. `cost_snapshots` `ACTUAL` per baris ber-stok dari movement + cost ledger hasil posting.
6. Sales invoice (§2.6) dan jurnal **P-02**: `CUSTOMER_DEPOSIT` debit, `SALES_REVENUE` kredit, sebesar Σ nilai baris barang. Mode kode unik R1a hanya `NONE`, jadi baris `UNIQUE_CODE_CLEARING`/`PAYMENT_UNIQUE_CODE_INCOME` tidak pernah muncul. Total nol (mis. semua baris harga 0) → invoice tetap dibuat, jurnal dilewati (`NO_GL_IMPACT`).
7. Fulfillment `HANDED_OVER`; order → `PARTIALLY_FULFILLED` bila masih ada qty efektif belum handover, selain itu `FULFILLED` (+ event `order.fulfilled`).
8. Audit `fulfillment.handed_over`; event outbox §4.1.

Periode: `CURRENT` dari waktu posting (ADR-017), sama untuk P-02, P-03, dan posting inventory. Replay kunci yang sama → hasil asal.

Output: `{ fulfillmentId, status, invoiceId, invoiceNumber, orderStatus, cogs: string }` (`cogs` hanya bila `inventory.cost.read`).

## 6. Pembatalan per line/qty (FR-059, 3.1.8.2, DEF-R1A-68)

`order.cancelLines({ orderId, lines: [{ orderLineId, qty }], reason, idempotencyKey })`, permission `order.cancel`, order `CONFIRMED`/`IN_FULFILLMENT`/`PARTIALLY_FULFILLED`:

- qty batal ≤ qty efektif line di fulfillment yang belum `HANDED_OVER`; qty sudah handover tidak dapat dibatalkan (retur, R1b) → `VALIDATION_FAILED` `QTY_ALREADY_HANDED_OVER`;
- qty dikurangkan dari fulfillment belum-handover milik line itu, urut gudang dengan prioritas terakhir lebih dulu; fulfillment yang qty efektifnya habis → `CANCELLED`;
- reservasi terkait dilepas sebesar qty batal (`release`, `quantity_released`);
- `order_lines.qty_cancelled` naik;
- refund `REQUESTED` alasan baru `LINE_CANCELLED` sebesar Σ porsi `line_net_amount` qty batal, dihitung sama dengan §2.6 (termasuk PPN bila nanti aktif); dibulatkan ke atas ke rupiah penuh, dibatasi `amount_received − refund aktif`;
- **ongkir** ikut direfund hanya bila pembatalan ini membatalkan seluruh sisa order sebelum shipment pertama `BOOKED` (3.1.8.2); di S7a belum ada shipment, jadi syaratnya: tidak ada fulfillment `HANDED_OVER`;
- semua qty order batal → order `CANCELLED` (alasan `ALL_LINES_CANCELLED`); semua sisa sudah handover → `FULFILLED`;
- audit `order.lines_cancelled`, event `order.lines_cancelled`.

`order.cancel` penuh (`10` §6.3) tetap ada untuk order `CONFIRMED`/`IN_FULFILLMENT` tanpa fulfillment `HANDED_OVER`: semua fulfillment → `CANCELLED`, refund termasuk ongkir. Ada handover → `ORDER_NOT_CANCELLABLE`; gunakan `order.cancelLines`.

## 7. Layar dan audit

- **Tab "Fulfillment"** di Pesanan (SCR terkait 3.1.10): antrean per status dan gudang; aksi alokasikan, pecah, mulai picking, dikemas, exception, serahkan (konfirmasi dampak: stok berkurang, invoice dibuat, tidak dapat dibatalkan).
- **Detail pesanan**: daftar fulfillment + status, invoice (nomor, nilai, baris ongkir), tombol batal qty (`order.cancelLines`) dengan pratinjau refund.
- **Daftar invoice**: di detail pesanan saja pada S7a; laporan invoice/ekspor di S10.
- Audit: `fulfillment.allocated`, `fulfillment.split`, `fulfillment.exception`, `fulfillment.handed_over`, `order.lines_cancelled` (before/after tanpa PII).

## 8. S7b (garis besar, dirinci di PR docs berikutnya)

- `shipments`, `shipment_lines` (fulfillment `HANDED_OVER` metode `FLAT_RATE`), state machine 3.1.10.3, `shipment.book` (kurir + resi → `BOOKED`), `shipment.markDelivered` (`ACTUAL`), job `DELIVERED` `ASSUMED` setelah `shipping.auto_deliver_days_after_booked`.
- `COMPLETED` otomatis: job harian, `order.completion_days_after_delivery` setelah semua shipment `DELIVERED`; pickup: setelah semua fulfillment `HANDED_OVER`.
- `shipping_pass_through_entries` `COLLECTED` dicatat mulai S7b dari P-01 yang sudah ada (backfill); entri `COURIER_BILLED`/`SURPLUS_CLOSED` di S8.

## 9. Keputusan kontrak (tanpa sumber, mohon ditinjau pemilik)

| Konstanta / aturan | Nilai | Alasan |
|---|---|---|
| Panjang daftar prioritas gudang | ≤ 20 | Jauh di atas jumlah gudang UMKM; membatasi lock per checkout |
| Urutan pengurangan qty saat batal | gudang prioritas terakhir lebih dulu | Gudang utama tetap terisi untuk fulfillment yang berjalan |
| Refund batal qty | dibulatkan ke atas ke rupiah penuh, maks. dana diterima | Sama dengan `amount_due` (DEC-R1A-33); customer tidak dirugikan pecahan |
| Baris ongkir invoice | invoice pertama order | Satu kali per order, sesuai titipan per order |
| Penomoran | `FUL-`, `INV-` per company per tahun | Pola `ADJ-`/`SO-` |

## 10. Acceptance test

| ID | Isi | Slice |
|---|---|---|
| AT-FUL-01 | Alokasi: satu gudang cukup → satu reservasi; tidak ada yang cukup → dipecah sesuai prioritas; total kurang → `INSUFFICIENT_STOCK` tanpa reservasi tertinggal; gudang non-sellable/nonaktif di parameter dilewati | S7a |
| AT-FUL-02 | Receipt lunas → fulfillment `PENDING` per gudang dalam transaksi yang sama; SKU tanpa stok di gudang pertama; idempotent (late payment, replay) | S7a |
| AT-FUL-03 | Transisi: alokasi → order `IN_FULFILLMENT`; picking/packed boleh dilewati; exception butuh alasan; penjaga DB menolak edge lain dan perubahan setelah `HANDED_OVER` [K] | S7a |
| AT-FUL-04 | Pecah: qty pindah, reservasi bersama, invariant qty order line [K]; status selain `PENDING`/`ALLOCATED` ditolak | S7a |
| AT-FUL-05 | Handover: `ISSUE_OUT` nilai WAC (termasuk stok habis = sisa nilai), reservasi dikonsumsi, `cost_snapshots` = nilai movement, P-03 per gudang, invoice + P-02 seimbang, baris ongkir hanya invoice pertama, order `PARTIALLY_FULFILLED`/`FULFILLED`; replay tanpa posting kedua | S7a |
| AT-FUL-06 | Dua handover berurutan untuk line yang dipecah: total invoice = `line_net_amount` tepat (sisa pembulatan di invoice terakhir) | S7a |
| AT-FUL-07 | Stok kurang saat handover (adjustment keluar setelah reservasi) → `INSUFFICIENT_STOCK`, tidak ada invoice/jurnal/snapshot tertinggal; kebijakan posting belum disahkan → ditolak sebelum lock | S7a |
| AT-FUL-08 | Batal qty: reservasi dilepas, refund `LINE_CANCELLED` (bulat ke atas, ≤ diterima), ongkir hanya bila seluruh sisa batal tanpa handover; qty sudah handover ditolak; semua batal → `CANCELLED` | S7a |
| AT-FUL-09 | Permission dan scope gudang (`W` hanya gudangnya; gudang lain → `NOT_FOUND`); RLS company lain [K] | S7a |
| AT-FUL-10 | Handover bersamaan untuk fulfillment yang sama / dua fulfillment order sama tanpa deadlock dan tanpa issue ganda | S7a |

## 11. Catatan

- DEF-R1A-85: 3.1.10.1 menyebut status fulfillment `ALLOCATED` tetapi alokasi gudang (3.1.10.2) sudah terjadi saat `PLACED`. Di kontrak ini `ALLOCATED` berarti "diterima gudang untuk diproses" (antrean kerja), bukan pemilihan gudang.
- DEF-R1A-86: 3.1.13.3 menempatkan tagihan kurir di R1a, tetapi supplier bill di R1b; DEC-R1A-38 memindahkan tagihan kurir R1a ke S8 dengan bill minimal bertipe `COURIER`.
- Notifikasi "pesanan dikirim" ikut S7b (shipment), karena handover pickup dan kirim punya teks berbeda.
- api.md 10.5 belum mencantumkan procedure §4.1 dan §6 (lanjutan DEF-R1A-62).
