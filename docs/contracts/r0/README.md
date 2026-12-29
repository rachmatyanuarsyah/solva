# R0 Technical Contract Pack

> Kontrak R0-01 · Pemilik: Principal Architect · Status: **FINAL** (2026-12-13, N01) — kecuali `06-checklist-dor.md` §4.3
> Turunan dari Blueprint Solva v.1.2 Bagian 3, 7, 9, 10. Bukan implementasi.
> **Status per berkas ada di [`10-status-kontrak.md`](10-status-kontrak.md)** — berkas itu normatif bila header sebuah berkas berbeda.

## Isi

| # | Berkas | Isi | Dipakai oleh |
|---|---|---|---|
| 1 | [`01-erd-fisik-r0.md`](01-erd-fisik-r0.md) | ERD fisik R0, **30 tabel**, register FK komposit, RLS, trigger, invariant | R0-06, R0-07, R0-08 |
| 2 | [`02-drizzle-schema-draft.ts`](02-drizzle-schema-draft.ts) | Draft schema Drizzle (bukan kode produksi) | R0-06 |
| 3 | [`03-kontrak-trpc.md`](03-kontrak-trpc.md) | 6 jenis procedure, 7 langkah pemeriksaan konteks, **30 kode error**, procedure R0, idempotency | R0-09, R0-10, R0-11, R0-13, R0-14 |
| 4 | [`04-kontrak-event.md`](04-kontrak-event.md) | Envelope 7.7.1, pengiriman, katalog event R0, kontrak consumer | R0-14 |
| 5 | [`05-matriks-permission.md`](05-matriks-permission.md) | Katalog permission, matriks 10 role tenant × 3 role platform, aksi sensitif | R0-10 |
| 6 | [`06-checklist-dor.md`](06-checklist-dor.md) | DoR 17.5 terisi untuk 9 modul R0, pemetaan test ke kriteria [K]. **§4.3 masih DRAFT** | R0-02, R0-17 |
| 7 | [`07-doc-defects.md`](07-doc-defects.md) | Temuan ambiguitas dokumen, untuk issue `doc-defect` ke PM | PM |
| 8 | [`08-verifikasi.md`](08-verifikasi.md) | Bukti kompilasi, generate SQL, uji negatif DB, uji RLS | R0-06, R0-07, R0-08, R0-17 |
| 9 | [`09-sql-mentah-migration-0001.md`](09-sql-mentah-migration-0001.md) | SQL wajib di migration `0001`: B1, M2, 7 trigger, resolver `SECURITY DEFINER` | R0-06, R0-07 |
| 10 | [`10-status-kontrak.md`](10-status-kontrak.md) | **Register status normatif** per berkas + dasar ADR | N02, N17 |

## Yang dikunci kontrak ini

1. **Bentuk isolasi.** Setiap FK ke tabel company-scoped memakai `(tenant_id, company_id, …)`. `companies` punya `UNIQUE (tenant_id, id)` — tanpa itu, tidak ada FK komposit yang mungkin. (ADR-008)
2. **Urutan pemeriksaan konteks.** Langkah 1–7 (termasuk 4b, ADR-0049) berurutan di `03-kontrak-trpc.md` §2.1. Langkah 5 (company milik tenant) dan 6 (membership company) **terpisah dan keduanya wajib** — ini inti kriteria [K] isolasi company.
3. **Satu bentuk error.** 30 kode (28 dari 10.3 + `INTERNAL_ERROR` + `RATE_LIMITED`, ADR-0033), satu `AppErrorShape`, tanpa kebocoran.
4. **Satu envelope event.** Tanpa pengecualian, termasuk untuk event tenant-level. At-least-once → consumer wajib idempoten.
5. **Role platform terpisah secara schema**, bukan konvensi — FR-020 ditegakkan FK dan trigger, bukan disiplin. (ADR-0032)
6. **RLS fail-closed dengan `nullif(current_setting(...), '')`** dan `SET LOCAL` per transaksi. (ADR-0029)

## Yang TIDAK dikunci di sini

- Migration dan trigger SQL → R0-06 (sudah selesai, PR #31).
- RLS policy SQL → R0-08 (sudah selesai, PR #33).
- **Signature final `TaxCalculator` → N03 (Akuntan).** Kontrak di `06-checklist-dor.md` §4.3 masih DRAFT.
- Keputusan terbuka yang masih menunggu PM/Owner → `07-doc-defects.md` (DEF-01, DEF-04, DEF-09, DEF-12, DEF-16, DEF-17).

## Status verifikasi

Kontrak ini **tidak hanya dokumen**. Lihat [`08-verifikasi.md`](08-verifikasi.md):

- Draft Drizzle lolos `tsc --strict` (0 error) dan bisa digenerate `drizzle-kit` menjadi SQL 30 tabel.
- SQL diterapkan ke PostgreSQL 15.20 nyata.
- FK komposit, unique domain global, FK registry, CHECK audiens session, dan unique idempotency **terbukti menolak** di level database.
- RLS diuji sebagai role non-superuser: 6/6 lulus.
- **Temuan yang mengubah kontrak:** pola RLS naif `current_setting(...)::uuid` error setelah `SET LOCAL` berakhir; wajib `nullif(..., '')`.
- **Celah yang tercatat, bukan disembunyikan:** trigger append-only dan fiscal-year lock belum ada saat verifikasi 2026-12-11; kini ada di migration `0001` (PR #31).

## Aturan repo yang dipatuhi

- Satu artefak satu pemilik (`agents/README.md`): berkas ini di `docs/contracts/`, bukan di `docs/data-model.md` atau `docs/api.md` yang juga milik Arsitek — supaya perubahan kontrak R0 tidak mengaburkan sumber kebenaran blueprint.
- Semua perubahan lewat branch + PR, tidak ada commit ke `main`.
- Area wajib review manusia: migration/schema, auth/identity, isolasi tenant. Kontrak ini menyentuh ketiganya → **PR ini butuh review manusia sebelum merge**.
- Guardrail 12.7: tanpa akses production, tanpa secret, tanpa data customer nyata. Tidak ada satu pun nilai rahasia di berkas ini.
