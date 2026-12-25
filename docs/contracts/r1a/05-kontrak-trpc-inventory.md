# Kontrak tRPC, Event, Permission — Slice 3: Inventory Dasar

> Bagian dari [R1a Technical Contract Pack](README.md) · Kontrak R1a-05 · Status: DRAFT
> Mengikuti kontrak R0: jenis procedure, 7 langkah konteks, `AppErrorShape`, idempotency ([`../r0/03-kontrak-trpc.md`](../r0/03-kontrak-trpc.md)), envelope event ([`../r0/04-kontrak-event.md`](../r0/04-kontrak-event.md)). Skema dan mesin posting: [`04-erd-inventory.md`](04-erd-inventory.md). Sumber procedure: api 10.6.

## 1. Permission

| Permission | Dipakai untuk | Bagian | Status di katalog |
|---|---|---|---|
| `inventory.read` | Gudang, lokasi, saldo, movement, reservasi | S3a | Ada (scope `W` untuk Warehouse Operator, kontrak `04` §6) |
| `inventory.cost.read` | `inventoryValue`, `averageCost` | S3a | Ada |
| `inventory.warehouse.manage` | Membuat/mengubah gudang dan lokasi (K-S3-3, DEC-R1A-04) | S3a | **Baru** (DEC-R1A-04, 2026-12-19): Owner `T`, Inventory Manager `C`; didaftarkan di registry permission dan template role di S3a. `company.manage` tetap "Ubah profil company" (R1b) |
| `inventory.adjustment.create` / `.approve` | Adjustment (3.1.12.1 menyebutnya `inventory.adjust`; matriks R0 `05` yang berlaku) | S3b | Ada |
| `inventory.stockCount.create` / `.submit` / `.approve` / `.post` | Stock opname | S3b | Ada |
| `inventory.cost.set` | Mengisi `fallbackUnitCost` baris masuk adjustment/opname untuk pool tanpa average cost (3.1.14.2) | S3b | **Baru** (DEF-R1A-12, DEC-R1A-08): Owner `T`, Inventory Manager `C` (diputuskan 2026-12-22). Baris matriks R0 `05` dan katalog yang digenerate di PR keputusan; template role dan backfill di migration `0013` |

## 2. Procedure (semua `companyProcedure` + `permission(...)`)

Tenant dan company dari konteks server; input tanpa `tenantId`/`companyId`. Mutation membawa `idempotencyKey` (ADR-0030). Pembatasan gudang mengikuti kontrak `04` §6.

### 2.1 S3a

| Procedure | Permission | Input | Output | Aturan |
|---|---|---|---|---|
| `inventory.warehouse.list` | `inventory.read` | `{ includeInactive?, type? }` | `Warehouse[]` | Difilter ke gudang yang diizinkan; `IN_TRANSIT` dikembalikan bertanda dan tidak pernah muncul di pilihan gudang UI |
| `inventory.warehouse.create` | `inventory.warehouse.manage` (scope ≥ `COMPANY`) | `{ code, name, branchId?, address?, isSellable?, idempotencyKey }` | `Warehouse` | Selalu `PHYSICAL`; lokasi `MAIN` dibuat otomatis; kode ganda → `CONFLICT` |
| `inventory.warehouse.update` | `inventory.warehouse.manage` (scope ≥ `COMPANY`) | `{ warehouseId, name?, branchId?, address?, isSellable?, status?, expectedUpdatedAt, idempotencyKey }` | `Warehouse` | `IN_TRANSIT`: hanya `name`; bersaldo/bereservasi → `INVALID_STATE_TRANSITION`; `updatedAt` beda → `CONFLICT` |
| `inventory.warehouse.setDefault` | `inventory.warehouse.manage` (scope ≥ `COMPANY`) | `{ warehouseId, idempotencyKey }` | `Warehouse` | Default lama dilepas lebih dulu dalam transaksi yang sama; target wajib `PHYSICAL`, sellable, `ACTIVE` |
| `inventory.location.list` | `inventory.read` | `{ warehouseId, includeInactive? }` | `Location[]` | — |
| `inventory.location.create` / `.update` / `.setDefault` | `inventory.warehouse.manage` atas gudang itu (himpunan gudang kontrak `04` §6) | `{ warehouseId, …, expectedUpdatedAt?, idempotencyKey }` | `Location` | Lokasi sistem tidak dapat diubah; default dipindah dulu sebelum default lama dinonaktifkan |
| `inventory.getBalance` | `inventory.read` | `{ warehouseId, skuId }` | `{ onHand, reserved, available, inventoryValue?, averageCost? }` | Nilai hanya bila pemanggil punya `inventory.cost.read` (api 10.6) |
| `inventory.balance.list` | `inventory.read` | `{ warehouseId?, skuIds?, search?, onlyNonZero?, cursor?, limit ≤ 100 }` | `{ items: BalanceRow[], nextCursor }` | Nilai seperti `getBalance` |
| `inventory.movement.list` | `inventory.read` | `{ warehouseId?, skuId?, postingType?, from?, to?, cursor?, limit ≤ 100 }` | `{ items: Movement[], nextCursor }` | Urut `posted_at` turun, lalu `id` |
| `inventory.reservation.list` | `inventory.read` | `{ warehouseId?, skuId?, status?, cursor?, limit ≤ 100 }` | `{ items: Reservation[], nextCursor }` | Baca saja |
| `inventoryCosting.getBalance` | `inventory.cost.read` | `{ warehouseId, skuId }` | `{ quantity, inventoryValue, averageCost }` | `quantity` dari `inventory_balances` |

