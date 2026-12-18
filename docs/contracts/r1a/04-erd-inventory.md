# ERD Fisik — Slice 3: Inventory Dasar

> Bagian dari [R1a Technical Contract Pack](README.md) · Kontrak R1a-05 · Status: DRAFT
> Sumber: requirements [3.1.12](../../requirements/12-inventory.md), [3.1.14](../../requirements/14-costing.md) (WAC, presisi), [3.1.10.2](../../requirements/10-fulfillment-pengiriman.md) (alokasi gudang), [3.1.1.5](../../requirements/01-platform-tenancy.md) (provisioning); data-model 9.3, 9.6; ADR-008, ADR-009, ADR-010, ADR-011, ADR-017; roadmap 17.4 (AT-INV).
> Materialisasi: S3a migration `0009_inventory_core.sql`; S3b migration (setelah S6) untuk adjustment, stock opname, dan FK periode.

## 0. Pembagian slice (DEC-R1A-03, diputuskan pemilik produk 2026-12-18)

3.1.12.4 mewajibkan setiap posting inventory menulis jurnal, memakai periode efektif, dan menolak posting bila mapping akun tidak lengkap, dalam transaksi yang sama. Periode, mapping, dan jurnal baru ada di S6. Karena itu S3 dipecah:

| Bagian | Isi | Urutan |
|---|---|---|
| **S3a** | Gudang + lokasi, warehouse `IN_TRANSIT` per company, skema ledger dan proyeksi, mesin posting (tanpa jalur posting publik), layanan reservasi (dipakai S4), layar baca stok/movement | Sekarang |
| S6 | Akuntansi dasar: COA, mapping, periode, jurnal | Setelah S3a |
| **S3b** | Dokumen adjustment dan stock opname, posting lengkap dengan jurnal P-12/P-13 dan periode efektif, FK periode | Setelah S6 |

Tidak ada penyimpangan dari 3.1.12.4: selama S6 belum ada, port jurnal produksi selalu menolak dengan `ACCOUNT_MAPPING_MISSING`, sehingga tidak ada posting yang lolos tanpa jurnal (§5).

## 1. Tabel

| Tabel | Isi | Bagian | Mutabilitas | `created_by` |
|---|---|---|---|---|
| `warehouses` | Gudang `PHYSICAL`/`IN_TRANSIT`, `is_sellable`, `is_default`, status | S3a | Update via service | ya |
| `warehouse_locations` | Lokasi per gudang; minimal satu `is_default`; `IN_TRANSIT` punya satu lokasi sistem | S3a | Update via service | ya |
| `inventory_postings` | Header posting + klaim idempotency (`posting_type`, `idempotency_key`, `request_hash`) | S3a | Insert-only | ya |
| `inventory_movements` | **Satu-satunya sumber quantity** | S3a | Insert-only | ya |
| `inventory_balances` | Proyeksi on-hand/reserved per pool | S3a | Update hanya oleh posting/reservasi service | — |
| `inventory_balance_details` | Proyeksi per lokasi/lot/transfer | S3a | Update hanya oleh posting service | — |
| `inventory_cost_balances` | Proyeksi nilai + average cost per pool, **tanpa kolom quantity** | S3a | Update hanya oleh posting service | — |
| `inventory_cost_ledger` | Ledger nilai (PK `bigint identity`, urutan = urutan posting) | S3a | Insert-only | ya |
| `inventory_reservations` | Reservasi per sumber (`ORDER_LINE` di R1a) | S3a | Status via state machine 3.1.12.5 | ya |
| `inventory_adjustments`, `inventory_adjustment_lines` | Dokumen adjustment (maker-checker) | S3b | State machine §4.4 | ya |
| `stock_counts`, `stock_count_lines` | Dokumen stock opname | S3b | State machine §4.5 | ya |

Tidak dibuat di R1a: `inventory_lots` (R2), `stock_transfers*` (R1b), `inventory_period_snapshots` dan `inventory_reconciliation_*` (S10), `cost_snapshots` (S7).

Tipe mengikuti 9.1 dan 3.1.14.4: quantity `NUMERIC(20,6)`, nilai `NUMERIC(19,4)`, average/unit cost `NUMERIC(24,8)`, status `TEXT` + `CHECK`, PK UUIDv7 diisi aplikasi (kecuali `inventory_cost_ledger`).

