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
| 1 | `01-erd-fisik-r0.md` | **FINAL** | 30 tabel; FK komposit; RLS; 7 trigger; invariant. Dikunci ADR-0028 (sessions), ADR-0029 (RLS), ADR-0030 (idempotency), ADR-0031 (registry parameter), ADR-0035 (nomor dokumen). |
| 2 | `02-drizzle-schema-draft.ts` | **FINAL** | Bentuk schema yang sama dengan `01`. Bukan kode produksi (tidak di-import build); materialisasinya `packages/db/src/schema`. |
| 3 | `03-kontrak-trpc.md` | **FINAL** | 6 jenis procedure; 7 langkah pemeriksaan konteks; 30 kode error (28 + `INTERNAL_ERROR` + `RATE_LIMITED`, ADR-0033); `permission(...)` sebagai modifier (ADR-0036); idempotency (ADR-0030). |
| 4 | `04-kontrak-event.md` | **FINAL** | Envelope §7.7.1; at-least-once; katalog event R0 tertutup; DEF-11 → ADR-0037; DEF-13 → ADR-0038. |
| 5 | `05-matriks-permission.md` | **FINAL** | 10 role tenant × 3 role platform; batas role kustom (ADR-0032); `platform.event.replay` (ADR-0038). |
| 6 | `06-checklist-dor.md` | **FINAL kecuali §4.3** | §1–§4.2, §5–§7 final. **§4.3 (`TaxCalculator`, FR-051) tetap DRAFT** — bentuk final belum disetujui Akuntan; persetujuan itu milik **N03**. |
| 7 | `07-doc-defects.md` | **tidak diubah** | Catatan temuan, bukan kontrak. Klasifikasi DEF/OD milik SPM; N01 tidak mengubahnya. |
| 8 | `08-verifikasi.md` | **tidak diubah** | Bukti uji 2026-12-11 (PostgreSQL 15.20). Tetap sah sebagai bukti; tidak perlu status. |
| 9 | `09-sql-mentah-migration-0001.md` | **FINAL** | SQL wajib di migration `0001`: `role_assignments_active_uq` (B1), `role_permissions_platform_guard` (M2), 7 trigger, `resolve_storefront_by_host` (ADR-0034). |

## 3. Penyelarasan header — status jujur

| Berkas | Header di berkas | Sudah diselaraskan? |
|---|---|---|
| `01-erd-fisik-r0.md` | `FINAL` | **ya** (2026-12-13) |
| `02-drizzle-schema-draft.ts` | `FINAL` | **ya** (2026-12-13) |
| `03-kontrak-trpc.md` | `FINAL` | **ya** (2026-12-13) |
| `04-kontrak-event.md` | `FINAL` | ya |
| `05-matriks-permission.md` | `FINAL` | **ya** (2026-12-13) |
| `06-checklist-dor.md` | `FINAL kecuali §4.3` | ya |
| `09-sql-mentah-migration-0001.md` | `FINAL` | ya |
| `README.md` | `FINAL` | ya |

**Tidak ada lagi berkas kontrak yang header-nya tertinggal.** Penyelarasan dilakukan sebagai perubahan satu baris per berkas, sehingga diff tetap dapat direview; isi normatif tidak berubah.

## 4. Yang berubah pada 2026-12-13

