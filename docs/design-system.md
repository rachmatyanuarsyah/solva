# UX & Design System
> Bagian dari [Blueprint Solva v.1](blueprint.md) · Versi v.1 · Sumber kebenaran untuk: prinsip UI, daftar layar (SCR-xxx), komponen inti

## 14. UX & Design System (benih)

### 14.1 Prinsip

- Admin dioptimalkan untuk antrean kerja: setiap layar operasional dibuka dengan daftar "perlu tindakan" (bukti menunggu, SLA terlampaui, paket siap handover).
- Aksi yang memposting uang/stok menampilkan ringkasan dampak (qty, nilai, jurnal) sebelum konfirmasi, dan dinonaktifkan selama request berjalan (cegah klik ganda; tetap dilindungi idempotency).
- Setiap layar memiliki state loading, empty, success, error, disabled, dan permission denied.
- Storefront mobile-first; target CWV di NFR-005; aksesibilitas NFR-016.
- Bahasa Indonesia; format uang `Rp1.234.567`, tanggal `dd MMM yyyy`, zona waktu company.

### 14.2 Daftar layar

Wireframe dibuat per layar saat modul masuk sprint; daftar ini **perlu dilengkapi per modul**.

| ID | Layar | FR |
|---|---|---|
| SCR-001 | Login, MFA, recovery code | FR-013, FR-014 |
| SCR-002 | Company switcher dan dashboard "perlu tindakan" | FR-017, FR-070 |
| SCR-003 | Pengguna, role, scope | FR-016 |
| SCR-004 | Modul dan parameter | FR-006, FR-007 |
| SCR-005 | Storefront dan domain | FR-021, FR-022 |
| SCR-006 | Beranda, kategori, produk, pencarian (storefront) | FR-023, FR-024 |
| SCR-007 | Cart dan checkout | FR-026–FR-029 |
| SCR-008 | Instruksi bayar dan unggah bukti | FR-030, FR-065 |
| SCR-009 | Akun customer: order, retur, data pribadi | FR-030, FR-031, FR-032 |
| SCR-010 | Antrean verifikasi pembayaran (checklist, bukti, deteksi duplikat) | FR-066, FR-068, FR-069 |
| SCR-011 | Impor dan pencocokan mutasi bank | FR-071 |
| SCR-012 | Order: daftar, detail, pembatalan line | FR-058, FR-059 |
| SCR-013 | Fulfillment: picking, packing, handover | FR-074 |
| SCR-014 | Shipment dan resi | FR-076, FR-077 |
| SCR-015 | Retur dan refund | FR-082–FR-086 |
| SCR-016 | Katalog dan SKU | FR-034–FR-038 |
| SCR-017 | Price list dan kalkulator | FR-040, FR-043, FR-044 |
| SCR-018 | Voucher | FR-048 |
| SCR-019 | Stok, movement, adjustment | FR-088, FR-091 |
| SCR-020 | Stock opname | FR-092 |
| SCR-021 | Transfer antar-gudang | FR-093 |
| SCR-022 | Rekonsiliasi inventory dan control account | FR-094 |
| SCR-023 | Supplier, PO, goods receipt | FR-098, FR-099 |
| SCR-024 | Supplier bill, baris kurir, pembayaran supplier | FR-100, FR-101 |
| SCR-025 | Saldo awal: impor, validasi, approval | FR-121–FR-124 |
| SCR-026 | Jurnal, GL, trial balance | FR-111–FR-114 |
| SCR-027 | Periode dan period close | FR-115 |
| SCR-028 | Profil pajak dan aktivasi PPN | FR-052 |
| SCR-029 | Ekspor data faktur | FR-055 |
| SCR-030 | Template notifikasi | FR-125 |
| SCR-031 | CMS, redirect | FR-129, FR-131 |
| SCR-032 | Consent banner (storefront) | FR-139 |
| SCR-033 | Audit log dan export data | FR-008, FR-009 |
| SCR-034 | Platform console: tenant, paket, support grant, break-glass | FR-003–FR-005, FR-015, FR-019 |
| SCR-035 | Analytics: tujuan per storefront, uji kirim, status pengiriman, ringkasan consent | FR-137, FR-139, FR-140 |

### 14.3 Komponen inti

Tabel data dengan filter tersimpan dan paginasi cursor; panel ringkasan dampak posting; badge status per state machine; penampil bukti dengan zoom dan checklist; uploader CSV dengan laporan error per baris; input uang/qty desimal tanpa float; dialog maker-checker; banner modul nonaktif.
