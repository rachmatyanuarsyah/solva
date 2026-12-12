# Status Kontrak R0 — register normatif

> Bagian dari [Blueprint Solva v.1](../../blueprint.md) · Kontrak R0-01 · Pemilik: Principal Architect
> Ditetapkan: **2026-12-13** pada node **N01** (R0-01 finalisasi kontrak).
> **Berkas ini normatif.** Bila baris `Status:` di header sebuah berkas berbeda dengan tabel di bawah, **tabel ini yang berlaku** sampai header diselaraskan.

## 1. Mengapa register ini ada

Sembilan berkas kontrak R0 ditulis bertahap antara 2026-12-11 dan 2026-12-12. Header masing-masing masih membawa label lama (`DRAFT KONTRAK`, `TERISI`). Label itu tidak lagi mencerminkan keadaan: migration `0001` sudah di-merge (PR #31), `tenant-context.ts` sudah di-merge (PR #33), dan tujuh ADR yang menjadi dasar kontrak sudah disahkan (PR #40).

Menulis ulang 157 KB isi kontrak hanya untuk mengubah satu baris header akan menghasilkan diff yang tidak bisa direview. Karena itu status ditetapkan **di satu tempat** — berkas ini — dan header diselaraskan lewat commit mekanis terpisah.

## 2. Status per berkas

| # | Berkas | Status | Dasar |
|---|---|---|---|
| 1 | `01-erd-fisik-r0.md` | **FINAL** | 30 tabel; FK komposit; RLS; 7 trigger; 16 invariant. Dikunci ADR-0028 (sessions), ADR-0029 (RLS), ADR-0030 (idempotency), ADR-0031 (registry parameter), ADR-0035 (nomor dokumen). Amandemen 2026-12-13: `created_by` daftar tertutup (§2), E-07 `CHECK (recorded_at >= occurred_at)` (§4.6), INV-15/INV-16 (§9) — lihat `12-amandemen-pasca-n15.md`. |
| 2 | `02-drizzle-schema-draft.ts` | **FINAL** | Bentuk schema yang sama dengan `01`. Bukan kode produksi (tidak di-import build); materialisasinya `packages/db/src/schema`. |
| 3 | `03-kontrak-trpc.md` | **FINAL** | 6 jenis procedure; 7 langkah pemeriksaan konteks; 30 kode error (28 + `INTERNAL_ERROR` + `RATE_LIMITED`, ADR-0033); `permission(...)` sebagai modifier (ADR-0036); idempotency (ADR-0030). |
| 4 | `04-kontrak-event.md` | **FINAL** | Envelope §7.7.1; at-least-once; katalog event R0 tertutup; DEF-11 → ADR-0037; DEF-13 → ADR-0038; E-07 kini punya `CHECK` (A-2). |
| 5 | `05-matriks-permission.md` | **FINAL** | 10 role tenant × 3 role platform; batas role kustom (ADR-0032); `platform.event.replay` (ADR-0038); P-09/P-10/P-11 masuk §6 (A-6). |
| 6 | `06-checklist-dor.md` | **FINAL kecuali §4.3** | §1–§4.2, §5–§7 final. **§4.3 (`TaxCalculator`, FR-051) tetap DRAFT** — bentuk final belum disetujui Akuntan; persetujuan itu milik **N03**. Amandemen 2026-12-13: L-10 (`created_by`) ditambahkan; L-4 dan L-7 ditegaskan maknanya (bukan `quantity*`, bukan RLS). |
| 7 | `07-doc-defects.md` | **tidak diubah** | Catatan temuan, bukan kontrak. Klasifikasi DEF/OD milik SPM; N01 tidak mengubahnya. |
| 8 | `08-verifikasi.md` | **tidak diubah** | Bukti uji 2026-12-11 (PostgreSQL 15.20). Tetap sah sebagai bukti; tidak perlu status. |
| 9 | `09-sql-mentah-migration-0001.md` | **FINAL** | SQL wajib di migration `0001`: `role_assignments_active_uq` (B1), `role_permissions_platform_guard` (M2), 7 trigger, `resolve_storefront_by_host` (ADR-0034). **§4a:** amandemen wajib di `0002` (E-07, L-4 FK tenant, L-7 unique) — `0001` sudah merged, forward-only. |
| 10 | `10-status-kontrak.md` | **normatif** | Berkas ini — register status. |
| 11 | `11-kontrak-tidak-boleh-dilanggar.md` | **normatif** | Checklist 20 butir untuk N17. |
| 12 | `12-amandemen-pasca-n15.md` | **normatif** | Amandemen A-1…A-7; mengikat bersama berkas ini. |

## 3. Penyelarasan header — status jujur

| Berkas | Header di berkas | Sudah diselaraskan? |
|---|---|---|
| `01-erd-fisik-r0.md` | masih `DRAFT KONTRAK` | **belum** — menunggu commit mekanis |
| `02-drizzle-schema-draft.ts` | masih `DRAFT KONTRAK` | **belum** — menunggu commit mekanis |
| `03-kontrak-trpc.md` | masih `DRAFT KONTRAK` | **belum** — menunggu commit mekanis |
| `04-kontrak-event.md` | `FINAL` | ya |
| `05-matriks-permission.md` | masih `DRAFT KONTRAK` | **belum** — menunggu commit mekanis |
| `06-checklist-dor.md` | `FINAL kecuali §4.3` | ya |
| `09-sql-mentah-migration-0001.md` | `FINAL` | ya |
| `10-status-kontrak.md` | `normatif` | ya |
| `11-kontrak-tidak-boleh-dilanggar.md` | `normatif` | ya |
| `12-amandemen-pasca-n15.md` | `normatif` | ya |
| `README.md` | `FINAL` | ya |

Empat berkas (01, 02, 03, 05) **isinya sudah final**; hanya label header-nya yang tertinggal. Ini disengaja: menulis ulang 120 KB teks untuk satu baris akan menghasilkan diff yang menyembunyikan perubahan nyata. **Untuk keempat berkas itu, tabel §2 yang berlaku, bukan header.** Penyelarasan header adalah pekerjaan mekanis terpisah dan tidak mengubah isi.

## 4. Yang berubah pada 2026-12-13

| Berkas | Perubahan | Alasan |
|---|---|---|
| `04-kontrak-event.md` | Status → FINAL; DEF-11 dan DEF-13 ditandai **TERTUTUP** dengan nomor ADR | ADR-0037, ADR-0038 disahkan di PR #40 |
| `06-checklist-dor.md` | Status → FINAL kecuali §4.3; §4.3 diberi peringatan DRAFT; §11.1 memetakan 7 DEF ke ADR | ADR-0028…0038 disahkan di PR #40 |
| `09-sql-mentah-migration-0001.md` | Status → FINAL; **§4a amandemen `0002`** (E-07, L-4, L-7); uji S-10/S-11 | Migration `0001` sudah di-merge (PR #31); temuan gate N17 |
| `10-status-kontrak.md` | **baru** | Register normatif |
| `11-kontrak-tidak-boleh-dilanggar.md` | **baru** | Checklist 20 butir untuk N17 |
| `12-amandemen-pasca-n15.md` | **baru** | Amandemen A-1…A-7 (created_by, E-07, INV-15/16, L-4/L-7, SQL 0002, P-09..11) |

**Tidak ada isi kontrak yang diubah untuk menyesuaikan kode.** Perubahan di atas hanya status, rujukan ADR, penandaan DEF yang sudah dikunci, dan penambahan penegakan yang sebelumnya hanya prosa. Bila kode menyimpang dari kontrak, kode yang diperbaiki — bukan kontrak.

## 5. Temuan yang harus dibaca SPM (bukan blocker, tapi jangan disembunyikan)

1. **Jumlah tabel: 30, bukan 29.** `01-erd-fisik-r0.md` §1 menyebut "30 tabel" dan mendaftar 30 nama; `grep -cE "^[a-z_]+\($"` = 30. Ringkasan tugas menyebut 29. Kontrak yang benar adalah 30; angka 29 di ringkasan tugas adalah kekeliruan penulisan, bukan kekurangan tabel. Tidak ada tabel yang ditambahkan atau dihapus.
2. **Kode error: 30, bukan 28.** 28 kode asli + `INTERNAL_ERROR` + `RATE_LIMITED` (ADR-0033). Ringkasan tugas menyebut 28 karena mengikuti 10.3 sebelum ADR-0033.
3. **`06-checklist-dor.md` §4.3 belum final.** Lihat §2 baris 6. Ini bukan pekerjaan N01.
4. **ADR-007 berstatus "Diterima sebagian".** Bagian yang **belum** diterima: rendering storefront (SSR) — digantikan ADR-015. Bagian yang **tetap berlaku**: Vite + React untuk admin SPA, Drizzle sebagai ORM, PostgreSQL ≥ 15, dan Redis/BullMQ untuk job queue. Redis/BullMQ **belum punya bukti implementasi di repo** (tidak ada dependensi `bullmq`/`ioredis` di `package.json`); itu bukan alasan menolak ADR-007, tetapi berarti klaim "sudah dipakai" tidak boleh dibuat sampai R0-12/R1a benar-benar memasangnya.
5. **Bentuk final `TaxCalculator` (§4.3) belum disetujui Akuntan.** Milik **N03**, bukan N01. Jangan menilai PR atas dasar §4.3 sampai N03 menutupnya.
6. **`created_by` belum ada di migration `0001`.** ERD §2 mewajibkannya, `0001` tidak memuatnya (grep = 0). Ini **DEF baru** yang harus diputuskan N05/N06: backfill tidak selalu mungkin, dan `ADD COLUMN ... NOT NULL` gagal pada tabel berisi data. Lihat `12-amandemen-pasca-n15.md` A-1.
7. **`schema-lint.mjs` masih memakai arti L-4/L-7 yang salah.** Kontrak sudah benar dan tidak diubah; perbaikan kode ada di rute N13→N15→N17 (retry_count=1). Sampai itu terjadi, CI lint **tidak boleh** dinyatakan lulus untuk L-4/L-7.
8. **Empat header belum diselaraskan.** Lihat §3. Isi final, label tertinggal.

## 6. Rujukan

`docs/adr/README.md` (registry ADR) · `docs/contracts/r0/07-doc-defects.md` (klasifikasi DEF) · `11-kontrak-tidak-boleh-dilanggar.md` (checklist N17) · `12-amandemen-pasca-n15.md` (amandemen) · PR #40 (ADR-0028…0033, 035…040) · PR #42 (berkas ini)