Quantity, nilai, dan harga dikirim sebagai string desimal; tidak pernah `number` (ADR-011).

### 2.2 Layanan internal S3a (bukan procedure)

Dipanggil di dalam transaksi pemanggil; tidak membuka, mengulang, atau mengatur timeout transaksi (kontrak `04` §5.5).

| Fungsi | Pemakai | Aturan |
|---|---|---|
| `getAvailability(tx, { skuIds, warehouseIds? })` | S2, S4 | Hanya gudang `PHYSICAL`, `is_sellable`, `ACTIVE`; tanpa lock. api 10.6 mendefinisikan `inventory.getAvailability` sebagai procedure dengan `channel`; procedure itu dibuat di S2 di atas fungsi ini (DEF-R1A-18) |
| `reserve(tx, { sourceType, lines[{ sourceId, skuId, warehouseId, qty }], expiresAt? })` | S4 | Satu reservasi per `(sourceId, warehouseId)`; dua baris dengan pasangan sama digabung sebelum insert. `FOR SHARE` gudang, SKU lewat `lockSkusForInventory` (kontrak `04` §5.3 langkah 5), lalu lock pool urut `(warehouse_id, sku_id)`; `available < qty` → `INSUFFICIENT_STOCK` untuk seluruh panggilan (atomik); event `inventory.reserved` |
| `releaseReservations(tx, { reservationIds, reason })` | S4/S5 (batal, expiry) | Melepas **seluruh sisa** tiap reservasi. Lock pool urut `(warehouse_id, sku_id)` seperti `reserve` (mencegah deadlock); update `SET quantity_released = quantity_released + quantity_remaining, status = 'CLOSED' WHERE id = :id AND status = 'ACTIVE'`, dan `inventory_balances.quantity_reserved` pool dikurangi dalam transaksi yang sama. Atomik: bila satu saja nol baris (sudah `CLOSED`/tidak ada), seluruh panggilan `CONFLICT` dan transaksi pemanggil di-rollback. Event `inventory.reservation_released` per reservasi |
| `clearReservationExpiry(tx, { sourceType, sourceIds })` | S5 (order `CONFIRMED`) | `expires_at = NULL` pada reservasi `ACTIVE` (3.1.12.5 butir 6) |
| `postInventory(tx, request)` | S3b, S7, S8, S10 | Kontrak `04` §5; port produksi menolak `ACCOUNT_MAPPING_MISSING` sampai S6 |

Alokasi multi-gudang (3.1.10.2) milik S4; `reserve` menerima gudang yang sudah dipilih. Dependensi S2 pada `getAvailability` dicatat di `00-rencana-slice-r1a.md`.

