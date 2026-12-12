# Ratifikasi Kontrak R0-01

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Kontrak R0-01 · Pemilik: Principal Architect
> Status: **FINAL** (2026-12-13) · Node: N01 · PR: `docs(contracts)` R0-01

## 1. Apa dokumen ini

Dokumen ini adalah **akta ratifikasi**. Ia menyatakan status final tujuh berkas kontrak R0 dan memuat amandemen yang mengikat. Sejak tanggal di atas, berkas-berkas itu **bukan lagi DRAFT** — ia hukum, dan kode menyesuaikan kontrak, bukan sebaliknya.

Dokumen ini **tidak menggantikan** isi berkas 01–09. Ia melengkapinya: status, amandemen, dan penomoran kanonik. Bersama `10-status-kontrak.md`, dokumen ini adalah register normatif: bila header sebuah berkas berbeda, register ini yang berlaku.

## 2. Status per berkas

| # | Berkas | Status | Catatan |
|---|---|---|---|
| 1 | `01-erd-fisik-r0.md` | **FINAL** | 30 tabel (bukan 29 — lihat §3.1). Amandemen INV-15 di §4.1. |
| 2 | `02-drizzle-schema-draft.ts` | **FINAL** | 30 `pgTable`. Bukan kode produksi. |
| 3 | `03-kontrak-trpc.md` | **FINAL** | 6 jenis procedure, 7 langkah konteks, 30 kode error (28 dari 10.3 + `INTERNAL_ERROR` + `RATE_LIMITED`). |
| 4 | `04-kontrak-event.md` | **FINAL** | Envelope §7.7.1. Amandemen E-07 di §4.2. |
| 5 | `05-matriks-permission.md` | **FINAL** | 10 role tenant × 3 role platform. Amandemen P-09…P-11 di §4.3. |
| 6 | `06-checklist-dor.md` | **FINAL kecuali §4.3** | DoR §17.5 untuk 9 modul. **§4.3 TaxCalculator tetap DRAFT** — menunggu Akuntan (N03), lihat §5.2. |
| 7 | `09-sql-mentah-migration-0001.md` | **FINAL** | Amandemen DDL di §4.1 dan §4.2. |

Berkas `07-doc-defects.md` dan `08-verifikasi.md` **tidak diubah** — keduanya catatan temuan dan bukti, bukan kontrak normatif. Klasifikasi DEF/OD milik SPM.

## 3. Temuan yang dikoreksi saat ratifikasi

### 3.1 Jumlah tabel: 30, bukan 29

Tugas R0-01 menyebut "29 tabel". Hitungan sebenarnya dari `01-erd-fisik-r0.md` §1 dan `02-drizzle-schema-draft.ts` adalah **30**:

| Scope | Jumlah |
|---|---|
| Platform | 8 |
| Platform (registry domain) | 1 |
| Identity (global) | 4 |
| Identity (tenant) | 5 |
| Organisasi | 7 |
| Infrastruktur | 5 |
| **Total** | **30** |

Angka 30 konsisten dengan `packages/db/migrations/0001_tenancy_core.sql` (R0-06). **Angka 29 pada deskripsi tugas adalah kekeliruan penulisan**; tidak ada tabel ditambah atau dihapus. Dicatat, bukan disembunyikan.

### 3.2 Kode error: 30, bukan 28

Tugas menyebut "28 kode error". `03-kontrak-trpc.md` §4 memuat **28 kode dari daftar 10.3** ditambah **`INTERNAL_ERROR`** dan **`RATE_LIMITED`** yang disahkan ADR-0033 — total **30**. Keduanya bukan tambahan liar: ADR-0033-lah yang mengesahkannya.

### 3.3 ADR-034 sudah "Diterima" sebelum N01

Tugas menyebut tujuh ADR masih "Diusulkan". `docs/adr/README.md` menunjukkan **ADR-034 sudah "Diterima"**; hanya **enam** (ADR-028…033) yang berstatus "Diusulkan". Selisih ini dilaporkan, bukan disesuaikan diam-diam.

## 4. Amandemen yang mengikat (ADR-0040)

### 4.1 INV-15 — celah `MATCH SIMPLE` ditutup FK tenant terpisah

**Masalah.** FK komposit `(tenant_id, company_id)` memakai semantik `MATCH SIMPLE`: bila `company_id IS NULL`, PostgreSQL **tidak memeriksa FK sama sekali**. Baris dengan `tenant_id` palsu + `company_id` NULL diterima.

**Kewajiban.** Setiap tabel ber-`company_id` nullable — `module_settings`, `config_parameters`, `sessions`, `outbox_events`, `audit_logs` — **wajib** punya FK terpisah:

```sql
ALTER TABLE <t> ADD CONSTRAINT <t>_tenant_fk
  FOREIGN KEY (tenant_id) REFERENCES tenants(id);
```

FK komposit tetap dipertahankan (menjaga pasangan saat `company_id` terisi). Keduanya berlapis, bukan saling menggantikan.