## 2. Kunci dan FK

Setiap tabel: `tenant_id`, `company_id NOT NULL`, `UNIQUE (tenant_id, company_id, id)` (L-7), FK komposit (L-3, ADR-008).

| Aturan | Penegakan |
|---|---|
| Kode gudang unik per company | `warehouses_code_uq (tenant_id, company_id, code)` |
| Tepat satu `IN_TRANSIT` per company | Partial unique `(tenant_id, company_id) WHERE warehouse_type = 'IN_TRANSIT'` |
| `IN_TRANSIT` selalu non-sellable, bukan default | `CHECK (warehouse_type = 'PHYSICAL' OR (is_sellable = false AND is_default = false))` |
| Maksimal satu gudang default per company, dan default wajib `PHYSICAL` + sellable + `ACTIVE` | Partial unique `(tenant_id, company_id) WHERE is_default`; `CHECK (NOT is_default OR (is_sellable AND status = 'ACTIVE'))` |
| Lokasi milik gudang yang sama dengan movement/detail | FK `(tenant_id, company_id, warehouse_id, location_id)` → `warehouse_locations (tenant_id, company_id, warehouse_id, id)` |
| Satu lokasi default per gudang | Partial unique `(tenant_id, company_id, warehouse_id) WHERE is_default` |
| Movement, balance, reservasi menunjuk gudang/SKU company sendiri | FK komposit ke `warehouses` dan `skus` |
| Grain pool | `inventory_balances`: `UNIQUE (tenant_id, company_id, warehouse_id, sku_id)`; `inventory_cost_balances` sama, + FK 1:1 ke grain `inventory_balances` |
| Grain detail | `UNIQUE NULLS NOT DISTINCT (tenant_id, company_id, warehouse_id, location_id, sku_id, lot_id, stock_transfer_id)` |
| Posting idempotent | `UNIQUE (tenant_id, company_id, posting_type, idempotency_key)` |
| Movement unik per posting | `UNIQUE NULLS NOT DISTINCT (inventory_posting_id, warehouse_id, sku_id, lot_id, stock_transfer_line_id, movement_type)` |
| Cost ledger 1:1 movement | `inventory_movement_id UNIQUE`; `CHECK ((inventory_movement_id IS NULL) = (quantity_delta = 0))` |
| Reservasi aktif unik per sumber | Partial unique `(tenant_id, company_id, source_type, source_id, warehouse_id) WHERE status = 'ACTIVE'` |
| Index wajib | `(tenant_id, company_id, warehouse_id, sku_id, id)` pada `inventory_movements` dan `inventory_cost_ledger` |

**Check constraint:**

- `inventory_movements.quantity_delta <> 0`.
- `inventory_balances`: `quantity_on_hand >= 0`, `quantity_reserved >= 0`, `quantity_reserved <= quantity_on_hand`; `quantity_available` generated = on-hand − reserved.
- `inventory_balance_details.quantity_on_hand >= 0`.
- `inventory_cost_balances`: `inventory_value >= 0`, `average_cost >= 0`.
- `inventory_reservations`: `quantity > 0`, `quantity_consumed >= 0`, `quantity_released >= 0`, `quantity_remaining` generated ≥ 0, `status = 'CLOSED'` ⇔ `quantity_remaining = 0`.
- `lot_id` dan `stock_transfer_id`/`stock_transfer_line_id` **wajib NULL** di R1a (`CHECK (... IS NULL)`); FK dan pelonggaran ditambahkan R1b (transfer) dan R2 (lot) lewat migration baru.

## 3. Trigger dan hak akses

RLS: pola company-scoped dengan `WITH CHECK` = `USING` (migration `0008`, gate W-01).

