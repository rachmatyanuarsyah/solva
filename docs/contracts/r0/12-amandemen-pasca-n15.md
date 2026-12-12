# Amandemen Kontrak R0 — pasca-N15 / gate N17

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Kontrak R0-01 · Pemilik: Principal Architect
> Ditetapkan **2026-12-13** pada N01. **Berkas ini normatif** dan mengikat bersama `10-status-kontrak.md`.
> Dasar: ADR-0040 (penomoran lint kanonik + amandemen kontrak pasca-N15), temuan N15/N17 yang dikonfirmasi SPM.

## 0. Mengapa berkas terpisah, bukan sunting di tempat

`01-erd-fisik-r0.md` (41 KB), `06-checklist-dor.md` (19 KB), dan `09-sql-mentah-migration-0001.md` (11 KB) sudah berstatus FINAL. Menyunting tiga berkas itu untuk empat klausa akan menghasilkan diff 70 KB yang menyembunyikan perubahan normatif di antara teks yang tidak berubah — persis yang dilarang butir 20 checklist N17.

Karena itu amandemen ditulis **di satu tempat**, dengan teks klausa yang **menggantikan** bagian yang disebut. Bila ada pertentangan antara berkas ini dan berkas aslinya, **berkas ini yang berlaku** sampai penyelarasan mekanis dilakukan.

**Tidak ada isi kontrak yang diubah untuk menyesuaikan kode.** Semua butir di bawah menambah penegakan yang sebelumnya hanya prosa.

---

## A-1. `created_by` — daftar tertutup (menutup temuan SPM (e))

**Menggantikan** `01-erd-fisik-r0.md` §2 butir 2, kalimat "Tabel transaksi/ledger juga `company_id` dan `created_by`."

`created_by uuid NOT NULL` wajib pada tabel yang mencatat **peristiwa bisnis yang dibuat manusia**:

`document_sequences`, `module_settings`, `config_parameters`, `storefronts`, `storefront_domains`, `branches`, `channels`, `companies`, `tenant_memberships`, `company_memberships`, `roles`, `role_permissions`, `role_assignments`.

**Pengecualian eksplisit** (bukan kelalaian):

| Tabel | Alasan tidak memakai `created_by` |
|---|---|
| `outbox_events` | Event ditulis sistem; jejak pelaku ada di `headers.source_id` |
| `audit_logs` | Pelaku bisa `SYSTEM`/`PLATFORM_OPERATOR`/`CUSTOMER`; dipakai `actor_type` + `actor_id` |
| `sessions`, `user_credentials`, `mfa_recovery_codes` | Subjek baris adalah pemiliknya sendiri; dipakai `user_id` |
| `idempotency_records`, `inbox_processed_events`, `job_runs` | Artefak infrastruktur, tanpa pembuat manusia |

Daftar pengecualian ini **harus literal di schema lint** (aturan **L-10**), bukan pola nama.

**Status implementasi — jangan disembunyikan:** `created_by` **tidak ada** di migration `0001` (grep = 0). `ALTER TABLE ... ADD COLUMN created_by uuid NOT NULL` **gagal** pada tabel berisi data tanpa default. Urutan yang benar: (a) `ADD COLUMN ... NULL`, (b) backfill dari `audit_logs`/`headers.source_id` bila ada, (c) `SET NOT NULL` hanya setelah backfill terbukti lengkap. Bila backfill tidak bisa lengkap, kolom tetap `NULL`-able dan **itu dilaporkan sebagai DEF**, bukan ditutupi default palsu. Bentuk akhir diputuskan **N05/N06**, bukan N01.

---

## A-2. E-07 — `CHECK (recorded_at >= occurred_at)` (menutup temuan SPM (c))

**Menambah** `01-erd-fisik-r0.md` §4.6 (`outbox_events`), setelah `recorded_at`:

```sql
-- E-07: jam server tidak boleh mundur relatif ke waktu kejadian domain.
CK (recorded_at >= occurred_at)
```

`04-kontrak-event.md` §7 sudah menyatakan aturan ini sebagai prosa; sekarang ia punya penegak database. `inbox_processed_events` mengikuti pola yang sama bila memiliki kedua kolom.

---

## A-3. INV-15 / INV-16 — invariant yang sebelumnya tidak terdaftar (menutup temuan SPM (b))

**Menambah** `01-erd-fisik-r0.md` §9, setelah INV-14:

| ID | Invariant | Uji |
|---|---|---|
| INV-15 | FK komposit dengan `company_id` NULL tidak boleh meloloskan `tenant_id` palsu | Insert `outbox_events` dengan `tenant_id` tenant lain + `company_id IS NULL` → **ditolak** oleh FK terpisah `tenant_id → tenants(id)` (L-4) **dan** trigger `*_tenant_guard`; bukan diterima diam-diam oleh `MATCH SIMPLE` |
| INV-16 | `outbox_events.recorded_at` tidak boleh lebih awal dari `occurred_at` | Insert dengan `recorded_at < occurred_at` → gagal `CHECK` (E-07) |

---

## A-4. L-4 dan L-7 — makna kanonik (menutup temuan SPM (a))

**Menegaskan** `06-checklist-dor.md` §5. Teks kontrak di sana **sudah benar**; yang salah adalah implementasi `packages/db/scripts/schema-lint.mjs`. Karena itu **kode yang diperbaiki**, bukan kontrak.

