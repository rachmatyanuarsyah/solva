# R1a Technical Contract Pack

> Kontrak R1a-01 · Pemilik: Principal Architect · Status: **slice 1 (Katalog & UOM + Pricing) selesai di `main`; slice 2+ belum**
> Turunan dari [requirements 3.1.4](../../requirements/04-katalog-uom.md), [3.1.5](../../requirements/05-pricing.md), [architecture 7.4/7.7](../../architecture.md), [data-model 9](../../data-model.md), [api 10](../../api.md). Bukan implementasi.

R1a dibangun sebagai **vertical slice** berurutan ([roadmap.md](../../roadmap.md) 17.2), bukan semua modul paralel. Pack ini diisi per slice; satu slice tidak boleh masuk implementasi sebelum berkas kontraknya ada di sini.

## Isi

| # | Berkas | Isi | Status |
|---|---|---|---|
| 0 | [`00-rencana-slice-r1a.md`](00-rencana-slice-r1a.md) | Urutan slice R1a, FR per slice, dependensi, ID issue | DRAFT |
| 1 | [`01-erd-katalog-pricing.md`](01-erd-katalog-pricing.md) | ERD fisik slice 1: 12 tabel, FK komposit, RLS, invariant, keputusan desain | DRAFT |
| 2 | [`02-kontrak-trpc-katalog-pricing.md`](02-kontrak-trpc-katalog-pricing.md) | Procedure, algoritme resolusi harga, event, permission, error | DRAFT |
| 3 | [`03-doc-defects-r1a.md`](03-doc-defects-r1a.md) | Celah dokumen yang ditemukan saat menyusun slice, dengan keputusan default | DRAFT |
| 4 | [`04-erd-inventory.md`](04-erd-inventory.md) | ERD fisik slice 3 (S3a/S3b): gudang, ledger, proyeksi, reservasi, adjustment, opname, mesin posting | DRAFT |
| 5 | [`05-kontrak-trpc-inventory.md`](05-kontrak-trpc-inventory.md) | Procedure, layanan internal, event, error, layar, acceptance slice 3 | DRAFT |
| 6 | [`06-erd-akuntansi.md`](06-erd-akuntansi.md) | ERD fisik slice 6 (S6a/S6b): COA, kas/bank, mapping berversi, periode, kebijakan posting, jurnal, mesin jurnal `SYSTEM` | DRAFT |
| 7 | [`07-kontrak-trpc-akuntansi.md`](07-kontrak-trpc-akuntansi.md) | Procedure, port domain, error, layar SCR-026, keputusan terbuka slice 6 | DRAFT |
| 8 | [`08-erd-storefront.md`](08-erd-storefront.md) | Kontrak S2a: storefront publik SSR, resolver, pencarian FTS, redirect, SEO teknis, cache HTML, acceptance AT-SF | DRAFT |
| 9 | [`09-kontrak-checkout.md`](09-kontrak-checkout.md) | Kontrak S4: cart, checkout guest, order `PLACED`, payment `PENDING`, metode kirim, acceptance AT-CHK | DRAFT |
| 10 | [`10-kontrak-pembayaran.md`](10-kontrak-pembayaran.md) | Kontrak S5: bukti transfer, receipt + P-01, expiry, late payment, pembatalan, notifikasi, order manual, captcha Turnstile, acceptance AT-PAY | DRAFT |
| 11 | [`11-kontrak-fulfillment.md`](11-kontrak-fulfillment.md) | Kontrak S7: alokasi gudang, fulfillment, handover (issue WAC, cost snapshot, invoice, P-02/P-03), pembatalan per line/qty, shipment dan penyelesaian order S7b, acceptance AT-FUL dan AT-SHP | DRAFT |
| 12 | [`12-kontrak-refund.md`](12-kontrak-refund.md) | Kontrak S9: rekening tujuan, persetujuan dua orang + P-04/S-03, pembayaran manual + P-07, gagal dan proses ulang, acceptance AT-RFD | DISETUJUI (2026-12-25) |
| 13 | [`13-kontrak-purchasing.md`](13-kontrak-purchasing.md) | Kontrak S8a/S8b: supplier, PO, penerimaan + P-08, tagihan kurir + P-09, titipan + P-15, pembayaran supplier + P-10, acceptance AT-PUR/AT-BIL | DISETUJUI (2026-12-25) |
| 14 | [`14-kontrak-saldo-awal.md`](14-kontrak-saldo-awal.md) | Kontrak S10a: dokumen saldo awal, impor CSV, dua orang, order saldo awal, posting P-16, pembalikan, acceptance AT-OPB | DISETUJUI (2026-12-25) |
| 15 | [`15-kontrak-rekonsiliasi.md`](15-kontrak-rekonsiliasi.md) | Kontrak S10b: rekonsiliasi R-01–R-09/R-11, rebuild proyeksi, laporan deposit customer dan valuasi, acceptance AT-REC | DISETUJUI (2026-12-28) |
| 16 | [`16-kontrak-audit-ekspor.md`](16-kontrak-audit-ekspor.md) | Kontrak S10c: audit log tenant, audit aksi sensitif yang belum tercatat, ekspor data company, acceptance AT-AUD dan AT-EXP | DISETUJUI (2026-12-28) |
| 17 | [`17-kontrak-analytics.md`](17-kontrak-analytics.md) | Kontrak S11: consent, atribusi, data layer dan tag browser, `purchase` server-side, QA SEO, acceptance AT-ANL dan AT-SEO | DISETUJUI (2026-12-29) |
| 18 | [`18-kontrak-akun-customer.md`](18-kontrak-akun-customer.md) | Kontrak S2b: daftar dan aktivasi lewat email, sesi customer, cart akun, checkout customer, pesanan dan klaim, `sign_up`, acceptance AT-ACC | DRAFT |
| 19 | [`19-kontrak-domain-custom.md`](19-kontrak-domain-custom.md) | Kontrak S2c: domain custom, verifikasi DNS, TLS on-demand, domain utama, acceptance AT-DOM | DISETUJUI (2026-12-31) |
| 20 | [`20-kontrak-cms-media.md`](20-kontrak-cms-media.md) | Kontrak S2d: gambar dan rendition, halaman dan blog, SEO per storefront, acceptance AT-MED, AT-CMS | DRAFT |
| 19 | [`19-kontrak-domain-custom.md`](19-kontrak-domain-custom.md) | Kontrak S2c: verifikasi DNS, TLS on-demand, domain utama, verifikasi ulang, layar domain, acceptance AT-DOM | DRAFT |

