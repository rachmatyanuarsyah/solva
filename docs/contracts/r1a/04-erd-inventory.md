# ERD Fisik — Slice 3: Inventory Dasar

> Bagian dari [R1a Technical Contract Pack](README.md) · Kontrak R1a-05 · Status: DRAFT
> Sumber: requirements [3.1.12](../../requirements/12-inventory.md), [3.1.14](../../requirements/14-costing.md) (WAC, presisi, periode), [3.1.15](../../requirements/15-akuntansi.md) (P-12/P-13, invariant jurnal), [3.1.10.2](../../requirements/10-fulfillment-pengiriman.md) (alokasi gudang), [3.1.1.5](../../requirements/01-platform-tenancy.md) (provisioning), [3.1.2.4](../../requirements/02-identity-akses.md) (maker-checker); data-model 9.3, 9.6; ADR-008/009/010/011/017; kontrak R0 `01` (role_assignments), `04` (event), `05` (matriks, P-05); roadmap 17.4 (AT-INV).
> Materialisasi: S3a migration `0009_inventory_core.sql`, `0010_inventory_reversal_unique.sql`, dan `0011_inventory_warehouse_manage.sql`; S3b migration `0013_inventory_documents.sql` (§8) untuk adjustment, stock opname, dan FK periode/jurnal.

## 0. Pembagian slice (DEC-R1A-03, diputuskan pemilik produk 2026-12-18)

3.1.12.4 mewajibkan setiap posting inventory menulis jurnal, memakai periode efektif, dan menolak posting bila mapping akun tidak lengkap, dalam transaksi yang sama. Periode, mapping, dan jurnal baru ada di S6. Karena itu S3 dipecah:

| Bagian | Isi | Urutan |
|---|---|---|
| **S3a** | Gudang + lokasi, gudang `IN_TRANSIT` dan `MAIN` per company, skema ledger dan proyeksi, mesin posting (tanpa jalur posting produksi yang dapat berhasil), layanan reservasi (dipakai S4), layar baca stok/movement, FK `role_assignments.warehouse_id` dan scope `WAREHOUSE` | Sekarang |
| S6 | Akuntansi dasar: COA, mapping, periode, jurnal | Setelah S3a |
| **S3b** | Dokumen adjustment dan stock opname, port periode/jurnal nyata, FK periode | Setelah S6 |

Tidak ada penyimpangan dari 3.1.12.4: selama S6 belum ada, mesin posting produksi selalu menolak sebelum menulis apa pun (§5.2), sehingga tidak ada posting yang lolos tanpa periode dan jurnal. Akibatnya **tidak ada jalur masuk stok di produksi** sampai S3b/S8/S10; S4 diuji dengan fixture.

## 1. Tabel

| Tabel | Isi | Bagian | Mutabilitas | `created_by` |
|---|---|---|---|---|
| `warehouses` | Gudang `PHYSICAL`/`IN_TRANSIT`, `is_sellable`, `is_default`, status | S3a | Update via service | `NOT NULL` (L-10) |
| `warehouse_locations` | Lokasi per gudang; tepat satu default `ACTIVE`; `IN_TRANSIT` punya satu lokasi sistem | S3a | Update via service | `NOT NULL` (L-10) |
| `inventory_postings` | Header posting + klaim idempotency | S3a | Insert-only (A-1) | `NOT NULL` (L-10) |
| `inventory_movements` | **Satu-satunya sumber quantity** | S3a | Insert-only (A-1) | `NOT NULL` (L-10) |
| `inventory_cost_ledger` | Ledger nilai; PK `bigint identity`, urutan id = urutan posting per pool | S3a | Insert-only (A-1) | `NOT NULL` (L-10) |
| `inventory_posting_gl_links` | Hasil langkah 8 per `posting_purpose`: id jurnal **atau** alasan skip | S3a (skema), S3b (diisi) | Insert-only (A-1) | `NOT NULL` (L-10) |
| `inventory_balances` | Proyeksi on-hand/reserved per pool | S3a | Update hanya oleh mesin posting/reservasi | — |
| `inventory_balance_details` | Proyeksi per lokasi/lot/transfer | S3a | Update hanya oleh mesin posting | — |
| `inventory_cost_balances` | Proyeksi nilai + average cost per pool, **tanpa kolom quantity** (L-5) | S3a | Update hanya oleh mesin posting | — |
| `inventory_reservations` | Reservasi per sumber (`ORDER_LINE` di R1a) | S3a | Status via state machine 3.1.12.5 | `NOT NULL` (L-10) |
| `inventory_adjustments`, `inventory_adjustment_lines` | Dokumen adjustment (maker-checker) | S3b | State machine §4.5 | `NOT NULL` (L-10) |
| `stock_counts`, `stock_count_lines` | Dokumen stock opname | S3b | State machine §4.6 | `NOT NULL` (L-10) |

Tidak dibuat di R1a: `inventory_lots` (R2), `stock_transfers*` (R1b), `inventory_period_snapshots` dan `inventory_reconciliation_*` (S10), `cost_snapshots` (S7).

Tipe mengikuti 9.1 dan 3.1.14.4: quantity `NUMERIC(20,6)`, nilai `NUMERIC(19,4)`, average/unit cost `NUMERIC(24,8)`, status `TEXT` + `CHECK`, PK UUIDv7 diisi aplikasi (kecuali `inventory_cost_ledger`, sudah di allowlist P-1).

**`created_by` untuk aktor bukan staf:** reservasi dari checkout customer/guest dan pelepasan oleh job memakai `SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000'` (`packages/domain/src/registry/modules.ts`); identitas customer tercatat di order sumbernya (DEF-R1A-09). 9.6 menulis `created_by NULL` untuk `inventory_postings`; kontrak ini mengetatkannya ke `NOT NULL`.

## 2. Kunci dan FK

Setiap tabel: `tenant_id`, `company_id NOT NULL`, `UNIQUE (tenant_id, company_id, id)` (L-7), dan **semua** FK ke tabel company-scoped berbentuk komposit (L-3, ADR-008), termasuk yang di 9.6 ditulis satu kolom:

| FK | Bentuk komposit |
|---|---|
| `inventory_movements.inventory_posting_id` | `(tenant_id, company_id, inventory_posting_id)` → `inventory_postings` |
| `inventory_movements.reversal_of_id` | `(tenant_id, company_id, reversal_of_id)` → `inventory_movements` |
| `inventory_movements` → lokasi | `(tenant_id, company_id, warehouse_id, location_id)` → `warehouse_locations (tenant_id, company_id, warehouse_id, id)` |
| `inventory_movements` → SKU | `(tenant_id, company_id, sku_id)` → `skus` |
| `inventory_cost_ledger.inventory_movement_id` | `(tenant_id, company_id, inventory_movement_id)` → `inventory_movements`, + `UNIQUE (inventory_movement_id)` |
| `inventory_cost_ledger.reversal_of_id` | `(tenant_id, company_id, reversal_of_id)` → `inventory_cost_ledger` |
| `inventory_cost_ledger` → pool | `(tenant_id, company_id, warehouse_id, sku_id)` → grain `inventory_balances` |
| `inventory_cost_balances.last_cost_ledger_id` | `(tenant_id, company_id, last_cost_ledger_id)` → `inventory_cost_ledger` |
| `inventory_cost_balances` → pool | `(tenant_id, company_id, warehouse_id, sku_id)` → grain `inventory_balances` (1:1) |
| `inventory_balance_details` → lokasi | sama dengan movement |
| `inventory_posting_gl_links.inventory_posting_id` | `(tenant_id, company_id, inventory_posting_id)` → `inventory_postings` |
| `warehouse_locations.warehouse_id` | `(tenant_id, company_id, warehouse_id)` → `warehouses` |
| `warehouses.branch_id` | `(tenant_id, company_id, branch_id)` → `branches` |
| **`role_assignments.warehouse_id`** (kewajiban kontrak R0 `01` "FK menyusul di R1a") | `(tenant_id, company_id, warehouse_id)` → `warehouses`; `role_assignments_company_required_ck` yang ada sudah memaksa `company_id NOT NULL` untuk scope `WAREHOUSE`, sehingga FK tidak lolos lewat `MATCH SIMPLE`. Pengetatan, bukan pelonggaran (ADR-0043) |

