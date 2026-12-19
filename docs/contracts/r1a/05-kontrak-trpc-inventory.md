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
| `inventory.cost.set` | Unit cost adjustment masuk ke pool tanpa average cost (3.1.14.2) | S3b | **Belum ada** — ditambahkan ke matriks di PR S3b (DEF-R1A-12) |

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

### 2.3 S3b (dirinci ulang setelah S6, nama mengikuti api 10.6)

| Procedure | Permission | Aturan |
|---|---|---|
| `inventory.adjustment.create` / `.update` / `.cancel` | `inventory.adjustment.create` | Hanya `DRAFT` |
| `inventory.adjustment.submit` | `inventory.adjustment.create` | `DRAFT → PENDING_APPROVAL`, atau langsung `POSTED` bila approval dimatikan |
| `inventory.adjustment.approve` / `.reject` | `inventory.adjustment.approve` | Approver ≠ pembuat (kecuali satu pemegang, 3.1.2.4); posting terjadi saat approve |
| `inventory.stockCount.create` / `.start` / `.recordCounts` / `.submit` / `.approve` / `.post` / `.cancel` | `inventory.stockCount.*` | State machine kontrak `04` §4.6 |
| `inventory.adjustment.list` / `.get`, `inventory.stockCount.list` / `.get` | `inventory.read` | — |

## 3. Event

Envelope 7.7.1, ditulis ke outbox dalam transaksi yang sama. Semua nama sudah ada di katalog architecture 7.7/7.7.5; tidak ada event baru (K-S3-8).

| Event | Kapan | Payload minimum | Bagian |
|---|---|---|---|
| `inventory.reserved` | `reserve` | `sourceType`, `lines[{ reservationId, sourceId, warehouseId, skuId, qty }]` | S3a |
| `inventory.reservation_released` | `releaseReservations` | `reservationId`, `qty`, `reason` | S3a |
| `inventory.cost.updated` | Average cost pool fisik berubah (mesin, langkah 11) | `warehouseId`, `skuId`, `averageCostBefore`, `averageCostAfter` | S3a |
| `inventory.adjustment.posted` | Adjustment `POSTED` (ditulis service adjustment) | `adjustmentId`, `postingId`, `warehouseId`, `lines[{ skuId, qtyDelta, valueDelta }]` | S3b |
| `inventory.stock_count.posted` | Opname `POSTED` | `stockCountId`, `postingId`, `warehouseId`, `lines[…]` | S3b |

## 4. Error

Urutan pemeriksaan kontrak R0 `03` §2.1, ditambah pemeriksaan himpunan gudang (kontrak `04` §6) tepat setelah permission. Kode yang dipakai (semua terdaftar di 10.3): `NOT_FOUND`, `CONFLICT`, `VALIDATION_FAILED`, `INVALID_STATE_TRANSITION`, `FORBIDDEN`, `IDEMPOTENCY_CONFLICT`, `INSUFFICIENT_STOCK`, `REVERSAL_NOT_ALLOWED`, `ACCOUNT_MAPPING_MISSING`, `CONCURRENCY_RETRY_EXHAUSTED`, `INTERNAL_ERROR` (ADR-0033), `PERIOD_CLOSED` (S3b).

Pemetaan constraint **per nama** (bukan per SQLSTATE saja). Pelanggaran yang tidak ada di tabel ini tetap memakai pemetaan umum kontrak `02` §5; `23514` tak dikenal dari mesin posting dicatat sebagai `INTERNAL_ERROR` karena menandakan bug, bukan input.

| Constraint / trigger | Kode |
|---|---|
| `inventory_balances_on_hand_ck`, `inventory_balances_reserved_ck`, `inventory_balance_details_on_hand_ck` | `INSUFFICIENT_STOCK` |
| `inventory_cost_balances_value_ck` | `INTERNAL_ERROR` (nilai negatif = bug WAC) |
| `inventory_movement_target_active`, `inventory_movement_sku_tracked` | `VALIDATION_FAILED` (gudang/lokasi/SKU tidak dapat menerima movement; mesin memeriksa lebih dulu di bawah lock) |
| `warehouse_inactive_with_stock`, `warehouse_unsellable_with_reservations`, `location_inactive_with_stock`, `location_default_required`, `warehouse_in_transit_locked`, `location_system_locked`, `warehouse_type_immutable` | `INVALID_STATE_TRANSITION` |
| `inventory_reservation_warehouse` | `VALIDATION_FAILED` (field `warehouseId`) |
| `sku_inventory_fields_locked` | `INVALID_STATE_TRANSITION` |
| `inventory_append_only`, `inventory_reservation_immutable`, `inventory_in_transit_movement`, `inventory_in_transit_reserved`, `inventory_posting_gl_required`, `inventory_projection_key_immutable`, `inventory_movements_sign_ck`, `*_r1a_null_ck` | `INTERNAL_ERROR` (tidak boleh tercapai lewat service) |
| Unique idempotency `inventory_postings` | Ditangani mesin (replay), tidak pernah ke klien |
| `inventory_postings_reversal_uq` (`23505`, migration `0010`) | `REVERSAL_NOT_ALLOWED` (posting asal sudah dibalik; DEF-R1A-24) |

Trigger memakai `RAISE … USING ERRCODE = 'check_violation', CONSTRAINT = '<nama>'` sehingga pemetaan di atas dapat membaca `err.constraint`.

## 5. Layar

| Layar | Bagian | Isi |
|---|---|---|
| SCR-019 (sebagian) | S3a | Daftar gudang + lokasi (kelola dengan `inventory.warehouse.manage`), saldo stok per gudang/SKU (nilai hanya dengan `inventory.cost.read`), riwayat movement, daftar reservasi. Tanpa tombol adjustment. Saldo akan kosong di produksi sampai ada jalur masuk stok (kontrak `04` §0) |
| SCR-019 (adjustment) | S3b | Buat/ajukan/setujui adjustment |
| SCR-020 | S3b | Stock opname |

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
| AT-ADJ-*, AT-CNT-* | Adjustment dan opname, maker-checker, jurnal P-12/P-13 | S3b (ditulis bersama kontrak S3b) |

Ditugaskan ke slice lain: AT-INV-04, AT-INV-05, AT-INV-06 (rekonsiliasi, rebuild) dan AT-INV-25 (checkpoint) → S10; AT-INV-02 bagian R-06 → S10.

## 7. Keputusan terbuka

| ID | Pertanyaan | Default | Dampak |
|---|---|---|---|
| DEC-R1A-03 | Urutan S3 terhadap S6 | **Diputuskan 2026-12-18:** S3a → S6 → S3b (kontrak `04` §0) | — |
| DEC-R1A-04 | Apakah pengelolaan gudang/lokasi perlu permission sendiri | **Diputuskan 2026-12-19:** permission baru `inventory.warehouse.manage` (Owner `T`, Inventory Manager `C`); `company.manage` tidak dipakai untuk gudang | — |