| Berkas | Perubahan | Alasan |
|---|---|---|
| `04-kontrak-event.md` | Status → FINAL; DEF-11 dan DEF-13 ditandai **TERTUTUP** dengan nomor ADR | ADR-0037, ADR-0038 disahkan di PR #40 |
| `06-checklist-dor.md` | Status → FINAL kecuali §4.3; §4.3 diberi peringatan DRAFT; §11.1 memetakan 7 DEF ke ADR | ADR-0028…0038 disahkan di PR #40 |
| `09-sql-mentah-migration-0001.md` | Status → FINAL; rujukan ADR-0034 dan ADR-0029 ditambahkan | Migration `0001` sudah di-merge (PR #31) |
| `README.md` | Status → FINAL; 30 tabel / 30 kode; tautan ke register dan checklist N17 | Satu sumber status |
| `10-status-kontrak.md` | **baru** | Register normatif |
| `11-kontrak-tidak-boleh-dilanggar.md` | **baru** | Checklist 20 butir untuk N17 |

**Tidak ada isi kontrak yang diubah untuk menyesuaikan kode.** Perubahan di atas hanya status, rujukan ADR, dan penandaan DEF yang sudah dikunci. Bila kode menyimpang dari kontrak, kode yang diperbaiki — bukan kontrak.

## 5. Dua doc-defect yang dirutekan SPM — **selesai diputuskan di sini**

Keduanya bukan eskalasi pemilik; keduanya cacat dokumen yang pemiliknya N01.

### 5.1 `created_by` wajib di ERD §2 tetapi tidak ada di §3/`09-sql` (grep = 0)

**Keputusan: bukan cacat isi — cacat perumusan aturan.** Kewajiban `created_by` di §2 butir 2 hanya berlaku untuk **tabel transaksi/ledger**, dan R0 tidak memuat satu pun (order, jurnal, inventory, payment semuanya R1a). Karena itu `grep created_by` = 0 adalah **keadaan yang benar**, bukan kelalaian.

Yang diperbaiki: §2 butir 2 kini menyatakan batas itu secara eksplisit, dan **§2.1 baru** memuat tabel keputusan + perintah verifikasi + apa yang harus dilakukan R1a (tambah `created_by` + lint L-10). `09-sql-mentah` diberi catatan rujukan ke §2.1 agar pembaca tidak menyimpulkan kolom itu hilang.

**DEF-06 dapat ditutup penuh** dengan keputusan ini: tidak ada tabel R0 yang wajib `created_by`, jadi tidak ada yang perlu ditambahkan. Sisa pekerjaan DEF-06 (allowlist lint) tetap milik R0-07.

### 5.2 ERD memuat 30 `CREATE TABLE`, tugas dan skill menyebut 29

**Keputusan: 30 adalah angka yang benar; "29" adalah kekeliruan penulisan di ringkasan tugas.** Bukti yang saya hitung sendiri:

| Sumber | Jumlah |
|---|---|
| `01-erd-fisik-r0.md` §1 (daftar per scope) | 30 |
| `01-erd-fisik-r0.md` §4 (definisi tabel) | 30 |
| `02-drizzle-schema-draft.ts` (`export const … = pgTable`) | 30 |
| `01-erd-fisik-r0.md` §3 (diagram mermaid) | **28** ← cacat gambar |

Jadi bukan 29 vs 30, melainkan **28 vs 30**: diagram ERD tidak menggambar `PERMISSIONS` dan `JOB_RUNS` meski keduanya didefinisikan di §4. Itu cacat gambar, bukan tabel yang hilang. Diagram sudah diperbaiki dan kini memuat 30 entitas, dengan catatan eksplisit di bawahnya.

Tidak ada tabel yang ditambahkan atau dihapus untuk "menyesuaikan" angka mana pun.

### 5.3 Temuan lain yang harus dibaca SPM

1. **Kode error: 30, bukan 28.** 28 kode asli + `INTERNAL_ERROR` + `RATE_LIMITED` (ADR-0033). Dihitung ulang dari tabel §4 `03-kontrak-trpc.md`: tepat 30 baris.
2. **`06-checklist-dor.md` §4.3 belum final.** Bentuk final `TaxCalculator` belum disetujui Akuntan; persetujuan itu milik **N03**, bukan N01.
3. **ADR-007 "Diterima sebagian".** Bagian yang belum: rendering storefront. Lihat §7.

## 6. Rujukan

`docs/adr/README.md` (registry ADR) · `docs/contracts/r0/07-doc-defects.md` (klasifikasi DEF) · `11-kontrak-tidak-boleh-dilanggar.md` (checklist N17) · PR #40 (ADR-0028…033, 035…039) · PR #42 (berkas ini)

## 7. Dua hal yang belum tuntas — dinyatakan, bukan disembunyikan

### 7.1 ADR-007 berstatus "Diterima sebagian"

**Bagian yang sudah diterima:** Vite + React (admin SPA), Drizzle, PostgreSQL ≥ 15, Redis/BullMQ.

**Bagian yang belum:** **rendering storefront.** ADR-007 semula menetapkan Vite untuk seluruh frontend, termasuk storefront. Bagian itu **digantikan ADR-015** (Storefront SSR dengan framework mapan + cache), dan ADR-015 menempatkan storefront di **R1a** — bukan R0. Karena itu:

- ADR-007 tetap "Diterima sebagian" dan **tidak boleh** dinaikkan menjadi "Diterima" penuh tanpa mencabut ADR-015.
- Untuk R0, bagian yang belum ini **tidak menghalangi apa pun**: `apps/` hanya berisi `api` dan `web` (admin SPA), tidak ada storefront.
- Yang harus dilakukan: saat R1a dimulai, ADR-015 dieksekusi dan ADR-007 diberi penanda "Digantikan oleh ADR-015 untuk bagian rendering storefront" — pola yang sama dengan ADR-014 → ADR-017. Itu pekerjaan R1a, bukan N01.

### 7.2 Bentuk final `TaxCalculator` belum disetujui Akuntan

`06-checklist-dor.md` §4.3 (FR-051) tetap **DRAFT**. Bentuk finalnya butuh persetujuan Akuntan, dan itu **tugas N03**, bukan N01. Konsekuensi yang harus diterima:

- Tidak ada PR R0 yang boleh dinilai atas dasar §4.3.
- `TaxCalculator` tidak boleh diimplementasikan sebagai "final" sebelum N03 menyetujui bentuknya.
- Checklist N17 (`11-kontrak-tidak-boleh-dilanggar.md`) secara eksplisit mengecualikan §4.3 dari 20 butir.
