# Blueprint Solva v.1 — Peta Dokumentasi

| Versi | Tanggal | Status |
|---|---|---|
| v.1.2 | 2026-12-11 | Disetujui pemilik produk; diturunkan ke file terpisah (Tahap 2); revisi keputusan OD-04, OD-05, OD-11, Lampiran B (v.1.1) dan OD-01, OD-02, OD-03, OD-06, OD-07, OD-08, OD-15 (v.1.2) |

## Ringkasan

Solva adalah platform D2C e-commerce dan operasional bisnis (inventory, purchasing, costing, akuntansi dasar) yang dijual sebagai SaaS dan sekaligus dipakai untuk bisnis pemilik sendiri sebagai tenant pertama. Bentuknya **modular monolith** (Node.js + TypeScript, tRPC, Drizzle, PostgreSQL) dengan background worker dan transactional outbox. Storefront publik adalah aplikasi SSR terpisah dengan cache HTML per domain. Keputusan terpenting: tenancy `tenant → company` dengan composite FK; `inventory_movements` sebagai satu-satunya sumber quantity; Perpetual WAC per gudang; akuntansi internal sebagai book of record; PPN modular dengan tax point saat pembayaran; ongkir diperlakukan sebagai titipan (pass-through). Rilis pertama dipecah menjadi **R1a** (bisa berjualan) dan **R1b** (back-office lengkap) supaya transaksi pertama terjadi lebih awal.

## Cara membaca

- Peta ini **hanya menunjuk**. Isi yang berlaku ada di file masing-masing; bila peta dan file berbeda, file yang benar dan peta diperbaiki.
- Urutan baca untuk orang/agen baru: [glossary](glossary.md) → [prd](prd.md) → [requirements](requirements/README.md) → [architecture](architecture.md) → [adr](adr/README.md) → [data-model](data-model.md) → file sesuai tugas.
- **WAJIB/HARUS** = persyaratan mutlak; **DILARANG** = tidak boleh; **BOLEH** = diizinkan; **DEFAULT** = perilaku bila parameter tidak diubah. Hanya parameter di [requirements/parameters.md](requirements/parameters.md) yang dapat dikonfigurasi.
- Dua aturan yang bertentangan adalah **defect dokumen**: jangan memilih salah satu, laporkan ke pemilik produk.
- Label rilis **[R0]**, **[R1a]**, **[R1b]**, **[R2]**–**[R6]** dipakai di setiap kapabilitas ([prd.md](prd.md) 2.2).
- Blueprint menetapkan perilaku sistem, termasuk kebijakan posting dan pajak dasar, tetapi bukan nasihat akuntansi, pajak, atau hukum. Aktivasi modul keuangan dan pajak mengikuti gate pengesahan bertahap ([requirements/15-akuntansi.md](requirements/15-akuntansi.md) 3.1.15.11).
- Perubahan setelah Tahap 2 dilakukan di file sumber kebenarannya, bukan di peta. Keputusan arsitektur baru selalu menjadi ADR baru; ID (FR, NFR, US, SCR, ADR, A, OD) tidak pernah dipakai ulang.
- Salinan blueprint yang disetujui sebelum dipecah: [_archive/blueprint-v.1.md](_archive/blueprint-v.1.md) (hanya referensi, bukan sumber kebenaran).

## Rujukan nomor bagian

Dokumen saling merujuk dengan nomor bagian blueprint (mis. "3.1.12.4"). Nomor itu dipertahankan di judul setiap file.