### 2.3 S3b (dirinci 2026-12-22, nama mengikuti api 10.6)

Semua mutation membawa `idempotencyKey`; mutation atas dokumen yang ada membawa `expectedUpdatedAt` (beda → `CONFLICT`). Pemeriksaan gudang kontrak `04` §6 memakai permission procedure itu. Bentuk dan state machine: kontrak `04` §4.5–§4.6.

**Adjustment**

| Procedure | Permission | Input | Aturan |
|---|---|---|---|
| `inventory.adjustment.create` | `inventory.adjustment.create` | `warehouseId`, `reason`, `note?`, `documentDate?`, `lines[{ skuId, locationId?, quantityDelta, fallbackUnitCost?, note? }]` (1–200 baris) | Membuat `DRAFT` + nomor. `fallbackUnitCost` butuh `inventory.cost.set` (tanpa → `FORBIDDEN`), hanya untuk delta positif. SKU wajib `track_inventory` dan `ACTIVE` (lewat port katalog) |
| `inventory.adjustment.update` | `inventory.adjustment.create` | `adjustmentId`, `expectedUpdatedAt`, field header + `lines` (pengganti penuh) | Hanya `DRAFT`, hanya pembuat |
| `inventory.adjustment.cancel` | `inventory.adjustment.create` | `adjustmentId`, `expectedUpdatedAt`, `reason` | `DRAFT → CANCELLED`, hanya pembuat |
| `inventory.adjustment.submit` | `inventory.adjustment.create` | `adjustmentId`, `expectedUpdatedAt` | `DRAFT → PENDING_APPROVAL`; baris masuk ke pool tanpa riwayat biaya wajib punya `fallbackUnitCost`; bila `inventory.adjustment_requires_approval = false` langsung `POSTED` (posting di transaksi ini) |
| `inventory.adjustment.approve` | `inventory.adjustment.approve` | `adjustmentId`, `expectedUpdatedAt` | `PENDING_APPROVAL → POSTED`; approver ≠ pembuat kecuali tidak ada pemegang aktif lain yang mencakup gudang dokumen (`self_approved`, audit `SELF_APPROVED`; 04 §4.5); selain itu pembuat → `FORBIDDEN` (tanpa `detail`, sama dengan S6a). Posting + event `inventory.adjustment.posted` di transaksi ini |
| `inventory.adjustment.reject` | `inventory.adjustment.approve` | `adjustmentId`, `expectedUpdatedAt`, `reason` | `PENDING_APPROVAL → REJECTED`; aturan approver sama dengan `approve` |
| `inventory.adjustment.list` | `inventory.read` | `warehouseId?`, `status?`, `cursor?`, `limit?` (≤ 100) | Keyset `id DESC`, difilter himpunan gudang |
| `inventory.adjustment.get` | `inventory.read` | `adjustmentId` | Header + baris; `valueDelta`/`fallbackUnitCost` hanya dengan `inventory.cost.read`. Setelah `POSTED`: `postingId`, nomor jurnal per purpose |

**Stock opname**