| Tabel | `app_rw` | Trigger |
|---|---|---|
| `inventory_postings`, `inventory_movements`, `inventory_cost_ledger` | `SELECT, INSERT` | Tolak `UPDATE`/`DELETE` dari role mana pun (AT-INV-03) |
| `inventory_balances`, `inventory_balance_details`, `inventory_cost_balances` | `SELECT, INSERT, UPDATE` | Tolak `quantity_reserved > 0` pada gudang `IN_TRANSIT` |
| `inventory_reservations` | `SELECT, INSERT, UPDATE` | Tolak reservasi pada gudang `IN_TRANSIT` atau `is_sellable = false`; tolak perubahan `quantity`, sumber, gudang, SKU setelah insert; `quantity_consumed`/`quantity_released` hanya naik |
| `inventory_movements` | — | Tolak `movement_type` di luar 3.1.12.6 butir 6 untuk gudang `IN_TRANSIT`; `stock_transfer_id` wajib terisi untuk `IN_TRANSIT` dan NULL untuk fisik |
| `warehouses` | `SELECT, INSERT, UPDATE` | Tolak ubah `warehouse_type`; tolak menonaktifkan, mengubah `is_sellable`, atau mengubah gudang `IN_TRANSIT` selain nama; tolak `status = 'INACTIVE'` bila gudang punya on-hand atau reservasi `ACTIVE` |
| `warehouse_locations` | `SELECT, INSERT, UPDATE` | Tolak menonaktifkan lokasi yang punya saldo detail; lokasi sistem `IN_TRANSIT` tidak dapat diubah |
| `skus` (**INV-C1/INV-C2 → trigger**, DEF-R1A-05) | — | Tolak ubah `track_inventory` atau `base_uom_id` bila SKU punya baris `inventory_movements` |

Tidak ada `DELETE` untuk `app_rw` pada tabel inventory mana pun. Tidak ada `SECURITY DEFINER` atau `BYPASSRLS` baru.

## 4. Kolom dan state machine

### 4.1 `warehouses`

`id`, `tenant_id`, `company_id`, `code`, `name`, `branch_id` NULL (FK komposit ke `branches`), `address` JSONB NULL, `warehouse_type`, `is_sellable` (default `true`), `is_default` (default `false`), `status` (`ACTIVE`, `INACTIVE`), `created_by`, `created_at`, `updated_at`.

### 4.2 `warehouse_locations`

`id`, `tenant_id`, `company_id`, `warehouse_id`, `code`, `name`, `is_default`, `is_system` (lokasi `IN_TRANSIT`), `status` (`ACTIVE`, `INACTIVE`), `created_by`, timestamps. Gudang fisik baru otomatis mendapat lokasi default `MAIN`.

### 4.3 Ledger dan proyeksi

Kolom mengikuti data-model 9.6. Penyesuaian kontrak:

- `inventory_postings.effective_period_id uuid NOT NULL` **tanpa FK di S3a**; FK ke `accounting_periods` ditambahkan migration S3b. Aman karena di S3a tidak ada jalur posting produksi yang dapat berhasil (§5), jadi tidak ada baris yang perlu di-backfill. Migration S3b memeriksa tabel kosong di luar fixture uji dan gagal bila tidak.
- `inventory_postings.document_date date NOT NULL`, `posted_at timestamptz NOT NULL DEFAULT now()` (waktu server), `journal_entry_id` NULL, `journal_skip_reason` NULL (`NO_GL_IMPACT`).
- `inventory_balances`, `inventory_balance_details`, `inventory_cost_balances` diberi `id uuid` PK (K-S3-1); grain tetap unique key.
- `posting_type` yang diterima R1a: `ADJUSTMENT`, `STOCK_COUNT` (S3b), `ISSUE` (S7), `RECEIPT` (S8), `OPENING_BALANCE` (S10), `REVERSAL`. Nilai R1b+ ada di `CHECK` sejak awal agar tidak perlu migration hanya untuk menambah nilai.

### 4.4 Adjustment (S3b)

`inventory_adjustments`: `id`, nomor dokumen (sequence `INV_ADJ`), `warehouse_id`, `reason` (`COUNT_DIFFERENCE`, `DAMAGE`, `EXPIRED`, `FOUND`, `OTHER`), `note` (wajib untuk `OTHER`), `status` (`DRAFT`, `PENDING_APPROVAL`, `POSTED`, `REJECTED`, `CANCELLED`), `created_by`, `submitted_at`, `approved_by` NULL, `approved_at` NULL, `self_approved` boolean, `inventory_posting_id` NULL, `version`.