- **L-4** = setiap tabel dengan `company_id` **nullable** wajib punya **FK terpisah** `tenant_id → tenants(id)`. Ia **bukan** aturan kolom `quantity*` (itu L-5) dan **bukan** aturan RLS (itu L-9). Tujuan: menutup celah `MATCH SIMPLE`.
- **L-7** = setiap tabel company-scoped wajib punya `UNIQUE (tenant_id, company_id, id)`. Ia **bukan** aturan "RLS aktif + FORCE + policy" (itu L-9). Tanpa unique ini, FK komposit ke `(tenant_id, company_id, id)` tidak mungkin dibuat.

Keduanya diverifikasi terhadap **katalog PostgreSQL** (`pg_constraint`, `pg_index`), bukan teks migration. Lint yang membaca file migration bisa hijau sementara database tidak punya constraint itu.

**Tambahan aturan L-10** (dari A-1): tabel bisnis pada daftar tertutup wajib `created_by uuid NOT NULL`.

---

## A-5. SQL wajib di migration `0002` (forward-only)

`0001` sudah di-merge dan **tidak boleh diubah**. Tiga hal berikut masuk `0002`:

```sql
-- (1) E-07
ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_recorded_after_occurred
  CHECK (recorded_at >= occurred_at);

-- (2) L-4 — FK terpisah tenant_id → tenants(id) untuk setiap tabel company_id NULLABLE
ALTER TABLE module_settings      ADD CONSTRAINT module_settings_tenant_fk      FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT;
ALTER TABLE config_parameters    ADD CONSTRAINT config_parameters_tenant_fk    FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT;
ALTER TABLE sessions             ADD CONSTRAINT sessions_tenant_fk             FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT;
ALTER TABLE outbox_events        ADD CONSTRAINT outbox_events_tenant_fk        FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT;
ALTER TABLE audit_logs           ADD CONSTRAINT audit_logs_tenant_fk           FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT;
ALTER TABLE idempotency_records  ADD CONSTRAINT idempotency_records_tenant_fk  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE RESTRICT;

-- (3) L-7 — UNIQUE (tenant_id, company_id, id) pada setiap tabel company-scoped
ALTER TABLE companies            ADD CONSTRAINT companies_tenant_company_id_uq            UNIQUE (tenant_id, id);
ALTER TABLE branches             ADD CONSTRAINT branches_tenant_company_id_uq             UNIQUE (tenant_id, company_id, id);
ALTER TABLE channels             ADD CONSTRAINT channels_tenant_company_id_uq             UNIQUE (tenant_id, company_id, id);
ALTER TABLE storefronts          ADD CONSTRAINT storefronts_tenant_company_id_uq          UNIQUE (tenant_id, company_id, id);
ALTER TABLE storefront_domains   ADD CONSTRAINT storefront_domains_tenant_company_id_uq   UNIQUE (tenant_id, company_id, id);
ALTER TABLE module_settings      ADD CONSTRAINT module_settings_tenant_company_id_uq      UNIQUE (tenant_id, company_id, id);
ALTER TABLE config_parameters    ADD CONSTRAINT config_parameters_tenant_company_id_uq    UNIQUE (tenant_id, company_id, id);
ALTER TABLE document_sequences   ADD CONSTRAINT document_sequences_tenant_company_id_uq   UNIQUE (tenant_id, company_id, id);
ALTER TABLE outbox_events        ADD CONSTRAINT outbox_events_tenant_company_id_uq        UNIQUE (tenant_id, company_id, id);
ALTER TABLE idempotency_records  ADD CONSTRAINT idempotency_records_tenant_company_id_uq  UNIQUE (tenant_id, company_id, id);
ALTER TABLE audit_logs           ADD CONSTRAINT audit_logs_tenant_company_id_uq           UNIQUE (tenant_id, company_id, id);
ALTER TABLE job_runs             ADD CONSTRAINT job_runs_tenant_company_id_uq             UNIQUE (tenant_id, company_id, id);
```

**Catatan `companies`:** tabel ini company-scoped terhadap dirinya sendiri, jadi unique-nya `(tenant_id, id)` — `id` sudah identitas company. Menambah `company_id` ke `companies` akan membuat kolom yang menunjuk dirinya sendiri.

**Catatan `created_by`:** lihat A-1 — tidak ditambahkan lewat `0002` untuk tabel berisi data tanpa prosedur backfill.

---

## A-6. P-09/P-10/P-11 masuk tabel uji

**Menambah** `05-matriks-permission.md` §6 (sebelumnya hanya disebut dalam prosa §7):

| ID | Uji |
|---|---|
| P-09 | Tenant Admin tidak bisa membuat role berisi `payment.recordReceipt` |
| P-10 | Tenant Admin tidak bisa menetapkan role yang melebihi dirinya |
| P-11 | Pencabutan permission pembuat tidak mengubah role yang sudah ada |

---

## A-7. Jumlah tabel dan kode error — angka yang benar

- **Tabel: 30, bukan 29.** `01-erd-fisik-r0.md` §1 menyebut 30 dan mendaftar 30 nama; `grep -cE "^[a-z_]+\($"` = 30. Angka 29 di ringkasan tugas adalah kekeliruan penulisan, bukan tabel yang hilang.
- **Kode error: 30, bukan 28.** 28 asli + `INTERNAL_ERROR` + `RATE_LIMITED` (ADR-0033).

---

## Rujukan

`01-erd-fisik-r0.md` §2, §4.6, §5, §9 · `05-matriks-permission.md` §6–§7 · `06-checklist-dor.md` §5 · `09-sql-mentah-migration-0001.md` · `10-status-kontrak.md` · `11-kontrak-tidak-boleh-dilanggar.md` · ADR-0040 · `packages/db/scripts/schema-lint.mjs`
