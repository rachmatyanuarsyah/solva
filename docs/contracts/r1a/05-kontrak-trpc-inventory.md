# Kontrak tRPC, Event, Permission — Slice 3: Inventory Dasar

> Bagian dari [R1a Technical Contract Pack](README.md) · Kontrak R1a-05 · Status: DRAFT
> Mengikuti kontrak R0: jenis procedure, 7 langkah konteks, `AppErrorShape`, idempotency ([`../r0/03-kontrak-trpc.md`](../r0/03-kontrak-trpc.md)), envelope event ([`../r0/04-kontrak-event.md`](../r0/04-kontrak-event.md)). Skema: [`04-erd-inventory.md`](04-erd-inventory.md). Sumber procedure: api 10.6.

## 1. Permission

| Permission | Dipakai untuk | Bagian | Status di katalog |
|---|---|---|---|
| `inventory.read` | Gudang, lokasi, saldo, movement, reservasi | S3a | Ada |
| `inventory.cost.read` | `inventoryValue`, `averageCost`, cost ledger | S3a | Ada |
| `company.manage` | Membuat/mengubah gudang dan lokasi (K-S3-3) | S3a | Ada |
| `inventory.adjustment.create` / `.approve` | Adjustment (api 10.6 menyebutnya `inventory.adjust`; matriks R0 `05` yang berlaku) | S3b | Ada |
| `inventory.stockCount.create` / `.submit` / `.approve` / `.post` | Stock opname | S3b | Ada |
| `inventory.cost.set` | Unit cost adjustment masuk ke pool tanpa average cost (3.1.14.2) | S3b | **Belum ada** — ditambahkan ke matriks R0 `05` di PR S3b (DEF-R1A-12) |

Tidak ada permission baru di S3a.

## 2. Procedure (semua `companyProcedure` + `permission(...)`)

Tenant dan company dari konteks server; input tanpa `tenantId`/`companyId`. Mutation membawa `idempotencyKey` (ADR-0030).

### 2.1 S3a

| Procedure | Permission | Input | Output | Aturan |
|---|---|---|---|---|
| `inventory.warehouse.list` | `inventory.read` | `{ includeInactive?, type? }` | `Warehouse[]` | `IN_TRANSIT` ikut dikembalikan (bertanda), tetapi tidak pernah muncul di pilihan gudang UI (3.1.12.6 butir 4) |
| `inventory.warehouse.create` | `company.manage` | `{ code, name, branchId?, address?, isSellable?, idempotencyKey }` | `Warehouse` | Selalu `PHYSICAL`; lokasi `MAIN` dibuat otomatis; kode ganda → `CONFLICT` |
| `inventory.warehouse.update` | `company.manage` | `{ warehouseId, name?, branchId?, address?, isSellable?, status?, version, idempotencyKey }` | `Warehouse` | `IN_TRANSIT`: hanya `name`; menonaktifkan gudang bersaldo → `INVALID_STATE_TRANSITION` |
| `inventory.warehouse.setDefault` | `company.manage` | `{ warehouseId, idempotencyKey }` | `Warehouse` | Default lama dilepas lebih dulu dalam transaksi yang sama; target wajib `PHYSICAL`, sellable, `ACTIVE` |
| `inventory.location.list` / `.create` / `.update` | `inventory.read` / `company.manage` | `{ warehouseId, … }` | `Location` | Lokasi sistem tidak dapat diubah |
| `inventory.getBalance` | `inventory.read` | `{ warehouseId, skuId }` | `{ onHand, reserved, available, inventoryValue?, averageCost? }` | Nilai hanya bila pemanggil punya `inventory.cost.read` (api 10.6) |
| `inventory.balance.list` | `inventory.read` | `{ warehouseId?, skuIds?, search?, onlyNonZero?, cursor, limit ≤ 100 }` | `{ items: BalanceRow[], nextCursor }` | Nilai seperti `getBalance` |
| `inventory.movement.list` | `inventory.read` | `{ warehouseId?, skuId?, postingType?, from?, to?, cursor, limit ≤ 100 }` | `{ items: Movement[], nextCursor }` | Urut `posted_at` turun, lalu `id` |
| `inventory.reservation.list` | `inventory.read` | `{ warehouseId?, skuId?, status?, cursor, limit ≤ 100 }` | `{ items: Reservation[], nextCursor }` | Baca saja |
| `inventoryCosting.getBalance` | `inventory.cost.read` | `{ warehouseId, skuId }` | `{ quantity, inventoryValue, averageCost }` | `quantity` dari `inventory_balances` |