| Bagian | File |
|---|---|
| 1–2 | [prd.md](prd.md) |
| 3.1.x, 3.2, 3.3 | [requirements/](requirements/README.md) (indeks per modul) |
| 4 | [user-stories.md](user-stories.md) |
| 5 | [glossary.md](glossary.md) |
| 6–7 | [architecture.md](architecture.md) |
| 8 | [adr/](adr/README.md) |
| 9 | [data-model.md](data-model.md) |
| 10 | [api.md](api.md) dan [../api/openapi.yaml](../api/openapi.yaml) |
| 11 | [integrations/](integrations/README.md) |
| 12 | [security.md](security.md) |
| 13 | [deployment.md](deployment.md) |
| 14 | [design-system.md](design-system.md) |
| 15 | [seo.md](seo.md) |
| 16 | [analytics.md](analytics.md) |
| 17 | [roadmap.md](roadmap.md) |
| 18 | Peta ini (Pertanyaan terbuka) |
| Lampiran A.1 | Peta ini (Riwayat) · A.2–A.3: [changelog.md](changelog.md) |
| Lampiran B | [accounting/coa-template.md](accounting/coa-template.md) |
| Lampiran C | [accounting/posting-signoff-checklist.md](accounting/posting-signoff-checklist.md) |

## Dokumen

| Area | File | Isi singkat | Status |
|---|---|---|---|
| Produk | [prd.md](prd.md) | Tujuan, peran, model bisnis, prinsip desain, scope per rilis | Final v.1 |
| Produk | [requirements/](requirements/README.md) | FR per modul (20 file), NFR, registry parameter | Final v.1; modul Manufacturing [R5] kerangka |
| Produk | [user-stories.md](user-stories.md) | US-001–US-024; kriteria lengkap untuk US-009, US-010, US-016 | Benih — perlu dilengkapi per modul |
| Produk | [glossary.md](glossary.md) | Istilah bisnis dan sistem | Final v.1 |
| Teknis | [architecture.md](architecture.md) | Asumsi, kapasitas, arsitektur, modul, event, job, rendering storefront | Final v.1 |
| Teknis | [adr/](adr/README.md) | ADR-001–ADR-025 | Final v.1 |
| Teknis | [data-model.md](data-model.md) | Konvensi, ERD, katalog tabel, physical schema, migration | Final v.1 untuk inventory, organisasi, dan tabel tambahan; tabel lain diturunkan per modul |
| Teknis | [api.md](api.md) | Batas API, procedure tRPC, kode error, idempotency | Final v.1 untuk inventory; procedure modul lain berupa daftar, input/output dilengkapi per modul |
| Teknis | [../api/openapi.yaml](../api/openapi.yaml) | Route HTTP non-tRPC (OpenAPI 3.1, tervalidasi) | Kerangka — skema dilengkapi per modul; route [R3] dan REST `/api/v1` saat R3 |
| Teknis | [integrations/](integrations/README.md) | Kontrak adapter + 10 integrasi | R1a/R1b final; integrasi R3 kerangka |
| Teknis | [security.md](security.md) | Kontrol, audit, break-glass, klasifikasi data, UU PDP, ancaman | Final v.1; tenggat UU PDP menunggu OD-16 |
| Teknis | [deployment.md](deployment.md) | Lingkungan, topologi DigitalOcean, CI/CD, backup/DR, biaya | Final v.1 |
| Produk | [design-system.md](design-system.md) | Prinsip UI, SCR-001–SCR-035, komponen | Benih — wireframe per layar menyusul |
| Growth | [seo.md](seo.md) | URL, metadata, JSON-LD, performa, AI search, checklist QA | Final v.1 |
| Growth | [analytics.md](analytics.md) | KPI, kamus event per tahap funnel, atribusi, consent | Final v.1; nama event platform dicek saat implementasi |
| Delivery | [roadmap.md](roadmap.md) | Fase, urutan, kriteria selesai, AT-INV, DoR/DoD, panduan kontraktor, risiko | Final v.1 |
| Akuntansi | [accounting/coa-template.md](accounting/coa-template.md) | COA template seed provisioning | Final v.1.1; disusun agen AI, disahkan Owner |
| Akuntansi | [accounting/posting-signoff-checklist.md](accounting/posting-signoff-checklist.md) | Checklist pengesahan internal, cakupan review, contoh jurnal | Final v.1.1 |
| Riwayat | [changelog.md](changelog.md) | Penyelesaian temuan review desain (DA-001–DA-021) dan keputusan pemilik produk | Final v.1.1 |