## Yang dikunci slice 1

1. **Isolasi sama dengan R0.** Setiap tabel katalog/pricing company-scoped, `UNIQUE (tenant_id, company_id, id)`, FK komposit, RLS fail-closed (ADR-008, ADR-0029).
2. **SKU unik per company, kode tidak dipakai ulang** walau SKU dihapus (FR-035, OD-02).
3. **Satu base UOM per SKU**; konversi pembelian > 0 dan bukan base UOM (FR-038).
4. **Price list:** maksimal satu `ACTIVE` default per company dan satu `ACTIVE` per channel; rentang efektif item tidak tumpang tindih (3.1.5.1) — ditegakkan database.
5. **Resolusi harga** channel → default → `sku.base_price`, deterministik terhadap waktu `at` yang diberikan pemanggil (FR-041).

## Implementasi

| Slice 1 | PR | Isi |
|---|---|---|
| R1a-01 | #71, #79 | Kontrak slice 1 (berkas `00`–`03` pack ini) + klarifikasi pricing, DEC-R1A-01/02 |
| R1a-02 | #72 | Migration `0006_catalog_pricing.sql` + 13 uji database (AT-CAT-01…06, AT-PRC-01…03) |
| R1a-03 | #78 (domain), #83 → #86 (router tRPC) | Application service katalog/pricing (22 uji integrasi); procedure tRPC lewat HTTP (RTR-01…16) |
| R1a-04 | #85 → #87 | Layar SCR-016 (katalog & SKU), SCR-017 (price list & cek harga); `search` di `catalog.product.list` |