`inventory_adjustment_lines`: `adjustment_id`, `sku_id`, `location_id`, `quantity_delta` (≠ 0), `unit_cost` NULL (hanya untuk masuk ke pool yang belum pernah punya average cost, permission `inventory.cost.set`).

```text
DRAFT ──submit──▶ PENDING_APPROVAL ──approve──▶ POSTED
  │                     └──reject──▶ REJECTED
  └─cancel─▶ CANCELLED
```

Bila `inventory.adjustment_requires_approval = false`, `submit` langsung memposting (`DRAFT → POSTED`). Approver ≠ pembuat, kecuali company hanya punya satu pemegang `inventory.adjustment.approve` (3.1.2.4; `self_approved = true` + audit `SELF_APPROVED`).

### 4.5 Stock opname (S3b)

`stock_counts`: nomor dokumen (`INV_CNT`), `warehouse_id` (wajib `PHYSICAL`), `status` (`DRAFT`, `COUNTING`, `SUBMITTED`, `APPROVED`, `POSTED`, `CANCELLED`), `counting_started_at`, `submitted_by`, `approved_by`, `posted_by`, `inventory_posting_id`, `document_date`, `version`.

`stock_count_lines`: `sku_id`, `location_id`, `snapshot_qty` (on-hand detail saat `COUNTING` dimulai), `counted_qty` NULL, `last_movement_id_at_snapshot`.

- `DRAFT → COUNTING`: snapshot per SKU/lokasi diambil di bawah lock pool.
- `COUNTING → SUBMITTED`: semua baris wajib punya `counted_qty`.
- `SUBMITTED → APPROVED → POSTED`: selisih = `counted_qty − (snapshot_qty + SUM(movement sesudah snapshot))` per SKU/lokasi; selisih ≠ 0 diposting sebagai movement `ADJUSTMENT_IN`/`ADJUSTMENT_OUT` alasan `COUNT_DIFFERENCE` dalam satu posting `STOCK_COUNT`.
- `CANCELLED` dari `DRAFT`, `COUNTING`, atau `SUBMITTED`.
- Posting ke periode `CLOSING` (3.1.14.8) mengikuti S6/R1b; di R1a semua periode `OPEN`.

## 5. Mesin posting (S3a)

Satu application service internal `postInventory(tx, request)` menjalankan 3.1.12.4 langkah 1–10 apa adanya. Dua langkah memanggil port milik modul lain:

| Port | Pemilik | Implementasi S3a | Implementasi S3b |
|---|---|---|---|
| `resolvePostingPeriod(companyId, postedAt, documentDate, cutOff?)` | Accounting (S6) | Menolak `ACCOUNT_MAPPING_MISSING` | Periode `OPEN`/`CLOSING` sesuai 3.1.14.8 |
| `writeInventoryJournal(tx, posting, lines)` | Accounting (S6) | Menolak `ACCOUNT_MAPPING_MISSING` | Jurnal P-12/P-13 dst., atau `NO_GL_IMPACT` |

Uji S3a menyuntikkan port uji yang hanya ada di kode test (bukan konfigurasi runtime), sehingga mesin posting dapat dibuktikan tanpa membuka jalur posting tanpa jurnal di produksi. Tidak ada procedure tRPC posting di S3a.

Aturan mesin yang dikunci:

1. Klaim idempotency di `inventory_postings` lebih dulu (3.1.12.4 butir 1); hasil asal dikembalikan bila `request_hash` sama; berbeda → `IDEMPOTENCY_CONFLICT`.
2. Baris pool disiapkan `INSERT … ON CONFLICT DO NOTHING`, lalu dikunci `FOR UPDATE` urut naik `(warehouse_id, sku_id)`: `inventory_balances` dulu, baru `inventory_cost_balances` (ADR-010).
3. WAC dan pembulatan persis 3.1.14.3–3.1.14.4 dengan `decimal.js` `ROUND_HALF_UP`; quantity hanya dibaca dari `inventory_balances` di bawah lock (AT-INV-02).
4. Keluar > `quantity_available` → `INSUFFICIENT_STOCK` (FR-096), kecuali issue yang mengonsumsi reservasinya sendiri.
5. SKU `track_inventory = false` ditolak `VALIDATION_FAILED`.
6. `lock_timeout = 5s`, `statement_timeout = 30s`; `40P01`/`55P03` diulang server ≤ 3 kali dengan backoff + jitter dan key yang sama, lalu `CONCURRENCY_RETRY_EXHAUSTED`.
7. Event outbox ditulis dalam transaksi yang sama (§2 kontrak `05`).