Unique dan check:

| Aturan | Penegakan |
|---|---|
| Kode gudang unik per company | `UNIQUE (tenant_id, company_id, code)` |
| Tepat satu `IN_TRANSIT` per company | Partial unique `(tenant_id, company_id) WHERE warehouse_type = 'IN_TRANSIT'` |
| `IN_TRANSIT`: non-sellable, bukan default, tanpa alamat | `CHECK (warehouse_type = 'PHYSICAL' OR (NOT is_sellable AND NOT is_default AND address IS NULL))` |
| Maksimal satu default per company; default wajib sellable + `ACTIVE` | Partial unique `(tenant_id, company_id) WHERE is_default`; `CHECK (NOT is_default OR (is_sellable AND status = 'ACTIVE'))` |
| Kode lokasi unik per gudang; maksimal satu lokasi default per gudang | `UNIQUE (tenant_id, company_id, warehouse_id, code)`; partial unique `(tenant_id, company_id, warehouse_id) WHERE is_default`; `CHECK (NOT is_default OR status = 'ACTIVE')` |
| Grain pool | `UNIQUE (tenant_id, company_id, warehouse_id, sku_id)` di `inventory_balances` dan `inventory_cost_balances` |
| Grain detail | `UNIQUE NULLS NOT DISTINCT (tenant_id, company_id, warehouse_id, location_id, sku_id, lot_id, stock_transfer_id)` |
| Posting idempotent | `UNIQUE (tenant_id, company_id, posting_type, idempotency_key)` |
| Movement unik per posting | `UNIQUE NULLS NOT DISTINCT (inventory_posting_id, warehouse_id, location_id, sku_id, lot_id, stock_transfer_line_id, movement_type)` — `location_id` ditambahkan (DEF-R1A-16) |
| Hasil GL unik per purpose | `UNIQUE (tenant_id, company_id, inventory_posting_id, posting_purpose)`; `CHECK ((journal_entry_id IS NULL) <> (skip_reason IS NULL))` |
| Reservasi aktif unik per sumber + gudang | Partial unique `(tenant_id, company_id, source_type, source_id, warehouse_id) WHERE status = 'ACTIVE'` |
| Index wajib | `(tenant_id, company_id, warehouse_id, sku_id, id)` pada `inventory_movements` dan `inventory_cost_ledger` |

Check constraint lain (nama dikunci karena dipetakan ke kode error, kontrak `05` §4):

| Nama | Aturan |
|---|---|
| `inventory_movements_qty_nonzero_ck` | `quantity_delta <> 0` |
| `inventory_balances_on_hand_ck` | `quantity_on_hand >= 0` |
| `inventory_balances_reserved_ck` | `quantity_reserved >= 0 AND quantity_reserved <= quantity_on_hand` |
| `inventory_balance_details_on_hand_ck` | `quantity_on_hand >= 0` |
| `inventory_cost_balances_value_ck` | `inventory_value >= 0 AND average_cost >= 0` |
| `inventory_reservations_qty_ck` | `quantity > 0 AND quantity_consumed >= 0 AND quantity_released >= 0 AND quantity_remaining >= 0` (generated = quantity − consumed − released) |
| `inventory_reservations_status_ck` | `status IN ('ACTIVE','CLOSED')` dan `(status = 'CLOSED') = (quantity_remaining = 0)` |
| `*_r1a_null_ck` | `lot_id`, `stock_transfer_id`, `stock_transfer_line_id` wajib NULL di R1a; dilonggarkan migration R1b (transfer) dan R2 (lot) |

## 3. Trigger dan hak akses

RLS: pola company-scoped dengan `WITH CHECK` = `USING` (migration `0008`, gate W-01).

| Tabel | `app_rw` | Trigger (nama constraint pada `RAISE … USING ERRCODE = 'check_violation', CONSTRAINT = …`) |
|---|---|---|
| `inventory_postings`, `inventory_movements`, `inventory_cost_ledger`, `inventory_posting_gl_links` | `SELECT, INSERT` | `inventory_append_only`: tolak `UPDATE`/`DELETE` dari role mana pun (AT-INV-03). `inventory_posting_gl_required`: `CONSTRAINT TRIGGER … DEFERRABLE INITIALLY DEFERRED` pada `inventory_postings` yang menolak commit bila posting tidak punya minimal satu baris `inventory_posting_gl_links` — penjaga database bahwa tidak ada posting tanpa hasil langkah 8, apa pun port yang dipakai kode |
| `inventory_balances`, `inventory_balance_details`, `inventory_cost_balances` | `SELECT, INSERT, UPDATE` | `inventory_in_transit_reserved`: tolak `quantity_reserved > 0` pada gudang `IN_TRANSIT` (setiap INSERT/UPDATE). `inventory_projection_key_immutable`: kolom kunci (tenant, company, gudang, lokasi, SKU, lot, transfer, id) tidak dapat diubah — proyeksi diperbarui di tempat, tidak dipindah pool |
| `inventory_reservations` | `SELECT, INSERT, UPDATE` | `inventory_reservation_warehouse`: tolak gudang `IN_TRANSIT`, non-sellable, atau `INACTIVE`. `inventory_reservation_immutable`: tolak perubahan `quantity`, sumber, gudang, SKU; `quantity_consumed`/`quantity_released` hanya naik |
| `inventory_movements` | — | Satu trigger BEFORE INSERT yang mengambil `FOR SHARE` pada gudang, lokasi, dan SKU (lapisan kedua penutup race, K-S3-6): `inventory_movement_target_active` (gudang dan lokasi wajib `ACTIVE`), `inventory_movement_sku_tracked` (SKU wajib `track_inventory`), `inventory_in_transit_movement` (jenis movement 3.1.12.6 butir 6 untuk `IN_TRANSIT`; `stock_transfer_id` wajib terisi untuk `IN_TRANSIT` dan NULL untuk fisik). Check `inventory_movements_sign_ck`: `*_IN` positif, `*_OUT` negatif, `REVERSAL` bebas |
| `warehouses` | `SELECT, INSERT, UPDATE` | `warehouse_type_immutable`; `warehouse_in_transit_locked` (hanya `name` boleh berubah); `warehouse_inactive_with_stock` (tolak `INACTIVE` bila ada on-hand > 0 atau reservasi `ACTIVE`); `warehouse_unsellable_with_reservations` (tolak `is_sellable → false` bila ada reservasi `ACTIVE`, 3.1.12.5 butir 8) |
| `warehouse_locations` | `SELECT, INSERT, UPDATE` | `location_system_locked` (lokasi sistem tidak dapat diubah; `is_system` ⇔ gudang `IN_TRANSIT` saat insert); `location_inactive_with_stock` (tolak `INACTIVE` bila detail on-hand > 0); `location_default_required`: `CONSTRAINT TRIGGER … DEFERRABLE INITIALLY DEFERRED` yang saat commit memeriksa setiap gudang yang tersentuh punya **tepat satu** lokasi default `ACTIVE`. Service memindahkan default dengan dua statement (lepas lama, set baru) dalam satu transaksi; partial unique tetap mencegah dua default |
| `skus` (**INV-C1/INV-C2 → trigger**, DEF-R1A-05) | — | `sku_inventory_fields_locked`: tolak ubah `track_inventory` atau `base_uom_id` bila SKU punya baris `inventory_movements`. Trigger kedua `sku_track_inventory_open_order` (DEC-R1A-45, migration setelah `0021`, dengan indeks `order_lines (tenant_id, company_id, sku_id)`): tolak ubah `track_inventory` bila SKU ada di order yang belum selesai (`01` INV-C1) |