Quantity, nilai, dan harga dikirim sebagai string desimal; tidak pernah `number` (ADR-011).

**Layanan internal (bukan procedure)** yang disediakan S3a untuk slice berikutnya, dipanggil dalam transaksi pemanggil:

| Fungsi | Pemakai | Aturan |
|---|---|---|
| `getAvailability(tx, { skuIds, warehouseIds? })` | S2 (storefront), S4 (checkout) | Hanya gudang `PHYSICAL`, `is_sellable`, `ACTIVE`; tanpa lock |
| `reserve(tx, { sourceType, sourceId, lines[{ skuId, qty, warehouseId }], expiresAt? })` | S4 | Lock urut `(warehouse_id, sku_id)`; `available < qty` → `INSUFFICIENT_STOCK`; event `inventory.reserved` |
| `releaseReservation(tx, { reservationId, qty, reason })` | S4/S5 (batal, expiry) | `WHERE status = 'ACTIVE' AND quantity_remaining >= :qty`; nol baris → `CONFLICT` (pelepasan ganda); event `inventory.reservation_released` |
| `consumeReservation(tx, …)` | S7 (handover) | Dipanggil dari dalam posting issue |
| `postInventory(tx, request)` | S3b, S7, S8, S10 | §5 kontrak `04`; port jurnal/periode produksi menolak sampai S6 |

Alokasi multi-gudang (3.1.10.2) adalah tanggung jawab S4; `reserve` menerima gudang yang sudah dipilih.

### 2.2 S3b (dirinci ulang setelah S6, nama mengikuti api 10.6)

| Procedure | Permission | Aturan |
|---|---|---|
| `inventory.adjustment.create` / `.update` / `.cancel` | `inventory.adjustment.create` | Hanya `DRAFT` |
| `inventory.adjustment.submit` | `inventory.adjustment.create` | `DRAFT → PENDING_APPROVAL`, atau langsung `POSTED` bila approval dimatikan |
| `inventory.adjustment.approve` / `.reject` | `inventory.adjustment.approve` | Approver ≠ pembuat (kecuali satu pemegang, 3.1.2.4); posting terjadi saat approve |
| `inventory.stockCount.create` / `.start` / `.recordCounts` / `.submit` / `.approve` / `.post` / `.cancel` | `inventory.stockCount.*` | State machine kontrak `04` §4.5 |
| `inventory.adjustment.list` / `.get`, `inventory.stockCount.list` / `.get` | `inventory.read` | — |

## 3. Event

Envelope 7.7.1, ditulis ke outbox dalam transaksi yang sama (kontrak R0 `04`).

| Event | Kapan | Payload minimum | Bagian |
|---|---|---|---|
| `warehouse.created` / `warehouse.updated` | Gudang dibuat/diubah | `warehouseId`, `changedFields[]` | S3a |
| `inventory.reserved` | `reserve` | `sourceType`, `sourceId`, `lines[{ reservationId, warehouseId, skuId, qty }]` | S3a |
| `inventory.reservation_released` | `releaseReservation` | `reservationId`, `qty`, `reason` | S3a |
| `inventory.cost.updated` | Average cost pool fisik berubah | `warehouseId`, `skuId`, `averageCostBefore`, `averageCostAfter` | S3a (mesin) |
| `inventory.adjustment.posted` | Adjustment `POSTED` | `adjustmentId`, `postingId`, `warehouseId`, `lines[{ skuId, qtyDelta, valueDelta }]` | S3b |
| `inventory.stock_count.posted` | Opname `POSTED` | `stockCountId`, `postingId`, `warehouseId`, `lines[…]` | S3b |

Event `inventory.*` yang mengubah ketersediaan menjadi pemicu invalidasi cache availability storefront (S2).

## 4. Error

Urutan pemeriksaan kontrak R0 `03` §2.1. Kode yang dipakai (semua sudah terdaftar di 10.3): `NOT_FOUND`, `CONFLICT`, `VALIDATION_FAILED`, `INVALID_STATE_TRANSITION`, `FORBIDDEN`, `IDEMPOTENCY_CONFLICT`, `INSUFFICIENT_STOCK`, `ACCOUNT_MAPPING_MISSING`, `CONCURRENCY_RETRY_EXHAUSTED`, `PERIOD_CLOSED` (S3b). Pemetaan constraint sama dengan kontrak `02` §5; pelanggaran `CHECK` saldo/reservasi (`23514`) dari jalur posting dipetakan ke `INSUFFICIENT_STOCK`, bukan `VALIDATION_FAILED`.