## 6. Provisioning dan backfill

- Provisioning company (3.1.1.5) membuat gudang `IN_TRANSIT` (`code = 'IN-TRANSIT'`) + lokasi sistem, dan satu gudang fisik default `MAIN` + lokasi `MAIN`, dalam transaksi provisioning yang sama.
- Migration `0009` membuat keduanya untuk company yang sudah ada (idempotent, `ON CONFLICT DO NOTHING`), `created_by` = id aktor sistem provisioning (DEF-R1A-09).

## 7. Keputusan desain

| # | Keputusan | Alasan |
|---|---|---|
| K-S3-1 | Tabel proyeksi punya `id uuid` PK; grain menjadi unique key | L-7 mewajibkan `UNIQUE (tenant_id, company_id, id)`; grain tetap ditegakkan unique, semantik 3.1.12.3 tidak berubah |
| K-S3-2 | Gudang default via `warehouses.is_default` | 3.1.10.2 menyebut "warehouse default company" tetapi 9.6 tidak punya kolomnya (DEF-R1A-10) |
| K-S3-3 | Gudang dikelola dengan `company.manage`; dibaca dengan `inventory.read` | Matriks permission tidak punya permission gudang (DEF-R1A-11); gudang adalah struktur organisasi seperti `branches` |
| K-S3-4 | Kolom lot/transfer ada sejak S3a, dipaksa NULL | Unique key dan trigger 9.6 sudah memakainya; menambah kolom ke ledger insert-only belakangan lebih berisiko |
| K-S3-5 | Movement selalu dalam base UOM SKU | Satu pool satu satuan; konversi terjadi di dokumen sumber (PO, adjustment) |
| K-S3-6 | Gudang `INACTIVE` tidak menerima posting maupun reservasi; gudang yang masih punya on-hand atau reservasi `ACTIVE` tidak dapat dinonaktifkan (trigger §3) | Menghindari saldo yang terkunci di gudang nonaktif |

## 8. Acceptance test database (S3a)

ID baru. Berkas: `packages/db/tests/0009_inventory_core.test.mjs`.

| ID | Yang dibuktikan |
|---|---|
| AT-INV-01 | `inventory_cost_balances` tanpa kolom quantity; schema-lint L-5 gagal bila ditambahkan |
| AT-INV-03 | `UPDATE`/`DELETE` pada `inventory_postings`, `inventory_movements`, `inventory_cost_ledger` gagal, dari `app_rw` maupun superuser |
| AT-WH-01 | Tepat satu `IN_TRANSIT` per company; tipe tidak dapat diubah; `IN_TRANSIT` tidak dapat sellable/default |
| AT-WH-02 | Satu gudang default per company; default wajib `PHYSICAL`, sellable, `ACTIVE` |
| AT-WH-03 | Gudang/lokasi dengan saldo tidak dapat dinonaktifkan |
| AT-WH-04 | Lokasi milik gudang lain ditolak FK komposit pada movement dan detail |
| AT-WH-05 | Backfill `0009`: setiap company yang ada punya `IN_TRANSIT` + `MAIN`; migration dijalankan dua kali tanpa duplikasi |
| AT-RSV-01 | Reservasi pada `IN_TRANSIT` atau gudang non-sellable ditolak trigger |
| AT-RSV-02 | `quantity_reserved > quantity_on_hand`, saldo negatif, dan `quantity_remaining < 0` ditolak constraint |
| AT-RSV-03 | Satu reservasi `ACTIVE` per sumber + gudang; setelah `CLOSED`, reservasi baru diterima |
| AT-SKU-01 | `track_inventory`/`base_uom_id` SKU yang punya movement tidak dapat diubah (trigger, menggantikan INV-C1/C2) |
| AT-INV-RLS | RLS di semua tabel baru: tenant/company lain tidak terlihat dan tidak dapat ditulis; W-01 tetap lulus |

Acceptance tingkat aplikasi ada di [`05-kontrak-trpc-inventory.md`](05-kontrak-trpc-inventory.md) §6.