Tidak ada `DELETE` untuk `app_rw` pada tabel inventory mana pun, kecuali `inventory_adjustment_lines` (S3b: ganti baris draf, dijaga trigger hanya `DRAFT`); trigger tidak memblokir `DELETE` gudang/lokasi/reservasi untuk role privileged (cleanup uji dan penghapusan company kelak, OD-12), sedangkan ledger tetap append-only untuk semua role. `warehouse_location_required` (deferred, pada `warehouses`) menolak commit gudang baru tanpa lokasi default. Tidak ada `SECURITY DEFINER` atau `BYPASSRLS` baru.

**Race yang ditutup dengan lock, bukan hanya trigger:** trigger yang membaca saldo/reservasi tidak memegang lock. Karena itu mesin posting dan `reserve` mengambil `SELECT … FOR SHARE` pada baris `warehouses` (dan `warehouse_locations` yang dipakai) serta `skus` sebelum mengunci pool. `UPDATE` pada baris yang sama (nonaktifkan gudang/lokasi, ubah `is_sellable`, ubah `track_inventory`/`base_uom_id`) mengambil lock yang bentrok dengan `FOR SHARE`, sehingga menunggu transaksi posting/reservasi selesai lalu melihat saldo terbaru.

## 4. Kolom dan state machine

### 4.1 `warehouses`

`id`, `tenant_id`, `company_id`, `code`, `name`, `branch_id` NULL, `address` JSONB NULL, `warehouse_type`, `is_sellable` (default `true`), `is_default` (default `false`), `status` (`ACTIVE`, `INACTIVE`), `created_by`, `created_at`, `updated_at`. Optimistic concurrency memakai `expectedUpdatedAt` seperti S1 (tanpa kolom `version`).

### 4.2 `warehouse_locations`

`id`, `tenant_id`, `company_id`, `warehouse_id`, `code`, `name`, `is_default`, `is_system`, `status` (`ACTIVE`, `INACTIVE`), `created_by`, `created_at`, `updated_at`. Gudang fisik baru otomatis mendapat lokasi default `MAIN`. Lokasi sistem `IN_TRANSIT` dibuat dengan `is_default = true` dan `is_system = true` (wajib, karena `location_default_required` memeriksa semua gudang).

### 4.3 Ledger dan proyeksi

Kolom mengikuti 9.6, dengan perubahan berikut:

- **`inventory_postings`:** `posting_type`, `source_type`, `source_id`, `idempotency_key`, `request_hash`, `occurred_at timestamptz NOT NULL` (3.1.14.8; tidak ada di 9.6, DEF-R1A-19), `document_date date NOT NULL`, `posted_at timestamptz NOT NULL DEFAULT now()`, `effective_period_id uuid NOT NULL` (**tanpa FK di S3a**), `created_by`, `correlation_id`. **Tidak** ada `journal_entry_id`/`journal_skip_reason` (pindah ke `inventory_posting_gl_links`, DEF-R1A-20) karena header ditulis di langkah 1 sedangkan jurnal di langkah 8, dan header insert-only.
- **`inventory_posting_gl_links`:** `id`, `tenant_id`, `company_id`, `inventory_posting_id`, `posting_purpose`, `journal_entry_id` NULL, `skip_reason` NULL (`NO_GL_IMPACT`), `created_by`, `created_at`. FK `journal_entry_id` ditambahkan S3b.
- **Satu reversal per posting asal (DEF-R1A-24):** index unik parsial `inventory_postings_reversal_uq` pada `(tenant_id, company_id, reversal_of_posting_id) WHERE reversal_of_posting_id IS NOT NULL` (migration `0010`). Lapis kedua setelah advisory lock mesin (§5). Migration `0010` gagal dengan pesan jelas bila data lama sudah memuat reversal ganda; baris ledger tidak dihapus.
- **Proyeksi** (`inventory_balances`, `inventory_balance_details`, `inventory_cost_balances`) diberi `id uuid` PK (K-S3-1).
- **`inventory_cost_balances.last_cost_ledger_id IS NULL`** = pool belum pernah punya average cost (penanda untuk `inventory.cost.set`, 3.1.14.2).
- **`posting_type`** `CHECK` memuat seluruh nilai 9.6 sejak awal. Mesin S3a menerima `ADJUSTMENT`, `STOCK_COUNT`, `ISSUE`, `RECEIPT`, `OPENING_BALANCE`, `REVERSAL`; nilai transfer/retur ditolak `VALIDATION_FAILED` sampai slicenya.

### 4.4 `inventory_reservations`

Kolom 3.1.12.5 butir 2: `id`, `tenant_id`, `company_id`, `warehouse_id`, `sku_id`, `source_type` (`ORDER_LINE`; nilai R3/R5 ada di `CHECK`), `source_id`, `quantity`, `quantity_consumed`, `quantity_released`, `quantity_remaining` (generated), `status`, `expires_at` NULL, `created_by`, `created_at`, `updated_at`.

### 4.5 Adjustment (S3b, dirinci 2026-12-22)

`inventory_adjustments`:

| Kolom | Aturan |
|---|---|
| `id`, `tenant_id`, `company_id` | PK + `UNIQUE (tenant_id, company_id, id)` (L-7) |
| `adjustment_number` | `ADJ-{YYYY}-{6 digit}` dari `document_sequences` (`doc_type = 'INV_ADJ'`, `period_key` = tahun kalender `document_date`), dialokasikan saat `create`; boleh berlubang (ADR-0035). Unik per company |
| `warehouse_id` | FK komposit ke `warehouses`; wajib `PHYSICAL` (trigger `inventory_adjustment_warehouse`) |
| `reason` | `COUNT_DIFFERENCE`, `DAMAGE`, `EXPIRED`, `FOUND`, `OTHER` (3.1.12.1) |
| `note` | Wajib bila `reason = 'OTHER'` (`CHECK`), ≤ 500 karakter |
| `document_date` | Tanggal dokumen (zona waktu company), default hari ini; tidak boleh di masa depan (DEF-R1A-41). Periode efektif tetap dari waktu posting (`resolvePeriod` `CURRENT`, ADR-017), sehingga dokumen bertanggal bulan lalu yang disetujui bulan ini masuk periode bulan ini |
| `status` | `DRAFT`, `PENDING_APPROVAL`, `POSTED`, `REJECTED`, `CANCELLED` |
| `submitted_by`, `submitted_at` | Diisi saat `submit` |
| `decided_by`, `decided_at`, `decision_reason` | Diisi saat `approve`/`reject` (`reject` wajib alasan); `cancel` mengisi `decision_reason` |
| `self_approved` | `true` hanya bila pemutus (`approve` → `POSTED` atau `reject` → `REJECTED`) = pembuat dan tidak ada pemegang aktif lain `inventory.adjustment.approve` yang mencakup gudang dokumen (3.1.2.4; aturan hitung di bawah); ditulis bersama audit `SELF_APPROVED` |
| `inventory_posting_id` | FK komposit; wajib `NOT NULL` tepat bila `status = 'POSTED'` (`CHECK`) |
| `created_by`, `created_at`, `updated_at` | L-10; `updated_at` untuk optimistic concurrency (`expectedUpdatedAt`) |