| Procedure | Permission | Input | Aturan |
|---|---|---|---|
| `inventory.stockCount.create` | `inventory.stockCount.create` | `warehouseId`, `documentDate?`, `skuIds?`, `note?` | `DRAFT` + nomor |
| `inventory.stockCount.start` | `inventory.stockCount.create` | `stockCountId`, `expectedUpdatedAt` | `DRAFT → COUNTING`, snapshot baris |
| `inventory.stockCount.recordCounts` | `inventory.stockCount.create` | `stockCountId`, `expectedUpdatedAt`, `counts[{ skuId, locationId, countedQty, recount?, fallbackUnitCost? }]` (≤ 500) | Hanya `COUNTING`; upsert per `(sku, location)`; `system_qty_at_count` dicatat saat hitungan pertama dan hanya diperbarui bila `recount = true` (koreksi salah ketik tidak menggeser acuan); koreksi tanpa `recount` hanya oleh penghitung baris itu (selain itu `VALIDATION_FAILED`); mengisi maupun mengosongkan `fallbackUnitCost` butuh `inventory.cost.set` |
| `inventory.stockCount.submit` | `inventory.stockCount.submit` | `stockCountId`, `expectedUpdatedAt` | `COUNTING → SUBMITTED`; baris tanpa `counted_qty` → `VALIDATION_FAILED` (daftar baris di `fieldErrors`) |
| `inventory.stockCount.approve` | `inventory.stockCount.approve` | `stockCountId`, `expectedUpdatedAt` | `SUBMITTED → APPROVED`; approver bukan `submitted_by` dan bukan `counted_by` baris mana pun, kecuali tidak ada pemegang aktif yang mencakup gudang dokumen di luar seluruh pembuat (`self_approved`, audit `SELF_APPROVED`; DEC-R1A-10, DEC-R1A-11, 04 §4.6) |
| `inventory.stockCount.post` | `inventory.stockCount.post` | `stockCountId`, `expectedUpdatedAt` | `APPROVED → POSTED`; posting `STOCK_COUNT` atas `variance_qty` bila ada selisih (DEC-R1A-09), event `inventory.stock_count.posted` |
| `inventory.stockCount.cancel` | `inventory.stockCount.create` (dari `DRAFT`/`COUNTING`), `inventory.stockCount.approve` (dari `SUBMITTED`/`APPROVED`) | `stockCountId`, `expectedUpdatedAt`, `reason` | → `CANCELLED` |
| `inventory.stockCount.list` / `.get` | `inventory.read` | Seperti adjustment | `get` memuat baris, `snapshotQty`, `countedQty`, `systemQtyAtCount`, `varianceQty` (tersedia sejak dihitung; final saat `POSTED`) |

## 3. Event

Envelope 7.7.1, ditulis ke outbox dalam transaksi yang sama. Semua nama sudah ada di katalog architecture 7.7/7.7.5; tidak ada event baru (K-S3-8).

| Event | Kapan | Payload minimum | Bagian |
|---|---|---|---|
| `inventory.reserved` | `reserve` | `sourceType`, `lines[{ reservationId, sourceId, warehouseId, skuId, qty }]` | S3a |
| `inventory.reservation_released` | `releaseReservations` | `reservationId`, `qty`, `reason` | S3a |
| `inventory.cost.updated` | Average cost pool fisik berubah (mesin, langkah 11) | `warehouseId`, `skuId`, `averageCostBefore`, `averageCostAfter` | S3a |
| `inventory.adjustment.posted` | Adjustment `POSTED` (ditulis service adjustment) | `adjustmentId`, `postingId`, `warehouseId`, `lines[{ skuId, qtyDelta, valueDelta }]` | S3b |
| `inventory.stock_count.posted` | Opname `POSTED` | `stockCountId`, `postingId` (NULL bila tanpa selisih), `warehouseId`, `lines[{ skuId, locationId, varianceQty, valueDelta }]` (hanya baris dengan selisih) | S3b |

## 4. Error

Urutan pemeriksaan kontrak R0 `03` §2.1, ditambah pemeriksaan himpunan gudang (kontrak `04` §6) tepat setelah permission. Kode yang dipakai (semua terdaftar di 10.3): `NOT_FOUND`, `CONFLICT`, `VALIDATION_FAILED`, `INVALID_STATE_TRANSITION`, `FORBIDDEN`, `IDEMPOTENCY_CONFLICT`, `INSUFFICIENT_STOCK`, `REVERSAL_NOT_ALLOWED`, `ACCOUNT_MAPPING_MISSING`, `CONCURRENCY_RETRY_EXHAUSTED`, `INTERNAL_ERROR` (ADR-0033), `PERIOD_CLOSED`, `POLICY_APPROVAL_REQUIRED` (S3b).

Pemetaan constraint **per nama** (bukan per SQLSTATE saja). Pelanggaran yang tidak ada di tabel ini tetap memakai pemetaan umum kontrak `02` §5; `23514` tak dikenal dari mesin posting dicatat sebagai `INTERNAL_ERROR` karena menandakan bug, bukan input.