## Keputusan kunci

- [ADR-001](adr/0001-modular-monolith.md) — Modular monolith (Diterima)
- [ADR-002](adr/0002-book-of-record-internal.md) — Book of record internal (Diterima)
- [ADR-003](adr/0003-transfer-manual-sebagai-metode-default.md) — Transfer manual sebagai metode default (Diterima)
- [ADR-004](adr/0004-pengiriman-lewat-adapter-berkapabilitas.md) — Pengiriman lewat adapter berkapabilitas (Diterima)
- [ADR-005](adr/0005-maksimal-satu-provider-akuntansi-eksternal-per.md) — Maksimal satu provider akuntansi eksternal per company (Diterima)
- [ADR-006](adr/0006-trpc-internal-rest-publik.md) — tRPC internal, REST publik (Diterima)
- [ADR-007](adr/0007-vite-react-drizzle-postgresql-15-redis-bullmq.md) — Vite + React + Drizzle + PostgreSQL ≥ 15 + Redis/BullMQ (Diterima sebagian)
- [ADR-008](adr/0008-tenancy-tenant-company-dengan-composite-fk-dan.md) — Tenancy `tenant → company` dengan composite FK dan RLS (Diterima)
- [ADR-009](adr/0009-satu-sumber-quantity.md) — Satu sumber quantity (Diterima)
- [ADR-010](adr/0010-pessimistic-locking-untuk-posting.md) — Pessimistic locking untuk posting (Diterima)
- [ADR-011](adr/0011-aritmetika-desimal.md) — Aritmetika desimal (Diterima)
- [ADR-012](adr/0012-storefront-milik-satu-company-konteks-dari.md) — Storefront milik satu company, konteks dari domain (Diterima)
- [ADR-013](adr/0013-pendapatan-dan-cogs-diakui-saat-handover.md) — Pendapatan dan COGS diakui saat handover (Diterima)
- [ADR-014](adr/0014-larangan-backdating-posting-inventory.md) — Larangan backdating posting inventory (Digantikan oleh ADR-017.)
- [ADR-015](adr/0015-storefront-ssr-dengan-framework-mapan-dan-cache.md) — Storefront SSR dengan framework mapan dan cache HTML (Diterima)
- [ADR-016](adr/0016-ppn-modular-dengan-tax-point-saat-pembayaran.md) — PPN modular dengan tax point saat pembayaran (Diterima)
- [ADR-017](adr/0017-tanggal-posting-dengan-dua-pengecualian-sempit.md) — Tanggal posting dengan dua pengecualian sempit (Diterima)
- [ADR-018](adr/0018-ongkir-sebagai-titipan-pass-through.md) — Ongkir sebagai titipan pass-through (Diterima)
- [ADR-019](adr/0019-control-account.md) — Control account (Diterima)
- [ADR-020](adr/0020-topologi-deployment.md) — Topologi deployment (Diterima)
- [ADR-021](adr/0021-rilis-r1a-r1b-dan-penundaan-mode-dedicated-self.md) — Rilis R1a/R1b dan penundaan mode dedicated/self-hosted (Diterima)
- [ADR-022](adr/0022-konversi-purchase-dikirim-server-side-saat.md) — Konversi purchase dikirim server-side saat pembayaran terverifikasi (Diterima)
- [ADR-023](adr/0023-pencarian-postgresql-fts-simple-unaccent-pg-trgm.md) — Pencarian PostgreSQL FTS `simple` + `unaccent` + `pg_trgm` (Diterima)
- [ADR-024](adr/0024-kode-unik-sebagai-alat-bantu-pencocokan-bukan.md) — Kode unik sebagai alat bantu pencocokan, bukan tagihan (Diterima)
- [ADR-025](adr/0025-rekonsiliasi-berbasis-checkpoint.md) — Rekonsiliasi berbasis checkpoint (Diterima)
- [ADR-026](adr/0026-pengesahan-kebijakan-posting-dan-pajak-oleh-owner.md) — Pengesahan kebijakan posting dan pajak oleh Owner dengan review agen AI (Diterima)

