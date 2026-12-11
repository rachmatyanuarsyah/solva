# PRD — Tujuan, Pengguna, dan Ruang Lingkup
> Bagian dari [Blueprint Solva v.1](blueprint.md) · Versi v.1 · Sumber kebenaran untuk: tujuan bisnis, peran, model bisnis, prinsip desain, ruang lingkup per rilis

## 1. Tujuan & Target Pengguna

### 1.1 Masalah

Pelaku usaha D2C di Indonesia mengelola katalog, harga, stok, pesanan, pembayaran transfer manual, pengiriman, dan pembukuan di alat yang terpisah (marketplace, spreadsheet, aplikasi akuntansi). Akibatnya: stok selisih, input ganda, HPP tidak akurat, dan laporan keuangan baru benar setelah akuntan merapikannya.

### 1.2 Tujuan bisnis terukur

| ID | Tujuan | Ukuran keberhasilan |
|---|---|---|
| G-1 | Kanal D2C sendiri yang tidak bergantung penuh pada marketplace | Penjualan D2C pertama melalui platform paling lambat saat R1a go-live |
| G-2 | Stok akurat lintas gudang | Selisih stok opname ≤ 1% nilai persediaan per bulan setelah 3 bulan pemakaian |
| G-3 | HPP dan margin per order tersedia otomatis | 100% order yang di-handover punya cost snapshot aktual |
| G-4 | Pembukuan dasar tanpa input ulang | ≥ 95% jurnal bulanan berasal dari posting `SYSTEM` |
| G-5 | Verifikasi pembayaran tepat waktu | p90 waktu dari unggah bukti ke `PAID` ≤ SLA review (default 12 jam) |
| G-6 | Dapat dijual sebagai SaaS | Tenant kedua dapat diprovisioning tanpa perubahan kode |

### 1.3 Peran pengguna

| Peran | Kebutuhan utama |
|---|---|
| Owner | Melihat kinerja, mengatur company, role, modul, dan menyetujui aksi sensitif |
| Tenant Administrator | Mengelola user, storefront, domain, parameter |
| Finance | Verifikasi pembayaran, refund, bill supplier, jurnal manual, period close, pajak |
| Inventory Manager | Gudang, adjustment, stock opname, transfer, rekonsiliasi |
| Warehouse Operator | Picking, packing, handover, penerimaan barang |
| Purchasing | Supplier, PO, goods receipt |
| Marketing / Content Editor | Katalog konten, CMS, promosi, SEO |
| Customer Support | Order, retur, tiket |
| Read-only Auditor | Membaca laporan dan audit log |
| Customer / Guest | Belanja, membayar, melacak order, mengajukan retur |
| Operator platform (Super Admin, Support, Billing) | Mengelola tenant, paket, dan dukungan (Bagian 3.1.1) |

### 1.4 Model bisnis dan mode deployment

| Mode | Status | Keterangan |
|---|---|---|
| **SaaS shared** | R0 | Satu deployment, banyak tenant, isolasi tenant wajib. Bisnis pemilik produk adalah tenant pertama pada deployment ini (A-01) |
| **SaaS dedicated** | R6 | Runtime/database terdedikasi per tenant |
| **Self-hosted** | R6 | Dipasang di infrastruktur pelanggan; lisensi dan update: Bagian 18 (OD-13) |

Semua mode memakai satu codebase dan satu migration lineage; fork kode per pelanggan dilarang (ADR-021).

### 1.5 Prinsip desain (wajib)

1. Satu sumber kebenaran per jenis data; tabel lain proyeksi yang dapat dibangun ulang.
2. Ledger append-only (movement, cost ledger, jurnal, payment event, audit log); koreksi lewat reversal/adjustment.
3. Snapshot, bukan hitung ulang: harga, diskon, pajak, ongkir, dan cost disimpan saat transaksi terjadi.
4. Provider eksternal di balik adapter; domain tidak bergantung pada DTO provider.
5. Integrasi asynchronous, idempotent, retryable, dan dapat direkonsiliasi; tidak ada posting diam-diam.
6. Konteks tenant dan company ditentukan server, tidak pernah dari payload klien.
7. Uang dan quantity memakai desimal; floating point dilarang.
8. Tidak ada sharing data lintas company secara implisit.
9. Modul dapat dinonaktifkan tanpa menghapus histori.
10. Batas modul yang tegas supaya agen AI dapat bekerja per modul tanpa menebak.

---

## 2. Ruang Lingkup

### 2.1 Prinsip