| Constraint / trigger | Kode |
|---|---|
| `inventory_balances_on_hand_ck`, `inventory_balances_reserved_ck`, `inventory_balance_details_on_hand_ck` | `INSUFFICIENT_STOCK` |
| `inventory_cost_balances_value_ck` | `INTERNAL_ERROR` (nilai negatif = bug WAC) |
| `inventory_movement_target_active`, `inventory_movement_sku_tracked` | `VALIDATION_FAILED` (gudang/lokasi/SKU tidak dapat menerima movement; mesin memeriksa lebih dulu di bawah lock) |
| `warehouse_inactive_with_stock`, `warehouse_unsellable_with_reservations`, `location_inactive_with_stock`, `location_default_required`, `warehouse_in_transit_locked`, `location_system_locked`, `warehouse_type_immutable` | `INVALID_STATE_TRANSITION` |
| `inventory_reservation_warehouse` | `VALIDATION_FAILED` (field `warehouseId`) |
| `sku_inventory_fields_locked` | `INVALID_STATE_TRANSITION` |
| `sku_track_inventory_open_order` (DEC-R1A-45) | `CONFLICT`, `details.reason = 'SKU_IN_OPEN_ORDER'`; dipetakan oleh `catalog.sku.update` dari nama constraint |
| `inventory_append_only`, `inventory_reservation_immutable`, `inventory_in_transit_movement`, `inventory_in_transit_reserved`, `inventory_posting_gl_required`, `inventory_projection_key_immutable`, `inventory_movements_sign_ck`, `*_r1a_null_ck` | `INTERNAL_ERROR` (tidak boleh tercapai lewat service) |
| Unique idempotency `inventory_postings` | Ditangani mesin (replay), tidak pernah ke klien |
| `inventory_postings_reversal_uq` (`23505`, migration `0010`) | `REVERSAL_NOT_ALLOWED` (posting asal sudah dibalik; DEF-R1A-24) |

**S3b:**

| Constraint / trigger | Kode |
|---|---|
| `inventory_adjustment_warehouse`, `inventory_document_location_warehouse` | `VALIDATION_FAILED` (field `warehouseId`/`locationId`) |
| `inventory_adjustment_lines_draft_only`, `stock_count_lines_counting_only`, `inventory_adjustments_status_ck`, `stock_counts_status_ck` | `INVALID_STATE_TRANSITION` |
| `inventory_adjustment_lines_uq`, `stock_count_lines_uq` | `VALIDATION_FAILED` (baris ganda) |
| `inventory_adjustments_posting_ck`, `stock_counts_posting_ck` | `INTERNAL_ERROR` |
| Kode dari akuntansi (`ACCOUNT_MAPPING_MISSING`, `PERIOD_CLOSED`, `POLICY_APPROVAL_REQUIRED`, `VALIDATION_FAILED` `BEFORE_FIRST_PERIOD`) | Diteruskan apa adanya |

Trigger memakai `RAISE … USING ERRCODE = 'check_violation', CONSTRAINT = '<nama>'` sehingga pemetaan di atas dapat membaca `err.constraint`.

## 5. Layar

| Layar | Bagian | Isi |
|---|---|---|
| SCR-019 (sebagian) | S3a | Daftar gudang + lokasi (kelola dengan `inventory.warehouse.manage`), saldo stok per gudang/SKU (nilai hanya dengan `inventory.cost.read`), riwayat movement, daftar reservasi. Tanpa tombol adjustment. Saldo akan kosong di produksi sampai ada jalur masuk stok (kontrak `04` §0) |
| SCR-019 (adjustment) | S3b | Tab "Adjustment" di Stok & gudang: daftar, buat/ubah draf (pilih gudang, alasan, baris SKU/lokasi/delta), ajukan, setujui/tolak (tanda pengaju sendiri dan `self_approved`), detail posting + nomor jurnal. Kolom nilai hanya dengan `inventory.cost.read` |
| SCR-020 | S3b | Tab "Stock opname": buat, mulai hitung, isi hasil hitung per baris, ajukan, setujui, posting, batal; ringkasan selisih setelah `POSTED` |

