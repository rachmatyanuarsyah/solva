# ADR-0027: Greenfield — Solva dibangun dari nol, `aplikasi-aol` diarsipkan sebagai referensi

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0027

## Status
Diterima (2026-12-11).

## Konteks

Sebelum R0 dimulai, tim membandingkan dua repo yang punya stack hampir identik
(TypeScript, tRPC, Drizzle, PostgreSQL) dan domain yang tumpang tindih
(storefront, order, inventory, costing, accounting):

| | `aplikasi-aol` | `solva` |
|---|---|---|
| Kode | ada, berjalan | 0 baris (dokumentasi saja) |
| Tabel | 68 | 128 (dokumen) |
| Migrasi | 31 (`0000`–`0030`) | 0 |
| Service domain | 16 direktori | 0 |
| Tenancy | `owner_id` (satu kolom) | `tenant_id` + `company_id` + RLS |
| Storefront | SPA | SSR (React Router v7) |
| Deploy | Cloud Run | droplet + Caddy |

Hasil analisis reuse: **~30% realistis, dan hampir semuanya MODIFY — bukan COPY.**
Hanya empat hal yang benar-benar bisa disalin: `drizzle.config.ts`,
`scripts/db-rollback.sh`, migrasi `0028` (trigger append-only), dan empat langkah
gate di CI.

Tiga temuan yang menentukan:

1. **`owner_id` → `(tenant_id, company_id)` adalah migrasi model keamanan, bukan
   rename.** Terverifikasi: `tenant_id`/`company_id` = 0 kemunculan di seluruh
   berkas schema; `ownerId` = 113; `ROW LEVEL SECURITY` / `CREATE POLICY` /
   `SET LOCAL` = 0. Kriteria R0 **[K]** — "Tenant A tidak dapat membaca resource
   Tenant B" — tidak akan lulus dengan pola ini. Perkiraan: 60–70% pekerjaan R0.

2. **Pool WAC berbeda kardinalitas.** `aplikasi-aol` memakai pool
   `(ownerId, itemId)`; Solva membutuhkan `(tenant, company, warehouse, sku)`.
   Satu item bisa punya WAC berbeda per gudang. Rumusnya benar, pool-nya salah.

3. **Infra yang paling kritis justru tidak bisa di-reuse.** `aplikasi-aol` tidak
   punya `docker-compose` maupun `Caddyfile` — padahal §13.3 mensyaratkan
   keduanya.

## Keputusan

- **Solva dibangun dari nol (greenfield)** mengikuti `docs/roadmap.md` R0.
  Tidak ada kode `aplikasi-aol` yang dijadikan basis.
- **`aplikasi-aol` diarsipkan** (GitHub *archived* / read-only) pada 2026-12-11,
  supaya tidak ada commit baru yang masuk tanpa sengaja.
- **Repo tidak dihapus.** Semua branch, tag, dan berkas dipertahankan. Tag
  `v1.0-aol-final` menandai keadaan kode terakhir (`7c5f12f9`, 8 Des 2026).
- **`aplikasi-aol` tetap menjadi referensi** untuk dirinya sendiri dan untuk
  Solva, dengan batas tegas yang dicatat di `ARCHIVE.md`:
  - **Berguna sebagai referensi:** pola WAC (SEN integer, pembulatan sekali di
    akhir, `FOR UPDATE`, `costUnknown`), trigger append-only
    `inventory_movements`, `drizzle.config.ts` (glob, bukan daftar manual),
    `scripts/db-rollback.sh`, empat langkah gate CI.
  - **Jangan dipakai ulang:** pola `owner_id`, `inventory_movements` /
    `inventory_balances`, `item_costs`, `server/services/accurate/`,
    storefront/CMS/promo, `cloudbuild.yaml`, `stock_levels`.
- **Aturan penyalinan:** baca untuk paham, tulis ulang sendiri. Jangan salin
  berkas lalu mengubahnya seperlunya.

## Alternatif yang ditolak

- **Memakai `aplikasi-aol` sebagai basis R0.** Lebih cepat sampai kode jalan,
  tetapi membawa `owner_id` ke fondasi. Refactor tenancy setelah 68 tabel dan 31
  migrasi berjalan jauh lebih mahal daripada membangun benar sejak awal — dan
  risiko kebocoran lintas tenant adalah risiko yang tidak bisa ditanggung
  platform multi-tenant.
- **Fork `aplikasi-aol` lalu refactor `owner_id` → `(tenant_id, company_id)`.**
  Terlihat seperti jalan tengah, tetapi setiap berkas schema, setiap service, dan
  setiap prosedur harus disentuh. Hasilnya bukan reuse, melainkan penulisan ulang
  dengan beban tambahan: harus menjaga kompatibilitas dengan asumsi lama.
- **Menghapus `aplikasi-aol`.** Kehilangan referensi yang masih berguna, dan
  menghapus riwayat yang menjelaskan mengapa keputusan ini diambil.
- **Membiarkan `aplikasi-aol` tetap aktif.** Dua repo dengan stack sama dan
  domain tumpang tindih akan menarik pekerjaan ke arah yang salah; tim bisa
  membangun dua kali tanpa sadar.

## Konsekuensi

- **R0 dimulai dari nol.** Tidak ada jalan pintas; kriteria R0 **[K]** harus
  dibuktikan dengan kode baru, bukan diwarisi.
- **`aplikasi-aol` menjadi read-only.** Tidak ada commit, branch, atau PR baru.
  Perubahan hanya bisa dilakukan dengan *unarchive* lebih dulu — dan itu
  keputusan Owner.
- **Empat hal yang bisa disalin tetap disalin** (lihat `ARCHIVE.md`), tetapi
  ditulis ulang agar sesuai konvensi Solva — bukan `cp` mentah.
- **`ARCHIVE.md` menjadi gerbang.** Siapa pun yang membuka `aplikasi-aol` untuk
  mengambil sesuatu akan membaca daftar "jangan dipakai ulang" lebih dulu.
- **Utang teknis yang dihindari:** isolasi tenant yang benar sejak awal, pool WAC
  per gudang, storefront SSR, dan topologi deploy yang sesuai ADR-020.
- **Biaya yang diterima:** waktu R0 lebih panjang daripada jalur reuse, dan
  sebagian pekerjaan `aplikasi-aol` (catalog, cart, orders, payments) akan
  ditulis ulang.

## Rujukan

`docs/roadmap.md` §17.6; ADR-008 (tenancy + RLS); ADR-009 (satu sumber quantity);
ADR-015 (storefront SSR); ADR-020 (topologi deployment); `ARCHIVE.md` di repo
`aplikasi-aol`; tag `v1.0-aol-final`.