## Pertanyaan terbuka

Setiap keputusan memiliki **default** yang dipakai sampai disahkan. Kolom "Memblokir" menunjukkan aktivasi yang tertahan; pengembangan tetap berjalan.

| ID | Keputusan | Default | Owner | Memblokir |
|---|---|---|---|---|
| OD-01 | Master data dibagi lintas company? | **Diputuskan v.1.2:** tidak; master data company-scoped | Product Owner + Finance | — (perubahan perlu ADR) |
| OD-02 | Keunikan SKU | **Diputuskan v.1.2:** per company | Product Owner | — |
| OD-03 | Base currency, fiscal year, timezone | **Diputuskan v.1.2:** IDR dan Asia/Jakarta; bulan awal tahun buku per company sesuai akta/data DJP (default Januari), selalu mulai tanggal 1, dikunci setelah ada periode terposting (3.1.15.7) | Finance | Go-live company (bulan awal tahun buku wajib diisi) |
| OD-04 | Pengesahan kebijakan posting, COA template (Lampiran B), dan perilaku WAC pada posting cut-off | **Diputuskan v.1.1 (ADR-026):** pengesahan Owner dengan review agen AI dan pemeriksaan Finance untuk tenant pertama, termasuk PPN dan laporan tahunan; review akuntan hanya sebelum tenant kedua (3.1.15.11) | Owner + Finance + agen AI; akuntan sebelum tenant kedua | Pengesahan internal: go-live R1a. Review akuntan: tenant kedua |
| OD-05 | Dasar alokasi landed cost | **Diputuskan v.1.1:** per jenis biaya (ongkos angkut `WEIGHT`; bea masuk dan asuransi `VALUE`; lainnya `VALUE`), fallback `VALUE` bila berat tidak lengkap, override per dokumen (3.1.14.9) | Finance + Inventory | — |
| OD-06 | Siapa yang boleh reopen periode | **Diputuskan v.1.2:** role Owner dan Finance memegang `accounting.period.reopen` secara default; role lain tidak; alasan dan audit wajib (3.1.15.7) | Pemilik produk | — |
| OD-07 | Marketplace connector pertama | **Diputuskan v.1.2:** Shopee ([integrations/marketplace.md](integrations/marketplace.md)) | Product Owner | — |
| OD-08 | Provider dan plan RajaOngkir, gateway, Accurate/Mekari | **Dipecah v.1.2** menjadi OD-19 (RajaOngkir), OD-20 (payment gateway), OD-21 (integrasi akuntansi) | — | — |
| OD-09 | Target beban, jumlah tenant, SLA kontraktual | NFR 3.2 dan A-03 | Product Owner + DevOps | SaaS GA |
| OD-10 | Isi dan harga paket SaaS | Plan catalog kosong | Business Owner | Peluncuran komersial |
| OD-11 | Tarif PPN, faktor DPP, perlakuan PPN ongkir titipan dan kode unik, tax point order prabayar | **Diputuskan v.1.1 (ADR-026):** tanpa konsultan pajak; agen AI menyiapkan dengan rujukan peraturan wajib, Finance memeriksa, Owner mengesahkan (3.1.7.8). Nilai parameter diisi saat aktivasi | Owner + Finance + agen AI | Aktivasi `tax.vat` (sampai profil disahkan) |
| OD-12 | Masa retensi data transaksi dan akuntansi | Usulan 10 tahun untuk catatan akuntansi; konfirmasi hukum | Legal + Finance | Penghapusan data pertama |
| OD-13 | Lisensi dan mekanisme update self-hosted | Belum ditentukan | Business Owner | R6 |
| OD-14 | Perlakuan ongkir bila memakai tarif flat, dan perlakuan surplus titipan | **Diputuskan pemilik produk (11 Des 2026):** tarif flat boleh; selisih lewat S-05/S-06; surplus menjadi pendapatan lain-lain dan tidak dikembalikan. Penilaian agen/prinsipal ikut review kebijakan posting (3.1.15.11, Lampiran C.2) | Pemilik produk | — |
| OD-15 | Provider email transaksional | **Diputuskan v.1.2:** Resend untuk R1a lewat adapter; Amazon SES sebagai jalur pindah saat volume besar ([integrations/email.md](integrations/email.md)) | Product Owner + DevOps | — |
| OD-16 | Template DPA, tenggat notifikasi kebocoran, tenggat hak subjek data menurut UU PDP; consent pelacakan menurut PP 33/2026 | Belum ditinjau | Legal | Consent: sebelum go-live storefront pertama. Lainnya: SaaS GA (tenant di luar bisnis pemilik) |
| OD-17 | Saat Tahap 2, apakah 17.4–17.6 (acceptance, DoR/DoD, panduan kontraktor) menjadi file sendiri (`docs/acceptance.md`, `docs/delivery-process.md`) atau tetap di `docs/roadmap.md` | Tetap di `docs/roadmap.md` (diterapkan pada Tahap 2; dapat dipindah kapan saja tanpa mengubah isi) | Product Owner | — |
| OD-18 | Standar akuntansi yang dipakai company (SAK EMKM atau SAK EP) | Belum dipilih; COA template netral terhadap keduanya. Bila Accurate/Mekari aktif [R3], laporan berstandar disusun di provider (3.1.15.1) | Owner + agen AI | Laporan keuangan tahunan pertama |
| OD-19 | Integrasi RajaOngkir (Komerce) | **Diputuskan v.1.2:** dipakai sebagai agregator tarif dan API logistik; diaktifkan per company dengan memasukkan API key di halaman konfigurasi; plan dan kapabilitas dibaca dari capability flag ([integrations/rajaongkir.md](integrations/rajaongkir.md)) | Integration Owner | — |
| OD-20 | Payment gateway | **Diputuskan v.1.2:** modul dengan pilihan provider di halaman konfigurasi; dibangun sebelum SaaS GA; provider pertama dipilih saat itu ([integrations/payment-gateway.md](integrations/payment-gateway.md)) | Product Owner | Pemilihan provider: sebelum SaaS GA |
| OD-21 | Integrasi akuntansi eksternal | **Diputuskan v.1.2:** modul dengan pilihan provider; Accurate Online lebih dulu (Client ID, Client Secret, pilihan database, pilihan gudang); Mekari Jurnal sebelum SaaS GA ([integrations/accurate-mekari.md](integrations/accurate-mekari.md)) | Product Owner | — |

---

## Riwayat versi

| Versi | Tanggal | Isi |
|---|---|---|
| v.1 | 2026-12-11 | Versi pertama |
| v.1 — Tahap 2 | 2026-12-11 | Blueprint diturunkan menjadi file terpisah; file ini menjadi peta. Isi dan ID tidak berubah |
| v.1.1 | 2026-12-11 | Keputusan pemilik produk: OD-05 (alokasi landed cost per jenis biaya), OD-04/3.1.15.11 dan OD-11 (pengesahan Owner + agen AI; akuntan hanya sebelum tenant kedua; tanpa konsultan pajak; ADR-026), Lampiran B (COA disusun agen AI). Rincian: [changelog.md](changelog.md) A.4 |
| v.1.2 | 2026-12-11 | Keputusan pemilik produk: OD-01 dan OD-02 dikukuhkan; OD-03 (tahun buku per company); OD-06 (reopen oleh Owner dan Finance); OD-07 (Shopee); OD-08 dipecah menjadi OD-19 RajaOngkir, OD-20 payment gateway, OD-21 integrasi akuntansi; OD-15 (Resend). Rincian: [changelog.md](changelog.md) A.5 |