Semua state wajib (kosong, memuat, error, tanpa izin) seperti S1. Gudang `IN_TRANSIT` tidak muncul di pilihan gudang.

## 6. Acceptance test aplikasi

| ID | Yang dibuktikan | Bagian |
|---|---|---|
| AT-INV-02 (parsial) | Posting memakai quantity dari `inventory_balances` di bawah lock walau `balance_quantity_after` cost ledger sengaja dibuat berbeda. Bagian "R-06 melaporkan exception" diuji di S10 | S3a (port uji) |
| AT-INV-07 | Receipt 3 unit senilai Rp1.000 (`inValue`), issue 1 unit tiga kali: qty 0, nilai tepat Rp0, R-08 lulus tiap langkah | S3a (port uji) |
| AT-INV-24 (S3a) | Kegagalan dipaksa setelah insert movement, setelah update balance, dan di port jurnal uji: rollback penuh tanpa movement, cost ledger, gl link, outbox; ulang dengan key sama berhasil. **Diulang di S3b** dengan port jurnal nyata ("setelah insert jurnal") | S3a, S3b |
| AT-POST-01 | Port produksi: setiap `postInventory` ditolak `ACCOUNT_MAPPING_MISSING` tanpa baris tertinggal | S3a |
| AT-POST-02 | Key sama + payload sama → hasil asal (dibangun ulang dari ledger), termasuk setelah port periode diganti port yang menolak; payload beda → `IDEMPOTENCY_CONFLICT`; 20 request paralel key sama → satu posting | S3a (port uji) |
| AT-POST-03 | Keluar melebihi available → `INSUFFICIENT_STOCK`; posting paralel tidak pernah membuat saldo negatif | S3a (port uji) |
| AT-POST-04 | Dua posting bersamaan yang mengunci `(W1,S1)` dan `(W2,S1)` berlawanan urutan tidak menghasilkan deadlock yang lolos ke klien (runner mengulang) | S3a (port uji) |
| AT-POST-05 | Reversal posting keluar mengembalikan qty + nilai persis; reversal posting masuk setelah ada keluar dari pool → `REVERSAL_NOT_ALLOWED` | S3a (port uji) |
| AT-POST-06 | Nonaktifkan gudang paralel dengan posting masuk: salah satu menunggu, hasil akhir tidak pernah gudang `INACTIVE` bersaldo; sama untuk `track_inventory` SKU | S3a (port uji) |
| AT-POST-07 | `@solva/domain/testing` tidak diimpor dari `apps/*/src` atau `packages/*/src` | S3a |
| AT-RSV-04 | `reserve` paralel melebihi available: sebagian berhasil, sisanya `INSUFFICIENT_STOCK`; `quantity_reserved` = `SUM(quantity_remaining)` reservasi `ACTIVE` | S3a |
| AT-RSV-05 | `releaseReservations` ganda: yang kedua `CONFLICT`, saldo tidak berubah; `reserve` + `release` bersamaan pada pool yang sama tanpa deadlock | S3a |
| AT-RSV-06 | `getAvailability` mengabaikan `IN_TRANSIT`, gudang non-sellable, dan gudang `INACTIVE` | S3a |
| AT-WH-06 | `warehouse.update`: `IN_TRANSIT` hanya nama; gudang bersaldo tidak dapat dinonaktifkan; `setDefault` memindahkan default secara atomik | S3a |
| AT-WH-11 | `location.setDefault` memindahkan default lokasi dalam satu transaksi; commit dengan nol atau dua default `ACTIVE` per gudang ditolak `location_default_required` | S3a |
| AT-POST-08 | Commit posting tanpa baris `inventory_posting_gl_links` ditolak `inventory_posting_gl_required` | S3a |
| AT-WH-07 | Lintas company: user company A tidak dapat membaca/mengubah gudang, saldo, movement company B (`NOT_FOUND`) | S3a |
| AT-WH-09 (P-05 inventory) | Pemegang `inventory.read` scope `WAREHOUSE` gudang W1: `getBalance` W2 → `FORBIDDEN`; `balance.list` tanpa filter hanya memuat W1 | S3a |
| AT-WH-10 | `provisionTenant` membuat `IN_TRANSIT` + `MAIN`; dijalankan ulang tanpa duplikasi; `verifyProvisionedTenant` gagal bila salah satu hilang | S3a |
| AT-INV-COST | `getBalance` tanpa `inventory.cost.read` tidak memuat `inventoryValue`/`averageCost` | S3a |
| AT-ADJ-01 | Adjustment masuk dan keluar dalam satu dokumen: movement + cost ledger + dua jurnal (P-12 Debit `INVENTORY`/Kredit `INVENTORY_ADJUSTMENT`, P-13 sebaliknya), `inventory_posting_gl_links` dua baris, event `inventory.adjustment.posted`, nilai jurnal = jumlah `|valueDelta|` | S3b |
| AT-ADJ-02 | Maker-checker `approve` dan `reject`: pembuat tidak dapat memutuskan (`FORBIDDEN`) bila ada pemegang aktif lain yang mencakup gudang dokumen; tidak ada → `self_approved = true` + audit `SELF_APPROVED` | S3b |
| AT-ADJ-03 | `inventory.adjustment_requires_approval = false`: `submit` langsung `POSTED` | S3b |
| AT-ADJ-04 | Keluar melebihi available saat approve → `INSUFFICIENT_STOCK`, dokumen tetap `PENDING_APPROVAL`, tanpa movement/jurnal | S3b |
| AT-ADJ-05 | `fallbackUnitCost`: tanpa `inventory.cost.set` → `FORBIDDEN`; pada delta negatif → `VALIDATION_FAILED`; `submit` baris masuk pool tanpa riwayat biaya tanpa nilai → `VALIDATION_FAILED`; pool tanpa riwayat memakai nilainya; pool yang mendapat riwayat sebelum approve memakai average cost | S3b |
| AT-ADJ-06 | Tanpa pengesahan kebijakan → `POLICY_APPROVAL_REQUIRED`; mapping `INVENTORY_ADJUSTMENT` hilang → `ACCOUNT_MAPPING_MISSING`; keduanya tanpa baris tertinggal | S3b |
| AT-ADJ-07 | Approve paralel dua kali → satu posting; replay key sama → hasil asal; `expectedUpdatedAt` basi → `CONFLICT` | S3b |
| AT-ADJ-08 | Update/hapus baris setelah `DRAFT` ditolak trigger; gudang `IN_TRANSIT` ditolak; RLS lintas company `NOT_FOUND` | S3b |
| AT-ADJ-09 | Adjustment bernilai 0 (masuk ke pool dengan average cost 0): `postSystemJournal` tetap dipanggil (mapping dicek), link `NO_GL_IMPACT`; waktu posting sebelum `first_period_start` → `VALIDATION_FAILED` `BEFORE_FIRST_PERIOD`; company tanpa akuntansi ter-provision → `ACCOUNT_MAPPING_MISSING` `ACCOUNTING_NOT_PROVISIONED` | S3b |
| AT-CNT-01 | Alur penuh: snapshot, movement sebelum barang dihitung, hitung (`system_qty_at_count` = snapshot + movement itu), movement sesudah dihitung, posting; selisih = `counted − system_qty_at_count`, on-hand akhir = on-hand terkini + selisih | S3b |
| AT-CNT-02 | Submit dengan baris belum dihitung → `VALIDATION_FAILED`; opname tanpa selisih → `POSTED` tanpa posting | S3b |
| AT-CNT-03 | Opname dengan baris lebih dan kurang sekaligus → dua jurnal (P-12 dan P-13); `post` paralel → satu posting; replay key sama → hasil asal | S3b |
| AT-CNT-04 | Scope `WAREHOUSE`: operator W1 membuat/mengisi opname W1, `FORBIDDEN` untuk W2; tidak dapat `approve`/`post` | S3b |
| AT-CNT-06 | Maker-checker `approve` termasuk penghitung yang bukan pengaju (DEC-R1A-10); koreksi tanpa `recount` tidak menggeser `system_qty_at_count`; `cancel` dari `SUBMITTED`/`APPROVED` hanya pemegang `approve`; filter `scope_sku_ids`; baris temuan di pool tanpa riwayat biaya wajib `fallbackUnitCost` saat `submit` | S3b |
| AT-CNT-05 | Kekurangan fisik pada stok yang direservasi → `INSUFFICIENT_STOCK` | S3b |
| AT-CNT-07 | Dua pemegang `approve`, satu pengaju dan satu penghitung: salah satu dapat menyetujui dengan `self_approved = true`; ada pemegang ketiga yang bukan pembuat → keduanya `FORBIDDEN` (DEC-R1A-11) | S3b |
| AT-INV-24 (S3b) | Kegagalan dipaksa setelah insert jurnal: rollback penuh tanpa movement, jurnal, link, outbox, dan status dokumen tidak berubah | S3b |
| AT-POST-01b | Port produksi: jenis yang belum didukung (sejak S10a: `REVERSAL` atas `ISSUE`) ditolak `ACCOUNT_MAPPING_MISSING` (`POSTING_TYPE_NOT_AVAILABLE`) tanpa baris tertinggal; `ADJUSTMENT` tanpa pengesahan → `POLICY_APPROVAL_REQUIRED` tanpa baris tertinggal | S3b |
| AT-POST-10 | Reversal posting `ADJUSTMENT` lewat port produksi membalik setiap jurnal asal (P-12 dan P-13) dengan `reverseSystemJournal` | S3b |