`inventory_adjustment_lines`: `id`, `tenant_id`, `company_id`, `adjustment_id` (FK komposit `(adjustment_id, warehouse_id)` ke header; tanpa cascade, header tidak pernah dihapus), `sku_id`, `location_id` (FK komposit; wajib lokasi milik `warehouse_id` header, trigger), `quantity_delta` (`NUMERIC(20,6)`, ≠ 0), `fallback_unit_cost` NULL (`NUMERIC(24,8)`, ≥ 0, hanya untuk `quantity_delta > 0`), `note` NULL, `created_by`, `created_at`. `UNIQUE (adjustment_id, sku_id, location_id)`. Baris hanya dapat ditambah/diubah/dihapus selama header `DRAFT` (trigger `inventory_adjustment_lines_draft_only`).

```text
DRAFT ──submit──▶ PENDING_APPROVAL ──approve──▶ POSTED
  │                     └──reject──▶ REJECTED
  └─cancel─▶ CANCELLED
```

- `submit` mensyaratkan ≥ 1 baris, dan setiap baris masuk ke pool yang belum pernah punya riwayat biaya (`inventory_cost_balances.last_cost_ledger_id IS NULL`, atau baris pool belum ada) wajib punya `fallback_unit_cost` (tanpa → `VALIDATION_FAILED` per baris). Pool tidak pernah kehilangan riwayat biaya (rebuild proyeksi S10 wajib memulihkan `last_cost_ledger_id`), jadi pemeriksaan ini tidak basi saat approve. Bila `inventory.adjustment_requires_approval = false` (parameter company), `submit` langsung memposting (`DRAFT → POSTED`, `decided_by` = pengaju, `self_approved = false`).
- `approve`/`reject`: approver ≠ pembuat, kecuali tidak ada pemegang aktif lain `inventory.adjustment.approve` yang mencakup gudang dokumen (`self_approved = true`; dihitung `countOtherWarehouseHolders`, scope TENANT/COMPANY/BRANCH/WAREHOUSE); pelanggaran → `FORBIDDEN` (tanpa `detail`, sama dengan S6a).
- Gudang `IN_TRANSIT` ditolak di `create` (`VALIDATION_FAILED` `warehouseId`) dan oleh trigger.
- Posting terjadi di transaksi `approve` (atau `submit` tanpa approval), dengan urutan lock §5.7: satu `postInventory` `postingType = 'ADJUSTMENT'`, `sourceType = 'INVENTORY_ADJUSTMENT'`, `sourceId = adjustment.id`, `idempotencyKey = 'INV_ADJ:' || id`, `documentDate = document_date`, satu baris per baris dokumen (`ADJUSTMENT_IN` untuk delta positif, `ADJUSTMENT_OUT` untuk negatif, `quantity = |delta|`, `fallbackUnitCost` diteruskan). Gagal posting (stok kurang, periode, mapping, pengesahan) → seluruh transaksi batal, dokumen tetap `PENDING_APPROVAL`.
- `fallback_unit_cost` hanya boleh diisi pemegang `inventory.cost.set` (dicek saat `create`/`update`; nilai milik dokumen tidak berubah setelah `DRAFT`), hanya untuk delta positif. Dipakai mesin hanya bila pool belum pernah punya riwayat biaya saat dikunci (§5.1, DEF-R1A-42).
- Tidak ada reversal adjustment di R1a; koreksi = adjustment baru (3.1.12.3 butir 2).

### 4.6 Stock opname (S3b, dirinci 2026-12-22)

`stock_counts`:

| Kolom | Aturan |
|---|---|
| `id`, `tenant_id`, `company_id` | Seperti adjustment |
| `count_number` | `CNT-{YYYY}-{6 digit}` (`doc_type = 'INV_CNT'`) |
| `warehouse_id` | Wajib `PHYSICAL` |
| `document_date` | Tanggal hitung, tidak di masa depan |
| `scope_sku_ids` | `uuid[]` NULL = semua SKU bersaldo di gudang; selain itu daftar SKU yang dihitung (≤ 500) |
| `note` | NULL, ≤ 500 |
| `status` | `DRAFT`, `COUNTING`, `SUBMITTED`, `APPROVED`, `POSTED`, `CANCELLED` |
| `counting_started_by/_at`, `submitted_by/_at`, `approved_by/_at`, `posted_by/_at`, `cancelled_by/_at`, `cancel_reason` | Diisi per transisi |
| `inventory_posting_id` | NULL; terisi saat `POSTED` dan selisih ≠ 0. Opname tanpa selisih → `POSTED` tanpa posting (tidak ada movement nol) |
| `self_approved` | Aturan hitung di §4.6 (DEC-R1A-10, DEC-R1A-11); berbeda dari adjustment karena seluruh pembuat dikecualikan |
| `created_by`, `created_at`, `updated_at` | L-10 |

`stock_count_lines`: `id`, `tenant_id`, `company_id`, `stock_count_id`, `sku_id`, `location_id` (milik gudang header), `snapshot_qty` (`NUMERIC(20,6)`, on-hand detail saat baris dibuat; informasi), `counted_qty` NULL (≥ 0), `system_qty_at_count` NULL (on-hand detail saat barang pertama kali dihitung atau dihitung ulang, DEC-R1A-09), `variance_qty` NULL (generated `counted_qty − system_qty_at_count`), `fallback_unit_cost` NULL, `counted_by`, `counted_at`, `created_by`, `created_at`. `UNIQUE (stock_count_id, sku_id, location_id)`.