## 5. Layar

| Layar | Bagian | Isi |
|---|---|---|
| SCR-019 (sebagian) | S3a | Daftar gudang + lokasi (kelola dengan `company.manage`), saldo stok per gudang/SKU (nilai hanya dengan `inventory.cost.read`), riwayat movement, daftar reservasi. Tanpa tombol adjustment |
| SCR-019 (adjustment) | S3b | Buat/ajukan/setujui adjustment |
| SCR-020 | S3b | Stock opname |

Semua state wajib (kosong, memuat, error, tanpa izin) seperti S1. Gudang `IN_TRANSIT` tidak muncul di pilihan gudang.

## 6. Acceptance test aplikasi

| ID | Yang dibuktikan | Bagian |
|---|---|---|
| AT-INV-02 | Posting memakai quantity dari `inventory_balances` di bawah lock walau `balance_quantity_after` cost ledger sengaja dibuat berbeda | S3a (port uji) |
| AT-INV-07 | Masuk 3 unit senilai Rp1.000, keluar 1 unit tiga kali: saldo akhir qty 0, nilai tepat Rp0, R-08 lulus tiap langkah | S3a (port uji) |
| AT-INV-24 | Kegagalan dipaksa setelah insert movement, setelah update balance, dan di port jurnal: rollback penuh tanpa movement, cost ledger, outbox; ulang dengan key sama berhasil | S3a (port uji) |
| AT-POST-01 | Port jurnal produksi S3a: setiap `postInventory` ditolak `ACCOUNT_MAPPING_MISSING` tanpa baris yang tertinggal | S3a |
| AT-POST-02 | Key idempotency sama + payload sama → hasil asal; payload beda → `IDEMPOTENCY_CONFLICT`; 20 request paralel key sama → satu posting | S3a (port uji) |
| AT-POST-03 | Keluar melebihi available → `INSUFFICIENT_STOCK`; posting paralel tidak pernah membuat saldo negatif | S3a (port uji) |
| AT-POST-04 | Dua posting bersamaan yang mengunci pool `(W1,S1)` dan `(W2,S1)` berlawanan urutan tidak menghasilkan deadlock yang lolos ke klien | S3a (port uji) |
| AT-RSV-04 | `reserve` paralel melebihi available: sebagian berhasil, sisanya `INSUFFICIENT_STOCK`; `quantity_reserved` = `SUM(quantity_remaining)` reservasi `ACTIVE` | S3a |
| AT-RSV-05 | `releaseReservation` ganda: yang kedua `CONFLICT`, saldo tidak berubah | S3a |
| AT-RSV-06 | `getAvailability` mengabaikan `IN_TRANSIT`, gudang non-sellable, dan gudang `INACTIVE` | S3a |
| AT-WH-06 | `warehouse.update`: `IN_TRANSIT` hanya nama; gudang bersaldo tidak dapat dinonaktifkan; `setDefault` memindahkan default secara atomik | S3a |
| AT-WH-07 | Lintas company: user company A tidak dapat membaca/mengubah gudang, saldo, movement company B (`NOT_FOUND`) | S3a |
| AT-INV-COST | `getBalance` tanpa `inventory.cost.read` tidak memuat `inventoryValue`/`averageCost` | S3a |
| AT-ADJ-01…, AT-CNT-01… | Adjustment dan opname, maker-checker, jurnal P-12/P-13 | S3b (ditulis bersama kontrak S3b) |

AT-INV-04 dan AT-INV-05 (rebuild + rekonsiliasi) milik S10; AT-INV-25 milik S10 setelah checkpoint ada.

## 7. Keputusan terbuka

| ID | Pertanyaan | Default | Dampak |
|---|---|---|---|
| DEC-R1A-03 | Urutan S3 terhadap S6 | **Diputuskan 2026-12-18:** S3a → S6 → S3b (kontrak `04` §0) | — |
| DEC-R1A-04 | Apakah `inventory.warehouse.create/update` perlu permission sendiri (mis. `inventory.warehouse.manage`) | `company.manage` (K-S3-3) | Role Warehouse tidak dapat menambah lokasi tanpa `company.manage` |