Ditugaskan ke slice lain: AT-INV-04, AT-INV-05, AT-INV-06 (rekonsiliasi, rebuild) dan AT-INV-02 bagian R-06 → S10b; AT-INV-25 (checkpoint) → R1b (DEC-R1A-82).

## 7. Keputusan terbuka

| ID | Pertanyaan | Default | Dampak |
|---|---|---|---|
| DEC-R1A-03 | Urutan S3 terhadap S6 | **Diputuskan 2026-12-18:** S3a → S6 → S3b (kontrak `04` §0) | — |
| DEC-R1A-04 | Apakah pengelolaan gudang/lokasi perlu permission sendiri | **Diputuskan 2026-12-19:** permission baru `inventory.warehouse.manage` (Owner `T`, Inventory Manager `C`); `company.manage` tidak dipakai untuk gudang | — |
| DEC-R1A-08 | Siapa pemegang `inventory.cost.set` | **Diputuskan 2026-12-22:** Owner `T`, Inventory Manager `C`. Nilai hanya diisi saat membuat adjustment/mengisi hitungan opname; Finance tidak memegang `adjustment.create`/`stockCount.create`, sehingga pemberian ke Finance tidak terpakai | Menentukan siapa yang dapat memasukkan nilai pool baru |
| DEC-R1A-09 | Dasar selisih opname | **Diputuskan 2026-12-22:** `counted − system_qty_at_count` (on-hand saat barang itu dihitung = on-hand saat `COUNTING` dimulai + movement sampai dihitung), diposting sebagai delta. Alternatif harfiah `counted − on-hand saat posting` salah bila ada movement antara hitung dan posting (mis. penjualan selama menunggu approval) | Ketepatan stok setelah opname |
| DEC-R1A-10 | Maker-checker opname | **Diputuskan 2026-12-22:** approver bukan `submitted_by` dan bukan `counted_by` baris mana pun, kecuali satu pemegang (`SELF_APPROVED`; cara hitung per gudang di changelog A.17, diperluas DEC-R1A-11), karena selisih opname adalah adjustment `COUNT_DIFFERENCE` (3.1.12.1) dan adjustment wajib maker-checker (3.1.2.4) | Pemisahan tugas atas perubahan nilai persediaan |
| DEC-R1A-11 | Opname yang semua approver-nya juga pembuat (DEF-R1A-44) | **Diputuskan 2026-12-22:** pemegang lain dihitung di luar seluruh pembuat (pengaju dan penghitung); bila nol, salah satu pembuat boleh menyetujui dan dokumen ditandai `self_approved` (audit `SELF_APPROVED`) | Tanpa ini opname dapat buntu bila semua approver ikut menghitung |