- Hanya kapabilitas pada rilis yang sedang dikerjakan yang boleh masuk sprint, dan setiap modul wajib memenuhi Definition of Ready (Bagian 17.5).
- Tabel 2.2 adalah alokasi definitif. FR per rilis tercantum di Bagian 3.1 (kolom Rilis) dan Bagian 17.1.
- Fondasi yang mahal diubah belakangan (ledger append-only, idempotency, composite FK, RLS) dibangun benar sejak R0/R1a.

### 2.2 Modul per rilis

| Modul | R0 | R1a — bisa berjualan | R1b — back-office | Berikutnya | Tidak dikerjakan |
|---|---|---|---|---|---|
| Platform & tenancy | Tenant, company, provisioning via skrip, modul (ACTIVE/DISABLED), registry parameter | Export data, audit log tenant | Console platform, entitlement, lifecycle tenant, noisy neighbor | Lifecycle modul penuh (R3); signup & billing otomatis, dedicated, self-hosted (R6) | — |
| Identity & akses | Login, MFA + recovery code, RBAC + scope, role platform | Maker-checker | Support grant, break-glass MFA | — | SSO enterprise |
| Storefront & customer | — | Storefront per company (1 subdomain + 1 custom domain), SSR + cache, pencarian, akun & guest dengan batas | Retur oleh customer, ekspor data pribadi | Review, FAQ, tiket (R2) | Native mobile app |
| Katalog | — | Produk, SKU, base UOM, UOM pembelian | — | Lot/expiry, bundle (R2) | — |
| Pricing | — | Price list default/channel, snapshot | Kalkulator, floor, margin alert | Customer group, tier, approval (R2); publikasi (R3); auto-repricing (R6) | — |
| Promosi | — | — | Voucher & diskon dasar | Promo lanjutan (R2) | — |
| Pajak | Mesin pajak inti (nol) | — | Modul PPN + ekspor data faktur | e-Faktur terintegrasi, PPh (R6) | Pajak multi-negara |
| Order | — | State machine, pembatalan, late payment, auto-complete | — | Kredit/COD (R4) | — |
| Pembayaran | — | Transfer manual, kode unik on/off, SLA review | Impor mutasi bank | Gateway (R3) | — |
| Fulfillment & pengiriman | — | Handover, pickup, flat rate, resi manual, auto-DELIVERED, titipan ongkir, tagihan kurir dan penutupan selisih | — | RajaOngkir (R3) | Armada sendiri |
| Retur & refund | — | Refund sebelum handover | Retur, disposisi, credit note, refund ongkir | Refund via gateway (R3) | — |
| Inventory | — | Multi-gudang, reservasi, adjustment, stock opname, rekonsiliasi R-01–R-09 dan R-11 | Transfer via `IN_TRANSIT`, R-10 | Reservasi marketplace (R3); WMS lanjutan (R6) | — |
| Purchasing | — | Supplier, PO, goods receipt | Supplier bill, pembayaran, retur supplier | Approval matrix, reorder point (R4) | — |
| Costing | — | WAC, cost snapshot, COGS | Posting cut-off periode `CLOSING` | Landed cost (R2); manufaktur (R5) | FIFO/specific identification |
| Akuntansi | — | COA, jurnal sistem/manual, control account, GL, TB, ekspor ke akuntan | Period close, laporan GRNI/AP/titipan | P&L, neraca, aging (R2); Accurate/Mekari (R3); intercompany, konsolidasi, multi-currency, rekonsiliasi bank otomatis (R6) | Payroll, fixed asset, budgeting |
| Saldo awal | — | Dokumen saldo awal + impor CSV | — | — | — |
| Notifikasi | — | Email transaksional customer & admin | — | WhatsApp (R3) | — |
| CMS & SEO | — | Halaman, blog dasar, SEO teknis, redirect otomatis, optimasi gambar | — | Workflow CMS, UI redirect (R2); AI customer care (R4) | — |
| Analytics | — | Data layer, purchase server-side, atribusi, consent | — | — | — |
| Marketplace | — | — | — | Satu connector (R3) | Semua marketplace sekaligus |
| Manufacturing | — | — | — | R5 | MRP penuh |

### 2.3 Di luar scope v1

Payroll, fixed asset dan depresiasi, budgeting, native mobile app, posting finansial oleh AI, seluruh marketplace sekaligus, armada pengiriman sendiri, dan pajak multi-negara. Penambahan memerlukan ADR dan versi dokumen baru.
