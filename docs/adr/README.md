# Daftar ADR
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: daftar keputusan arsitektur

Setiap ADR berisi Status, Konteks, Keputusan, Alternatif yang ditolak, Konsekuensi, dan Rujukan. ADR yang digantikan tidak diedit; ia diberi status "Digantikan oleh ADR-NNN". Keputusan baru selalu ditulis sebagai ADR baru.

| ADR | Judul | Status |
|---|---|---|
| ADR-001 | [Modular monolith](0001-modular-monolith.md) | Diterima |
| ADR-002 | [Book of record internal](0002-book-of-record-internal.md) | Diterima |
| ADR-003 | [Transfer manual sebagai metode default](0003-transfer-manual-sebagai-metode-default.md) | Diterima |
| ADR-004 | [Pengiriman lewat adapter berkapabilitas](0004-pengiriman-lewat-adapter-berkapabilitas.md) | Diterima |
| ADR-005 | [Maksimal satu provider akuntansi eksternal per company](0005-maksimal-satu-provider-akuntansi-eksternal-per.md) | Diterima |
| ADR-006 | [tRPC internal, REST publik](0006-trpc-internal-rest-publik.md) | Diterima |
| ADR-007 | [Vite + React + Drizzle + PostgreSQL ≥ 15 + Redis/BullMQ](0007-vite-react-drizzle-postgresql-15-redis-bullmq.md) | Diterima sebagian |
| ADR-008 | [Tenancy `tenant → company` dengan composite FK dan RLS](0008-tenancy-tenant-company-dengan-composite-fk-dan.md) | Diterima |
| ADR-009 | [Satu sumber quantity](0009-satu-sumber-quantity.md) | Diterima |
| ADR-010 | [Pessimistic locking untuk posting](0010-pessimistic-locking-untuk-posting.md) | Diterima |
| ADR-011 | [Aritmetika desimal](0011-aritmetika-desimal.md) | Diterima |
| ADR-012 | [Storefront milik satu company, konteks dari domain](0012-storefront-milik-satu-company-konteks-dari.md) | Diterima |
| ADR-013 | [Pendapatan dan COGS diakui saat handover](0013-pendapatan-dan-cogs-diakui-saat-handover.md) | Diterima |
| ADR-014 | [Larangan backdating posting inventory](0014-larangan-backdating-posting-inventory.md) | Digantikan oleh ADR-017. |
| ADR-015 | [Storefront SSR dengan framework mapan dan cache HTML](0015-storefront-ssr-dengan-framework-mapan-dan-cache.md) | Diterima |
| ADR-016 | [PPN modular dengan tax point saat pembayaran](0016-ppn-modular-dengan-tax-point-saat-pembayaran.md) | Diterima |
| ADR-017 | [Tanggal posting dengan dua pengecualian sempit](0017-tanggal-posting-dengan-dua-pengecualian-sempit.md) | Diterima |
| ADR-018 | [Ongkir sebagai titipan pass-through](0018-ongkir-sebagai-titipan-pass-through.md) | Diterima |
| ADR-019 | [Control account](0019-control-account.md) | Diterima |
| ADR-020 | [Topologi deployment](0020-topologi-deployment.md) | Diterima |
| ADR-021 | [Rilis R1a/R1b dan penundaan mode dedicated/self-hosted](0021-rilis-r1a-r1b-dan-penundaan-mode-dedicated-self.md) | Diterima |
| ADR-022 | [Konversi purchase dikirim server-side saat pembayaran terverifikasi](0022-konversi-purchase-dikirim-server-side-saat.md) | Diterima |
| ADR-023 | [Pencarian PostgreSQL FTS `simple` + `unaccent` + `pg_trgm`](0023-pencarian-postgresql-fts-simple-unaccent-pg-trgm.md) | Diterima |
| ADR-024 | [Kode unik sebagai alat bantu pencocokan, bukan tagihan](0024-kode-unik-sebagai-alat-bantu-pencocokan-bukan.md) | Diterima |
| ADR-025 | [Rekonsiliasi berbasis checkpoint](0025-rekonsiliasi-berbasis-checkpoint.md) | Diterima |
| ADR-026 | [Pengesahan kebijakan posting dan pajak oleh Owner dengan review agen AI](0026-pengesahan-kebijakan-posting-dan-pajak-oleh-owner.md) | Diterima |
| ADR-027 | [Greenfield — Solva dibangun dari nol, `aplikasi-aol` diarsipkan sebagai referensi](0027-greenfield-aplikasi-aol-diarsipkan-sebagai-referensi.md) | Diterima |
| ADR-028 | [Satu tabel `sessions` dengan kolom `audience`, bukan tiga tabel](0028-satu-tabel-sessions-dengan-kolom-audience.md) | Diterima |
| ADR-029 | [RLS dengan `nullif(current_setting(...), '')` dan `SET LOCAL` per transaksi](0029-rls-dengan-nullif-dan-set-local-per-transaksi.md) | Diterima |
| ADR-030 | [Bentuk `idempotency_records` dan alur idempotensi mutation](0030-bentuk-idempotency-records-dan-alur-mutation.md) | Diterima |
| ADR-031 | [Batas registry parameter — definisi terpisah dari nilai, scope eksplisit, validasi data](0031-batas-registry-parameter.md) | Diterima |
| ADR-032 | [Role kustom tidak boleh melebihi role pembuatnya](0032-role-kustom-tidak-boleh-melebihi-pembuatnya.md) | Diterima |
| ADR-033 | [Kode error `INTERNAL_ERROR` dan `RATE_LIMITED` di luar daftar 10.3](0033-kode-error-internal-error-dan-rate-limited.md) | Diterima |
| ADR-034 | [Resolver domain pra-autentikasi memakai `SECURITY DEFINER`](0034-resolver-domain-pra-autentikasi-security-definer.md) | Diterima |
| ADR-035 | [Nomor dokumen internal boleh berlubang](0035-nomor-dokumen-internal-boleh-berlubang.md) | Diterima |
| ADR-036 | [`permission(...)` adalah modifier, bukan builder konteks](0036-permission-sebagai-modifier-bukan-builder.md) | Diterima |
| ADR-037 | [`tenant.provisioned` dan `company.provisioned` diterbitkan dalam satu transaksi](0037-provisioning-satu-transaksi-dua-event.md) | Diterima |
| ADR-038 | [Permission replay event bernama `platform.event.replay`](0038-permission-replay-event.md) | Diterima |
| ADR-040 | [Penomoran lint kanonik dan amandemen kontrak pasca-N15](0040-penomoran-lint-kanonik-dan-amandemen-kontrak-pasca-n15.md) | Diterima |
| ADR-041 | [Keputusan DEF-16 (template Production Manager di R0) dan DEF-17 (`audit.read` Finance)](0041-keputusan-def-16-dan-def-17.md) | Diterima (2026-12-15) — berlaku setelah PR di-merge |
| ADR-042 | [Keputusan DEF-01 (kriteria provisioning R0), DEF-04 (scope modul), DEF-09 (kode error MFA) dan DEF-12 (retensi tabel event)](0042-keputusan-def-01-def-04-def-09-dan-def-12.md) | Diterima (2026-12-15) — berlaku setelah PR di-merge |
| ADR-043 | [Agen AI boleh merge area kritis dengan CI hijau dan review agen independen](0043-agen-boleh-merge-area-kritis-dengan-review-independen.md) | Diterima (2026-12-17) |
| ADR-044 | [Resolver auth `SECURITY DEFINER` dan penyimpanan secret TOTP](0044-resolver-auth-security-definer-dan-penyimpanan-secret-totp.md) | Diterima (2026-12-18) — wajib approval pemilik di PR (ADR-0043) |
| ADR-045 | [Throttle login per IP dan password ulang untuk enrolment MFA pertama](0045-throttle-login-per-ip-dan-reauth-enrolment-mfa-pertama.md) | Diterima (2026-12-18) |
| ADR-046 | [Alamat klien lewat storefront dan batas laju cart/checkout](0046-alamat-klien-lewat-storefront-dan-batas-laju-checkout.md) | Diterima (2026-12-22) |
| ADR-047 | [Batas laju unggah bukti transfer dan batal pesanan](0047-batas-laju-unggah-bukti-dan-batal-pesanan.md) | Diterima (2026-12-23) |
| ADR-048 | [Batas laju unggah bukti transfer oleh staf](0048-batas-laju-unggah-bukti-oleh-staf.md) | Diterima (2026-12-24) |
| ADR-049 | [Penegakan MFA wajib di konteks permintaan](0049-penegakan-mfa-wajib-di-konteks-permintaan.md) | Diterima (2026-12-28) |
| ADR-050 | [Izin sertifikat TLS on-demand lewat fungsi `SECURITY DEFINER` sempit](0050-izin-sertifikat-tls-on-demand.md) | Diterima |
| ADR-051 | [Pengolahan gambar dengan `sharp` di worker](0051-pengolahan-gambar-dengan-sharp-di-worker.md) | Diusulkan |