- `DRAFT → COUNTING` (`start`): satu baris per `(sku, location)` di `inventory_balance_details` gudang itu dengan on-hand ≠ 0 (difilter `scope_sku_ids` bila ada), dibaca dengan satu `SELECT` (konsisten per statement, tanpa lock pool; snapshot hanya informasi). SKU dalam scope yang tidak bersaldo tidak dibuatkan baris.
- `recordCounts` (hanya `COUNTING`): mengisi `counted_qty` baris yang ada, atau menambah baris baru `(sku, location)` yang ditemukan fisik (SKU `track_inventory`, lokasi `ACTIVE` gudang itu) dengan `snapshot_qty` = on-hand detail saat itu. Pada hitungan pertama (atau bila input `recount = true`), service mencatat `system_qty_at_count` = on-hand detail `(warehouse, location, sku)` dibaca di bawah `FOR SHARE` baris `inventory_balances` pool itu (urut `(warehouse_id, sku_id)`); pool yang belum ada → 0. Koreksi salah ketik tanpa `recount` hanya mengubah `counted_qty` dan hanya boleh oleh penghitung baris itu (`counted_by`); penghitung lain wajib `recount = true`, supaya jejak penghitung untuk maker-checker (DEC-R1A-10) tidak hilang. Barang temuan pada opname parsial wajib termasuk `scope_sku_ids`.
- `COUNTING → SUBMITTED`: semua baris wajib punya `counted_qty`; baris dengan selisih positif di pool tanpa riwayat biaya wajib punya `fallback_unit_cost` (aturan adjustment).
- `SUBMITTED → APPROVED` (`approve`): approver bukan `submitted_by` dan bukan `counted_by` baris mana pun, kecuali tidak ada pemegang aktif `inventory.stockCount.approve` yang mencakup gudang dokumen di luar seluruh pembuat (pengaju dan semua penghitung); dalam kasus itu salah satu pembuat boleh menyetujui (`self_approved`, audit `SELF_APPROVED`) (DEC-R1A-10, DEC-R1A-11). `APPROVED → POSTED` (`post`): selisih per baris = `variance_qty` = `counted_qty − system_qty_at_count` (DEC-R1A-09). Movement sesudah barang dihitung (mis. penjualan selama menunggu approval) tidak masuk selisih; selisih diposting sebagai delta terhadap on-hand terkini. Selisih ≠ 0 → satu posting `STOCK_COUNT` (`sourceType = 'INVENTORY_STOCK_COUNT'`, `idempotencyKey = 'INV_CNT:' || id`), satu baris `ADJUSTMENT_IN`/`ADJUSTMENT_OUT` per `(sku, location)`, `fallbackUnitCost` dari baris.
- Selisih keluar tunduk pada aturan stok mesin (§5.3 langkah 7): bila kekurangan fisik melebihi `quantity_available` karena stok sudah direservasi, `post` gagal `INSUFFICIENT_STOCK` dan reservasi harus dilepas/dipenuhi lebih dulu (invariant `reserved ≤ on_hand`, 3.1.12.5).
- `CANCELLED` dari `DRAFT`, `COUNTING`, `SUBMITTED`, atau `APPROVED` (wajib alasan). Posting ke periode `CLOSING` mulai R1b.
- Maker-checker opname (DEC-R1A-10): 3.1.12.1 menyatakan selisih opname diposting sebagai adjustment `COUNT_DIFFERENCE`, dan adjustment wajib maker-checker (3.1.2.4). Owner/Inventory Manager memegang keempat permission opname, sehingga tanpa aturan ini satu orang dapat mengubah nilai persediaan sendirian.
- Baris opname hanya dapat diubah selama `COUNTING` (trigger `stock_count_lines_counting_only`), tanpa pengecualian; `variance_qty` generated.

## 5. Mesin posting (S3a)

### 5.1 Request

```ts
interface InventoryPostingRequest {
  postingType: 'ADJUSTMENT' | 'STOCK_COUNT' | 'ISSUE' | 'RECEIPT' | 'OPENING_BALANCE' | 'REVERSAL';
  sourceType: string;            // mis. 'INVENTORY_ADJUSTMENT', 'FULFILLMENT_LINE'
  sourceId: string;
  idempotencyKey: string;
  documentDate: string;          // YYYY-MM-DD, zona waktu company
  occurredAt: string;            // ISO 8601 dengan zona
  lines: Array<{
    sourceLineId?: string;
    warehouseId: string;
    locationId?: string;         // default: lokasi default gudang; ISSUE_OUT: dipilih mesin (DEC-R1A-44)
    skuId: string;
    movementType: 'ADJUSTMENT_IN' | 'ADJUSTMENT_OUT' | 'ISSUE_OUT' | 'RECEIPT_IN' | 'OPENING_IN';
    quantity: string;            // > 0, desimal ≤ 6 digit; arah dari movementType
    inValue?: string;            // wajib untuk RECEIPT_IN/OPENING_IN (qty × harga); dilarang untuk keluar
    unitCost?: string;           // ADJUSTMENT_IN ke pool tanpa average cost (3.1.14.2)
    fallbackUnitCost?: string;   // S3b: ADJUSTMENT_IN; dipakai hanya bila pool belum pernah punya riwayat biaya
    consumeReservationId?: string; // ISSUE_OUT yang mengonsumsi reservasinya sendiri
  }>;
  reversalOfPostingId?: string;  // hanya untuk REVERSAL; baris diturunkan dari posting asal
}
```

- `request_hash` = SHA-256 dari JSON kanonik `{postingType, sourceType, sourceId, documentDate, occurredAt, lines, reversalOfPostingId}`: kunci objek diurutkan, baris diurutkan `(warehouseId, locationId, skuId, movementType, sourceLineId)`, angka desimal dinormalisasi (tanpa nol di belakang koma), `locationId` kosong diisi default sebelum hash, kecuali `ISSUE_OUT`: di-hash sebagai kosong karena lokasinya baru dipilih di bawah lock (DEC-R1A-44).
- Nilai masuk `ADJUSTMENT_IN` = average cost pool × qty (3.1.14.2); bila `last_cost_ledger_id IS NULL`, `unitCost` wajib (tanpanya `VALIDATION_FAILED`).
- **S3b:** `fallbackUnitCost` (eksklusif dengan `unitCost`) dipakai hanya bila pool belum pernah punya riwayat biaya (`last_cost_ledger_id IS NULL`, 3.1.14.2 "belum pernah") saat dikunci; bila pool sudah punya riwayat, nilainya diabaikan dan baris dinilai average cost. Dengan begitu dokumen yang disetujui belakangan tidak gagal hanya karena pool sudah terisi (DEF-R1A-42). Ikut `request_hash`.
- **Reversal** (3.1.14.6): mengembalikan qty dan nilai persis posting asal dengan `reversal_of_id`. Reversal transaksi masuk ditolak `REVERSAL_NOT_ALLOWED` bila sejak posting asal ada movement keluar dari pool yang sama (dibandingkan urutan `inventory_cost_ledger.id`) atau `quantity_available` < qty yang dibalik. Sejak S8a, movement `REVERSAL` atas transaksi masuk lain tidak dihitung, dan average cost dipulihkan bila pool menjadi kosong (`13` §5.3).

### 5.2 Port dan cara penyuntikan

| Port | Pemilik | Implementasi produksi S3a | S3b |
|---|---|---|---|
| `resolvePostingPeriod` | Accounting | Melempar `ACCOUNT_MAPPING_MISSING` dengan `detail.reason = 'ACCOUNTING_NOT_AVAILABLE'` | §5.6 |
| `writeInventoryJournal` | Accounting | Tidak pernah tercapai (port periode sudah menolak) | §5.6 |

**S3b memperluas input port** (diisi mesin inventory, supaya Accounting tidak membaca tabel inventory, architecture 7.4): kedua port menerima `reversalOfPostingId?` dan `originPostingType?` (jenis posting asal untuk `REVERSAL`); `writeInventoryJournal` juga menerima `originGlOutcomes?: GlOutcome[]` (link GL posting asal, dibaca mesin dari `inventory_posting_gl_links`) dan setiap `PostedLine` membawa `movementType`. Untuk `REVERSAL`, mesin membaca `posting_type` posting asal dengan `SELECT` biasa sebelum langkah 3 (§5.3); posting asal tidak ada → `NOT_FOUND` tanpa baris tertinggal.

- API publik `@solva/domain`: `postInventory(tx, request)` **tanpa parameter port**; ia memakai port produksi yang di-wire di dalam modul.
- Factory ber-port `createInventoryPoster(ports)` hanya diekspor dari entry terpisah `@solva/domain/testing`. Aturan ESLint `no-restricted-imports` menolak impor `@solva/domain/testing` dari `apps/*/src`, dan uji menolak modul `packages/domain/src/**` selain entry testing mengimpor berkas factory. Penjaga utamanya tetap di database: `inventory_posting_gl_required` (§3) — port uji wajib menulis link `NO_GL_IMPACT`.
- AT-POST-01 (S3a) membuktikan port produksi menolak tanpa baris tertinggal; sejak S3b diganti AT-POST-01b (§5.6).

