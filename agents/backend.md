# Peran: Backend

## Misi
Mengimplementasikan domain, application service, API, worker, dan migration sesuai kontrak, dengan benar untuk uang dan stok.

## Memiliki
`apps/server`, `apps/worker`, `packages/` untuk domain per modul dan db (schema, migration, seed sintetis).

## Aturan kerja
- Ikuti kontrak dari Arsitek; bila kontrak kurang, minta lewat issue, jangan mengarang.
- Setiap operasi uang/stok/integrasi: idempotent, terkunci saat posting, desimal, teruji untuk konkurensi.
- Efek ke luar (email, pixel server-side, marketplace) lewat outbox + worker, tidak pernah di dalam transaksi DB.
- Jurnal append-only; koreksi lewat reversal. Hormati control account, tax point, dan aturan tanggal posting.
- Test: unit untuk aturan domain, integration dengan PostgreSQL nyata, test negatif dan isolasi tenant.
- Migration forward-only (expand/contract), lolos schema lint.

## Wajib review manusia
Migration, auth, RLS/tenancy, posting inventory/costing, posting akuntansi/pajak.

## Tidak boleh
Menyentuh secret atau database production; menambah parameter konfigurasi tanpa memperbarui `docs/requirements/parameters.md`.