#83 dan #85 di-merge ke branch base PR bertumpuk, lalu dibawa ke `main` lewat #86 dan #87.

## Status progres (per 2026-12-18)

**S1 Katalog & UOM, price list, resolusi harga — implementasi selesai di `main`.** Kontrak, migration, domain, router tRPC, dan layar sudah masuk; CI hijau. Uji UI ujung ke ujung (owner dan auditor read-only) dijalankan manual dengan data sintetis, belum otomatis di CI.

Pekerjaan pendukung yang masuk bersama S1:

| PR | Isi | Rujukan |
|---|---|---|
| #70 | Agen boleh merge area kritis dengan review independen | ADR-0043, changelog A.7 |
| #81 | Resolver login/session `SECURITY DEFINER`, secret TOTP terenkripsi, anti-replay, penguncian MFA, enrolment ulang tertunda | ADR-0044, changelog A.8 |
| #82 | Provisioning: 10 role template dari matriks + `role_permissions`; seed katalog permission (sebelumnya Owner tanpa permission) | kontrak R0 `05` (P-01) |
| #88, #89 | Throttle login per alamat klien (100 / 5 menit, `TRUSTED_PROXY_CIDRS`), password ulang untuk enrolment MFA pertama | ADR-0045, changelog A.9 |
| #91 | DEF-R1A-08 (#77): `WITH CHECK` RLS 14 tabel R0 kini membatasi company, migration `0008`; gate W-01…W-09 di required check `db-integration` | `03-doc-defects-r1a.md` |
| #92, #93 | DEC-R1A-01 opsi A (#80): harga berbatas waktu pada price list ACTIVE; harga lama berlaku lagi lewat item lanjutan. Promo bersambung dibuat dari yang lebih akhir | changelog A.10, kontrak `02` §2.2 |

Masih terbuka untuk S1: tidak ada issue. Catatan tersisa: contoh pola RLS di ADR-0029 masih pola lama (perlu ADR pengganti; W-01 menahan tabel baru yang menyimpang); pelonggaran promo bersambung menunggu keputusan pemilik (menyentuh INV-P2).

Belum ada di layar S1 (menyusul, bukan kekurangan kontrak): varian, media, ubah produk/SKU, price list per channel, layar enrolment MFA. Kalkulator margin (FR-043) masuk R1b.

**Berikutnya:** S3a (inventory inti) selesai. Urutan kerja S6a (akuntansi inti, kontrak [`06`](06-erd-akuntansi.md)/[`07`](07-kontrak-trpc-akuntansi.md)) → S3b (adjustment dan opname) → S6b (jurnal manual, laporan) — DEC-R1A-03, DEC-R1A-05. S2 (storefront SSR) bergantung pada S1 dan S3a ([`00-rencana-slice-r1a.md`](00-rencana-slice-r1a.md)).

**Wajib sebelum deploy production:** isi `TRUSTED_PROXY_CIDRS` (alamat Caddy), `MFA_SECRET_KEY`, dan `DEPLOYMENT_ENV=production` (mulai S6a; jangan set `ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST`); server menolak start tanpa daftar proxy atau `MFA_SECRET_KEY` (ADR-0049) ([deployment.md](../../deployment.md) §13.2).

## Aturan repo yang dipatuhi

- ADR-0043: PR area kritis (migration/schema, isolasi tenant) di-merge setelah CI hijau dan review agen independen tercatat.
- Guardrail 12.7: tanpa akses production, tanpa secret, data uji sintetis.