### 5.3 Urutan langkah (3.1.12.4, dikunci)

1. **Replay lebih dulu:** `SELECT` header dengan `(posting_type, idempotency_key)`. Ada + `request_hash` sama → kembalikan hasil asal (§5.4) tanpa memanggil port apa pun (replay tetap berhasil walau periode sudah `CLOSED`). Ada + hash beda → `IDEMPOTENCY_CONFLICT`.
2. Validasi bentuk request (tanpa query tabel modul lain).
3. `resolvePostingPeriod` → `effective_period_id`.
4. Insert header (`ON CONFLICT DO NOTHING` pada unique idempotency); nol baris = request bersamaan menang → ulangi langkah 1.
5. `FOR SHARE` pada `warehouses`, `warehouse_locations` yang terlibat; baris `skus` dikunci lewat fungsi milik modul katalog `lockSkusForInventory(tx, skuIds)` (mengembalikan `track_inventory`, `base_uom_id`, status) agar inventory tidak meng-query tabel katalog langsung (architecture 7.4). Cek ulang status/`track_inventory` di bawah lock. Untuk `ISSUE_OUT` tanpa `locationId`, semua lokasi `ACTIVE` gudang itu dikunci `FOR SHARE` (urut `id`).
6. Siapkan baris pool `INSERT … ON CONFLICT DO NOTHING`; kunci `FOR UPDATE` urut naik `(warehouse_id, sku_id)`: `inventory_balances` lalu `inventory_cost_balances` (ADR-010).
7. Validasi stok: keluar ≤ `quantity_available` (kecuali konsumsi reservasi sendiri) → selain itu `INSUFFICIENT_STOCK` (FR-096). Quantity hanya dibaca dari `inventory_balances` di bawah lock (AT-INV-02). Setelah cek reservasi dan stok baris itu lolos, lokasi `ISSUE_OUT` tanpa `locationId` dipilih dari `inventory_balance_details` (di bawah lock pool yang sama) menurut `11` §5 butir 4 (DEC-R1A-44).
8. Tulis `inventory_movements`, `inventory_cost_ledger` (WAC dan pembulatan 3.1.14.3–3.1.14.4, `decimal.js` `ROUND_HALF_UP`).
9. Perbarui proyeksi (naikkan `version` `inventory_cost_balances`, `last_cost_ledger_id`), konsumsi reservasi bila ada.
10. `writeInventoryJournal` → `inventory_posting_gl_links`.
11. Outbox: `inventory.cost.updated` untuk setiap pool fisik yang average cost-nya berubah. Event jenis posting (`inventory.adjustment.posted`, `inventory.issue.posted`, …) ditulis pemanggil (dokumen sumber) dalam transaksi yang sama.
12. Kembalikan hasil (§5.4). Header tidak menyimpan hasil (insert-only, ditulis di langkah 4).

### 5.4 Hasil

```ts
interface InventoryPostingResult {
  postingId: string;
  effectivePeriodId: string;
  lines: Array<{ movementId: string; costLedgerId: string; warehouseId: string; locationId: string;
                 skuId: string; quantityDelta: string; valueDelta: string; averageCostAfter: string }>;
}
```

Replay membangun ulang bentuk ini dari `inventory_movements` + `inventory_cost_ledger` milik posting itu (deterministik; ledger insert-only).

### 5.5 Transaksi, timeout, retry

`postInventory` dan `reserve` berjalan di transaksi **pemanggil**; keduanya tidak membuka, mengulang, atau mengatur timeout transaksi.

- Unit-of-work (runner mutation procedure, kontrak R0 `03`) yang memanggil posting/reservasi menjalankan `SET LOCAL lock_timeout = '5s'` dan `SET LOCAL statement_timeout = '30s'` di awal transaksi.
- Runner yang sama mengulang **seluruh transaksi** pada `40P01`/`55P03` hingga 3 kali dengan backoff + jitter dan idempotency key yang sama, lalu `CONCURRENCY_RETRY_EXHAUSTED`.

### 5.6 Port produksi S3b (dirinci 2026-12-22)

Mengikuti pemetaan kontrak `06` §5.1. Jenis posting yang belum punya tabel posting akuntansi tetap ditolak seperti S3a.

| `postingType` | `resolvePostingPeriod` | `writeInventoryJournal` |
|---|---|---|
| `ADJUSTMENT`, `STOCK_COUNT` | `assertPolicyApproved` lalu `resolvePeriod(mode = 'CURRENT')` → `periodId`. `BEFORE_FIRST_PERIOD` → `VALIDATION_FAILED`, akuntansi company belum ter-provision → `ACCOUNT_MAPPING_MISSING` (`ACCOUNTING_NOT_PROVISIONED`), periode tidak `OPEN` → `PERIOD_CLOSED`, tanpa pengesahan → `POLICY_APPROVAL_REQUIRED`. Semua sebelum lock pool, tanpa baris tertinggal | Baris dikelompokkan per **arah movement** (15.md P-12/P-13): `ADJUSTMENT_IN` → **P-12** (Debit `INVENTORY` dengan `warehouseId`, Kredit `INVENTORY_ADJUSTMENT`), `ADJUSTMENT_OUT` → **P-13** (Debit `INVENTORY_ADJUSTMENT`, Kredit `INVENTORY` dengan `warehouseId`), termasuk baris bernilai 0. Selalu satu `postSystemJournal` per purpose yang punya baris (mapping tetap dicek walau nilainya 0, 3.1.12.4 langkah 2, `06` §5.3 langkah 4): `sourceType = 'INVENTORY_POSTING'`, `sourceId = postingId`, `documentTotal` = jumlah `|valueDelta|` purpose itu, `anchorSide` = sisi `INVENTORY` (P-12 `DEBIT`, P-13 `CREDIT`). Hasil `SKIPPED` → link `NO_GL_IMPACT` untuk purpose itu |
| `REVERSAL` dengan `originPostingType` `ADJUSTMENT`/`STOCK_COUNT` | Sama | Satu `reverseSystemJournal` per `originGlOutcomes` yang punya jurnal (`postingPurpose` = purpose asal, `sourceId` = posting reversal); link asal `NO_GL_IMPACT` → link reversal `NO_GL_IMPACT` dengan purpose yang sama. Tidak ada procedure reversal adjustment/opname di R1a; jalur ini dipakai uji dan slice berikutnya |
| `ISSUE` (S7a) | Sama dengan `ADJUSTMENT` | Satu jurnal **P-03** per posting (`11` §5 butir 5). Reversal `ISSUE` belum tersedia (retur, R1b) |
| `RECEIPT` dan `REVERSAL` atasnya (S8a) | Sama dengan `ADJUSTMENT` | Satu jurnal **P-08** per posting; pembalikannya lewat `reverseSystemJournal` (`13` §5) |
| `OPENING_BALANCE` dan `REVERSAL` atasnya (S10a) | `assertPolicyApproved` lalu `resolvePeriod(mode = 'OPENING_BALANCE')` dengan tanggal cut-over | Satu jurnal **P-16** per posting, Debit `INVENTORY` per gudang, Kredit `OPENING_BALANCE_EQUITY`; `accounting_date` cut-over (`14` §5–§6) |
| `REVERSAL` posting lain | `ACCOUNT_MAPPING_MISSING`, `detail.reason = 'POSTING_TYPE_NOT_AVAILABLE'` | — |