**Uji wajib (R0-17):** insert `module_settings` dengan `tenant_id` acak + `company_id` NULL → **gagal** `module_settings_tenant_fk` (SQLSTATE 23503). Kontrol positif: baris dengan `tenant_id` sah tetap diterima.

### 4.2 E-07 — `recorded_at >= occurred_at` ditegakkan `CHECK`

**Masalah.** `04-kontrak-event.md` §7 menyatakan E-07 sebagai invariant, tetapi tidak ada constraint yang menegakkannya.

**Kewajiban.**

```sql
ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_recorded_after_occurred
  CHECK (recorded_at >= occurred_at);
```

`inbox_processed_events` mengikuti pola yang sama bila memiliki kedua kolom.

**Uji wajib (R0-17):** insert dengan `recorded_at < occurred_at` → **gagal di level DB** (SQLSTATE 23514), bukan hanya tertangkap kode aplikasi. `recorded_at = occurred_at` → **berhasil** (batas inklusif).

### 4.3 P-09/P-10/P-11 masuk §6 `05-matriks-permission.md`

§7 menyebut ketiganya dalam prosa, tetapi §6 hanya memuat P-01…P-08. Ketiganya **wajib** masuk tabel uji §6:

| ID | Uji |
|---|---|
| P-09 | Tenant Admin tidak bisa membuat role berisi `payment.recordReceipt` — batas 1a DEF-14 (ADR-0032) |
| P-10 | Tenant Admin tidak bisa menetapkan role yang melebihi dirinya — batas 1b DEF-14 (ADR-0032) |
| P-11 | Pencabutan permission pembuat tidak mengubah role yang sudah ada — batas 4 DEF-14 (ADR-0032) |

### 4.4 Penomoran lint kanonik: `L-1`…`L-9` di `06-checklist-dor.md` §5

**Masalah.** `06-checklist-dor.md` §5 dan `packages/db/scripts/schema-lint.mjs` memakai ID `L-1`…`L-9` untuk **arti berbeda**. "L-4 lulus" tidak bisa dijawab tanpa bertanya "L-4 yang mana".

**Keputusan.** Daftar di **kontrak menang**. `schema-lint.mjs` wajib menyesuaikan ID-nya. Perbaikan kode dirutekan ke Senior Developer (retry_count=1), bukan ke Principal Architect.

**Penegak L-4 dan L-7** (sebelumnya tidak ada):

| ID | Penegak |
|---|---|
| L-4 | Lint memeriksa `pg_constraint`: setiap tabel ber-`company_id` nullable wajib punya FK terpisah `tenant_id → tenants(id)` |
| L-7 | Lint memeriksa setiap tabel company-scoped punya `UNIQUE (tenant_id, company_id, id)` |

Keduanya wajib menjadi bagian job `db:lint` yang **gagal di CI** (temuan N17-C; perbaikan milik Senior Developer).

## 5. Yang belum tuntas — dinyatakan terbuka

### 5.1 ADR-007 berstatus "Diterima sebagian"

Bagian yang **belum** disahkan: pilihan **framework storefront SSR** (ADR-015) dan **topologi deployment** (ADR-020) masih dirujuk sebagai arah, bukan keputusan final untuk R0. ADR-007 tetap "Diterima sebagian" dan **tidak boleh dipakai untuk menutup gate** pada area storefront/deployment.

### 5.2 TaxCalculator (`06-checklist-dor.md` §4.3) belum disetujui Akuntan

Bentuk final `TaxCalculator` **belum disetujui Akuntan**. Itu tugas **N03**, bukan N01. Kontrak §4.3 tetap ditandai "menunggu persetujuan Akuntan (N03)" dan **tidak boleh** diimplementasikan sebagai final sebelum N03 menutupnya.

### 5.3 PR #37 (`apps/api` → `apps/server`) masih OPEN

Menyentuh area CI/CD & deployment (H7) — butuh review manusia. Rekomendasi arsitektur ada di laporan N01, bukan di dokumen ini.

## 6. Cara memverifikasi ratifikasi ini

```bash
# 1. Status ADR
grep -c "Diusulkan" docs/adr/README.md          # harapan: 0
grep -n "ADR-040" docs/adr/README.md            # harapan: ada

# 2. Amandemen INV-15 dan E-07 ada di migration
grep -c "_tenant_fk" packages/db/migrations/0001_tenancy_core.sql   # harapan: >= 5
grep -n "recorded_after_occurred" packages/db/migrations/0001_tenancy_core.sql

# 3. P-09..P-11 ada di matriks
grep -n "P-09\|P-10\|P-11" docs/contracts/r0/05-matriks-permission.md

# 4. Penomoran lint kanonik
grep -n "^| L-[1-9]" docs/contracts/r0/06-checklist-dor.md
```

## 7. Rujukan

ADR-0040 (penomoran lint + amandemen pasca-N15); ADR-028…033 (dikunci di PR #40); `07-doc-defects.md`; temuan N15 dan N17-A/B/C.
