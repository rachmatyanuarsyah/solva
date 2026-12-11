# R0 Technical Contract Pack

> Kontrak R0-01 · Pemilik: Principal Architect · Status: **DRAFT untuk review**
> Turunan dari Blueprint Solva v.1.2 Bagian 3, 7, 9, 10. Bukan implementasi.

## Isi

| # | Berkas | Isi | Dipakai oleh |
|---|---|---|---|
| 1 | [`01-erd-fisik-r0.md`](01-erd-fisik-r0.md) | ERD fisik R0, 29 tabel, register FK komposit, RLS, trigger, invariant | R0-06, R0-07, R0-08 |
| 2 | [`02-drizzle-schema-draft.ts`](02-drizzle-schema-draft.ts) | Draft schema Drizzle (bukan kode produksi) | R0-06 |
| 3 | [`03-kontrak-trpc.md`](03-kontrak-trpc.md) | 6 jenis procedure, urutan pemeriksaan, kode error, procedure R0, idempotency | R0-09, R0-10, R0-11, R0-13, R0-14 |
| 4 | [`04-kontrak-event.md`](04-kontrak-event.md) | Envelope 7.7.1, pengiriman, katalog event R0, kontrak consumer | R0-14 |
| 5 | [`05-matriks-permission.md`](05-matriks-permission.md) | Katalog permission, matriks 10 role tenant × 3 role platform, aksi sensitif | R0-10 |
| 6 | [`06-checklist-dor.md`](06-checklist-dor.md) | DoR 17.5 terisi untuk 9 modul R0, pemetaan test ke kriteria [K] | R0-02, R0-17 |
| 7 | [`07-doc-defects.md`](07-doc-defects.md) | 17 temuan ambiguitas dokumen, untuk issue `doc-defect` ke PM | PM |
| 8 | [`08-verifikasi.md`](08-verifikasi.md) | Bukti kompilasi, generate SQL, uji negatif DB, uji RLS | R0-06, R0-07, R0-08, R0-17 |

## Yang dikunci kontrak ini

1. **Bentuk isolasi.** Setiap FK ke tabel company-scoped memakai `(tenant_id, company_id, …)`. `companies` punya `UNIQUE (tenant_id, id)` — tanpa itu, tidak ada FK komposit yang mungkin.
2. **Urutan pemeriksaan konteks.** Tujuh langkah berurutan di `03-kontrak-trpc.md` §2.1. Langkah 5 (company milik tenant) dan 6 (membership company) **terpisah dan keduanya wajib** — ini inti kriteria [K] isolasi company.
3. **Satu bentuk error.** 28 kode 10.3, satu `AppErrorShape`, tanpa kebocoran.
4. **Satu envelope event.** Tanpa pengecualian, termasuk untuk event tenant-level.
5. **Role platform terpisah secara schema**, bukan konvensi — FR-020 ditegakkan FK, bukan disiplin.

## Yang TIDAK dikunci di sini

- Migration dan trigger SQL → R0-06.
- RLS policy SQL → R0-08.
- Signature final `TaxCalculator` → R0-16 (kontrak di `06-checklist-dor.md` §4.3).
- 9 keputusan terbuka → `07-doc-defects.md`, menunggu PM/Owner.

## Status verifikasi

Kontrak ini **tidak hanya dokumen**. Lihat [`08-verifikasi.md`](08-verifikasi.md):

- Draft Drizzle lolos `tsc --strict` (0 error) dan bisa digenerate `drizzle-kit` menjadi SQL 29 tabel.
- SQL diterapkan ke PostgreSQL 15.20 nyata.
- FK komposit, unique domain global, FK registry, CHECK audiens session, dan unique idempotency **terbukti menolak** di level database.
- RLS diuji sebagai role non-superuser: 6/6 lulus.
- **Temuan yang mengubah kontrak:** pola RLS naif `current_setting(...)::uuid` error setelah `SET LOCAL` berakhir; wajib `nullif(..., '')`.
- **Celah yang tercatat, bukan disembunyikan:** trigger append-only dan fiscal-year lock belum ada (R0-06).

## Aturan repo yang dipatuhi

- Satu artefak satu pemilik (`agents/README.md`): berkas ini di `docs/contracts/`, bukan di `docs/data-model.md` atau `docs/api.md` yang juga milik Arsitek — supaya perubahan kontrak R0 tidak mengaburkan sumber kebenaran blueprint.
- Semua perubahan lewat branch + PR, tidak ada commit ke `main`.
- Area wajib review manusia: migration/schema, auth/identity, isolasi tenant. Kontrak ini menyentuh ketiganya → **PR ini butuh review manusia sebelum merge**.
- Guardrail 12.7: tanpa akses production, tanpa secret, tanpa data customer nyata. Tidak ada satu pun nilai rahasia di berkas ini.