- Mapping hilang → `ACCOUNT_MAPPING_MISSING` dari mesin jurnal (setelah movement ditulis; transaksi batal seluruhnya, AT-INV-24 S3b).
- Urutan lock tetap kontrak `06` §5.3: periode (`FOR SHARE`) sebelum lock pool; mapping, akun, counter jurnal sesudahnya.
- AT-POST-01 S3a (port produksi selalu menolak) diganti AT-POST-01b: jenis yang belum didukung (`ISSUE` sampai S7a, `RECEIPT` sampai S8a, `OPENING_BALANCE` sampai S10a; sesudahnya `REVERSAL` atas `ISSUE`) ditolak tanpa baris tertinggal; `ADJUSTMENT` tanpa pengesahan → `POLICY_APPROVAL_REQUIRED` tanpa baris tertinggal.

### 5.7 Urutan lock dokumen S3b

Transisi yang memposting (`adjustment.approve`/`submit` tanpa approval, `stockCount.post`):

1. Baris dokumen `FOR UPDATE`; cek `expectedUpdatedAt` dan status (dua approve paralel: yang kedua menunggu lalu `INVALID_STATE_TRANSITION`/`CONFLICT`).
2. `postInventory`: periode `FOR SHARE` (+ advisory lock jalur lambat bila periode baru) → gudang/lokasi `FOR SHARE` → SKU (`lockSkusForInventory`) → pool `FOR UPDATE` urut `(warehouse_id, sku_id)` → mapping → akun → counter jurnal (kontrak `06` §5.3).
3. Update status dokumen, audit, outbox.

`adjustment.create`/`update`/`cancel` dan semua transisi opname juga mengunci dokumen `FOR UPDATE` lebih dulu: trigger baris mengambil `FOR SHARE` header, sehingga menulis baris sebelum mengunci header berisiko deadlock karena upgrade lock. `stockCount.recordCounts`: dokumen `FOR UPDATE` → pool `FOR SHARE` urut `(warehouse_id, sku_id)`. `stockCount.start`: dokumen `FOR UPDATE` → satu `SELECT` tanpa lock pool. Pengecekan `submit` atas riwayat biaya pool memakai `SELECT` biasa (riwayat biaya tidak pernah hilang). Tidak ada jalur yang mengunci pool lalu dokumen, sehingga tidak ada siklus lock dengan mesin posting.

## 6. Scope `WAREHOUSE` (P-05)

Matriks R0 `05` memberi Warehouse Operator `inventory.read` (dan R1a `inventory.stockCount.*`) dengan scope `W`. Aturan di slice ini:

1. Untuk procedure inventory, server menghitung **himpunan gudang yang diizinkan**: semua gudang company bila aktor memegang permission itu dengan scope `COMPANY` atau `TENANT`; gudang dengan `branch_id` = cabang assignment untuk scope `BRANCH`; gudang dari assignment untuk scope `WAREHOUSE`. Gabungan semua assignment aktif aktor yang memberi permission itu. Grant `BRANCH`/`WAREHOUSE`/`OWN_RECORD` yang terpasang lewat assignment `COMPANY`/`TENANT` tidak memberi akses gudang (matriks R0 `05` §1, scope efektif yang lebih sempit, #102).
2. Procedure dengan `warehouseId` di input, urutan tetap: (a) cari gudang di bawah RLS company konteks — tidak ditemukan (termasuk milik company/tenant lain) → `NOT_FOUND`; (b) gudang ada tetapi di luar himpunan → `FORBIDDEN` (P-05). Keduanya sebelum validasi input lain.
3. Procedure daftar tanpa `warehouseId` (`warehouse.list`, `balance.list`, `movement.list`, `reservation.list`): hasil difilter ke himpunan. Tanpa satu pun gudang → daftar kosong, bukan error.
4. Mutation **gudang** (`create`/`update`/`setDefault`) mensyaratkan `inventory.warehouse.manage` dengan scope minimal `COMPANY` (`TENANT` mencakupnya). Mutation **lokasi** mensyaratkan gudangnya ada di himpunan `inventory.warehouse.manage` aktor (butir 1), sehingga assignment `WAREHOUSE`/`BRANCH` dengan permission itu cukup untuk lokasi gudangnya sendiri (DEC-R1A-04).

## 7. Provisioning dan backfill

- Provisioning company (3.1.1.5) membuat gudang `IN_TRANSIT` (`code = 'IN-TRANSIT'`) + lokasi sistem, dan gudang fisik default `MAIN` + lokasi `MAIN`, dalam transaksi provisioning yang sama. Gudang `MAIN` adalah **perilaku baru** di luar 3.1.1.5 (DEF-R1A-17, changelog A.11): tanpa gudang default, reservasi S4 tidak punya gudang tujuan.
- `verifyProvisionedTenant` (`packages/domain/src/provisioning/provision.ts`) diperluas memeriksa kedua gudang + lokasinya; `provisionTenant` yang dijalankan ulang tidak menduplikasi (uji idempotensi ADR-0042).
- Migration `0009` (satu transaksi) mem-backfill company yang sudah ada: migrator wajib superuser/`BYPASSRLS` sehingga RLS tidak berlaku; per company, gudang `IN_TRANSIT` dibuat bila belum ada dan gudang `MAIN` bila company belum punya gudang fisik (`IF NOT EXISTS`, idempoten). `created_by = SYSTEM_ACTOR_ID`. Tidak ada event untuk backfill. Dibuktikan `tests/0009_backfill.test.mjs` (AT-WH-05) pada DB sekali pakai yang berisi company.
- **Asumsi role migrator** (sama dengan preseden `0005`): migration dijalankan role superuser/owner yang dapat membaca `companies` lintas tenant untuk iterasi. Migration diawali `RAISE EXCEPTION` kecuali `current_user` punya `rolsuper` atau `rolbypassrls` (di bawah `FORCE RLS`, migrator biasa melihat 0 company sehingga assert jumlah saja akan lolos 0 = 0), lalu di akhir memverifikasi jumlah company = jumlah gudang `IN_TRANSIT`.
- Migration `0011` (DEC-R1A-04) mem-backfill permission `inventory.warehouse.manage` ke role template `OWNER` (`TENANT`) dan `INVENTORY_MANAGER` (`COMPANY`) milik tenant yang sudah ada; tenant baru mendapatkannya lewat provisioning. Migrator wajib superuser/`BYPASSRLS` (AT-WM-01, AT-WM-02).
- Sebelum menambah FK `role_assignments.warehouse_id`, migration `RAISE EXCEPTION` bila sudah ada baris scope `WAREHOUSE` (tidak mungkin valid tanpa tabel gudang).

## 8. Migration S3b (`0013_inventory_documents.sql`)

- Tabel §4.5–§4.6 dengan RLS `FORCE` (pola tenant + company), FK komposit, `created_by NOT NULL`, grant `app_rw` `SELECT, INSERT, UPDATE` (baris adjustment: juga `DELETE`, dijaga trigger hanya `DRAFT`; baris opname tanpa `DELETE`, `recordCounts` hanya upsert).
- FK komposit `inventory_postings.effective_period_id` → `accounting_periods` dan `inventory_posting_gl_links.journal_entry_id` → `journal_entries`; `CHECK inventory_posting_gl_links.posting_purpose IN ('P-12', 'P-13')` (slice berikutnya memperluas lewat migration).
- **Gagal bila `inventory_postings` berisi baris** (`count > 0`), tanpa pengecualian. Di produksi tabel itu pasti kosong (port S3a selalu menolak). Konsekuensinya: uji yang meng-commit posting (AT-POST-02/04, AT-RSV-04, AT-INV-07/24) hanya boleh berjalan di database sekali pakai yang dibuat ulang per job CI, bukan di database pengembangan/staging persisten.
- Permission `inventory.cost.set` (DEF-R1A-12, DEC-R1A-08; matriks dan katalog sudah di PR keputusan): `INSERT permissions … ON CONFLICT DO NOTHING` dan backfill grant ke role template tenant yang sudah ada (pola `0011`; migrator superuser/`BYPASSRLS`). Sampai `0013` berjalan, `seedRegistry` wajib dijalankan sebelum provisioning tenant baru.
- `document_sequences` untuk `INV_ADJ`/`INV_CNT` tidak dibuat di migration: service memanggil `ensureDocumentSequence` (idempoten) per tahun sebelum alokasi.

## 9. Lint dan katalog yang diperluas

| Daftar | Tambahan |
|---|---|
| `CREATED_BY_REQUIRED` (L-10) | `warehouses`, `warehouse_locations`, `inventory_postings`, `inventory_movements`, `inventory_cost_ledger`, `inventory_posting_gl_links`, `inventory_reservations`; S3b: `inventory_adjustments`, `inventory_adjustment_lines`, `stock_counts`, `stock_count_lines` |
| `MONEY_COLUMNS` (S3b) | `fallback_unit_cost` (`NUMERIC(24,8)`) di baris adjustment dan opname |
| `APPEND_ONLY_TABLES` (A-1) | `inventory_postings`, `inventory_movements`, `inventory_cost_ledger`, `inventory_posting_gl_links` |
| `MONEY_COLUMNS` | `inventory_value`, `value_delta`, `balance_value_after`; cost: `average_cost`, `unit_cost`, `average_cost_after` (`NUMERIC(24,8)`) |
| `EVENT_CATALOG` (`packages/domain/src/outbox/outbox.ts`) | S3a: `inventory.reserved`, `inventory.reservation_released`, `inventory.cost.updated`; S3b: `inventory.adjustment.posted`, `inventory.stock_count.posted` — semuanya sudah ada di katalog modul architecture 7.7 dan 7.7.5; tidak ada event baru |

## 10. Keputusan desain

| # | Keputusan | Alasan |
|---|---|---|
| K-S3-1 | Tabel proyeksi punya `id uuid` PK; grain menjadi unique key | L-7 (DEF-R1A-14) |
| K-S3-2 | Gudang default via `warehouses.is_default` | DEF-R1A-10 |
| K-S3-3 | Gudang dan lokasi dikelola dengan permission baru `inventory.warehouse.manage` (DEC-R1A-04, 2026-12-19) | DEF-R1A-11, DEC-R1A-04 |
| K-S3-4 | Kolom lot/transfer ada sejak S3a, dipaksa NULL | Unique key dan trigger 9.6 sudah memakainya; menambah kolom ke ledger insert-only belakangan lebih berisiko |
| K-S3-5 | Movement selalu dalam base UOM SKU | Satu pool satu satuan |
| K-S3-6 | Gudang/lokasi `INACTIVE` tidak menerima posting maupun reservasi; yang masih bersaldo/bereservasi tidak dapat dinonaktifkan | Ditegakkan trigger + `FOR SHARE` (§3) |
| K-S3-7 | Hasil langkah 8 di tabel bukti terpisah, bukan kolom header | Header insert-only ditulis sebelum jurnal; satu posting bisa punya >1 `posting_purpose` (3.1.15.6) — DEF-R1A-20 |
| K-S3-8 | Tidak ada event gudang | Kontrak R0 `04` mensyaratkan ADR untuk event baru; perubahan gudang tercatat di audit log |

## 11. Acceptance test database (S3a)

ID baru kecuali AT-INV. Berkas: `packages/db/tests/0009_inventory_core.test.mjs`.

| ID | Yang dibuktikan |
|---|---|
| AT-INV-01 | `inventory_cost_balances` tanpa kolom quantity; schema-lint L-5 gagal bila ditambahkan |
| AT-INV-03 | `UPDATE`/`DELETE` pada keempat tabel append-only gagal, dari `app_rw` maupun superuser |
| AT-WH-01 | Tepat satu `IN_TRANSIT` per company; tipe tidak dapat diubah; `IN_TRANSIT` tidak dapat sellable/default/beralamat |
| AT-WH-02 | Satu gudang default per company; default wajib sellable dan `ACTIVE` |
| AT-WH-03 | Gudang/lokasi bersaldo atau bereservasi tidak dapat dinonaktifkan; `is_sellable → false` dengan reservasi aktif ditolak |
| AT-WH-04 | Lokasi milik gudang lain ditolak FK komposit pada movement dan detail |
| AT-WH-05 | Backfill `0009` pada DB sekali pakai berisi company: tepat satu `IN_TRANSIT` + `MAIN` per company, dijalankan dua kali tanpa duplikasi; migrator tanpa bypass ditolak (`tests/0009_backfill.test.mjs`) |
| AT-WH-08 | `role_assignments` scope `WAREHOUSE` ke gudang company lain/tenant lain ditolak FK komposit |
| AT-RSV-01 | Reservasi pada `IN_TRANSIT`, gudang non-sellable, atau `INACTIVE` ditolak trigger |
| AT-RSV-02 | `quantity_reserved > quantity_on_hand`, saldo negatif, `quantity_remaining < 0` ditolak constraint |
| AT-RSV-03 | Satu reservasi `ACTIVE` per sumber + gudang; setelah `CLOSED`, reservasi baru diterima |
| AT-SKU-01 | `track_inventory`/`base_uom_id` SKU yang punya movement tidak dapat diubah (trigger, menggantikan INV-C1/C2) |
| AT-SKU-02 | `track_inventory` SKU di order `PLACED`/`CONFIRMED`/`IN_FULFILLMENT`/`PARTIALLY_FULFILLED` tidak dapat diubah (`SKU_IN_OPEN_ORDER`); setelah semua order itu selesai dapat diubah; checkout atau `order.place` bersamaan dengan perubahan flag tidak pernah menghasilkan order dengan flag lama; late payment atas order `EXPIRED` yang flag-nya sudah berubah, termasuk order yang hanya berisi SKU tanpa stok → refund (DEC-R1A-45) |
| AT-MOV-01 | Satu posting dengan SKU sama di dua lokasi, arah sama, diterima (DEF-R1A-16) |
| AT-MOV-02 | Movement ke gudang/lokasi `INACTIVE`, SKU tanpa tracking, jenis biasa ke `IN_TRANSIT`, arah salah, dan `lot_id` di R1a ditolak |
| AT-PRJ-01 | Kolom kunci proyeksi tidak dapat diubah (termasuk memindah saldo ber-reserved ke gudang lain); check detail/nilai; `app_rw` tanpa `DELETE` |
| AT-POST-08 | Commit posting tanpa `inventory_posting_gl_links` ditolak |
| AT-POST-09 | Reversal kedua atas posting asal yang sama ditolak `inventory_postings_reversal_uq` (migration `0010`, DEF-R1A-24) |
| AT-INV-RLS | RLS di semua tabel baru: tenant/company lain tidak terlihat dan tidak dapat ditulis; W-01 tetap lulus |

Acceptance tingkat aplikasi ada di [`05-kontrak-trpc-inventory.md`](05-kontrak-trpc-inventory.md) §6.
