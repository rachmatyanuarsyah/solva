# Blueprint Solva v.1 — Omnichannel Commerce & Business Management

| Versi | Tanggal | Status | Penulis |
|---|---|---|---|
| v.1 | 2026-12-11 | Draft — siap ditinjau untuk persetujuan dan Tahap 2 (pemecahan file) | Orkestrator blueprint (product, arsitektur, API, growth, reviewer) |

**Blueprint Solva v.1** adalah versi pertama blueprint ini. Alasan setiap keputusan desain dicatat di ADR (Bagian 8) dan di penyelesaian temuan review (Lampiran A.2).

## 0. Ringkasan Eksekutif <!-- → tetap di peta -->

Solva adalah platform D2C e-commerce dan operasional bisnis (inventory, purchasing, costing, akuntansi dasar) yang dijual sebagai SaaS dan sekaligus dipakai untuk bisnis pemilik sendiri sebagai tenant pertama. Bentuknya **modular monolith** (Node.js + TypeScript, tRPC, Drizzle, PostgreSQL) dengan background worker dan transactional outbox. Storefront publik adalah aplikasi SSR terpisah dengan cache HTML per domain. Keputusan terpenting: tenancy `tenant → company` dengan composite FK; `inventory_movements` sebagai satu-satunya sumber quantity; Perpetual WAC per gudang; akuntansi internal sebagai book of record; PPN modular dengan tax point saat pembayaran; ongkir diperlakukan sebagai titipan (pass-through). Rilis pertama dipecah menjadi **R1a** (bisa berjualan) dan **R1b** (back-office lengkap) supaya transaksi pertama terjadi lebih awal.

### 0.1 Cara membaca

- Dokumen ini adalah satu-satunya acuan. Setiap aturan ditulis di **satu tempat**; bagian lain hanya merujuk. Tidak ada bagian "override".
- Dua kalimat yang bertentangan adalah **defect dokumen**. Developer dilarang memilih salah satu; laporkan ke pemilik produk.
- **WAJIB/HARUS** = persyaratan mutlak; **DILARANG** = tidak boleh; **BOLEH** = diizinkan; **DEFAULT** = perilaku bila parameter tidak diubah. Hanya parameter di Bagian 3.3 yang dapat dikonfigurasi.
- Label rilis **[R0]**, **[R1a]**, **[R1b]**, **[R2]**–**[R6]** dipakai di setiap kapabilitas (Bagian 2.2).
- Blueprint menetapkan perilaku sistem, termasuk kebijakan posting dan perhitungan pajak dasar, tetapi **bukan** nasihat akuntansi, pajak, atau hukum. Aktivasi modul keuangan dan pajak untuk transaksi nyata mengikuti gate pengesahan bertahap (3.1.15.11) dan keputusan di Bagian 18.
- Penanda `<!-- → path -->` menunjukkan file tujuan saat blueprint dipecah (Tahap 2).

### 0.2 Keputusan inti

| Area | Keputusan | Rujukan |
|---|---|---|
| Arsitektur | Modular monolith + worker; storefront SSR terpisah | ADR-001, ADR-015 |
| Tenancy | `tenant → company`, composite FK, RLS sebagai defense-in-depth | ADR-008 |
| Inventory | Satu sumber quantity, pessimistic locking, virtual warehouse `IN_TRANSIT` | ADR-009, ADR-010 |
| Costing | Perpetual WAC per `(tenant, company, warehouse, SKU)`, aritmetika desimal | ADR-011 |
| Akuntansi | Book of record internal, control account terkunci | ADR-002, ADR-019 |
| Pajak | Modul per jenis pajak; PPN terutang saat pembayaran untuk order prabayar | ADR-016 |
| Ongkir | Titipan pass-through (agen), bukan pendapatan | ADR-018 |
| Pembayaran | Transfer manual; kode unik opsional sebagai alat bantu pencocokan | ADR-003, ADR-024 |
| Rilis | R1a/R1b; mode dedicated/self-hosted ditunda ke R6 | ADR-021 |
| Deployment | Production: droplet app + Managed PostgreSQL; development memakai droplet 1 GB yang ada | ADR-020 |

---

# BAGIAN A — PRODUK

## 1. Tujuan & Target Pengguna <!-- → docs/prd.md -->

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

## 2. Ruang Lingkup <!-- → docs/prd.md -->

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

---

## 3. Kebutuhan <!-- → docs/requirements.md -->

### 3.1 Fungsional

Setiap modul berisi tabel FR (nomor berurutan lintas modul, tidak pernah dipakai ulang) diikuti **aturan normatif** yang menjadi spesifikasi perilaku. Prioritas: Must / Should / Could.

#### 3.1.1 Platform & Tenancy

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-001 | Hierarki `tenant → company`; seluruh transaksi dan ledger milik satu company | Must | R0 |
| FR-002 | Provisioning tenant dan company yang idempotent | Must | R0 |
| FR-003 | Lifecycle tenant `PROVISIONING → ACTIVE ⇄ SUSPENDED → OFFBOARDING → CLOSED` | Should | R1b |
| FR-004 | Plan catalog dan entitlement (hard dan soft limit) | Should | R1b |
| FR-005 | Platform admin console (daftar tenant, paket, status, support grant) | Should | R1b |
| FR-006 | Registry modul dengan scope; R0: `ACTIVE`/`DISABLED`; R3: lifecycle penuh | Must | R0 |
| FR-007 | Registry parameter konfigurasi dengan default dan validasi | Must | R0 |
| FR-008 | Export data per company (CSV + manifest) | Must | R1a |
| FR-009 | Audit log yang dapat dilihat tenant | Must | R1a |
| FR-010 | Isolasi beban antar-tenant (rate limit, kuota worker, timeout) | Should | R1b |
| FR-011 | Self-service signup, subscription billing, usage metering | Could | R6 |
| FR-012 | Mode SaaS dedicated, self-hosted, dan migration runner multi-database | Could | R6 |

##### 3.1.1.1 Entitas organisasi

| Entitas | Definisi | Scope |
|---|---|---|
| Tenant | Pelanggan platform: kontrak, paket, entitlement, konfigurasi global, batas isolasi | Platform |
| Company | Badan hukum/entitas pembukuan dengan transaksi, pajak, COA, dan laporan sendiri | Tenant |
| Business Unit | Dimensi laporan internal [R4] | Company |
| Branch | Cabang operasional | Company |
| Warehouse | Lokasi stok `PHYSICAL` atau `IN_TRANSIT` (3.1.12) | Company |
| Channel | `WEBSITE`, `MARKETPLACE` [R3], `MANUAL` | Company |
| Storefront | Situs publik milik satu company dan satu channel `WEBSITE` (3.1.3) | Company |
| User | Identitas login staf, global | Platform |
| Customer | Pembeli; identitas terpisah dari User | Company |

##### 3.1.1.2 Kepemilikan data

- **Company-scoped (wajib):** order, pembayaran, fulfillment, inventory, costing, purchasing, jurnal, periode, pajak.
- **Company-scoped (default v1):** produk/SKU, customer, supplier, price list, promosi, storefront. Sharing tenant-level adalah OD-01/OD-02.
- **Tenant-scoped:** membership, role assignment, role template, paket dan entitlement, audit log tenant.
- **Platform-scoped:** user, plan catalog, registry domain storefront, registry database, role platform.

##### 3.1.1.3 Multi-company

- COA, base currency, fiscal year, periode, penomoran, profil pajak, dan kebijakan posting dimiliki company.
- Jurnal tidak boleh mencampur dua company; laporan satu company tidak memuat company lain.
- Dashboard tenant boleh menampilkan agregasi lintas company hanya sebagai **agregasi operasional** berlabel jelas.
- Transaksi antar-company (penjualan, transfer barang, pinjaman) **dilarang di v1** dan ditolak constraint database. Intercompany dan konsolidasi: R6.

##### 3.1.1.4 Lifecycle tenant [R1b]

| Status | Perilaku |
|---|---|
| `PROVISIONING` | Job provisioning berjalan; login belum dibuka |
| `ACTIVE` | Normal |
| `SUSPENDED` | Admin read-only; storefront HTTP 503; checkout dan job non-finansial berhenti; posting finansial yang sudah dimulai diselesaikan; export tetap tersedia |
| `OFFBOARDING` | Seperti `SUSPENDED` selama `tenant.offboarding_export_days` |
| `CLOSED` | Login ditutup; data dihapus setelah masa retensi (OD-12) kecuali catatan wajib simpan |

Sebelum R1b, semua tenant berstatus `ACTIVE` dan perubahan status dilakukan lewat skrip operasional yang diaudit.

##### 3.1.1.5 Provisioning [R0]

- R0–R1a: provisioning lewat skrip CLI idempotent yang dijalankan operator platform dan tercatat di audit log. Provisioning tenant selain tenant pertama ditolak `POLICY_REVIEW_REQUIRED` sampai versi kebijakan posting aktif berstatus `ACCOUNTANT_REVIEWED` (3.1.15.11). R1b: lewat platform console. R6: self-service.
- **Provisioning company** membuat: COA dari template, accounting period tahun fiskal berjalan, sequence penomoran, warehouse `IN_TRANSIT` dan lokasi sistemnya, mapping akun default, profil pajak (modul `tax.vat` `DISABLED`), modul default, dan satu storefront dengan subdomain platform.

##### 3.1.1.6 Paket dan entitlement [R1b]

| Batas | Penegakan |
|---|---|
| `max_companies`, `max_users`, `max_warehouses`, `max_storefronts`, `max_custom_domains` | Hard limit; pembuatan ditolak `ENTITLEMENT_LIMIT_REACHED` |
| `max_orders_per_month` | Soft limit; checkout tidak pernah diblokir; kelebihan memicu alert dan ditandai untuk penagihan |
| `storage_gb` | Upload media diblokir saat terlampaui; bukti bayar tetap diterima |
| `api_rate_per_minute` | Rate limit per tenant |

- Modul `tax.vat` tersedia di semua paket karena memungut PPN adalah kewajiban hukum bagi PKP.
- Penagihan langganan R1b–R5 dilakukan manual di luar platform. Isi dan harga paket: OD-10.

##### 3.1.1.7 Modul

Empat konsep dibedakan: **entitlement** (hak berdasarkan paket), **module state** (diaktifkan atau tidak), **provider connection** (akun provider valid), dan **deployment capability** (komponen instalasi tersedia).

Lifecycle penuh [R3]:

```text
DISABLED → ENABLING → ACTIVE → DRAINING → DISABLED
               └→ FAILED
```

- `ENABLING`: validasi entitlement, dependency, kredensial, mapping akun, dry-run.
- `DRAINING`: tidak menerima command baru; transaksi yang sudah dimulai diselesaikan dengan snapshot konfigurasinya.
- R0–R1b hanya `ACTIVE`/`DISABLED`, dengan aturan yang sama: menonaktifkan tidak menghapus data, dan transaksi berjalan memakai snapshot.
- Procedure modul yang tidak `ACTIVE` ditolak `MODULE_DISABLED`; UI tidak menampilkan aksi aktif.

| Key | Scope | Rilis | Default | Aturan |
|---|---|---|---|---|
| `accounting.basic` | Company | R1a | ACTIVE | Tidak dapat dinonaktifkan |
| `payments.manual_transfer` | Company | R1a | ACTIVE | Hanya dapat dinonaktifkan jika ada metode lain yang ACTIVE |
| `shipping.manual` | Company | R1a | ACTIVE | Pickup dan flat rate |
| `cms` | Company | R1a | ACTIVE | — |
| `analytics.server_side` | Company | R1a | DISABLED | Aktif setelah kredensial platform iklan/GA4 diisi |
| `notifications.email` | Company | R1a | ACTIVE | Memerlukan provider email platform (OD-15) |
| `promotions` | Company | R1b | ACTIVE | — |
| `tax.vat` | Company | R1b | DISABLED | Aturan aktivasi 3.1.7.2 |
| `payments.gateway` | Company | R3 | DISABLED | Memerlukan provider connection |
| `shipping.rajaongkir` | Company | R3 | DISABLED | Memerlukan `shipping.manual` ACTIVE dan kredensial valid |
| `accounting.accurate` / `accounting.mekari` | Company | R3 | DISABLED | Maksimal satu ACTIVE per company (ADR-005) |
| `notifications.whatsapp` | Company | R3 | DISABLED | — |
| `marketplace.<provider>` | Company | R3 | DISABLED | — |
| `customer_care.ai` | Company | R4 | DISABLED | — |
| `manufacturing` | Company | R5 | DISABLED | — |
| `tax.vat.efaktur`, `tax.withholding` | Company | R6 | DISABLED | `tax.vat.efaktur` mensyaratkan `tax.vat` ACTIVE |

##### 3.1.1.8 Registry parameter

Setiap parameter yang dapat diubah wajib terdaftar (key, scope, tipe, default, validasi, rilis). Parameter yang tidak terdaftar tidak dapat dikonfigurasi. Perubahan diaudit dan tidak berlaku surut. Daftar lengkap: Bagian 3.3.

##### 3.1.1.9 Export data dan audit log tenant [R1a]

- Owner dapat meng-export data per company (master data, order, pembayaran, inventory movement, cost ledger, jurnal) dalam CSV + manifest JSON sebagai job; hasil lewat signed URL yang kedaluwarsa dalam 24 jam; setiap export diaudit.
- Owner, Tenant Administrator, dan Read-only Auditor dapat membaca audit log tenant, termasuk aktivitas support platform dan break-glass.

#### 3.1.2 Identity & Akses

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-013 | Login staf dengan session aman; MFA wajib untuk role privileged | Must | R0 |
| FR-014 | Recovery code saat enrolment MFA; peringatan bila tenant hanya punya satu Owner | Must | R0 |
| FR-015 | Prosedur break-glass reset MFA oleh dua operator platform | Should | R1b |
| FR-016 | RBAC dengan template role, role kustom, dan resource scope | Must | R0 |
| FR-017 | Company switcher dan resolusi konteks di server | Must | R0 |
| FR-018 | Maker-checker dengan pengecualian satu approver | Must | R1a |
| FR-019 | Support grant berbatas waktu yang disetujui Owner | Should | R1b |
| FR-020 | Role platform terpisah dari role tenant | Must | R0 |

##### 3.1.2.1 Jenis identitas

| Identitas | Tabel | Login ke |
|---|---|---|
| Staf | `users` (global) | Admin SPA |
| Operator platform | `users` + `platform_role_assignments` | Platform console |
| Customer | `customer_accounts` (company-scoped) | Storefront company tersebut |

Session staf, customer, dan platform memakai cookie dan audiens berbeda.

##### 3.1.2.2 Resolusi konteks

| Konteks | Sumber | Validasi |
|---|---|---|
| Tenant (admin) | Membership aktif dari session | Diverifikasi ulang setiap request; tenant `ACTIVE` |
| Company (admin) | Dipilih user dari company yang menjadi haknya | Diverifikasi ulang setiap request |
| Storefront (publik) | `Host` → domain `ACTIVE` → storefront → tenant, company, channel | 3.1.3.1 |
| Customer | Session customer yang terikat ke storefront | Harus sama dengan konteks storefront dari `Host` |
| Worker | Payload outbox/job tepercaya | Pasangan tenant/company divalidasi sebelum akses data |
| Platform | Session operator dengan role platform | Data tenant hanya lewat support grant atau break-glass |

`tenantId`/`companyId` dari payload diabaikan. Company yang bukan milik tenant aktif menghasilkan `FORBIDDEN` tanpa mengungkap keberadaan data.

##### 3.1.2.3 Role dan scope

- Role platform: Platform Super Admin, Platform Support, Platform Billing.
- Template role tenant: Owner, Tenant Administrator, Finance, Inventory Manager, Warehouse Operator, Purchasing, Production Manager [R5], Marketing/Content Editor, Customer Support, Read-only Auditor. Role kustom boleh dibuat dari permission yang tersedia.
- Scope: `TENANT`, `COMPANY`, `BRANCH`, `WAREHOUSE`, `OWN_RECORD`.

##### 3.1.2.4 Aksi sensitif dan maker-checker

Aksi berikut memerlukan permission khusus dan selalu diaudit: verifikasi pembayaran, approval refund, jurnal manual dan reversal, adjustment inventory, approval discrepancy transfer, approval varians harga supplier, posting ke periode `CLOSING`, period close/reopen, posting saldo awal, rebuild proyeksi, perubahan mapping akun, aktivasi/deaktivasi modul pajak, kredensial integrasi, perubahan role/membership, dan export data.

Jika suatu aksi mensyaratkan approver ≠ pembuat, aturan ini berlaku kecuali company hanya memiliki **satu** user aktif yang memegang permission approve tersebut. Dalam kondisi itu self-approval diizinkan, ditandai `SELF_APPROVED` di audit log, dan muncul di laporan audit bulanan.

##### 3.1.2.5 MFA dan pemulihan

- MFA wajib untuk Owner, Tenant Administrator, Finance, dan semua role platform.
- Saat enrolment, user menerima 10 recovery code sekali pakai (di-hash di database).
- Tenant dengan hanya satu Owner aktif menampilkan peringatan permanen di dashboard yang menyarankan Owner kedua.
- Break-glass [R1b]: Bagian 12.3.

##### 3.1.2.6 Support grant [R1b]

Operator platform tidak memiliki akses data tenant secara default. Akses lewat support grant: diminta operator, disetujui Owner, berlaku maksimal 24 jam (default), read-only kecuali Owner memberi izin tulis. Seluruh akses tercatat dan terlihat di audit log tenant.

#### 3.1.3 Storefront & Customer

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-021 | Storefront per company/channel dengan resolver domain yang hanya melayani domain `ACTIVE` | Must | R1a |
| FR-022 | Custom domain dengan verifikasi DNS dan TLS on-demand | Must | R1a |
| FR-023 | Halaman publik SSR: beranda, kategori, produk, konten, pencarian | Must | R1a |
| FR-024 | Pencarian produk dengan toleransi salah ketik | Must | R1a |
| FR-025 | Akun customer company-scoped dengan verifikasi email | Must | R1a |
| FR-026 | Guest checkout dan klaim order guest | Must | R1a |
| FR-027 | Batas checkout guest (order belum lunas, IP, qty per SKU, batas waktu, captcha) | Must | R1a |
| FR-028 | Batas order belum lunas untuk customer terdaftar | Must | R1a |
| FR-029 | Cart persisten dan repricing di server saat checkout | Must | R1a |
| FR-030 | Akun customer: order, unggah bukti, tracking, alamat | Must | R1a |
| FR-031 | Pengajuan retur oleh customer | Must | R1b |
| FR-032 | Ekspor data pribadi customer dan anonimisasi atas permintaan | Must | R1b |
| FR-033 | Verified review, FAQ, tiket | Could | R2 |

##### 3.1.3.1 Storefront dan domain

- `storefronts` milik tepat satu company dan satu channel `WEBSITE`. Jumlahnya dibatasi `max_storefronts`.
- `storefront_domains` adalah registry domain unik global, bertipe `PLATFORM_SUBDOMAIN` atau `CUSTOM`, dengan FK komposit `(tenant_id, company_id, storefront_id)` ke `storefronts(tenant_id, company_id, id)` (Bagian 9.4).
- Lifecycle domain: `PENDING_VERIFICATION → VERIFIED → ACTIVE`, atau `FAILED`/`DISABLED`.
  - `VERIFIED`: kepemilikan DNS terbukti; boleh dipakai **hanya** untuk penerbitan sertifikat (ACME challenge).
  - `ACTIVE`: sertifikat terbit; **resolver hanya melayani domain `ACTIVE`**.
- Resolver mengambil tenant, company, dan channel dari baris `storefronts`, **bukan** dari kolom tenant/company di baris domain.
- Satu domain `is_primary` per storefront; domain lain di-redirect 301 ke domain primer.
- Host tak dikenal → 404 generik. Tenant `SUSPENDED`/`OFFBOARDING` → 503. Storefront `DISABLED` → 404.
- Peta domain boleh di-cache (TTL ≤ 60 detik, invalidasi saat berubah) hanya untuk routing.
- Verifikasi ulang domain custom harian; gagal 7 hari berturut-turut → `DISABLED` dan Owner diberi notifikasi.
- R1a: maksimal satu custom domain per storefront.

##### 3.1.3.2 Halaman dan pencarian

- Halaman: beranda, listing kategori, detail produk, pencarian dengan filter/sort/paginasi, cart, checkout, halaman konten, registrasi/login/reset password. Aturan rendering dan cache: Bagian 7.8. Aturan SEO: Bagian 15.
- Ketersediaan yang ditampilkan dihitung dari warehouse `PHYSICAL` `is_sellable = true` sesuai prioritas fulfillment storefront (3.1.10.2). Cost tidak pernah dikirim ke storefront.
- Pencarian (ADR-023): PostgreSQL FTS dengan konfigurasi `simple` + `unaccent`, ditambah `pg_trgm` untuk salah ketik dan pencarian awalan. Bobot: nama produk (A) > kategori/brand (B) > deskripsi (C). Hasil diurutkan `ts_rank` lalu kemiripan trigram.

##### 3.1.3.3 Identitas customer

- `customer_accounts` unik per `(tenant_id, company_id, email_normalized)`.
- Guest checkout membuat record customer tanpa kredensial; email wajib. Order guest dapat diklaim setelah email diverifikasi.
- Password Argon2id; verifikasi email wajib sebelum login pertama; token reset sekali pakai berumur 60 menit.
- Session customer terikat ke storefront dan company-nya.

##### 3.1.3.4 Batas checkout

Parameter guest dan customer (Bagian 3.3) berlaku per storefront.

- **Order belum lunas** = order `PLACED` dengan payment `PENDING` atau `UNDER_REVIEW`.
- Guest dihitung terpisah per dimensi: email ternormalisasi, cookie perangkat, dan alamat IP. Jika salah satu dimensi melewati batasnya, checkout ditolak dengan `UNPAID_ORDER_LIMIT_REACHED`, dan customer diarahkan menyelesaikan atau membatalkan order sebelumnya.
- Batas IP sengaja lebih longgar daripada batas email karena pengguna seluler dan kantor di Indonesia sering berbagi IP.
- Qty satu SKU dalam satu order guest dibatasi `checkout.guest.max_qty_per_sku`; pelanggaran ditolak `QTY_LIMIT_EXCEEDED`.
- Customer terdaftar dibatasi `checkout.customer.max_unpaid_orders` per akun.
- Pengecekan batas dilakukan di dalam transaksi checkout dengan advisory lock per identitas, sehingga checkout paralel tidak dapat sama-sama lolos.
- Batas waktu unggah bukti untuk guest diambil dari `checkout.guest.payment_deadline_hours` dan disimpan di snapshot order. Nilainya wajib ≤ `payments.manual_transfer.deadline_hours`.
- Captcha: `checkout.guest.captcha` = `OFF`, `ADAPTIVE` (default; muncul saat pola mencurigakan, misalnya batas hampir tercapai atau laju request tinggi), atau `ALWAYS`.
- Alert dikirim jika rasio order kedaluwarsa per storefront dalam 24 jam melebihi 3 kali rata-rata 14 hari terakhir.

##### 3.1.3.5 Cart

- Cart persisten untuk guest (cookie, TTL 30 hari) dan customer; digabung saat login.
- Saat checkout, server menghitung ulang harga, promosi, pajak, dan ongkir. Jika berbeda dari tampilan cart, checkout mengembalikan `PRICE_CHANGED` dan customer melihat nilai baru sebelum order ditempatkan.

#### 3.1.4 Katalog & Unit of Measure

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-034 | Produk, varian, SKU, barcode, kategori, brand, media, atribut | Must | R1a |
| FR-035 | SKU unik per company | Must | R1a |
| FR-036 | Flag `track_inventory` per SKU | Must | R1a |
| FR-037 | Lot, expiry, dan FEFO | Should | R2 |
| FR-038 | Base UOM dan konversi UOM pembelian | Must | R1a |
| FR-039 | Bundle/kit | Could | R2 |

- SKU unik `(tenant_id, company_id, sku_code)` (OD-02). Barcode unik per company bila diisi. ID eksternal disimpan di `integration_external_ids`, tidak pernah sebagai primary key.
- `track_inventory` tidak dapat diubah setelah SKU punya movement. `track_lot`/`track_expiry` [R2] hanya dapat diubah saat on-hand SKU = 0 di semua warehouse. SKU `track_inventory = false` tidak punya movement, reservasi, maupun cost pool.
- **UOM:** satu base UOM per SKU; penjualan, reservasi, inventory, dan costing selalu dalam base UOM. Baris PO boleh memakai `purchase_uom` + `conversion_to_base` (`NUMERIC(20,6)` > 0). Saat goods receipt: `qty_base = qty_purchase × conversion_to_base`, `unit_cost_base = ROUND(unit_price_purchase / conversion_to_base, 8)`, nilai receipt = `ROUND(qty_purchase × unit_price_purchase, 4)`. UOM penjualan selain base tidak didukung v1.
- **Bundle [R2]:** SKU virtual tanpa stok sendiri; dipecah ke komponen saat order; harga dialokasikan proporsional terhadap harga list komponen.
- Berat dan dimensi opsional di R1a; wajib untuk SKU yang memakai tarif RajaOngkir [R3].

#### 3.1.5 Pricing

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-040 | Price list default dan per channel dengan effective date | Must | R1a |
| FR-041 | Resolusi harga: channel → default → fallback SKU | Must | R1a |
| FR-042 | Snapshot harga dan estimasi cost per order line | Must | R1a |
| FR-043 | Kalkulator margin/markup/fee dengan validasi dan pembulatan | Should | R1b |
| FR-044 | Floor price dan laporan margin alert | Should | R1b |
| FR-045 | Harga customer group/customer dan wholesale tier | Should | R2 |
| FR-046 | Needs-review dan approval perubahan harga | Should | R2 |
| FR-047 | Publikasi harga ke channel eksternal dan realized margin | Should | R3 |

##### 3.1.5.1 Struktur dan resolusi

- `price_lists`: company, `channel_id` (nullable), `customer_group_id` [R2], `customer_id` [R2], currency = base currency, `rounding_rule`, status `DRAFT`/`ACTIVE`/`ARCHIVED`.
- `price_list_items`: `sku_id`, `price`, `min_qty` (default 1; >1 untuk tier R2), `effective_from`, `effective_until`. Rentang efektif `(price_list_id, sku_id, min_qty)` tidak boleh tumpang tindih (exclusion constraint).
- Harga disimpan sesuai mode `tax.prices_include_tax` company (3.1.7.3).
- Urutan resolusi: customer-specific [R2] → customer group [R2] → channel → default company → `sku.base_price`. Dalam satu price list dipilih `min_qty` terbesar ≤ qty. SKU tanpa harga di semua level tidak dapat dijual.
- Pricing Engine tidak pernah mengubah nilai persediaan, dan perubahan cost tidak pernah mengubah harga jual secara otomatis di v1.

##### 3.1.5.2 Kalkulator [R1b]

`pricing.calculate` bersifat read-only.

| `cost_basis` | Definisi |
|---|---|
| `COMPANY_AVERAGE` (default) | `SUM(inventory_value) / SUM(quantity_on_hand)` semua pool `PHYSICAL` SKU di company; jika quantity = 0: unit cost goods receipt terakhir; jika belum pernah ada: wajib `MANUAL` |
| `WAREHOUSE` | Average cost pool tertentu dengan fallback yang sama |
| `MANUAL` | Diinput user |

| Target | Rumus (sebelum pajak) |
|---|---|
| Markup `k` | `P = (C + F_unit) × (1 + k)` |
| Margin `m` | `P = (C + F_unit) / (1 − m)` |
| Margin setelah fee persentase `f` | `P = (C + F_unit) / (1 − m − f)` |

- `F_unit = F / expected_units_per_order` (default 1); validasi `0 ≤ m < 1`, `k ≥ 0`, `0 ≤ f < 1`, `m + f < 1`, selain itu `VALIDATION_FAILED`.
- Jika `tax.vat` ACTIVE dan harga termasuk pajak: `P_display = P × (1 + effective_vat_rate)`.
- Contoh: C = Rp70.000, m = 30%, f = 10% → Rp116.666,67 → `CEIL_100` → Rp116.700.

| `rounding_rule` | Perilaku |
|---|---|
| `NONE` | Ke skala tampilan currency (IDR 0 desimal), `ROUND_HALF_UP` |
| `CEIL_100` (default IDR) | Ke atas ke kelipatan 100 |
| `CEIL_500` / `CEIL_1000` | Ke atas ke kelipatan 500 / 1.000 |
| `CHARM_900` | Bilangan terkecil ≥ nilai dengan tiga digit terakhir 900 |

##### 3.1.5.3 Floor price dan margin alert [R1b]

- `floor = cost_basis / (1 − min_margin_rate)` (default `min_margin_rate` 0). Dibandingkan dengan harga bersih setelah diskon, sebelum pajak, tanpa fee.
- Input harga di bawah floor memerlukan permission `pricing.below_floor` dan ditandai `BELOW_FLOOR`.
- Laporan margin alert menampilkan SKU yang harga aktifnya di bawah floor atau target margin setelah cost berubah.

##### 3.1.5.4 Repricing dan publikasi

- **[R2]** `inventory.cost.updated` → price list terkait `NEEDS_REVIEW` → rekomendasi dihitung ulang → `price_change_request` → approval (approver ≠ pembuat, 3.1.2.4) → berlaku sesuai `effective_from`.
- **[R3]** Harga yang disetujui dipublikasikan ke channel eksternal lewat outbox dengan retry dan status per channel.
- **[R6]** Auto-repricing berbasis policy.

##### 3.1.5.5 Snapshot dan margin

- Saat `PLACED`, order line menyimpan SKU, nama, qty, unit price, sumber price list, diskon teralokasi, pajak, harga bersih, channel, dan **estimasi cost**.
- Saat handover, `cost_snapshots` menyimpan cost aktual (3.1.14.7).
- Laporan membedakan estimated margin dan realized margin [R3]; laporan historis tidak dihitung ulang dengan cost terkini.

#### 3.1.6 Promosi

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-048 | Voucher dan diskon otomatis dasar dengan penegakan floor | Should | R1b |
| FR-049 | Redemption voucher hold/consume/release yang idempotent | Should | R1b |
| FR-050 | Promo lanjutan: BXGY, bundle, flash sale, stacking, free shipping | Could | R2 |

- **R1b:** voucher kode (persen/nominal, level order), diskon otomatis produk/kategori, minimum pembelian, masa berlaku, batas pemakaian total dan per customer; **satu voucher per order, tanpa stacking**.
- Urutan: diskon produk → voucher order → floor → pajak. Diskon level order dialokasikan proporsional ke line berdasarkan harga bersih; selisih pembulatan ke line terbesar.
- Voucher ditahan saat `PLACED`, dikonsumsi saat `CONFIRMED`, dilepas saat `CANCELLED`/`EXPIRED`; idempotent per `(voucher_id, order_id)`. Pada late payment (3.1.8.3), diskon voucher yang sudah ada di snapshot **tetap dihormati** karena customer sudah membayar sesuai nilai itu; redemption dicatat walaupun voucher sudah kedaluwarsa atau kuotanya habis, dan ditandai `LATE_REDEMPTION`.
- `promotion.floor_policy`: `CAP` (default; diskon line dibatasi sehingga harga bersih ≥ `floor × qty`) atau `ALLOW_FLAGGED` (diskon penuh; mensyaratkan `pricing.below_floor`; line ditandai `BELOW_FLOOR`).
- Free shipping [R2] dibebankan ke `SHIPPING_EXPENSE_SELLER` (3.1.10.5).

#### 3.1.7 Pajak

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-051 | Mesin pajak inti yang menghasilkan pajak nol bila tidak ada modul pajak aktif | Must | R0 |
| FR-052 | Modul `tax.vat` per company dengan tanggal efektif dan syarat aktivasi | Must | R1b |
| FR-053 | Tax point PPN pada penerimaan pembayaran untuk order prabayar, dengan alokasi proporsional | Must | R1b |
| FR-054 | Pembalikan PPN pada pembatalan, refund, dan retur | Must | R1b |
| FR-055 | Ekspor data faktur pajak | Must | R1b |
| FR-056 | e-Faktur terintegrasi (`tax.vat.efaktur`) | Could | R6 |
| FR-057 | PPh potong/pungut (`tax.withholding`) | Could | R6 |

##### 3.1.7.1 Struktur modular (ADR-016)

- Mesin pajak adalah bagian inti dan dipanggil di setiap perhitungan order, pembayaran, invoice, bill, dan credit note melalui interface `TaxCalculator`. Setiap jenis pajak adalah modul terpisah yang mengimplementasikan interface tersebut.
- Tanpa modul pajak `ACTIVE`, mesin pajak menghasilkan pajak nol. Struktur order, invoice, dan jurnal tetap sama, sehingga mengaktifkan pajak tidak mengubah alur lain.
- Modul: `tax.vat` [R1b], `tax.vat.efaktur` [R6], `tax.withholding` [R6]. Jenis pajak lain ditambahkan sebagai modul baru lewat ADR.

##### 3.1.7.2 Aktivasi dan deaktivasi `tax.vat`

Syarat aktivasi (semua wajib):
1. `tax.vat_rate`, `tax.vat_base_ratio`, dan nomor identitas perpajakan company terisi dan disetujui Finance (OD-11).
2. Mapping akun `VAT_OUTPUT` dan `VAT_INPUT` ada.
3. `effective_from` ≥ hari ini dan berada di periode `OPEN`.
4. Fitur ekspor data faktur (3.1.7.7) tersedia di deployment.
5. Versi kebijakan posting aktif berstatus `ACCOUNTANT_REVIEWED` (3.1.15.11).
6. Pilihan perlakuan harga sudah dibuat: **pertahankan harga** (jika harga termasuk pajak, porsi PPN diambil dari harga yang sama sehingga pendapatan bersih turun) atau **sesuaikan harga** lewat job konversi price list yang diaudit.

Aturan berlaku:
- Status PPN yang menentukan komposisi DPP/PPN adalah status pada **tax point** (3.1.7.5). Harga yang sudah disepakati di order tidak berubah. Order yang ditempatkan sebelum `effective_from` tetapi dibayar sesudahnya dihitung ulang komposisinya dengan metode harga-termasuk-pajak atas jumlah yang sama, dan ditandai `TAX_RECOMPUTED_AT_TAX_POINT`. Hal yang sama berlaku terbalik saat deaktivasi.
- Deaktivasi tidak berlaku surut. Dokumen yang tax point-nya ber-PPN tetap diproses dengan PPN-nya: credit note dan refund atas dokumen itu tetap membalik PPN walaupun modul sudah `DISABLED`.
- Saldo `VAT_OUTPUT`/`VAT_INPUT` tidak hilang saat deaktivasi; akun tetap ada sampai disetor atau dikompensasi lewat jurnal manual.
- PPN masukan hanya diakui pada supplier bill bertanggal ≥ `effective_from` untuk baris `tax_creditable`.
- Aktivasi dan deaktivasi adalah aksi sensitif (3.1.2.4) dan tercatat di riwayat profil pajak company.

##### 3.1.7.3 Profil pajak company

| Parameter | Default | Aturan |
|---|---|---|
| `tax.vat_rate` | — | Wajib sebelum aktivasi (OD-11) |
| `tax.vat_base_ratio` | — | Faktor DPP terhadap harga jual; wajib sebelum aktivasi (OD-11) |
| `tax.prices_include_tax` | `true` | Perubahan memicu job konversi price list |

- `effective_vat_rate = vat_rate × vat_base_ratio`.
- `tax_category` per SKU: `STANDARD` (default) atau `EXEMPT`.
- **Ongkir titipan (3.1.10.5) dan kode unik (3.1.9.2) tidak masuk dasar pengenaan pajak.** Perlakuan ini dikonfirmasi konsultan pajak lewat OD-11.
- Checkout menyediakan kolom opsional identitas perpajakan pembeli untuk faktur bila `tax.vat` ACTIVE.

##### 3.1.7.4 Perhitungan per line

Setelah alokasi diskon:
- Harga termasuk pajak: `net = ROUND(gross / (1 + effective_vat_rate), skala)`; `tax = gross − net`.
- Harga belum termasuk pajak: `tax = ROUND(net × effective_vat_rate, skala)`; `gross = net + tax`.
- `skala` = skala tampilan currency (IDR 0); `ROUND_HALF_UP`; total = jumlah line; hasil disimpan di snapshot.

##### 3.1.7.5 Tax point dan alokasi pembayaran (ADR-016)

- Untuk order prabayar, **tax point PPN keluaran = saat payment receipt diverifikasi**, bukan saat handover.
- Setiap receipt (setelah porsi kode unik dipisahkan) dialokasikan proporsional ke komponen order: nilai barang bersih (dasar DPP), PPN, dan ongkir titipan. Receipt yang melunasi order mengambil sisa setiap komponen sehingga total komponen tepat sama dengan nilai order. Kelebihan bayar tidak dialokasikan ke komponen.
- Setiap alokasi membuat baris `tax_point_entries` (tanggal tax point, DPP, PPN, referensi receipt dan order) yang menjadi dasar ekspor faktur dan jurnal P-01.
- Invoice penjualan saat handover hanya memindahkan deposit menjadi pendapatan; PPN tidak diakui ulang.

##### 3.1.7.6 Pembalikan

- Refund sebelum handover membalik PPN secara proporsional terhadap nilai barang yang direfund, dengan baris koreksi di `tax_point_entries` (jenis `CANCELLATION`).
- Retur setelah handover membalik PPN lewat credit note (jenis `RETURN`).
- Setiap koreksi ikut dalam ekspor faktur sebagai pembatalan atau retur.

##### 3.1.7.7 Ekspor data faktur [R1b]

- Ekspor per periode dari `tax_point_entries` dan koreksinya: identitas perpajakan company, identitas pembeli (bila diisi), tanggal tax point, rincian barang, DPP, PPN, serta referensi order/receipt.
- Format file mengikuti spesifikasi impor sistem administrasi pajak DJP yang berlaku saat implementasi. Spesifikasi wajib dicek ke dokumentasi resmi DJP; adapter format dipisahkan supaya dapat diganti tanpa mengubah data.
- Modul `tax.vat` dan fitur ekspor ini rilis bersama di R1b. Sebelum itu, company PKP tidak didukung untuk transaksi nyata (A-07).

Konfigurasi dan perlakuan pajak wajib dikonfirmasi konsultan pajak sebelum go-live company PKP (OD-11).

#### 3.1.8 Order

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-058 | State machine order dengan riwayat status | Must | R1a |
| FR-059 | Pembatalan order dan pembatalan per line/qty | Must | R1a |
| FR-060 | Batas waktu bayar yang berlaku untuk transfer/unggah bukti, dan expiry tepat satu kali | Must | R1a |
| FR-061 | Late payment: pemulihan order `EXPIRED` atau refund otomatis | Must | R1a |
| FR-062 | Penyelesaian order otomatis (`COMPLETED`) | Must | R1a |
| FR-063 | Order manual oleh admin (channel `MANUAL`) | Should | R1a |
| FR-064 | Order kredit/COD | Could | R4 |

##### 3.1.8.1 State machine

```text
DRAFT → PLACED → CONFIRMED → IN_FULFILLMENT → PARTIALLY_FULFILLED → FULFILLED → COMPLETED
          ├→ EXPIRED ──(late payment, 3.1.8.3)──→ CONFIRMED
          └→ CANCELLED (dari PLACED atau CONFIRMED, lihat 3.1.8.2)
```

| Status | Masuk saat | Efek |
|---|---|---|
| `DRAFT` | Admin membuat order `MANUAL` | Tidak ada reservasi |
| `PLACED` | Checkout berhasil | Reservasi stok dan penahanan voucher dalam satu transaksi; batas waktu bayar ditetapkan |
| `CONFIRMED` | Payment `PAID`, atau late payment berhasil | Voucher dikonsumsi; `expires_at` reservasi dikosongkan; masuk antrean fulfillment |
| `IN_FULFILLMENT` | Fulfillment pertama `ALLOCATED` | — |
| `PARTIALLY_FULFILLED` | Handover pertama yang belum mencakup semua qty | — |
| `FULFILLED` | Semua qty sudah handover atau batal | — |
| `COMPLETED` | `order.completion_days_after_delivery` hari setelah semua shipment `DELIVERED` (termasuk `ASSUMED`), atau setelah handover untuk pickup | — |
| `EXPIRED` | Job expiry (3.1.8.3) | Reservasi dan voucher dilepas tepat satu kali |
| `CANCELLED` | 3.1.8.2 | Reservasi dan voucher dilepas; refund bila sudah ada penerimaan |

Semua order v1 prabayar. Setiap transisi divalidasi state machine server dan dicatat di `order_status_history`.

##### 3.1.8.2 Pembatalan

| Kapan | Siapa | Efek |
|---|---|---|
| `PLACED` | Customer atau admin | Reservasi dan voucher dilepas; receipt parsial direfund (3.1.11.4) |
| `CONFIRMED`/`IN_FULFILLMENT`, untuk qty yang belum handover | Admin dengan `orders.cancel` | Reservasi qty terkait dilepas; refund nilai line termasuk PPN; ongkir titipan direfund hanya jika seluruh order batal sebelum shipment pertama `BOOKED` |
| Setelah handover | — | Tidak dapat dibatalkan; gunakan retur (3.1.11) |

##### 3.1.8.3 Batas waktu, expiry, dan late payment

- **Batas waktu bayar** berlaku untuk **mentransfer dan mengunggah bukti** (mode kode unik `NONE`) atau **mentransfer** (mode `ADD_1_999`), bukan untuk verifikasi admin. Nilainya: `checkout.guest.payment_deadline_hours` untuk guest, `payments.manual_transfer.deadline_hours` untuk customer terdaftar; disimpan di snapshot order.
- Job expiry (setiap menit, idempotent dengan key `order-expire:<order_id>`) hanya meng-expire order `PLACED` dengan payment `PENDING` yang batas waktunya lewat. Order dengan payment `UNDER_REVIEW` **tidak** di-expire; reservasinya tetap ditahan dan diawasi SLA review (3.1.9.3).
- Jika bukti ditolak setelah batas waktu lewat, payment kembali `PENDING` dan order di-expire oleh job berikutnya.
- **Late payment:** jika receipt dicatat untuk order `EXPIRED` dalam `payments.manual_transfer.late_payment_window_days` (default 7) sejak expiry:
  1. Sistem mencoba mereservasi ulang **semua** line dengan aturan alokasi 3.1.10.2 dalam satu transaksi.
  2. Berhasil → order `CONFIRMED` dengan alasan `LATE_PAYMENT`; voucher mengikuti 3.1.6.
  3. Gagal untuk salah satu line → order tetap `EXPIRED` dan refund `REQUESTED` otomatis sebesar seluruh penerimaan.
  4. Di luar jendela → selalu refund otomatis.
- Tax point receipt late payment adalah tanggal receipt.

##### 3.1.8.4 Snapshot order

Snapshot immutable: identitas customer, alamat, identitas pajak pembeli (opsional), channel, storefront, line (3.1.5.5), promosi, pajak, metode dan ongkir, mode kode unik dan nilai kodenya, batas waktu bayar, data atribusi (Bagian 16), serta versi kebijakan pricing, pajak, dan posting.

##### 3.1.8.5 Order manual dan penomoran

- Admin membuat order `MANUAL` (`DRAFT`), lalu menempatkannya; alur selanjutnya sama dengan order storefront, termasuk aturan bukti transfer (bukti diunggah admin).
- Nomor order dari sequence per company; tidak wajib tanpa celah.

#### 3.1.9 Pembayaran

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-065 | Transfer bank manual dengan instruksi bayar | Must | R1a |
| FR-066 | Mode kode unik `NONE`: verifikasi hanya bersumber dari bukti transfer | Must | R1a |
| FR-067 | Mode kode unik `ADD_1_999`: pencocokan mutasi; kode bukan bagian tagihan | Should | R1a |
| FR-068 | Receipt parsial, kelebihan bayar, dan penolakan bukti | Must | R1a |
| FR-069 | Deteksi file bukti duplikat | Should | R1a |
| FR-070 | SLA review admin dengan alert | Must | R1a |
| FR-071 | Impor mutasi bank CSV/Excel dan pencocokan otomatis (mode `ADD_1_999`) | Should | R1b |
| FR-072 | Toleransi kurang bayar | Could | R1b |
| FR-073 | Payment gateway | Should | R3 |

##### 3.1.9.1 Rekening tujuan

Rekening tujuan adalah `cash_bank_accounts` company yang ditandai `show_for_transfer`. Data kartu (PAN/CVV) tidak pernah disimpan; gateway [R3] memakai hosted checkout atau tokenisasi provider.

##### 3.1.9.2 Mode kode unik (ADR-024)

Parameter `payments.manual_transfer.unique_code_mode`, disimpan di snapshot order; perubahan hanya berlaku untuk order baru dan diaudit.

| Aspek | `NONE` (default) | `ADD_1_999` |
|---|---|---|
| Jumlah ditransfer | Tepat total order | Total order + kode 1–999 |
| Sumber verifikasi | **Hanya bukti transfer** yang diunggah. Payment tidak dapat `PAID` tanpa bukti yang ditautkan ke receipt | Mutasi rekening dicocokkan dengan nominal unik; bukti opsional |
| Pencocokan ke order | Bukti diunggah dari halaman order | Nominal unik per rekening tujuan di antara order belum lunas |
| Impor mutasi (FR-071) | Tidak dipakai | Dipakai [R1b] |
| Status kode | — | Unik di antara order belum lunas per rekening; dilepas saat order `PAID`, `EXPIRED`, atau `CANCELLED` |

Aturan kode unik:
- Kode **bukan bagian tagihan**. Payment lunas bila total receipt ≥ total order (tanpa kode). Customer yang lupa menambahkan kode tetap lunas; admin mencocokkannya lewat bukti.
- Porsi kode dihitung kumulatif per order: `porsi_kode = MIN(kode, MAX(0, total_receipt − total_order))`; penerimaan di atas `total_order + kode` adalah kelebihan bayar.
- Porsi kode yang diterima dicatat ke `UNIQUE_CODE_CLEARING` (liabilitas), diakui sebagai `PAYMENT_UNIQUE_CODE_INCOME` saat invoice pertama order, dan **dikembalikan penuh** bila order batal sebelum handover.

Pemeriksaan bukti (mode `NONE`):
- Admin mengisi checklist: jumlah, tanggal, rekening tujuan, nama pengirim. Receipt dicatat sebesar jumlah pada bukti.
- Sistem menghitung hash SHA-256 setiap file bukti. Bukti yang hash-nya sudah dipakai di order lain memicu peringatan; verifikasi tetap dapat dilanjutkan hanya dengan alasan tertulis yang diaudit.

##### 3.1.9.3 Alur transfer manual

1. Checkout → order `PLACED`, payment `PENDING`; instruksi bayar ditampilkan dan dikirim lewat email (3.1.17).
2. Customer mentransfer dan mengunggah bukti → payment `UNDER_REVIEW`; admin menerima notifikasi.
3. Admin mencatat **payment receipt** (jumlah, rekening tujuan, tanggal mutasi) dengan sumber sesuai mode.
4. Hasil:
   - Total receipt ≥ total order → `PAID` → order `CONFIRMED`. Kelebihan di atas total order + kode → deposit kelebihan dan refund `REQUESTED` otomatis.
   - Kekurangan ≤ `payments.manual_transfer.underpayment_tolerance` → `PAID`; kekurangan diposting ke `PAYMENT_DIFFERENCE`. Parameter ini berlaku mulai R1b (FR-072); selama R1a toleransi selalu 0.
   - Kekurangan lebih besar → payment kembali `PENDING` dengan tanda `PARTIALLY_RECEIVED`; customer diminta melunasi sebelum batas waktu.
   - Bukti tidak valid → ditolak dengan alasan → `PENDING`.
5. **SLA review:** payment `UNDER_REVIEW` lebih lama dari `payments.manual_transfer.review_sla_hours` (default 12) memicu alert ke Finance dan tampil di dashboard. Reservasi tetap ditahan.

##### 3.1.9.4 State machine payment

```text
PENDING → UNDER_REVIEW → PAID → PARTIALLY_REFUNDED → REFUNDED
   │           └→ PENDING (bukti ditolak / diterima sebagian)
   ├→ EXPIRED ──(receipt late payment)──→ PAID
   ├→ REQUIRES_ACTION → PAID / FAILED   [R3, gateway]
   └→ CANCELLED
```

`SUM(refund PAID) ≤ amount_received`. Receipt dan refund idempotent; event disimpan append-only di `payment_events`.

##### 3.1.9.5 Impor mutasi bank [R1b]

- Hanya untuk rekening yang dipakai order mode `ADD_1_999`.
- File CSV/Excel per rekening dengan pemetaan kolom per bank (template disimpan per company; format bank dicek ke contoh file aktual).
- Setiap baris mutasi idempotent berdasarkan hash `(rekening, tanggal, nominal, deskripsi)`.
- Pencocokan otomatis: nominal tepat sama dengan total + kode order belum lunas di rekening itu, tanggal mutasi ≥ tanggal order. Hasil berupa **usulan**; status `PAID` tetap membutuhkan klik konfirmasi admin.
- Baris tanpa pasangan tetap di antrean untuk dicocokkan manual atau ditandai bukan pembayaran order.

##### 3.1.9.6 Data

`payments`, `payment_receipts`, `payment_proofs` (object key privat, hash, status review), `payment_events`, `bank_statement_imports`, `bank_statement_lines`, `refunds` (3.1.11.4).

##### 3.1.9.7 Gateway [R3]

Pilih adapter dan kredensial; buat payment session; verifikasi webhook bertanda tangan; update idempotent; tangani expiry, refund, partial refund sesuai capability; rekonsiliasi harian. Tax point gateway = saat payment `PAID`.

#### 3.1.10 Fulfillment & Pengiriman

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-074 | Fulfillment per warehouse dengan handover sebagai satu-satunya titik goods issue | Must | R1a |
| FR-075 | Alokasi gudang berdasarkan prioritas storefront | Must | R1a |
| FR-076 | Shipment dengan input resi manual dan state machine | Must | R1a |
| FR-077 | `DELIVERED` otomatis berbasis asumsi (`ASSUMED`) | Must | R1a |
| FR-078 | Metode pickup dan flat rate | Must | R1a |
| FR-079 | Ongkir sebagai titipan pass-through per order | Must | R1a |
| FR-080 | Tagihan kurir per shipment, pembayarannya, dan penutupan selisih titipan | Must | R1a |
| FR-081 | Tarif dan tracking RajaOngkir | Should | R3 |

##### 3.1.10.1 Fulfillment

```text
PENDING → ALLOCATED → PICKING → PACKED → HANDED_OVER
   └→ CANCELLED            └→ EXCEPTION → (PICKING/PACKED atau CANCELLED)
```

**`HANDED_OVER` adalah satu-satunya titik goods issue** (ADR-013). Dalam satu transaksi posting (3.1.12.4): reservasi dikonsumsi, movement `ISSUE_OUT` dan cost ledger dibuat, `cost_snapshots` aktual dibuat, sales invoice untuk qty yang di-handover dibuat, dan jurnal P-02/P-03 diposting. Handover sebagian didukung; setiap handover menghasilkan invoice sendiri.

##### 3.1.10.2 Alokasi gudang

- `fulfillment.warehouse_priority` per storefront/channel: daftar warehouse `PHYSICAL` `is_sellable` berurutan (default: warehouse default company).
- Saat `PLACED`, setiap line direservasi dari warehouse pertama yang dapat memenuhi seluruh qty; jika tidak ada, qty dipecah mengikuti prioritas; jika total tidak cukup, checkout ditolak `INSUFFICIENT_STOCK`.

##### 3.1.10.3 Shipment

```text
DRAFT → BOOKED → IN_TRANSIT → DELIVERED (ACTUAL | ASSUMED)
          ├→ FAILED
          ├→ CANCELLED
          └→ RETURN_TO_SENDER
```

- R1a: admin memilih kurir dan memasukkan resi → `BOOKED`.
- Shipment manual yang tidak diperbarui otomatis menjadi `DELIVERED` dengan `delivery_basis = ASSUMED` setelah `shipping.auto_deliver_days_after_booked` (default 7) hari sejak `BOOKED`. Admin boleh mengisi tanggal aktual lebih awal (`ACTUAL`).
- `DELIVERED` berbasis `ASSUMED` masih boleh diubah admin menjadi `FAILED` atau `RETURN_TO_SENDER` dengan alasan. `DELIVERED` berbasis `ACTUAL`, `CANCELLED`, dan `RETURN_TO_SENDER` adalah terminal.
- R3: event provider disimpan append-only di `shipment_events`; event terlambat tidak memundurkan status terminal.
- `RETURN_TO_SENDER` ditangani sebagai retur dengan alasan `UNDELIVERABLE`.

##### 3.1.10.4 Metode pengiriman

| Metode | Rilis | Perilaku |
|---|---|---|
| `PICKUP` | R1a | Tanpa ongkir; handover ke customer |
| `FLAT_RATE` | R1a | Tarif tetap per order atau per tier berat; dikonfigurasi per storefront |
| `RAJAONGKIR` | R3 | Tarif aktual kurir dari adapter; quote disimpan (provider, layanan, harga, ETA, waktu) |

Tarif terpilih disimpan di snapshot order; perubahan tarif provider tidak mengubah order lama. Untuk perlakuan titipan, tarif aktual kurir (RajaOngkir) adalah bentuk yang disarankan. **Keputusan pemilik produk:** `FLAT_RATE` boleh dipakai; selisih antara ongkir yang ditagihkan ke customer dan tagihan kurir ditangani lewat jurnal S-05/S-06 (3.1.10.5). Penilaian agen/prinsipal atas pola ini ikut review akuntan (3.1.15.11).

##### 3.1.10.5 Ongkir sebagai titipan pass-through (ADR-018)

- Ongkir yang ditagihkan ke customer **bukan pendapatan dan bukan beban**. Saat diterima, porsi ongkir dicatat ke `SHIPPING_PASS_THROUGH` (liabilitas titipan) per order.
- Invoice menampilkan ongkir sebagai baris "Penggantian ongkos kirim" di luar pendapatan.
- Titipan dipakai saat kurir ditagih. Sejak R1a, tagihan kurir dicatat sebagai supplier bill bertipe `COURIER` dengan baris yang ditautkan ke shipment (3.1.13.3), lalu dibayar lewat pembayaran supplier (3.1.13.2).
- Setelah semua shipment order tertagih, sisa titipan order ditutup:
  - Tagihan kurir > titipan → selisih ke `SHIPPING_EXPENSE_SELLER`.
  - Tagihan kurir < titipan → selisih ke `SHIPPING_PASS_THROUGH_SURPLUS` (pendapatan lain-lain); selisih tidak dikembalikan ke customer.
- Beban yang ditanggung penjual (`SHIPPING_EXPENSE_SELLER`): refund ongkir setelah barang dikirim, biaya kirim retur/kirim ulang/gagal kirim, dan free shipping [R2].
- `SHIPPING_PASS_THROUGH` adalah control account (3.1.15.5). Rekonsiliasi: saldo GL = jumlah titipan terbuka per order.
- Jurnal S-01 s.d. S-08: 3.1.15.4.

##### 3.1.10.6 Shipping adapter [R3]

```ts
export interface ShippingAdapter {
  readonly capabilities: { rates: boolean; booking: boolean; tracking: boolean; cancel: boolean };
  getRates(input: RateRequest): Promise<RateOption[]>;
  createShipment?(input: ShipmentRequest): Promise<ShipmentResult>;
  getTracking?(trackingNumber: string): Promise<TrackingResult>;
  cancelShipment?(externalShipmentId: string): Promise<void>;
}
```

Aksi yang tidak didukung capability provider tidak ditampilkan di UI.

#### 3.1.11 Retur & Refund

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-082 | Refund sebelum handover (pembatalan, kelebihan bayar, late payment gagal) | Must | R1a |
| FR-083 | Return request dengan disposisi `RESTOCK`/`QUARANTINE`/`SCRAP` | Must | R1b |
| FR-084 | Credit note yang merujuk invoice asal | Must | R1b |
| FR-085 | Refund ongkir dan biaya kirim retur sebagai beban penjual | Must | R1b |
| FR-086 | Approval refund dengan maker-checker | Must | R1a |
| FR-087 | Refund via payment gateway | Should | R3 |

##### 3.1.11.1 Objek terpisah

Pembatalan, retur, penerimaan barang retur, credit note, dan refund adalah objek terpisah. Retur tidak otomatis berarti refund penuh, dan refund tidak otomatis membuat penerimaan barang. Sebelum R1b, retur setelah handover diproses di luar platform dan dicatat saat R1b tersedia (risiko RK-14).

##### 3.1.11.2 Return request [R1b]

```text
REQUESTED → APPROVED → IN_TRANSIT → RECEIVED → INSPECTED → CLOSED
     ├→ REJECTED
     └→ CANCELLED
```

- Diajukan dalam `returns.window_days` sejak shipment `DELIVERED` (`ACTUAL` atau `ASSUMED`) atau sejak handover pickup. Di luar jendela hanya oleh admin dengan `returns.override_window`.
- Qty retur per line ≤ qty handover − qty yang sudah diretur.
- Alasan: `DEFECTIVE`, `WRONG_ITEM`, `NOT_AS_DESCRIBED`, `CHANGED_MIND`, `UNDELIVERABLE`, `OTHER`. Alasan **kesalahan penjual**: `DEFECTIVE`, `WRONG_ITEM`, `NOT_AS_DESCRIBED`.

##### 3.1.11.3 Disposisi

| Disposisi | Efek inventory | Nilai |
|---|---|---|
| `RESTOCK` | `RETURN_IN` ke warehouse `PHYSICAL` `is_sellable = true` | Unit cost issue asal dari `cost_snapshots` |
| `QUARANTINE` | `RETURN_IN` ke warehouse `PHYSICAL` `is_sellable = false` | Sama |
| `SCRAP` | Tidak ada movement | COGS yang sudah diakui tetap |

##### 3.1.11.4 Refund

```text
REQUESTED → APPROVED → PAID
     │          └→ FAILED → APPROVED
     └→ CANCELLED
```

| Komponen refund | Sebelum handover [R1a] | Setelah handover (retur) [R1b] |
|---|---|---|
| Nilai barang + PPN | Proporsional terhadap qty yang dibatalkan; PPN dibalik (3.1.7.6) | Nilai bersih line teralokasi + PPN lewat credit note |
| Ongkir asal | Dari titipan, hanya bila seluruh order batal sebelum shipment pertama `BOOKED` (S-03) | Hanya bila **seluruh** qty yang di-handover diretur **dan** (`returns.refund_shipping = true` atau alasan kesalahan penjual atau `UNDELIVERABLE`). Dibebankan ke `SHIPPING_EXPENSE_SELLER` (S-04). Retur parsial tidak mengembalikan ongkir asal |
| Biaya kirim retur dari customer | — | Hanya untuk alasan kesalahan penjual; jumlah diisi admin berdasarkan bukti (S-07) |
| Kode unik | Dikembalikan penuh dari `UNIQUE_CODE_CLEARING` | Tidak dikembalikan (sudah diakui sebagai pendapatan) |
| Kelebihan bayar | Dikembalikan penuh | — |

- `SUM(refund PAID) ≤ amount_received`.
- Approval memerlukan `refunds.approve` dan aturan maker-checker 3.1.2.4.
- R1a/R1b: dibayar dengan transfer manual; Finance mencatat rekening sumber, tanggal, dan bukti → `PAID`. R3: via gateway bila didukung.

##### 3.1.11.5 Credit note [R1b]

Retur atas qty yang sudah di-invoice menghasilkan `sales_credit_notes` yang merujuk invoice asal, berisi qty, nilai bersih, PPN yang dibalik, dan baris refund ongkir/biaya kirim retur bila ada. Invoice asal tidak pernah diubah.

#### 3.1.12 Inventory

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-088 | Warehouse `PHYSICAL`/`IN_TRANSIT` dengan flag `is_sellable` dan lokasi | Must | R1a |
| FR-089 | `inventory_movements` sebagai satu-satunya sumber quantity; proyeksi sinkron | Must | R1a |
| FR-090 | Reservasi stok atomik saat order `PLACED` | Must | R1a |
| FR-091 | Adjustment dengan alasan dan approval | Must | R1a |
| FR-092 | Stock opname (count sheet) | Must | R1a |
| FR-093 | Transfer antar-gudang melalui `IN_TRANSIT` (dispatch, receipt, discrepancy, recall) | Must | R1b |
| FR-094 | Rekonsiliasi berbasis checkpoint dan rebuild proyeksi terkontrol | Must | R1a |
| FR-095 | Reservasi order marketplace dan `STOCK_EXCEPTION` | Should | R3 |
| FR-096 | Larangan stok negatif tanpa pengecualian | Must | R1a |
| FR-097 | Alert transfer in-transit yang menua | Should | R1b |

Sub-bagian ini adalah satu-satunya acuan untuk quantity, reservasi, warehouse, transfer, dan rekonsiliasi inventory. Aturan nilai (WAC) ada di 3.1.14, jurnal di 3.1.15, skema di 9.6, procedure di 10.6, event di 7.7.5, dan acceptance test di 17.4.

##### 3.1.12.1 Aturan umum

- Warehouse bertipe `PHYSICAL` atau `IN_TRANSIT`. Warehouse `PHYSICAL` memiliki `is_sellable` (default `true`); warehouse non-sellable (misalnya karantina) tidak dihitung dalam ketersediaan jual dan tidak dapat direservasi.
- Setiap warehouse memiliki minimal satu lokasi default (`warehouse_locations`).
- **Stok negatif tidak pernah diizinkan** di v1.
- **Adjustment** mensyaratkan permission `inventory.adjust`, alasan (`COUNT_DIFFERENCE`, `DAMAGE`, `EXPIRED`, `FOUND`, `OTHER`), dan approval bila `inventory.adjustment_requires_approval = true` (default), mengikuti maker-checker 3.1.2.4.
- **Stock opname:** count sheet per warehouse `DRAFT → COUNTING → SUBMITTED → APPROVED → POSTED`. Saat `POSTED`, selisih per SKU/lokasi/lot diposting sebagai adjustment `COUNT_DIFFERENCE`. Selisih dihitung terhadap on-hand saat `COUNTING` dimulai ditambah movement sesudahnya. Opname akhir periode boleh diposting ke periode `CLOSING` (3.1.14.8).
- **Saldo awal** stok hanya masuk lewat dokumen saldo awal (3.1.16), bukan adjustment.
- **Lot dan expiry [R2]:** picking FEFO untuk SKU `track_expiry`, FIFO lot untuk `track_lot`. Ini aturan pengambilan fisik, bukan metode valuasi.

##### 3.1.12.2 Peran setiap tabel

**Prinsip wajib:** quantity persediaan hanya punya **satu** sumber kebenaran, yaitu `inventory_movements`. Semua tabel lain yang memuat angka quantity adalah proyeksi atau bukti, dan harus dapat dibangun ulang serta direkonsiliasi dari sumber tersebut.

| Tabel | Peran | Otoritatif untuk | Mutabilitas | Dapat dibangun ulang dari |
|---|---|---|---|---|
| `inventory_movements` | **Immutable quantity ledger** | Seluruh perubahan quantity (historis) | Insert-only | — (sumber) |
| `inventory_balances` | **Operational quantity balance** (proyeksi) | Tidak otoritatif; proyeksi sinkron untuk operasi | Update hanya oleh posting service | `inventory_movements` + `inventory_reservations` |
| `inventory_balance_details` | Proyeksi quantity per lokasi/lot/transfer | Tidak otoritatif | Update hanya oleh posting service | `inventory_movements` |
| `inventory_reservations` | Detail reservasi per sumber (order, dsb.) | Status setiap reservasi | Status berubah via state machine 3.1.12.5 | — (sumber untuk reserved) |
| `inventory_cost_ledger` | **Immutable valuation ledger** | Seluruh perubahan nilai persediaan | Insert-only | — (sumber nilai) |
| `inventory_cost_balances` | **Valuation balance** (proyeksi) | Tidak otoritatif; proyeksi nilai dan average cost | Update hanya oleh posting service | `inventory_cost_ledger` |
| `stock_transfer_lines` | Dokumen transfer: qty dan nilai dispatched/received/discrepancy/recalled | Nilai per baris transfer yang sedang in-transit | Update kolom akumulasi hanya oleh posting service | `inventory_movements` + `inventory_cost_ledger` yang bereferensi ke baris tersebut |

Ketentuan:

1. Setiap receipt, issue, transfer (dispatch, receipt, recall), adjustment, discrepancy, return, dan reversal **wajib** menghasilkan baris `inventory_movements`. Tidak ada jalur lain yang boleh mengubah quantity.
2. Movement yang sudah diposting dilarang diubah atau dihapus. Koreksi hanya melalui movement baru (reversal atau adjustment) yang mereferensikan movement asal.
3. `inventory_balances.quantity_reserved` adalah `SUM(quantity_remaining)` reservasi berstatus `ACTIVE` di `inventory_reservations` (3.1.12.5), bukan sumber independen.
4. `inventory_cost_balances` **tidak memiliki kolom quantity**. Quantity sebuah cost pool adalah `inventory_balances.quantity_on_hand` pada key `(tenant_id, company_id, warehouse_id, sku_id)` yang sama.
5. `inventory_cost_ledger.quantity_delta` dan `balance_quantity_after` hanya bukti; nilainya wajib sama dengan movement terkait dan saldo `inventory_balances` setelah posting. Ketidaksamaan adalah exception rekonsiliasi, bukan sumber koreksi.
6. **Larangan untuk fase berikutnya:** jika kelak quantity ditambahkan ke `inventory_cost_balances` demi performa, kolom itu wajib bernama `quantity_cache`, ditandai derived di schema comment, diperbarui dalam transaksi posting yang sama, tercakup rekonsiliasi R-06, dan dilarang dibaca oleh logika posting. Penambahan kolom tersebut memerlukan ADR.

##### 3.1.12.3 Grain (tingkat rincian) proyeksi

| Tabel | Grain (unique key) |
|---|---|
| `inventory_balances` | `(tenant_id, company_id, warehouse_id, sku_id)` — **sama persis dengan cost pool** |
| `inventory_cost_balances` | `(tenant_id, company_id, warehouse_id, sku_id)` — FK 1:1 ke `inventory_balances` |
| `inventory_balance_details` | `(tenant_id, company_id, warehouse_id, location_id, sku_id, lot_id, stock_transfer_id)` dengan `NULLS NOT DISTINCT` |

Aturan:

- `lot_id` NULL untuk SKU tanpa lot tracking.
- `stock_transfer_id` **wajib terisi** untuk baris di warehouse bertipe `IN_TRANSIT` dan **wajib NULL** untuk warehouse fisik. Dengan begitu setiap unit in-transit dapat ditelusuri ke transfer asalnya.
- `location_id` untuk warehouse `IN_TRANSIT` adalah lokasi sistem tunggal `IN_TRANSIT` milik warehouse tersebut.
- Invariant: `SUM(inventory_balance_details.quantity_on_hand)` per pool = `inventory_balances.quantity_on_hand`.
- SKU dengan `track_inventory = false` tidak memiliki movement, balance, maupun cost pool.
- PostgreSQL minimum versi 15 (dibutuhkan untuk `NULLS NOT DISTINCT`).

##### 3.1.12.4 Batas transaksi, idempotency, dan locking

Setiap posting inventory (receipt, issue, dispatch, transfer receipt, discrepancy, recall, adjustment, return, reversal) adalah **satu transaksi database** dengan urutan langkah wajib berikut:

1. **Klaim idempotency.** Insert header ke `inventory_postings` dengan unique `(tenant_id, company_id, posting_type, idempotency_key)` dan `request_hash` (SHA-256 dari payload yang dinormalisasi).
   - Jika key sudah ada dengan `request_hash` sama → kembalikan hasil posting asal tanpa memposting ulang.
   - Jika key sudah ada dengan `request_hash` berbeda → tolak dengan `IDEMPOTENCY_CONFLICT`.
   - Request bersamaan dengan key sama akan tertahan oleh unique index sampai transaksi pertama selesai, lalu diperlakukan sesuai dua aturan di atas.
2. **Validasi:** permission, status dokumen sumber (state machine), periode efektif yang boleh menerima posting (`OPEN`, atau `CLOSING` untuk posting cut-off berizin, 3.1.14.8), dan mapping akun lengkap.
3. **Siapkan baris saldo** yang belum ada dengan `INSERT … ON CONFLICT DO NOTHING` untuk `inventory_balances` dan `inventory_cost_balances`.
4. **Kunci saldo** dengan `SELECT … FOR UPDATE` pada `inventory_balances` lalu `inventory_cost_balances` untuk semua pool yang terlibat, **diurutkan naik berdasarkan `(warehouse_id, sku_id)`**. Urutan ini wajib untuk mencegah deadlock (misalnya transfer A→B dan B→A bersamaan).
5. **Validasi stok:** quantity keluar ≤ `quantity_on_hand − quantity_reserved`, kecuali issue yang mengonsumsi reservasinya sendiri (reserved dikurangi dalam transaksi yang sama). Stok negatif ditolak dengan `INSUFFICIENT_STOCK`.
6. **Tulis ledger:** insert `inventory_movements` dan `inventory_cost_ledger`.
7. **Perbarui proyeksi:** `inventory_balances`, `inventory_balance_details`, `inventory_cost_balances` (naikkan `version`), dan kolom akumulasi `stock_transfer_lines` jika relevan.
8. **Tulis jurnal internal** melalui application service Accounting Basic dalam transaksi yang sama (3.1.15.6). Jika mapping akun tidak lengkap, seluruh posting ditolak dengan `ACCOUNT_MAPPING_MISSING`.
9. **Perbarui status dokumen sumber** dan tulis **outbox event** (7.7.5).
10. Commit.

Ketentuan tambahan:

- Kegagalan di langkah mana pun → rollback penuh, termasuk header idempotency. Klien boleh mengulang dengan key yang sama. Tidak boleh ada hasil parsial.
- Panggilan ke provider eksternal dilarang di dalam transaksi ini.
- `lock_timeout` = 5 detik, `statement_timeout` = 30 detik untuk transaksi posting.
- Deadlock (`40P01`) atau lock timeout (`55P03`) diulang otomatis oleh server hingga 3 kali dengan backoff + jitter memakai key yang sama. Setelah itu kembalikan `CONCURRENCY_RETRY_EXHAUSTED`.
- `posted_at` diisi waktu server; `effective_period_id` dan pengecualiannya (saldo awal, cut-off periode `CLOSING`) mengikuti 3.1.14.8.
- Hak database role aplikasi pada `inventory_movements`, `inventory_cost_ledger`, dan `inventory_postings` hanya `SELECT` dan `INSERT`. Trigger `BEFORE UPDATE OR DELETE` pada ketiga tabel menolak perubahan apa pun, termasuk dari role lain selain role migrasi yang disetujui.


##### 3.1.12.5 Reservasi

1. Reservasi dibuat saat order `PLACED`, dalam transaksi yang sama dengan pembuatan order, mengikuti alokasi Bagian 3.1.10.2. Baris `inventory_balances` dikunci sesuai urutan 3.1.12.4; reservasi ditolak dengan `INSUFFICIENT_STOCK` jika `quantity_available < qty`.
2. Tabel `inventory_reservations`:
   - Kolom: `id`, `tenant_id`, `company_id`, `warehouse_id`, `sku_id`, `source_type` (`ORDER_LINE`, `MARKETPLACE_ORDER_LINE` [R3], `PRODUCTION_ORDER` [R5]), `source_id`, `quantity`, `quantity_consumed`, `quantity_released`, `quantity_remaining` (generated = quantity − consumed − released), `status` (`ACTIVE`, `CLOSED`), `expires_at` (nullable), `created_at`.
   - Check: `quantity > 0`, `quantity_remaining >= 0`; status `CLOSED` jika dan hanya jika `quantity_remaining = 0`.
   - Unique `(tenant_id, company_id, source_type, source_id, warehouse_id)` hanya untuk status `ACTIVE` (partial unique index), sehingga late payment dapat membuat reservasi baru setelah reservasi lama `CLOSED`.
3. `inventory_balances.quantity_reserved` selalu sama dengan `SUM(quantity_remaining)` reservasi `ACTIVE` pada pool tersebut dan diperbarui dalam transaksi yang sama dengan perubahan reservasi.
4. **Konsumsi:** saat handover (3.1.10.1), `quantity_consumed` bertambah sebesar qty yang di-issue, dalam transaksi posting issue.
5. **Pelepasan:** saat pembatalan line/order atau expiry, `quantity_released` bertambah sebesar sisa yang dilepas. Update memakai kondisi `WHERE status = 'ACTIVE' AND quantity_remaining >= :qty`, sehingga pelepasan ganda tidak mungkin terjadi.
6. **Expiry:** `expires_at` = batas waktu bayar order selama `PLACED`; dikosongkan saat `CONFIRMED`. Reservasi hanya dilepas oleh job expiry order (3.1.8.3), yang tidak memproses order dengan payment `UNDER_REVIEW`; `expires_at` reservasi bukan pemicu pelepasan tersendiri. Pelepasan terjadi tepat satu kali.
7. **Marketplace [R3]:** reservasi dibuat saat order diimpor. Jika stok tidak cukup, order ditandai `STOCK_EXCEPTION` dan masuk antrean admin; tidak ada reservasi negatif dan tidak ada oversell diam-diam.
8. Reservasi pada warehouse `IN_TRANSIT` atau warehouse `is_sellable = false` ditolak.

##### 3.1.12.6 Virtual warehouse `IN_TRANSIT`

1. Barang yang sudah di-dispatch tetapi belum diterima **tetap persediaan milik company yang sama**. Tidak terjadi perpindahan kepemilikan.
2. Tabel `warehouses` memiliki kolom `warehouse_type` dengan nilai `PHYSICAL` atau `IN_TRANSIT`.
3. Setiap company memiliki **tepat satu** warehouse `IN_TRANSIT` (partial unique index). Warehouse ini dibuat otomatis oleh service provisioning company (3.1.1.5), bersama satu lokasi sistem `IN_TRANSIT`.
4. Warehouse `IN_TRANSIT` adalah lokasi logis: tidak punya alamat fisik, tidak dapat dihapus, diubah tipenya, atau dinonaktifkan selama masih punya saldo, dan tidak muncul sebagai pilihan gudang di UI transfer, penerimaan pembelian, maupun fulfillment.
5. Barang in-transit memiliki cost pool sendiri: `(tenant_id, company_id, in_transit_warehouse_id, sku_id)`. Pool ini terpisah dari pool gudang asal dan tujuan.
6. Larangan pada warehouse `IN_TRANSIT`:
   - Reservasi ditolak (`quantity_reserved` selalu 0; ditegakkan trigger dan validasi aplikasi).
   - Tidak termasuk dalam availability storefront, marketplace, maupun alokasi fulfillment.
   - Issue penjualan, adjustment biasa, penerimaan pembelian, dan stock opname ditolak.
   - Satu-satunya movement yang diizinkan: `TRANSFER_DISPATCH_IN`, `TRANSFER_RECEIPT_OUT`, `TRANSFER_DISCREPANCY_OUT`, `TRANSFER_RECALL_OUT`, dan reversal dari movement tersebut.
7. Nilai pool `IN_TRANSIT` selalu sama dengan jumlah nilai outstanding seluruh baris transfer yang belum selesai untuk SKU tersebut (rekonsiliasi R-09). Average cost pool `IN_TRANSIT` hanya informatif.

##### 3.1.12.7 Lifecycle dan costing transfer antar-gudang

###### 3.1.12.7.1 Status dokumen

```text
DRAFT ──dispatch──▶ DISPATCHED ──receipt sebagian──▶ PARTIALLY_RECEIVED
  │                     │                                   │
  └─cancel─▶ CANCELLED  └──semua baris selesai──▶ COMPLETED ◀┘
```

- `DRAFT`: belum ada movement. Dapat diedit atau dibatalkan (`CANCELLED`).
- `DISPATCHED`: dispatch sudah diposting; belum ada receipt.
- `PARTIALLY_RECEIVED`: minimal satu receipt, discrepancy, atau recall sudah diposting, tetapi masih ada quantity outstanding.
- `COMPLETED`: setiap baris memenuhi `received_qty + discrepancy_qty + recalled_qty = dispatched_qty`. Saldo in-transit untuk transfer ini wajib 0.
- `CANCELLED` hanya dari `DRAFT`. Pembatalan setelah dispatch hanya melalui **recall** (3.1.12.7.5).
- Barang masuk ke `IN_TRANSIT` hanya saat dispatch berhasil diposting, bukan saat dokumen dibuat.

###### 3.1.12.7.2 Validasi dokumen

- Gudang asal dan tujuan wajib bertipe `PHYSICAL`, berbeda satu sama lain, dan milik company yang sama dengan dokumen transfer. Kesamaan company ditegakkan composite FK `(tenant_id, company_id, warehouse_id)` ke `warehouses(tenant_id, company_id, id)`, sehingga transfer lintas company **tidak dapat disimpan** di database.
- Satu baris transfer = satu SKU dan satu lot (jika lot-tracked). Dispatch harus mengirim seluruh `planned_qty` setiap baris; dispatch sebagian tidak didukung di v1 (buat dokumen terpisah).

###### 3.1.12.7.3 Dispatch (`DRAFT → DISPATCHED`)

Untuk setiap baris, dalam satu transaksi posting:

1. Hitung `dispatch_value` dari cost pool asal sesuai 3.1.14.3 butir 3 (carrying value saat dispatch).
2. Movement `TRANSFER_DISPATCH_OUT` di gudang asal (`−qty`) dan `TRANSFER_DISPATCH_IN` di `IN_TRANSIT` (`+qty`, `stock_transfer_id` terisi).
3. Cost ledger: `−dispatch_value` di pool asal, `+dispatch_value` di pool `IN_TRANSIT`.
4. Simpan `dispatched_qty` dan `dispatched_value` di `stock_transfer_lines`. Nilai ini tidak berubah setelah dispatch.
5. Total nilai persediaan company tidak berubah. Dispatch tidak boleh menghasilkan laba, rugi, atau selisih nilai.

###### 3.1.12.7.4 Receipt (penuh atau sebagian)

Receipt diposting per baris dengan `received_qty > 0`.

1. Tolak jika `received_qty > outstanding_qty` (over-receipt). Kelebihan fisik dicatat sebagai adjustment terpisah di gudang tujuan dengan alasan dan approval.
2. Nilai yang dipindahkan diambil dari **nilai baris transfer**, bukan average cost pool `IN_TRANSIT` maupun gudang tujuan:
   - Jika posting ini membuat `outstanding_qty` menjadi 0: `receipt_value = outstanding_value` (seluruh sisa).
   - Selain itu: `receipt_value = ROUND(dispatched_value × received_qty / dispatched_qty, 4)`.
3. Movement `TRANSFER_RECEIPT_OUT` di `IN_TRANSIT` (`−qty`) dan `TRANSFER_RECEIPT_IN` di gudang tujuan (`+qty`).
4. Cost ledger: `−receipt_value` di pool `IN_TRANSIT`, `+receipt_value` di pool tujuan.
5. Average cost gudang tujuan dihitung ulang sesuai 3.1.14.3 butir 2.
6. Lot dari baris transfer dibawa ke gudang tujuan.

Definisi: `outstanding_qty = dispatched_qty − received_qty − discrepancy_qty − recalled_qty` dan `outstanding_value = dispatched_value − received_value − discrepancy_value − recalled_value`. Keduanya kolom generated di `stock_transfer_lines` dan wajib ≥ 0 (check constraint).

###### 3.1.12.7.5 Discrepancy, recall, dan reversal

**Discrepancy** (barang hilang atau tidak sampai):

- Dilaporkan per baris dengan `quantity` dan `reason` (`LOST`, `SHORT_SHIPPED`, `DAMAGED_IN_TRANSIT`), lalu disetujui. Selama belum disetujui, quantity tetap outstanding di `IN_TRANSIT`.
- Saat disetujui: movement `TRANSFER_DISCREPANCY_OUT` dari `IN_TRANSIT`; nilai dihitung dengan aturan proporsional/sisa yang sama seperti receipt; jurnal ke akun `INVENTORY_TRANSFER_LOSS` (3.1.12.8).
- Barang yang tiba dalam kondisi rusak **tetap diterima** lewat receipt, lalu diproses dengan adjustment atau disposition di gudang tujuan. Kode `DAMAGED_IN_TRANSIT` hanya untuk barang yang tidak dapat diterima sama sekali.

**Recall** (pengiriman dibatalkan setelah dispatch):

- Memindahkan outstanding qty dan nilai baris kembali ke gudang **asal** dengan aturan nilai yang sama seperti receipt. Average cost gudang asal dihitung ulang.
- Recall penuh atas transfer yang belum pernah diterima adalah satu-satunya cara "membatalkan" dispatch. Dispatch tidak pernah dihapus.

**Reversal receipt** (receipt salah input):

- Hanya diizinkan jika sejak receipt tersebut **tidak ada movement keluar** dari pool tujuan (diperiksa terhadap urutan `inventory_cost_ledger.id` pool tersebut) dan `quantity_on_hand − quantity_reserved` pool tujuan ≥ quantity receipt.
- Reversal mengembalikan quantity dan `receipt_value` yang sama persis ke `IN_TRANSIT`, dengan `reversal_of_id` ke movement dan cost ledger asal.
- Jika syarat tidak terpenuhi, tolak dengan `REVERSAL_NOT_ALLOWED`; koreksi dilakukan dengan adjustment baru di gudang tujuan. Aturan ini mencegah nilai pool tujuan menjadi negatif.

###### 3.1.12.7.6 Contoh numerik

Kondisi awal: Gudang A 100 unit, nilai Rp1.100.000 (avg Rp11.000). Gudang B 50 unit, nilai Rp500.000 (avg Rp10.000). Total Rp1.600.000.

| Langkah | Gudang A | IN_TRANSIT (transfer T-01) | Gudang B | Total persediaan | Beban |
|---|---|---|---|---|---|
| Dispatch 30 unit | 70 unit / Rp770.000 / avg 11.000 | 30 unit / Rp330.000 | 50 unit / Rp500.000 | Rp1.600.000 | — |
| Receipt 20 unit | 70 / Rp770.000 | 10 / Rp110.000 | 70 / Rp720.000 / avg 10.285,71428571 | Rp1.600.000 | — |
| Discrepancy 10 unit `LOST` disetujui | 70 / Rp770.000 | 0 / Rp0 → T-01 `COMPLETED` | 70 / Rp720.000 | Rp1.490.000 | Transfer loss Rp110.000 |

Perhitungan receipt: `ROUND(330.000 × 20 / 30, 4) = 220.000`. Discrepancy terakhir membuat outstanding qty = 0, sehingga nilainya = sisa `110.000`.

###### 3.1.12.7.7 Biaya transfer

Ongkos kirim antar-gudang dicatat sebagai **beban periode** dan tidak dikapitalisasi ke nilai persediaan di v1. Kapitalisasi biaya transfer memerlukan ADR dan perubahan blueprint.

##### 3.1.12.8 Accounting posting dan mapping akun

Identitas lokasi (`warehouse_id` bertipe `IN_TRANSIT`) dan akun akuntansi (`Inventory In-Transit`) adalah dua hal terpisah. Hubungannya hanya melalui mapping akun per company.

| Mapping purpose | Scope | Wajib sebelum | Default COA template |
|---|---|---|---|
| `INVENTORY` | Company, opsional override per warehouse fisik | Posting inventory apa pun | "Persediaan Barang Dagang" |
| `INVENTORY_IN_TRANSIT` | Company | Dispatch transfer pertama | "Persediaan dalam Perjalanan" |
| `INVENTORY_TRANSFER_LOSS` | Company | Approval discrepancy pertama | "Beban Selisih/Kehilangan Persediaan" |

Jurnal (nilai = `value_delta` dari cost ledger):

| Peristiwa | Debit | Kredit |
|---|---|---|
| Dispatch | `INVENTORY_IN_TRANSIT` | `INVENTORY` (gudang asal) |
| Receipt | `INVENTORY` (gudang tujuan) | `INVENTORY_IN_TRANSIT` |
| Discrepancy disetujui | `INVENTORY_TRANSFER_LOSS` | `INVENTORY_IN_TRANSIT` |
| Recall | `INVENTORY` (gudang asal) | `INVENTORY_IN_TRANSIT` |
| Reversal | Kebalikan jurnal asal, tertaut ke jurnal asal | |

Aturan:

- Jika akun debit dan kredit hasil mapping adalah akun yang sama, jurnal tidak dibuat dan `inventory_postings.journal_skip_reason = 'NO_GL_IMPACT'` dicatat. Ini berlaku misalnya jika perusahaan memetakan `INVENTORY_IN_TRANSIT` ke akun persediaan yang sama.
- Jurnal memakai source posting key `(tenant_id, company_id, 'INVENTORY_POSTING', inventory_posting_id, posting_purpose)` sesuai 3.1.15.6.
- Perubahan mapping hanya berlaku untuk posting berikutnya dan tidak mengubah jurnal historis.

##### 3.1.12.9 Parameter dan aturan tetap transfer

Parameter transfer dan rekonsiliasi (default dan validasi) terdaftar di 3.3: `transfer.allow_partial_receipt`, `transfer.discrepancy_requires_approval`, `transfer.in_transit_aging_alert_days`, `inventory.reconciliation.schedule`.

Aturan tetap (bukan parameter): over-receipt selalu ditolak; dispatch sebagian tidak didukung di v1; transfer lintas company dilarang; `IN_TRANSIT` tidak dapat direservasi; ongkos transfer antar-gudang selalu beban periode; presisi dan pembulatan 3.1.14.4; metode locking 3.1.12.4.

##### 3.1.12.10 Rekonsiliasi otomatis

Rekonsiliasi berjalan per company sesuai jadwal 3.1.12.9, setelah setiap rebuild proyeksi, dan sebelum period close. Hasil disimpan di `inventory_reconciliation_runs` (status `RUNNING`, `PASSED`, `FAILED`) dan setiap selisih di `inventory_reconciliation_exceptions`.

| Kode | Pemeriksaan (per pool, kecuali disebut lain) | Toleransi |
|---|---|---|
| R-01 | `inventory_balances.quantity_on_hand = checkpoint quantity + SUM(inventory_movements.quantity_delta sejak checkpoint)` | Tepat (0) |
| R-02 | `SUM(inventory_balance_details.quantity_on_hand) = inventory_balances.quantity_on_hand` | Tepat |
| R-03 | `quantity_reserved = SUM(quantity_remaining)` reservasi `ACTIVE` | Tepat |
| R-04 | `0 ≤ quantity_reserved ≤ quantity_on_hand`; untuk `IN_TRANSIT`: `quantity_reserved = 0` | — |
| R-05 | `inventory_cost_balances.inventory_value = checkpoint value + SUM(inventory_cost_ledger.value_delta sejak checkpoint)` | Tepat |
| R-06 | `checkpoint quantity + SUM(inventory_cost_ledger.quantity_delta sejak checkpoint) = inventory_balances.quantity_on_hand` dan setiap cost ledger ber-movement memiliki `quantity_delta` sama dengan movement-nya | Tepat |
| R-07 | Setiap movement untuk SKU ber-valuation memiliki tepat satu baris cost ledger | — |
| R-08 | Jika qty = 0 maka value = 0; jika qty > 0 maka value ≥ 0 dan `average_cost = ROUND(value / qty, 8)` | Tepat |
| R-09 | Pool `IN_TRANSIT`: qty dan value = `SUM(outstanding_qty)` dan `SUM(outstanding_value)` baris transfer belum `COMPLETED`; tiap baris `inventory_balance_details` IN_TRANSIT = outstanding baris transfernya | Tepat |
| R-10 | Saldo GL setiap akun persediaan (termasuk in-transit) per company = jumlah `inventory_value` pool yang dipetakan ke akun tersebut, per periode efektif [R1b] | Tepat |
| R-11 | Saldo GL setiap control account non-inventory (3.1.15.5) = total subledger-nya (deposit per order, titipan ongkir per order, kode unik per order, AP per bill, GRNI per receipt, refund per refund) | Tepat |

**Checkpoint (ADR-025):** saat periode `CLOSED`, sistem menyimpan saldo quantity, value, dan id ledger terakhir per pool di `inventory_period_snapshots`. Run terjadwal hanya menjumlah ledger sejak checkpoint terakhir. Rekonsiliasi seluruh histori tersedia on-demand dan wajib sebelum penutupan periode terakhir tahun fiskal. Sebelum checkpoint pertama ada (R1a, belum ada period close), run menjumlah sejak saldo awal.

Tindak lanjut:

- Run `FAILED` → alert ke owner Inventory dan Finance, status ditampilkan di dashboard, dan **period close diblokir** untuk company tersebut.
- Sistem **dilarang memperbaiki saldo secara otomatis atau diam-diam**.
- Jika exception berasal dari proyeksi (ledger konsisten tetapi balance berbeda), user dengan permission `inventory.projection.rebuild` dapat menjalankan rebuild per pool: proyeksi dihitung ulang dari ledger di bawah row lock dalam satu transaksi, nilai sebelum/sesudah dicatat di audit log, lalu rekonsiliasi dijalankan ulang. Ledger tidak pernah diubah.
- Jika exception berasal dari ledger atau GL (R-06, R-07, R-10, R-11), koreksi hanya melalui transaksi adjustment atau reversal yang disetujui Finance.


#### 3.1.13 Purchasing

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-098 | Supplier master | Must | R1a |
| FR-099 | Purchase order dan goods receipt dengan konversi UOM | Must | R1a |
| FR-100 | Supplier bill dengan 3-way match, varians harga, dan baris kurir | Must | R1b |
| FR-101 | Pencatatan pembayaran supplier (R1a: bill saldo awal dan tagihan kurir; R1b: semua bill) | Must | R1a |
| FR-102 | Retur ke supplier | Must | R1b |
| FR-103 | Approval matrix bertingkat dan reorder point | Could | R4 |

##### 3.1.13.1 Supplier, PO, dan goods receipt

- Supplier company-scoped: nama, kontak, identitas pajak (opsional), termin pembayaran default, rekening, status. Kurir pengiriman dicatat sebagai supplier bertipe `COURIER`.
- PO: `DRAFT → APPROVED → PARTIALLY_RECEIVED → RECEIVED → CLOSED`, atau `CANCELLED` bila belum ada receipt. Approval memerlukan `purchasing.approve`. Baris PO: SKU, warehouse tujuan `PHYSICAL`, `purchase_uom`, `conversion_to_base`, qty, `unit_price` sebelum pajak, `tax_creditable`. Penutupan manual dengan sisa qty diaudit.
- Goods receipt wajib merujuk PO `APPROVED`/`PARTIALLY_RECEIVED`. Qty per baris ≤ sisa qty PO × (1 + `purchasing.over_receipt_tolerance_pct`) (default 0%). Posting: movement `RECEIPT_IN` (qty base, 3.1.4), cost ledger dengan **harga PO**, jurnal P-08.
- Selama R1a (sebelum supplier bill tersedia), saldo `GRNI` direkonsiliasi akuntan dari laporan GRNI terbuka yang diekspor.

##### 3.1.13.2 Pembayaran supplier

Finance mencatat pembayaran (rekening sumber, tanggal, jumlah, referensi) terhadap bill terbuka; pembayaran parsial diizinkan; jumlah ≤ saldo terbuka bill; jurnal P-10. Di R1a, bill terbuka berasal dari saldo awal (3.1.16) dan tagihan kurir (3.1.13.3).

##### 3.1.13.3 Supplier bill [R1b]

- Header: supplier, nomor bill (unik per supplier), tanggal, jatuh tempo, total. Status `DRAFT → POSTED → PARTIALLY_PAID → PAID`; `ON_HOLD_PRICE_VARIANCE` sebelum `POSTED`; `VOID` hanya sebelum ada pembayaran.
- **Baris inventory** dicocokkan ke baris goods receipt: qty bill ≤ qty diterima yang belum ditagih (3-way match). Harga bill ≠ harga PO → `ON_HOLD_PRICE_VARIANCE`; user dengan `purchasing.variance.approve` menyetujui; selisih × qty ke `PURCHASE_PRICE_VARIANCE`. Nilai persediaan **tidak** direvaluasi.
- **Baris non-inventory** boleh tanpa PO dan diposting ke akun beban yang dipilih (bukan control account).
- **Tagihan kurir [R1a]:** bill bertipe `COURIER` dari supplier `COURIER`, tanpa PO; setiap baris wajib ditautkan ke shipment. Nilai baris dipakai untuk menutup titipan ongkir order terkait (3.1.10.5): bagian sampai saldo titipan terbuka order → `SHIPPING_PASS_THROUGH`; kelebihannya → `SHIPPING_EXPENSE_SELLER`. Shipment yang ongkirnya ditanggung penjual (retur, kirim ulang, free shipping) seluruhnya ke `SHIPPING_EXPENSE_SELLER`.
- Laporan GRNI terbuka dan titipan ongkir terbuka beserta umurnya.

##### 3.1.13.4 Retur ke supplier [R1b]

Inventory keluar dengan average cost saat posting. Kredit supplier dihitung dengan harga bill (atau harga PO bila belum ditagih); selisih ke `PURCHASE_PRICE_VARIANCE`. Bila baris sudah ditagih dan `tax.vat` ACTIVE, PPN masukan dibalik proporsional.

#### 3.1.14 Costing (Perpetual WAC)

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-104 | Perpetual WAC per cost pool `(tenant, company, warehouse, SKU)` | Must | R1a |
| FR-105 | Aturan nilai per jenis transaksi | Must | R1a |
| FR-106 | Aturan reversal dan koreksi | Must | R1a |
| FR-107 | Posting cut-off ke periode `CLOSING` untuk stock opname dan goods receipt | Must | R1b |
| FR-108 | Cost snapshot dan COGS saat handover | Must | R1a |
| FR-109 | Landed cost termasuk late landed cost | Should | R2 |

##### 3.1.14.1 Metode dan cost pool

Perpetual WAC. Cost pool `(tenant_id, company_id, warehouse_id, sku_id)`; biaya antar-warehouse tidak pernah digabung kecuali lewat transfer (3.1.12.7). Quantity pool dari `inventory_balances` (3.1.12.2); nilai dan average cost dari `inventory_cost_balances`.

##### 3.1.14.2 Nilai per jenis transaksi

| Transaksi | Arah | Nilai | Rilis |
|---|---|---|---|
| Saldo awal | Masuk | `qty × unit cost` dari dokumen saldo awal (3.1.16) | R1a |
| Goods receipt | Masuk | `qty × harga PO` | R1a |
| Issue penjualan (handover) | Keluar | Rumus issue 3.1.14.3 | R1a |
| Retur customer `RESTOCK`/`QUARANTINE` | Masuk | Unit cost issue asal × qty | R1b |
| Retur ke supplier | Keluar | Rumus issue 3.1.14.3 | R1b |
| Adjustment/opname masuk | Masuk | Average cost pool saat ini; bila pool belum pernah punya average cost, unit cost diinput user dengan `inventory.cost.set` | R1a |
| Adjustment/opname keluar | Keluar | Rumus issue 3.1.14.3 | R1a |
| Transfer | Keluar/masuk | 3.1.12.7 | R1b |
| Landed cost | Nilai saja | 3.1.14.9 | R2 |
| Produksi | Keluar/masuk | 3.1.20 | R5 |
| Reversal | Kebalikan | Nilai sama persis dengan transaksi asal (3.1.14.6) | R1a |

##### 3.1.14.3 Quantity untuk Perpetual WAC

1. Quantity yang dipakai rumus WAC adalah `inventory_balances.quantity_on_hand` pada key cost pool yang sama, dibaca **di bawah row lock dalam transaksi posting**.
2. Rumus receipt atau transfer-in:
   `new_value = inventory_value + in_value`
   `new_qty = quantity_on_hand + in_qty`
   `average_cost = ROUND(new_value / new_qty, 8)`
3. Rumus issue atau transfer-out dari warehouse fisik:
   - Jika `out_qty < quantity_on_hand`: `out_value = ROUND(out_qty × average_cost, 4)`.
   - Jika `out_qty = quantity_on_hand` (stok habis): `out_value = inventory_value` (seluruh sisa nilai, agar tidak ada residu pembulatan).
   - Setelah posting, jika quantity > 0: `average_cost = ROUND(inventory_value / quantity_on_hand, 8)`.
4. Average cost **dihitung ulang setelah setiap posting yang mengubah nilai**, termasuk issue. Perubahan kecil akibat pembulatan adalah perilaku yang disengaja agar invariant R-08 selalu tepat.
5. Saat quantity = 0: `inventory_value` wajib 0, dan `average_cost` menyimpan nilai terakhir sebagai referensi tampilan. Nilai ini tidak dipakai untuk posting karena issue dengan quantity 0 ditolak.
6. Pengeluaran dari warehouse `IN_TRANSIT` **tidak memakai average cost pool**, melainkan nilai per baris transfer (3.1.12.7).


##### 3.1.14.4 Presisi dan pembulatan

| Besaran | Tipe | Pembulatan |
|---|---|---|
| Quantity | `NUMERIC(20,6)` | Tidak dibulatkan; input dengan presisi lebih tinggi ditolak |
| Nilai persediaan (`inventory_value`, `value_delta`, nilai transfer) | `NUMERIC(19,4)` | `ROUND_HALF_UP` ke 4 desimal |
| Average cost dan unit cost | `NUMERIC(24,8)` | `ROUND_HALF_UP` ke 8 desimal |

- Seluruh kalkulasi domain memakai library desimal (misalnya `decimal.js`) dengan mode `ROUND_HALF_UP`, sama dengan perilaku `round()` PostgreSQL pada `numeric`. Tipe `number` JavaScript dilarang untuk quantity dan nilai.
- Journal memakai nilai `value_delta` yang sama persis; tidak boleh ada pembulatan ulang di modul accounting.


##### 3.1.14.5 Stok negatif

Dilarang tanpa pengecualian. Posting keluar yang membuat on-hand < 0 ditolak `INSUFFICIENT_STOCK`.

##### 3.1.14.6 Reversal dan koreksi

- Transaksi posted tidak pernah dihapus atau diedit; koreksi lewat reversal (`reversal_of_id`) atau adjustment baru.
- Reversal transaksi **keluar** mengembalikan qty dan nilai yang sama persis ke pool asal.
- Reversal transaksi **masuk** hanya diizinkan bila sejak transaksi itu tidak ada movement keluar dari pool yang sama dan `quantity_available` ≥ qty yang dibalik; selain itu `REVERSAL_NOT_ALLOWED` dan koreksi lewat adjustment.
- Reversal goods receipt yang sudah ditagih ditolak; bill harus di-void atau dibuat retur supplier.
- Dokumen saldo awal hanya dapat dibalik seluruhnya, dan hanya sebelum ada transaksi operasional (3.1.16).

##### 3.1.14.7 Cost snapshot dan COGS

Estimasi cost per line saat `PLACED` (3.1.5.5). Saat handover, `cost_snapshots` jenis `ACTUAL` per line berisi qty, unit cost, nilai issue, serta referensi movement dan cost ledger; COGS diakui dari nilai ini dan tidak pernah berubah.

##### 3.1.14.8 Tanggal posting dan periode (ADR-017)

- Setiap posting menyimpan `document_date`, `occurred_at`, `posted_at` (waktu server), dan `effective_period_id`.
- **Aturan umum:** `effective_period_id` = periode dari `posted_at`. Backdating dilarang.
- **Pengecualian 1 — saldo awal:** dokumen saldo awal diposting ke periode tanggal cut-over (3.1.16).
- **Pengecualian 2 — cut-off periode:** stock opname `POSTED` dan goods receipt boleh diposting ke periode sebelumnya **hanya jika** periode itu berstatus `CLOSING`, oleh user dengan permission `inventory.post_to_closing_period`, dengan `document_date` di dalam periode tersebut.
- Average cost selalu dihitung menurut **urutan posting**, bukan urutan tanggal. Akibatnya posting cut-off memakai dan memengaruhi average cost terkini; laporan valuasi per periode memakai `effective_period_id`. Perilaku ini disengaja dan termasuk cakupan review akuntan (3.1.15.11).
- Jurnal untuk posting cut-off memakai periode yang sama, sehingga R-10 per periode tetap seimbang.

##### 3.1.14.9 Landed cost [R2]

- Jenis biaya yang dikapitalisasi: `landed_cost.capitalizable_cost_types`. Biaya lain adalah beban periode.
- Dasar alokasi ke baris receipt: `landed_cost.allocation_basis` (default `VALUE`; OD-05).
- Saat posting, untuk setiap baris receipt dengan bagian biaya `A`: `r = MIN(1, quantity_on_hand pool / qty_base baris receipt)`; bagian persediaan `= ROUND(A × r, 4)` sebagai entri cost ledger value-only; sisanya ke `COGS_LANDED_COST_ADJUSTMENT`. Bila on-hand = 0, seluruhnya ke `COGS_LANDED_COST_ADJUSTMENT`.

##### 3.1.14.10 Laporan

Valuasi persediaan per warehouse/SKU per periode, riwayat average cost, COGS per order/SKU/periode, dan rekonsiliasi valuasi vs GL (R-10).

#### 3.1.15 Akuntansi

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-110 | COA dari template dan mapping purpose berversi | Must | R1a |
| FR-111 | Jurnal `SYSTEM` mengikuti kebijakan posting berversi | Must | R1a |
| FR-112 | Jurnal `MANUAL` dengan approval | Must | R1a |
| FR-113 | Control account yang menolak jurnal manual | Must | R1a |
| FR-114 | General ledger, trial balance, buku kas/bank | Must | R1a |
| FR-115 | Periode `OPEN`/`CLOSING`/`CLOSED` dan period close dengan rekonsiliasi | Must | R1b |
| FR-116 | Laporan subledger: deposit customer, titipan ongkir, AP terbuka (R1a); GRNI dan refund payable (R1b) | Must | R1a |
| FR-117 | P&L, Balance Sheet, aging AR/AP | Should | R2 |
| FR-118 | Adapter Accurate Online / Mekari Jurnal | Should | R3 |
| FR-119 | Ekspor jurnal dan GL untuk akuntan (CSV/Excel) | Must | R1a |
| FR-120 | Rekonsiliasi bank otomatis | Could | R6 |
| FR-142 | Intercompany dan konsolidasi | Could | R6 |
| FR-143 | Multi-currency dan revaluasi | Could | R6 |

##### 3.1.15.1 Book of record

- Accounting Basic adalah **book of record untuk seluruh transaksi yang berasal dari platform** (ADR-002).
- Bila Accurate/Mekari aktif [R3], provider menjadi sistem pelaporan keuangan resmi company. Koreksi atas transaksi asal platform wajib dilakukan di platform lalu disinkronkan; mengedit dokumen hasil sinkronisasi di provider tidak didukung dan perbedaannya dilaporkan, tidak ditimpa otomatis. Jurnal yang hanya ada di provider (gaji, depresiasi, koreksi pajak) tidak diimpor di v1.
- Laporan platform diberi label "Laporan operasional platform — tidak mencakup jurnal yang dibuat di luar platform".
- Maksimal satu provider akuntansi eksternal aktif per company (ADR-005).

##### 3.1.15.2 Jenis posting

| Jenis | Pembuat | Approval |
|---|---|---|
| `SYSTEM` | Dibentuk dari transaksi sumber mengikuti kebijakan posting berversi (3.1.15.4) | Tidak per jurnal; kebijakannya yang disahkan (3.1.15.11) |
| `MANUAL` | Finance | Bila `accounting.manual_journal_requires_approval = true` (default), approver ≠ pembuat (3.1.2.4). Ditolak `CONTROL_ACCOUNT_LOCKED` bila menyentuh control account |
| Posting oleh AI atau tanpa aturan | — | **Dilarang** |

##### 3.1.15.3 Lingkup per rilis

R1a: COA, jurnal sistem P-01–P-04, P-07, P-08, P-09 (hanya tagihan kurir), P-10, P-12, P-13, P-15, P-16, jurnal manual, GL, TB, buku kas/bank, laporan subledger dasar, ekspor ke akuntan. Semua periode `OPEN`. R1b: seluruh tabel 3.1.15.4 untuk R1b, period close, R-10. R2: P&L, Balance Sheet, aging. R3: integrasi provider dan jurnal R3.

##### 3.1.15.4 Kebijakan posting (versi kebijakan 1)

Kebijakan ini berlaku untuk semua company dan tidak dapat diubah lewat konfigurasi; perubahan memerlukan versi kebijakan baru lewat ADR dan pengesahan sesuai 3.1.15.11. Nama akun adalah **mapping purpose** (3.1.15.5). Komponen ber-PPN hanya muncul bila `tax.vat` ACTIVE pada tax point.

| # | Peristiwa (pemicu) | Debit | Kredit | Rilis |
|---|---|---|---|---|
| P-01 | Payment receipt diverifikasi (alokasi 3.1.7.5) | `BANK`; `PAYMENT_DIFFERENCE` (kekurangan dalam toleransi) | `CUSTOMER_DEPOSIT` (porsi barang bersih dan kelebihan bayar); `VAT_OUTPUT` (porsi PPN); `SHIPPING_PASS_THROUGH` (porsi ongkir, S-01); `UNIQUE_CODE_CLEARING` (porsi kode unik) | R1a |
| P-02 | Sales invoice (handover) | `CUSTOMER_DEPOSIT` (nilai bersih qty yang di-handover); `UNIQUE_CODE_CLEARING` (invoice pertama order) | `SALES_REVENUE`; `PAYMENT_UNIQUE_CODE_INCOME` (invoice pertama order) | R1a |
| P-03 | COGS (handover) | `COGS` | `INVENTORY` (warehouse asal) | R1a |
| P-04 | Refund disetujui sebelum handover | `CUSTOMER_DEPOSIT`; `VAT_OUTPUT` (pembalikan); `SHIPPING_PASS_THROUGH` (S-03, bila berlaku); `UNIQUE_CODE_CLEARING` | `REFUND_PAYABLE` | R1a |
| P-05 | Credit note retur (refund retur disetujui) | `SALES_RETURNS`; `VAT_OUTPUT`; `SHIPPING_EXPENSE_SELLER` (S-04 ongkir asal, S-07 biaya kirim retur) | `REFUND_PAYABLE` | R1b |
| P-06 | Barang retur `RESTOCK`/`QUARANTINE` diterima | `INVENTORY` (warehouse penerima) | `COGS` (unit cost issue asal) | R1b |
| P-07 | Refund dibayar | `REFUND_PAYABLE` | `BANK` | R1a |
| P-08 | Goods receipt | `INVENTORY` | `GRNI` | R1a |
| P-09 | Supplier bill | `GRNI` (baris inventory, harga PO); `PURCHASE_PRICE_VARIANCE` (±); `VAT_INPUT`; akun beban (baris non-inventory); `SHIPPING_PASS_THROUGH` dan/atau `SHIPPING_EXPENSE_SELLER` (baris kurir, 3.1.13.3) | `ACCOUNTS_PAYABLE` | R1a (tagihan kurir); R1b (lainnya) |
| P-10 | Pembayaran supplier | `ACCOUNTS_PAYABLE` | `BANK` | R1a |
| P-11 | Retur ke supplier | `ACCOUNTS_PAYABLE` atau `GRNI`; `PURCHASE_PRICE_VARIANCE` (±) | `INVENTORY`; `VAT_INPUT` (pembalikan) | R1b |
| P-12 | Adjustment/opname masuk | `INVENTORY` | `INVENTORY_ADJUSTMENT` | R1a |
| P-13 | Adjustment/opname keluar | `INVENTORY_ADJUSTMENT` | `INVENTORY` | R1a |
| P-14 | Transfer antar-gudang | 3.1.12.8 | | R1b |
| P-15 | Penutupan titipan ongkir order dengan surplus (S-06) | `SHIPPING_PASS_THROUGH` | `SHIPPING_PASS_THROUGH_SURPLUS` | R1a |
| P-16 | Saldo awal (3.1.16) | Per baris (mis. `INVENTORY`, `BANK`) | Per baris (mis. `ACCOUNTS_PAYABLE`, `CUSTOMER_DEPOSIT`, `GRNI`); selisih ke `OPENING_BALANCE_EQUITY` | R1a |
| P-17 | Landed cost | `INVENTORY` (bagian persediaan); `COGS_LANDED_COST_ADJUSTMENT` | `LANDED_COST_ACCRUAL` atau `ACCOUNTS_PAYABLE` | R2 |
| P-18 | Settlement marketplace | `BANK`; `MARKETPLACE_FEES` | `MARKETPLACE_CLEARING` | R3 |
| P-19 | Payment gateway | `PAYMENT_CLEARING` saat `PAID`; `BANK` saat settlement | Komponen P-01 saat `PAID`; `PAYMENT_CLEARING` saat settlement | R3 |

**Ringkasan jurnal ongkir titipan (ADR-018):**

| # | Peristiwa | Debit | Kredit | Bagian dari |
|---|---|---|---|---|
| S-01 | Porsi ongkir diterima | `BANK` | `SHIPPING_PASS_THROUGH` | P-01 |
| S-02 | Tagihan kurir sampai saldo titipan order | `SHIPPING_PASS_THROUGH` | `ACCOUNTS_PAYABLE` (kurir) | P-09 |
| S-03 | Refund ongkir, order batal sebelum dikirim | `SHIPPING_PASS_THROUGH` | `REFUND_PAYABLE` | P-04 |
| S-04 | Refund ongkir asal setelah dikirim | `SHIPPING_EXPENSE_SELLER` | `REFUND_PAYABLE` | P-05 |
| S-05 | Tagihan kurir melebihi titipan | `SHIPPING_EXPENSE_SELLER` | `ACCOUNTS_PAYABLE` (kurir) | P-09 |
| S-06 | Titipan bersisa setelah semua shipment tertagih | `SHIPPING_PASS_THROUGH` | `SHIPPING_PASS_THROUGH_SURPLUS` | P-15 |
| S-07 | Penggantian biaya kirim retur ke customer | `SHIPPING_EXPENSE_SELLER` | `REFUND_PAYABLE` | P-05 |
| S-08 | Ongkir yang ditanggung penjual (retur, kirim ulang, gagal kirim, free shipping R2) | `SHIPPING_EXPENSE_SELLER` | `ACCOUNTS_PAYABLE` (kurir) | P-09 |

Catatan: semua order v1 prabayar, sehingga P-02 selalu didebit ke `CUSTOMER_DEPOSIT`; `ACCOUNTS_RECEIVABLE` untuk penjualan kredit: R4. Pendapatan diakui bersih setelah diskon.

##### 3.1.15.5 Mapping akun dan control account

- Mapping purpose R1a/R1b: `BANK` (per `cash_bank_account`), `CUSTOMER_DEPOSIT`, `SALES_REVENUE`, `SALES_RETURNS`, `VAT_OUTPUT`, `VAT_INPUT`, `COGS`, `INVENTORY` (default company, override per warehouse), `INVENTORY_IN_TRANSIT`, `INVENTORY_TRANSFER_LOSS`, `INVENTORY_ADJUSTMENT`, `GRNI`, `ACCOUNTS_PAYABLE`, `PURCHASE_PRICE_VARIANCE`, `REFUND_PAYABLE`, `SHIPPING_PASS_THROUGH`, `SHIPPING_EXPENSE_SELLER`, `SHIPPING_PASS_THROUGH_SURPLUS`, `UNIQUE_CODE_CLEARING`, `PAYMENT_UNIQUE_CODE_INCOME`, `PAYMENT_DIFFERENCE`, `OPENING_BALANCE_EQUITY`, `ROUNDING_DIFFERENCE`.
- Mapping dibuat dari COA template (Lampiran B) saat provisioning, divalidasi tipe akunnya, company-scoped, dan berversi. Mapping yang hilang → posting ditolak `ACCOUNT_MAPPING_MISSING`; tidak ada akun suspense otomatis.
- **Control account (ADR-019):** akun yang dipetakan ke `INVENTORY`, `INVENTORY_IN_TRANSIT`, `GRNI`, `CUSTOMER_DEPOSIT`, `ACCOUNTS_PAYABLE`, `REFUND_PAYABLE`, `SHIPPING_PASS_THROUGH`, `UNIQUE_CODE_CLEARING`, dan `ACCOUNTS_RECEIVABLE` [R4]. Jurnal `MANUAL` yang menyentuh akun ini ditolak `CONTROL_ACCOUNT_LOCKED`; koreksi wajib lewat dokumen subledger (adjustment, bill, refund, saldo awal). Satu akun control tidak boleh sekaligus dipetakan ke purpose non-control.
- Akun PPN bukan control account karena penyetoran dan kompensasi PPN dicatat dengan jurnal manual.

##### 3.1.15.6 Invariant jurnal

- Journal entry selalu satu company, seimbang, satu currency (base currency), dan satu periode.
- Posted journal append-only; koreksi lewat reversal tertaut atau jurnal penyesuaian.
- Jurnal `SYSTEM` menyimpan `source_type`, `source_id`, `source_version`, `posting_purpose`, versi kebijakan posting, idempotency key, aktor, `posted_at`, `effective_period_id`, dan correlation ID.
- Unique `(tenant_id, company_id, source_type, source_id, posting_purpose)` mencegah posting ganda.
- Saldo GL setiap control account wajib sama dengan total subledger-nya (inventory, deposit per order/customer, AP per bill, GRNI per receipt, refund per refund, titipan per order, kode unik per order). Pemeriksaan ini ikut rekonsiliasi harian (3.1.12.10).

##### 3.1.15.7 Periode dan currency

- Base currency (default IDR), fiscal year start (default Januari), timezone (default Asia/Jakarta) per company (OD-03). Currency lain ditolak.
- Periode bulanan: `OPEN → CLOSING → CLOSED`. `CLOSING` diaktifkan Finance setelah akhir bulan; selama `CLOSING` hanya posting cut-off (3.1.14.8) dan jurnal manual yang diizinkan. Reopen `CLOSED → OPEN` memerlukan `accounting.period.reopen`, alasan, dan audit (OD-06).
- Period close ditolak bila: ada error posting belum selesai, run rekonsiliasi inventory terakhir setelah posting terakhir periode tidak `PASSED`, ada reversal tertunda, atau trial balance tidak seimbang. Posting ke periode `CLOSED` ditolak `PERIOD_CLOSED`.
- R1a: semua periode `OPEN`; period close mulai R1b.

##### 3.1.15.8 Laporan

R1a: GL, TB, daftar jurnal, buku kas/bank, deposit customer terbuka, titipan ongkir terbuka, AP terbuka, valuasi persediaan. R1b: GRNI terbuka, refund payable terbuka, valuasi vs GL. R2: P&L, Balance Sheet, aging AR/AP.

##### 3.1.15.9 Pembulatan di jurnal

Jurnal memakai nilai transaksi sumber apa adanya. Selisih ≤ 1 unit currency antara penjumlahan baris dan total dokumen diposting ke `ROUNDING_DIFFERENCE`; selisih lebih besar adalah error posting.

##### 3.1.15.10 Integrasi Accurate/Mekari [R3]

Module state, kredensial OAuth/API, mapping akun dan master, sync job, status kesehatan, rekonsiliasi harian. Alur: jurnal internal → outbox (hanya bila modul `ACTIVE`) → worker → adapter → ID dokumen eksternal. Sync idempotent; retry dengan backoff; dead-letter dengan alert; kegagalan tidak pernah mengubah transaksi internal. Kontrak adapter: Bagian 11.

##### 3.1.15.11 Release gate akuntansi

Pengesahan kebijakan posting dan COA template dilakukan **bertahap** (OD-04). Pengesahan internal dicatat **per company** di `company_policy_approvals`; review akuntan dicatat **per versi kebijakan** di `posting_policy_versions.review_status` (`NOT_REVIEWED`, `ACCOUNTANT_REVIEWED`), karena satu versi kebijakan berlaku untuk semua tenant. Di deployment production, checkout dan posting `SYSTEM` pada company yang belum memiliki pengesahan internal untuk versi kebijakan aktif ditolak `POLICY_APPROVAL_REQUIRED`.

| Tahap | Siapa | Syarat | Membuka |
|---|---|---|---|
| **Pengesahan internal** | Owner atau Finance company tenant pertama | Checklist Lampiran C lengkap; test akuntansi R1a di 17.3 lulus; COA template Lampiran B ditinjau | Transaksi nyata R1a untuk company **non-PKP** milik tenant pertama |
| **Review akuntan** (sekali per versi kebijakan, bukan pendampingan rutin) | Akuntan yang ditunjuk pemilik produk | Memeriksa kebijakan posting, COA template, contoh jurnal Lampiran C, dan perilaku WAC pada posting cut-off; hasil dan nama pemeriksa dicatat | Lihat pemicu di bawah |

Review akuntan **wajib selesai sebelum** salah satu pemicu berikut, dan sistem menegakkannya:
1. Aktivasi `tax.vat` pada company mana pun → ditolak `TAX_ACTIVATION_INCOMPLETE` bila versi kebijakan aktif belum `ACCOUNTANT_REVIEWED`. Untuk company PKP, profil pajak juga dikonfirmasi konsultan pajak (OD-11).
2. Provisioning tenant selain tenant pertama → ditolak `POLICY_REVIEW_REQUIRED`, karena kebijakan posting berlaku untuk semua tenant.
3. Laporan keuangan tahunan pertama atau SPT Tahunan → laporan P&L/Balance Sheet [R2] menampilkan banner "Kebijakan posting belum direview akuntan" sampai status `ACCOUNTANT_REVIEWED`; sebelum R2, kewajiban ini dipantau Owner lewat dashboard.

Setiap versi kebijakan baru memerlukan pengesahan internal ulang per company dan review akuntan ulang. Test debit-kredit seluruh peristiwa rilis, reversal, event duplikat, rekonsiliasi control account, dan refund wajib lulus untuk setiap tahap (17.3).

#### 3.1.16 Saldo Awal

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-121 | Dokumen saldo awal per company (stok, AP, GRNI, deposit customer, kas/bank, akun neraca lain) | Must | R1a |
| FR-122 | Impor CSV dengan template per jenis baris | Must | R1a |
| FR-123 | Posting sekali ke tanggal cut-over terhadap `OPENING_BALANCE_EQUITY` | Must | R1a |
| FR-124 | Validasi, pratinjau, dan laporan saldo awal | Must | R1a |

- Dokumen `opening_balances`: `DRAFT → VALIDATED → APPROVED → POSTED`; maksimal satu `POSTED` per company.
- `cut_over_date`: tanggal saldo awal. Posting hanya diizinkan bila company **belum memiliki transaksi operasional** (receipt pembayaran, movement, jurnal `SYSTEM` selain saldo awal). Periode tanggal cut-over wajib `OPEN`.
- Jenis baris:

| Jenis | Isi | Efek |
|---|---|---|
| `STOCK` | Warehouse `PHYSICAL`, SKU, lot [R2], qty, unit cost | Movement `OPENING_IN` + cost ledger; Dr `INVENTORY` |
| `AP_OPEN` | Supplier, nomor bill lama, tanggal, jatuh tempo, sisa | Bill bertipe `OPENING` (tanpa match PO); Cr `ACCOUNTS_PAYABLE` |
| `GRNI_OPEN` | Supplier, referensi penerimaan, nilai | Cr `GRNI`; ditutup oleh bill [R1b] |
| `CUSTOMER_DEPOSIT` | Order yang sudah dibayar di sistem lama tetapi belum dikirim | Order `MANUAL` dibuat dengan metode bayar `OPENING_DEPOSIT` dan langsung `CONFIRMED`; Cr `CUSTOMER_DEPOSIT` |
| `CASH_BANK` | `cash_bank_account`, saldo | Dr/Cr `BANK` |
| `OTHER` | Akun neraca **non-control**, saldo | Dr/Cr akun tersebut |

- Selisih total debit dan kredit diposting ke `OPENING_BALANCE_EQUITY` (P-16).
- Validasi sebelum approval: SKU, warehouse, supplier, dan akun ada; qty > 0; unit cost ≥ 0; akun `OTHER` bukan control account; ringkasan nilai per jenis.
- Posting melalui satu transaksi posting (3.1.12.4) dan memerlukan maker-checker.
- Setelah `POSTED`, koreksi hanya lewat dokumen biasa (adjustment, void bill). Pembalikan seluruh dokumen hanya diizinkan bila belum ada transaksi operasional.
- Template CSV per jenis baris disediakan di UI, dengan contoh dan validasi baris yang menunjukkan nomor baris yang salah.

#### 3.1.17 Notifikasi

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-125 | Modul notifikasi: event → template → channel, idempotent, dengan log pengiriman | Must | R1a |
| FR-126 | Notifikasi email transaksional ke customer | Must | R1a |
| FR-127 | Notifikasi operasional ke admin | Must | R1a |
| FR-128 | Channel WhatsApp | Could | R3 |

- Notifikasi dipicu event outbox; worker merender template (Bahasa Indonesia, variabel dari snapshot) per storefront/company, lalu mengirim lewat channel. Idempotent per `(event_id, template_key, recipient)`; retry dengan backoff; status pengiriman tercatat.
- Hanya notifikasi transaksional di v1; pemasaran di luar scope.
- Domain pengirim wajib SPF, DKIM, dan DMARC. Provider email: OD-15.

| Penerima | Notifikasi minimum |
|---|---|
| Customer | Order ditempatkan + instruksi bayar; pengingat `notifications.payment_reminder_hours_before` (default 3) jam sebelum batas waktu; bukti diterima; pembayaran dikonfirmasi; bukti ditolak (dengan alasan); order kedaluwarsa; late payment dipulihkan atau direfund; resi dikirim; pesanan diterima; status retur; refund dibayar |
| Admin/Finance | Bukti baru; SLA review terlampaui; rasio order kedaluwarsa melonjak; rekonsiliasi gagal; transfer in-transit menua; custom domain gagal verifikasi; sinkronisasi gagal [R3] |

#### 3.1.18 CMS, SEO, dan Customer Care

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-129 | Halaman statis dan artikel blog per storefront (`DRAFT → PUBLISHED → ARCHIVED`) | Must | R1a |
| FR-130 | SEO teknis: metadata, canonical, sitemap, robots, structured data | Must | R1a |
| FR-131 | Redirect 301 otomatis saat slug berubah | Must | R1a |
| FR-132 | Perlakuan produk habis stok dan produk dihapus | Must | R1a |
| FR-133 | Optimasi gambar otomatis (WebP/AVIF, ukuran responsif) dan alt text wajib | Must | R1a |
| FR-134 | Workflow CMS (review, approval, jadwal), content calendar, UI redirect | Should | R2 |
| FR-135 | AI customer care dengan guardrail | Could | R4 |

Aturan SEO rinci: Bagian 15. AI customer care [R4]: RAG hanya atas FAQ, produk, dan kebijakan yang disetujui; lookup order setelah verifikasi identitas; **dilarang** refund, adjustment stok, perubahan harga, posting akuntansi, dan export data oleh AI; eskalasi ke tiket manusia bila confidence rendah.

#### 3.1.19 Analytics & Tracking

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-136 | Data layer browser dengan kamus event baku | Must | R1a |
| FR-137 | Event `purchase` dikirim server-side saat `payment.paid` | Must | R1a |
| FR-138 | Penyimpanan atribusi (UTM, click ID, cookie platform iklan) di order | Must | R1a |
| FR-139 | Consent banner, Consent Mode, dan hashing PII | Must | R1a |
| FR-140 | Properti/pixel terpisah staging dan production dengan prosedur QA | Must | R1a |

Spesifikasi lengkap: Bagian 16.

#### 3.1.20 Manufacturing [R5]

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-141 | BOM, production order, konsumsi material, output, WIP, scrap/yield, traceability, costing | Could | R5 |

Workflow `DRAFT → PLANNED → MATERIALS_RESERVED → RELEASED → IN_PROGRESS → COMPLETED → CLOSED`. Biaya produksi = material (issue WAC) + tenaga kerja langsung + overhead; unit cost = total / qty output baik. Jurnal: konsumsi Dr WIP / Cr Inventory bahan baku; penyelesaian Dr Inventory barang jadi / Cr WIP. Detail disusun sebagai DoR R5.

### 3.2 Non-fungsional

| ID | Kategori | Target terukur |
|---|---|---|
| NFR-001 | Performa API baca | p95 ≤ 500 ms pada 20 request/detik (production) |
| NFR-002 | Performa API tulis | p95 ≤ 800 ms untuk operasi non-batch |
| NFR-003 | Checkout | p95 ≤ 2 detik tanpa latency provider eksternal |
| NFR-004 | Storefront TTFB | p95 ≤ 300 ms untuk HTML dari cache; ≤ 1.200 ms saat cache miss |
| NFR-005 | Core Web Vitals | Di p75 mobile: LCP < 2,5 dtk, INP < 200 ms, CLS < 0,1 |
| NFR-006 | Availability production | 99,5% per bulan selama satu node aplikasi (ADR-020); 99,9% setelah ada redundansi aplikasi |
| NFR-007 | RPO production | ≤ 15 menit (Managed PostgreSQL dengan point-in-time recovery) |
| NFR-008 | RTO production | ≤ 2 jam |
| NFR-009 | Restore drill | Minimal sekali per kuartal, hasil terdokumentasi |
| NFR-010 | Integritas posting | 0 posting ganda stok/finansial (test idempotency + rekonsiliasi) |
| NFR-011 | Isolasi tenant | 100% test negatif isolasi tenant/company lulus |
| NFR-012 | Rekonsiliasi | Run harian per company selesai ≤ 10 menit pada 1 juta movement (berkat checkpoint) |
| NFR-013 | Notifikasi | p95 email terkirim ke provider ≤ 2 menit setelah event |
| NFR-014 | Keamanan | MFA wajib role privileged; tidak ada secret di log/bundle; pen-test sebelum SaaS GA |
| NFR-015 | Retensi log aplikasi | 30 hari; audit log mengikuti retensi data (OD-12) |
| NFR-016 | Aksesibilitas storefront | WCAG 2.1 AA untuk alur katalog → checkout |
| NFR-017 | Dukungan browser | Dua versi mayor terakhir Chrome, Safari (iOS), Firefox, Edge |
| NFR-018 | Lingkungan development | Tanpa SLA; tidak boleh memproses uang atau data customer nyata |

### 3.3 Registry parameter konfigurasi

Hanya parameter berikut yang dapat dikonfigurasi. Field entitas (mis. `pricing_rules.min_margin_rate`, `price_lists.rounding_rule`) diatur di bagian masing-masing.

| Key | Scope | Default | Validasi | Rilis | Bagian |
|---|---|---|---|---|---|
| `tenant.offboarding_export_days` | Tenant | 30 | 7–180 | R1b | 3.1.1.4 |
| `platform.worker_concurrency_per_tenant` | Platform | 5 | 1–50 | R1b | 7.6 |
| `checkout.guest.enabled` | Storefront | `true` | Boolean | R1a | 3.1.3.4 |
| `checkout.guest.max_unpaid_orders` | Storefront | 2 | 1–10 | R1a | 3.1.3.4 |
| `checkout.guest.max_unpaid_orders_per_ip` | Storefront | 5 | 0–50 (0 = tanpa batas) | R1a | 3.1.3.4 |
| `checkout.guest.payment_deadline_hours` | Storefront | 6 | 1–24; ≤ `payments.manual_transfer.deadline_hours` | R1a | 3.1.3.4 |
| `checkout.guest.max_qty_per_sku` | Storefront | 10 | 0–999 (0 = tanpa batas) | R1a | 3.1.3.4 |
| `checkout.guest.captcha` | Storefront | `ADAPTIVE` | `OFF`, `ADAPTIVE`, `ALWAYS` | R1a | 3.1.3.4 |
| `checkout.customer.max_unpaid_orders` | Storefront | 3 | 1–20 | R1a | 3.1.3.4 |
| `fulfillment.warehouse_priority` | Storefront | Warehouse default company | Warehouse `PHYSICAL` sellable milik company | R1a | 3.1.10.2 |
| `payments.manual_transfer.deadline_hours` | Company | 24 | 1–168 | R1a | 3.1.8.3 |
| `payments.manual_transfer.review_sla_hours` | Company | 12 | 1–72 | R1a | 3.1.9.3 |
| `payments.manual_transfer.late_payment_window_days` | Company | 7 | 0–30 | R1a | 3.1.8.3 |
| `payments.manual_transfer.unique_code_mode` | Company | `NONE` | `NONE`, `ADD_1_999` | R1a | 3.1.9.2 |
| `payments.manual_transfer.underpayment_tolerance` | Company | 0 | 0–10.000 (IDR) | R1b | 3.1.9.3 |
| `order.completion_days_after_delivery` | Company | 7 | 0–60 | R1a | 3.1.8.1 |
| `shipping.auto_deliver_days_after_booked` | Company | 7 | 2–30 | R1a | 3.1.10.3 |
| `returns.window_days` | Company | 7 | 0–90 | R1b | 3.1.11.2 |
| `returns.refund_shipping` | Company | `false` | Boolean | R1b | 3.1.11.4 |
| `notifications.payment_reminder_hours_before` | Company | 3 | 0–24 (0 = mati) | R1a | 3.1.17 |
| `tax.vat_rate` | Company | — | > 0; wajib sebelum aktivasi | R1b | 3.1.7.3 |
| `tax.vat_base_ratio` | Company | — | > 0 dan ≤ 1; wajib sebelum aktivasi | R1b | 3.1.7.3 |
| `tax.prices_include_tax` | Company | `true` | Boolean; perubahan memicu job konversi | R1b | 3.1.7.3 |
| `promotion.floor_policy` | Company | `CAP` | `CAP`, `ALLOW_FLAGGED` | R1b | 3.1.6 |
| `inventory.adjustment_requires_approval` | Company | `true` | Boolean | R1a | 3.1.12.1 |
| `inventory.reconciliation.schedule` | Company | Harian 01:00 waktu company | Interval ≤ 24 jam | R1a | 3.1.12.10 |
| `transfer.allow_partial_receipt` | Company | `true` | Boolean | R1b | 3.1.12.9 |
| `transfer.discrepancy_requires_approval` | Company | `true` | Boolean; approver ≠ pelapor kecuali 3.1.2.4 | R1b | 3.1.12.9 |
| `transfer.in_transit_aging_alert_days` | Company | 14 | 1–365 | R1b | 3.1.12.9 |
| `purchasing.over_receipt_tolerance_pct` | Company | 0 | 0–20 | R1a | 3.1.13.1 |
| `accounting.manual_journal_requires_approval` | Company | `true` | Boolean | R1a | 3.1.15.2 |
| `landed_cost.allocation_basis` | Company | `VALUE` | `VALUE`, `QUANTITY`, `WEIGHT` | R2 | 3.1.14.9 |
| `landed_cost.capitalizable_cost_types` | Company | Ongkos angkut pembelian, bea masuk, asuransi pengiriman | Subset jenis biaya sistem | R2 | 3.1.14.9 |

---

## 4. User Stories (benih) <!-- → docs/user-stories.md -->

Story di bawah adalah benih. Kriteria Given/When/Then lengkap hanya ditulis untuk story kunci sebagai contoh pola; sisanya **perlu dilengkapi per modul** sebelum masuk sprint (Definition of Ready 17.5).

| ID | Story | FR |
|---|---|---|
| US-001 | Sebagai operator platform, saya memprovisioning tenant dan company baru tanpa menyentuh database | FR-002 |
| US-002 | Sebagai Owner, saya mengundang user dan memberi role dengan scope company/warehouse | FR-016, FR-017 |
| US-003 | Sebagai Owner, saya memulihkan akses dengan recovery code saat kehilangan perangkat MFA | FR-014 |
| US-004 | Sebagai Tenant Administrator, saya menghubungkan custom domain ke storefront | FR-021, FR-022 |
| US-005 | Sebagai pengunjung, saya mencari produk walau salah ketik | FR-024 |
| US-006 | Sebagai guest, saya checkout tanpa membuat akun | FR-026, FR-027 |
| US-007 | Sebagai customer, saya mengunggah bukti transfer dan melihat status pembayaran | FR-030, FR-065, FR-066 |
| US-008 | Sebagai Finance, saya memverifikasi bukti transfer dan mencatat jumlah yang diterima | FR-066, FR-068, FR-069 |
| US-009 | Sebagai customer yang membayar tepat sebelum batas waktu, order saya tidak hangus walau admin baru memverifikasi besok | FR-060, FR-061 |
| US-010 | Sebagai Warehouse Operator, saya menyerahkan paket ke kurir dan stok, HPP, invoice tercatat otomatis | FR-074, FR-108 |
| US-011 | Sebagai Customer Support, shipment tanpa update otomatis dianggap terkirim sehingga order selesai | FR-077, FR-062 |
| US-012 | Sebagai Finance, saya merefund order yang dibatalkan sebelum dikirim, termasuk ongkir dan kode unik | FR-082, FR-086 |
| US-013 | Sebagai Inventory Manager, saya memposting hasil stock opname dengan approval | FR-091, FR-092 |
| US-014 | Sebagai Inventory Manager, saya memindahkan stok antar-gudang dan melacak barang di jalan | FR-093 |
| US-015 | Sebagai Purchasing, saya menerima barang dari PO dengan satuan dus yang dikonversi ke pcs | FR-099, FR-038 |
| US-016 | Sebagai Finance, saya memasukkan saldo awal stok, utang, dan kas saat go-live | FR-121, FR-122, FR-123 |
| US-017 | Sebagai Finance, saya mencocokkan tagihan kurir dengan titipan ongkir per order | FR-080, FR-100 |
| US-018 | Sebagai Finance, saya mengaktifkan PPN saat company menjadi PKP | FR-052, FR-053 |
| US-019 | Sebagai Finance, saya mengekspor data faktur pajak per bulan | FR-055 |
| US-020 | Sebagai Finance, saya menutup periode setelah rekonsiliasi lulus | FR-115, FR-094 |
| US-021 | Sebagai Marketing, saya melihat penjualan per kampanye iklan berdasarkan pembayaran yang benar-benar masuk | FR-137, FR-138 |
| US-022 | Sebagai Content Editor, saya mengubah slug produk tanpa merusak tautan lama | FR-131 |
| US-023 | Sebagai customer, saya meminta salinan data pribadi saya | FR-032 |
| US-024 | Sebagai Owner, saya meng-export seluruh data company | FR-008 |

**US-009 — Kriteria penerimaan**
- **Given** order `PLACED` dengan batas waktu Sabtu 22:00, **when** customer mengunggah bukti Sabtu 21:30, **then** payment `UNDER_REVIEW` dan job expiry Sabtu 22:01 tidak meng-expire order.
- **Given** payment `UNDER_REVIEW` melewati `review_sla_hours`, **when** SLA terlampaui, **then** Finance menerima alert dan reservasi tetap ditahan.
- **Given** order `EXPIRED` dan stok masih cukup, **when** Finance mencatat receipt dalam jendela late payment, **then** order menjadi `CONFIRMED` dengan alasan `LATE_PAYMENT` dan reservasi dibuat ulang.
- **Given** order `EXPIRED` dan stok tidak cukup, **when** receipt dicatat, **then** order tetap `EXPIRED` dan refund `REQUESTED` sebesar seluruh penerimaan dibuat otomatis.

**US-010 — Kriteria penerimaan**
- **Given** fulfillment `PACKED` untuk 2 unit SKU dengan average cost Rp11.000, **when** Warehouse Operator menekan "Serahkan ke kurir", **then** dalam satu transaksi: reservasi berkurang 2, movement `ISSUE_OUT` −2, cost snapshot Rp22.000, sales invoice, dan jurnal P-02/P-03 terbentuk.
- **Given** kegagalan dipaksa setelah movement dibuat, **when** transaksi gagal, **then** tidak ada movement, invoice, maupun jurnal yang tertinggal, dan aksi dapat diulang dengan idempotency key yang sama.

**US-016 — Kriteria penerimaan**
- **Given** company tanpa transaksi operasional, **when** Finance mengimpor CSV stok 5.000 unit senilai Rp400 juta, AP Rp120 juta, dan bank Rp80 juta lalu dokumen disetujui user lain, **then** inventory, AP, dan bank terposting pada tanggal cut-over dan selisih Rp360 juta masuk `OPENING_BALANCE_EQUITY`.
- **Given** company sudah memiliki satu order dengan receipt, **when** Finance mencoba memposting saldo awal, **then** posting ditolak.

---

## 5. Glossary <!-- → docs/glossary.md -->

| Istilah | Arti | Contoh |
|---|---|---|
| Tenant | Pelanggan platform dan batas isolasi data | Grup usaha "Contoh Group" |
| Company | Badan hukum/entitas pembukuan di dalam tenant | PT A, PT B |
| Storefront | Situs publik satu company | `toko-a.solva.id`, `tokoa.com` |
| SKU | Unit barang yang dijual dan distok | Kopi 250 g varian robusta |
| Base UOM | Satuan dasar stok dan penjualan sebuah SKU | pcs |
| Cost pool | Unit perhitungan average cost `(tenant, company, warehouse, SKU)` | Kopi 250 g di Gudang Jakarta |
| WAC | Weighted Average Cost (Perpetual) | Average cost Rp11.000/unit |
| HPP / COGS | Harga pokok penjualan yang diakui saat handover | 2 unit × Rp11.000 |
| Movement | Baris immutable perubahan quantity | `ISSUE_OUT −2` |
| Reservasi | Stok yang ditahan untuk order belum dikirim | 2 unit untuk order #1001 |
| `IN_TRANSIT` | Virtual warehouse untuk barang yang sedang dipindah antar-gudang | Transfer T-01 |
| Handover | Penyerahan barang ke kurir atau customer; titik goods issue | Paket diambil kurir |
| PO / GR | Purchase order / goods receipt | PO-0001, GR-0001 |
| GRNI | Goods Received Not Invoiced: kewajiban atas barang diterima yang belum ditagih | — |
| Customer deposit | Liabilitas atas pembayaran customer sebelum barang diserahkan | — |
| Titipan ongkir | Ongkir yang diterima dari customer untuk diteruskan ke kurir (pass-through) | Rp20.000 per order |
| Kode unik | Angka 1–999 penanda nominal transfer, bukan bagian tagihan | Rp150.437 |
| Tax point | Saat PPN keluaran terutang; untuk order prabayar = saat pembayaran diverifikasi | — |
| PKP | Pengusaha Kena Pajak | — |
| Control account | Akun GL yang saldonya harus sama dengan subledger dan tidak boleh dijurnal manual | `INVENTORY`, `CUSTOMER_DEPOSIT` |
| Saldo awal | Saldo akun dan stok pada tanggal cut-over | — |
| Periode `CLOSING` | Periode yang sudah berakhir tetapi masih menerima posting cut-off | Januari, diproses 1–5 Februari |
| Late payment | Pembayaran yang dicatat setelah order kedaluwarsa | — |
| `ASSUMED` delivery | Status terkirim berdasarkan asumsi waktu, bukan konfirmasi | 7 hari setelah resi |
| Maker-checker | Pemisahan pembuat dan penyetuju | — |
| Book of record | Catatan akuntansi acuan untuk transaksi asal platform | — |
| Proyeksi | Tabel turunan yang dapat dibangun ulang dari ledger | `inventory_balances` |

---

# BAGIAN B — TEKNIS

## 6. Asumsi, Batasan & Estimasi Kapasitas <!-- → docs/architecture.md -->

### 6.1 Asumsi

| ID | Asumsi | Dampak jika salah |
|---|---|---|
| A-01 | Tenant pertama adalah bisnis pemilik produk, berjalan di deployment SaaS shared | Bila bisnis sendiri butuh deployment terpisah, ADR-020/021 ditinjau |
| A-02 | Pembangun adalah tim agen AI dengan review manusia untuk migration, auth, isolasi, dan posting | Bila tim manusia, urutan dan granularitas tugas dapat dilonggarkan |
| A-03 | Volume tahun pertama: ≤ 300 order/hari, ≤ 5.000 SKU, ≤ 5 warehouse per company, ≤ 20 tenant | Lebih besar → naikkan ukuran droplet/database lebih awal (13.7) |
| A-04 | Bahasa Indonesia saja dan mata uang IDR saja | Multi-bahasa memerlukan hreflang dan struktur URL baru; multi-currency R6 |
| A-05 | Mayoritas pembeli memakai perangkat seluler di Indonesia | Region deployment dan target CWV mobile mengikuti asumsi ini |
| A-06 | Pengiriman sepenuhnya oleh kurir pihak ketiga; tidak ada armada sendiri | Armada sendiri mengubah perlakuan ongkir (ADR-018) |
| A-07 | Company pertama berstatus non-PKP saat R1a. Modul pajak `tax.vat` baru tersedia mulai R1b, sehingga company PKP baru dapat bertransaksi nyata setelah modul itu aktif (keputusan pemilik produk) | Bila PKP sejak awal, R1b harus selesai sebelum go-live |
| A-08 | Transfer manual mendominasi pembayaran tahun pertama | Volume tinggi mempercepat kebutuhan gateway (R3) |
| A-09 | Storefront ≤ 50.000 pageview/hari per deployment, ditambah kunjungan crawler | Lebih besar → CDN untuk HTML dan replika |
| A-10 | Bisnis pemilik belum memakai Accurate/Mekari saat go-live | Bila sudah, R3 akuntansi dipercepat dan aturan 3.1.15.1 dipakai |

### 6.2 Batasan

- Stack ditetapkan (ADR-007, ADR-015); perubahan memerlukan ADR.
- Development memakai droplet DigitalOcean 1 vCPU / 1 GB / 25 GB yang sudah ada; production memakai topologi opsi A (ADR-020).
- Agen AI tidak mendapat akses production (12.7).

### 6.3 Estimasi kapasitas

| Besaran | Perhitungan | Hasil |
|---|---|---|
| Order puncak | 300 order/hari × 15% di jam tersibuk | ≈ 45 order/jam ≈ 0,0125 order/detik |
| Request storefront | 50.000 pageview/hari ÷ 86.400 × faktor puncak 5 | ≈ 3 request/detik; crawler sesaat hingga 10 request/detik |
| Request admin/API | 20 user aktif × 1 request/3 detik | ≈ 7 request/detik |
| Pertumbuhan data/tahun | 110.000 order, ±330.000 order line, ±500.000 movement, ±2 juta journal line | Beberapa GB termasuk index |
| Bukti transfer | 110.000 file × ±300 KB | ±33 GB/tahun di object storage |

Kesimpulan: satu droplet 2 GB untuk app + worker dan Managed PostgreSQL terkecil cukup untuk tahun pertama selama HTML storefront di-cache (7.8). Ambang naik kelas: CPU rata-rata > 60% atau memori > 80% selama 7 hari.

---

## 7. Arsitektur <!-- → docs/architecture.md -->

### 7.1 Gaya arsitektur

Modular monolith (ADR-001) dengan background worker dan transactional outbox. Storefront publik adalah aplikasi SSR terpisah (ADR-015) yang memanggil application service yang sama lewat tRPC. Evolusi: modul dengan beban atau tim terpisah (mis. storefront rendering, integrasi marketplace) dapat diekstraksi menjadi service bila p95 atau biaya deploy melanggar NFR, karena batas modul dan event sudah eksplisit.

### 7.2 Diagram konteks

```mermaid
flowchart LR
  Customer["Customer / Guest"] --> SF["Storefront Solva"]
  Staff["Staf tenant"] --> ADM["Admin Solva"]
  Op["Operator platform"] --> CON["Platform console"]
  subgraph Solva["Platform Solva"]
    SF
    ADM
    CON
  end
  Solva --> Email["Provider email"]
  Solva --> Ads["GA4 / Meta / TikTok (server-side)"]
  Solva --> RO["RajaOngkir (R3)"]
  Solva --> PG["Payment gateway (R3)"]
  Solva --> ACC["Accurate / Mekari (R3)"]
  Solva --> MP["Marketplace (R3)"]
  Finance["Finance"] --> DJP["Sistem pajak DJP (impor manual)"]
  Solva -. "file ekspor faktur" .-> Finance
```

### 7.3 Diagram container

```mermaid
flowchart TB
  subgraph Edge["Edge"]
    CADDY["Caddy: reverse proxy + TLS on-demand"]
    CDN["CDN untuk aset statis dan gambar"]
  end
  subgraph App["Droplet aplikasi"]
    SFAPP["apps/storefront (React Router v7 framework mode, SSR)"]
    WEB["apps/web (Admin SPA + platform console, Vite)"]
    API["apps/server (tRPC + HTTP routes)"]
    WRK["apps/worker (BullMQ, outbox relay, jobs)"]
    REDIS["Redis"]
  end
  DB[("Managed PostgreSQL")]
  S3[("Object storage (Spaces)")]
  CADDY --> SFAPP
  CADDY --> WEB
  CADDY --> API
  SFAPP --> API
  WEB --> API
  API --> DB
  WRK --> DB
  API --> REDIS
  WRK --> REDIS
  API --> S3
  WRK --> S3
  CDN --> S3
```

### 7.4 Modul

| Modul | Tanggung jawab | Data yang dimiliki | Boleh memanggil |
|---|---|---|---|
| Platform | Tenant, paket, entitlement, provisioning, domain registry, modul, parameter | `tenants`, `plans`, `storefront_domains`, `module_settings`, `config_parameters` | Identity, Accounting (provisioning), Inventory (provisioning) |
| Identity | User, membership, role, session, MFA | `users`, `*_memberships`, `roles` | Platform |
| Catalog | Produk, SKU, UOM, media | `products`, `skus` | — |
| Pricing & Promotion | Price list, kalkulator, voucher | `price_lists`, `vouchers` | Catalog, Costing (baca cost basis) |
| Tax | Mesin pajak, profil, tax point, ekspor faktur | `company_tax_profiles`, `tax_point_entries` | — |
| Storefront & Customer | Resolver domain, cart, akun customer, batas checkout | `storefronts`, `customer_accounts`, `carts` | Catalog, Pricing, Inventory, Order |
| Order | Order, state machine, expiry, late payment | `orders`, `order_lines` | Pricing, Tax, Inventory, Payment |
| Payment | Payment, receipt, bukti, impor mutasi, refund | `payments`, `refunds`, `bank_statement_*` | Order, Tax, Accounting |
| Fulfillment | Fulfillment, shipment, titipan ongkir | `fulfillments`, `shipments`, `shipping_pass_through_entries` | Inventory, Costing, Accounting |
| Returns | Return request, credit note | `return_requests`, `sales_credit_notes` | Inventory, Payment, Accounting |
| Inventory | Movement, balance, reservasi, transfer, rekonsiliasi | Bagian 9.6 | Costing, Accounting |
| Purchasing | Supplier, PO, GR, bill, pembayaran supplier | `suppliers`, `purchase_orders`, `supplier_bills` | Inventory, Costing, Accounting |
| Costing | Cost pool, cost ledger, snapshot | `inventory_cost_*`, `cost_snapshots` | — |
| Accounting | COA, mapping, jurnal, periode, saldo awal | `accounts`, `journal_*`, `opening_balances` | — |
| Notifications | Template, pengiriman, log | `notification_*` | — |
| CMS & SEO | Konten, redirect, sitemap | `content_items`, `redirects` | Catalog |
| Analytics | Atribusi, consent, pengiriman server-side | `order_attributions`, `analytics_deliveries` | — |

Modul dilarang query tabel modul lain secara langsung; gunakan application service modul pemilik atau event. Satu transaksi database boleh mencakup beberapa modul melalui unit-of-work (mis. posting inventory + jurnal). Panggilan provider eksternal di dalam transaksi database dilarang.

### 7.5 Sumber kebenaran dan alur antar-channel

| Data | Sumber kebenaran | Channel lain |
|---|---|---|
| Stok | `inventory_movements` (proyeksi `inventory_balances`) | Marketplace [R3] menerima stok tersedia lewat sync; order marketplace mereservasi di platform |
| Harga | Price list aktif per channel | Marketplace menerima harga yang disetujui [R3] |
| Pesanan | `orders` platform | Order marketplace diimpor sebagai order channel `MARKETPLACE` [R3] |
| Nilai persediaan & HPP | `inventory_cost_ledger` | Accurate/Mekari menerima jurnal [R3] |

Kegagalan sinkronisasi tidak pernah mengubah data sumber; ia masuk antrean retry dan dead-letter dengan alert.

```mermaid
sequenceDiagram
  participant C as Customer
  participant SF as Storefront
  participant API as Server
  participant DB as PostgreSQL
  participant W as Worker
  participant F as Finance
  C->>SF: Checkout
  SF->>API: order.checkout (idempotencyKey)
  API->>DB: TX: order PLACED + reservasi + outbox
  API-->>C: Instruksi bayar
  W->>C: Email instruksi bayar
  C->>API: Unggah bukti
  API->>DB: payment UNDER_REVIEW + outbox
  W->>F: Notifikasi bukti baru
  F->>API: payment.recordReceipt
  API->>DB: TX: receipt + tax point + jurnal P-01 + order CONFIRMED + outbox
  W->>W: purchase server-side (GA4/Meta/TikTok)
  F->>API: fulfillment.handOver
  API->>DB: TX: ISSUE_OUT + cost snapshot + invoice + jurnal P-02/P-03
```

### 7.6 Multi-tenancy dan isolasi

- Setiap tabel bisnis memiliki `tenant_id`; tabel transaksi dan ledger juga `company_id`.
- FK ke tabel company-scoped memakai pasangan komposit `(tenant_id, company_id, …)`, **apa pun scope tabel asalnya** (termasuk tabel platform seperti `storefront_domains`).
- Unique key company-level `(tenant_id, company_id, business_key)`; tenant-level `(tenant_id, business_key)`.
- RLS PostgreSQL aktif pada tabel bisnis sebagai defense-in-depth; context di-set per transaksi dengan `SET LOCAL`.
- Repository dilarang query tanpa filter tenant; test otomatis memeriksa seluruh repository dan procedure.
- Isolasi beban [R1b]: rate limit API per tenant; `platform.worker_concurrency_per_tenant`; `statement_timeout` 30 detik untuk OLTP; laporan berat sebagai job dengan timeout 120 detik.

### 7.7 Event dan background job

#### 7.7.1 Envelope

```json
{
  "event_id": "uuid",
  "event_type": "payment.paid",
  "event_version": 1,
  "tenant_id": "uuid",
  "company_id": "uuid | null",
  "occurred_at": "ISO-8601",
  "recorded_at": "ISO-8601",
  "correlation_id": "uuid",
  "causation_id": "uuid | null",
  "source_type": "string",
  "source_id": "uuid",
  "payload": {}
}
```

Satu-satunya format event internal. Payload tidak memuat secret atau data pribadi melebihi kebutuhan consumer.

#### 7.7.2 Pengiriman

Outbox ditulis dalam transaksi yang sama dengan perubahan domain. Delivery at-least-once; consumer idempotent dan mencatat `event_id` di `inbox_processed_events`. Retry exponential backoff + jitter; dead-letter dengan alert; replay manual memerlukan permission dan diaudit. Kegagalan consumer tidak membatalkan transaksi sumber.

#### 7.7.3 Katalog event

| Domain | Event |
|---|---|
| Platform | `tenant.provisioned`, `tenant.status_changed`, `company.provisioned`, `module.state_changed`, `config.parameter_changed`, `storefront_domain.status_changed` |
| Katalog/Pricing | `product.created`, `product.updated`, `product.slug_changed`, `price_list.activated`, `price.change_requested` [R2], `price.change_approved` [R2], `price_list.published` [R3] |
| Order | `order.placed`, `order.confirmed`, `order.lines_cancelled`, `order.cancelled`, `order.expired`, `order.late_payment_restored`, `order.fulfilled`, `order.completed` |
| Pembayaran | `payment.proof_uploaded`, `payment.receipt_recorded`, `payment.proof_rejected`, `payment.paid`, `payment.expired`, `payment.review_sla_breached`, `bank_statement.imported` [R1b] |
| Pajak | `tax.vat_activated`, `tax.vat_deactivated`, `tax.point_recorded` |
| Fulfillment | `fulfillment.handed_over`, `shipment.booked`, `shipment.status_changed`, `shipment.delivered_assumed`, `shipping_pass_through.closed` [R1b] |
| Retur | `return.requested`, `return.inspected`, `refund.approved`, `refund.paid` |
| Inventory | 7.7.5, ditambah `inventory.receipt.posted`, `inventory.issue.posted`, `inventory.adjustment.posted`, `inventory.stock_count.posted`, `inventory.reserved`, `inventory.reservation_released` |
| Costing | `inventory.cost.updated` |
| Purchasing | `purchase_order.approved`, `goods_receipt.posted`, `supplier_bill.posted`, `supplier_payment.recorded` |
| Akuntansi | `opening_balance.posted`, `journal.posted`, `journal.reversed`, `period.closing_started`, `period.closed`, `period.reopened`, `accounting.sync_succeeded` [R3], `accounting.sync_failed` [R3] |
| Lainnya | `content.published`, `export.completed`, `notification.sent`, `notification.failed` |

#### 7.7.4 Job terjadwal

| Job | Jadwal | Bagian |
|---|---|---|
| Expiry order belum bayar | Setiap menit | 3.1.8.3 |
| Alert SLA review pembayaran | Setiap 15 menit | 3.1.9.3 |
| Pengingat batas waktu bayar | Setiap 15 menit | 3.1.17 |
| `DELIVERED` berbasis asumsi | Setiap jam | 3.1.10.3 |
| Penyelesaian order | Setiap jam | 3.1.8.1 |
| Rekonsiliasi inventory dan control account | `inventory.reconciliation.schedule` | 3.1.12.10 |
| Alert transfer menua [R1b] | Harian | 3.1.12.9 |
| Verifikasi ulang custom domain | Harian | 3.1.3.1 |
| Alert rasio order kedaluwarsa | Setiap jam | 3.1.3.4 |
| Rekonsiliasi sinkronisasi akuntansi [R3] | Harian | 3.1.15.10 |
| Penandaan kuota order [R1b] | Harian | 3.1.1.6 |

#### 7.7.5 Event

Semua event ditulis ke outbox dalam transaksi posting yang sama dan memakai envelope 7.7.1.

| Event | Kapan | Payload minimum |
|---|---|---|
| `inventory.transfer.dispatched` | Dispatch diposting | `transferId`, `postingId`, `sourceWarehouseId`, `lines[{lineId, skuId, lotId, qty, value}]` |
| `inventory.transfer.received` | Receipt diposting | `transferId`, `postingId`, `destinationWarehouseId`, `lines[...]`, `isPartial` |
| `inventory.transfer.discrepancy_posted` | Discrepancy disetujui | `transferId`, `postingId`, `lines[{..., reason}]` |
| `inventory.transfer.recalled` | Recall diposting | `transferId`, `postingId`, `lines[...]` |
| `inventory.transfer.completed` | Status menjadi `COMPLETED` | `transferId` |
| `inventory.cost.updated` | Average cost pool fisik berubah | `warehouseId`, `skuId`, `averageCostBefore`, `averageCostAfter` (tidak diterbitkan untuk pool `IN_TRANSIT`) |
| `inventory.reconciliation.completed` / `.failed` | Run selesai | `runId`, `status`, `exceptionCount` |
| `inventory.projection.rebuilt` | Rebuild selesai | `warehouseId`, `skuId`, `before`, `after` |

Consumer wajib idempotent berdasarkan `event_id`.


### 7.8 Rendering storefront dan cache (ADR-015)

- `apps/storefront` memakai **React Router v7 framework mode** (berbasis Vite) untuk SSR, routing, data loading, manajemen `<head>`/JSON-LD, dan hydration. Admin tetap SPA Vite di `apps/web`. Versi dan API framework dicek ke dokumentasi resmi saat implementasi.
- SSG tidak dipakai karena konten tenant berubah kapan saja.
- **Cache HTML:** di dalam `apps/storefront`, per `Host` + path + query kanonis, TTL 60 detik dengan stale-while-revalidate 10 menit, disimpan di Redis. Invalidasi oleh event `product.updated`, `product.slug_changed`, `price_list.activated`, `content.published`, dan `storefront_domain.status_changed`.
- **Data volatil** (harga final per customer, stok tersedia, isi cart) diambil di klien dari endpoint tanpa cache setelah halaman dimuat. HTML awal tetap memuat nama, harga list, dan status ketersediaan untuk SEO (Bagian 15).
- **TLS custom domain:** Caddy dengan on-demand TLS. Sebelum menerbitkan sertifikat, Caddy memanggil endpoint internal `ask` yang hanya mengizinkan domain berstatus `VERIFIED` atau `ACTIVE`.
- Aset statis ber-hash dan gambar dilayani lewat CDN di depan object storage (13.6).

---

## 8. Keputusan Arsitektur <!-- → docs/adr/NNNN-judul.md -->

Setiap ADR: Status · Konteks · Keputusan · Alternatif ditolak · Konsekuensi · Rujukan. ADR yang digantikan tetap tercantum agar alasannya terbaca.

**ADR-001: Modular monolith** — Diterima · Konteks: konsistensi transaksi order–stok–ledger, tim kecil/agen AI. · Keputusan: satu deployable backend dengan batas modul tegas + worker. · Ditolak: microservices (biaya operasional dan konsistensi terdistribusi). · Konsekuensi: deploy sederhana; ekstraksi service mungkin nanti lewat event yang sudah ada. · FR-001, NFR-010.

**ADR-002: Book of record internal** — Diterima · Konteks: platform harus berjalan tanpa software akuntansi eksternal. · Keputusan: Accounting Basic adalah book of record untuk transaksi asal platform; provider eksternal hanya tujuan sinkronisasi. · Ditolak: Accurate/Mekari sebagai ledger utama (ketergantungan provider, tidak ada jurnal saat provider mati). · Konsekuensi: koreksi selalu di platform. · FR-111, FR-118.

**ADR-003: Transfer manual sebagai metode default** — Diterima · Konteks: biaya gateway dan kebiasaan pasar. · Keputusan: transfer manual dengan verifikasi admin; gateway opsional R3. · Ditolak: gateway wajib (biaya dan onboarding). · Konsekuensi: butuh SLA review, late payment, dan impor mutasi. · FR-065, FR-073.

**ADR-004: Pengiriman lewat adapter berkapabilitas** — Diterima · Keputusan: pickup/flat rate default; provider lewat `ShippingAdapter` dengan capability flag. · Ditolak: integrasi RajaOngkir langsung di domain. · FR-078, FR-081.

**ADR-005: Maksimal satu provider akuntansi eksternal per company** — Diterima · Ditolak: sinkronisasi multi-provider (risiko jurnal ganda). · FR-118.

**ADR-006: tRPC internal, REST publik** — Diterima · Keputusan: tRPC untuk first-party; REST + OpenAPI untuk partner [R3]; HTTP route untuk webhook/OAuth/health. · Ditolak: REST untuk semua (duplikasi tipe), GraphQL (kompleksitas otorisasi per field). · Bagian 10.

**ADR-007: Vite + React + Drizzle + PostgreSQL ≥ 15 + Redis/BullMQ** — Diterima sebagian; **rendering storefront digantikan oleh ADR-015**. Admin tetap SPA Vite. · Ditolak: ORM lain (Drizzle dipilih karena schema-as-code TypeScript yang eksplisit).

**ADR-008: Tenancy `tenant → company` dengan composite FK dan RLS** — Diterima · Ditolak: schema-per-tenant dan database-per-tenant sejak awal (migrasi ribuan schema, biaya). · Konsekuensi: lint schema wajib (9.8). · FR-001, NFR-011.

**ADR-009: Satu sumber quantity** — Diterima · Keputusan: `inventory_movements` satu-satunya sumber; cost balance tanpa quantity. · Ditolak: quantity disimpan independen di dua tabel. · FR-089.

**ADR-010: Pessimistic locking untuk posting** — Diterima · Keputusan: `SELECT … FOR UPDATE` dengan urutan kunci `(warehouse_id, sku_id)`. · Ditolak: optimistic versioning (retry storm saat flash sale, sulit menjaga WAC deterministik). · FR-089, FR-090, NFR-010.

**ADR-011: Aritmetika desimal** — Diterima · Keputusan: `NUMERIC` + library desimal `ROUND_HALF_UP`. · Ditolak: integer minor unit (unit cost butuh 8 desimal), float. · FR-104.

**ADR-012: Storefront milik satu company, konteks dari domain** — Diterima · Ditolak: konteks dari path/payload (risiko salah company). · FR-021.

**ADR-013: Pendapatan dan COGS diakui saat handover** — Diterima; **pengakuan PPN diatur ADR-016**. · Ditolak: pengakuan saat pembayaran (barang belum diserahkan). · FR-074, FR-108.

**ADR-014: Larangan backdating posting inventory** — **Digantikan oleh ADR-017.**

**ADR-015: Storefront SSR dengan framework mapan dan cache HTML** — Diterima · Konteks: DA-010; SSR Vite buatan sendiri terlalu berat untuk tim agen. · Keputusan: `apps/storefront` dengan React Router v7 framework mode, cache HTML per host+path di Redis, data volatil di klien, Caddy on-demand TLS. · Ditolak: SSR Vite kustom (banyak kode infrastruktur), SSG (rebuild per perubahan tenant), Next.js (mengganti stack lebih luas dari yang perlu). · Konsekuensi: dua aplikasi frontend; event invalidasi cache wajib. · FR-023, NFR-004, NFR-005.

**ADR-016: PPN modular dengan tax point saat pembayaran** — Diterima · Konteks: DA-003; semua order prabayar. · Keputusan: mesin pajak inti + modul per jenis pajak; PPN keluaran diakui saat receipt diverifikasi dengan alokasi proporsional; invoice hanya memindahkan deposit. · Ditolak: PPN saat handover (salah masa pajak), pajak sebagai parameter non-modul (tidak ada aturan aktivasi). · Konsekuensi: `tax_point_entries` menjadi dasar ekspor faktur; perlu konfirmasi konsultan (OD-11). · FR-051–FR-055.

**ADR-017: Tanggal posting dengan dua pengecualian sempit** — Diterima, menggantikan ADR-014 · Konteks: DA-002 dan DA-007. · Keputusan: backdating dilarang kecuali saldo awal (tanggal cut-over) dan posting cut-off ke periode `CLOSING`; WAC menurut urutan posting. · Ditolak: backdating bebas dengan rekalkulasi WAC (kompleks dan rawan), larangan mutlak (opname akhir tahun jatuh di tahun berikutnya). · FR-107, FR-123.

**ADR-018: Ongkir sebagai titipan pass-through** — Diterima · Konteks: pengiriman oleh kurir pihak ketiga, ongkir ditagihkan sesuai tarif kurir (A-06). · Keputusan: ongkir dicatat sebagai liabilitas titipan, bukan pendapatan; bagian yang ditanggung penjual menjadi beban. Rujukan standar: PSAK 115 Pendapatan dari Kontrak dengan Pelanggan (dahulu PSAK 72). · Ditolak: ongkir sebagai pendapatan (prinsipal) dan beban terpisah. · Konsekuensi: tarif flat diizinkan dengan selisih ke S-05/S-06 (keputusan pemilik produk); penilaian agen/prinsipal ikut review akuntan (3.1.15.11). · FR-079, FR-080.

**ADR-019: Control account** — Diterima · Konteks: DA-006. · Keputusan: akun subledger menolak jurnal manual. · Ditolak: jurnal manual bebas dengan rekonsiliasi toleran. · Konsekuensi: koreksi hanya lewat dokumen subledger. · FR-113.

**ADR-020: Topologi deployment** — Diterima · Konteks: DA-016; droplet 1 GB yang ada tidak cukup untuk production. · Keputusan: development memakai droplet 1 GB yang ada (all-in-one, tanpa uang nyata); production memakai droplet 2 GB untuk app/worker/Redis + Managed PostgreSQL + object storage, region Singapura. · Ditolak: satu droplet 4 GB all-in-one (tim menjadi DBA, backup bergantung pada disk yang sama), Kubernetes (berlebihan). · Konsekuensi: availability jujur 99,5%. · NFR-006–NFR-009.

**ADR-021: Rilis R1a/R1b dan penundaan mode dedicated/self-hosted** — Diterima · Konteks: DA-011. · Keputusan: R1a berisi kemampuan berjualan, R1b back-office; dedicated, self-hosted, dan migration runner multi-database ke R6. · Ditolak: seluruh back-office sebelum penjualan pertama; tiga mode deployment sejak R0. · Konsekuensi: retur pasca-handover dan bill supplier ditangani di luar platform selama R1a.

**ADR-022: Konversi purchase dikirim server-side saat pembayaran terverifikasi** — Diterima · Konteks: DA-012; transfer manual. · Ditolak: event purchase dari halaman terima kasih (menghitung order yang tidak dibayar). · FR-137.

**ADR-023: Pencarian PostgreSQL FTS `simple` + `unaccent` + `pg_trgm`** — Diterima · Konteks: DA-021. · Ditolak: konfigurasi `english` (stemming salah), Meilisearch sejak awal (komponen tambahan). · Konsekuensi: Meilisearch dipertimbangkan bila katalog > 50.000 SKU. · FR-024.

**ADR-024: Kode unik sebagai alat bantu pencocokan, bukan tagihan** — Diterima · Konteks: DA-004 dan keputusan pemilik produk. · Keputusan: mode `NONE` memakai bukti transfer sebagai satu-satunya sumber; mode `ADD_1_999` memakai mutasi; kode dicatat di clearing dan dikembalikan saat batal. · Ditolak: kode sebagai bagian tagihan (order macet saat customer lupa kode). · FR-066, FR-067.

**ADR-025: Rekonsiliasi berbasis checkpoint** — Diterima · Konteks: DA-019. · Keputusan: snapshot saldo per pool di akhir periode tertutup; run harian hanya menjumlah sejak checkpoint. · Ditolak: penjumlahan seluruh histori setiap malam. · FR-094, NFR-012.

---

## 9. Model Data <!-- → docs/data-model.md -->

### 9.1 Konvensi

- Primary key UUIDv7. Kolom wajib tabel bisnis: `id`, `tenant_id`, `created_at`, `updated_at`; tabel transaksi/ledger juga `company_id` dan `created_by` (nullable untuk system actor).
- Uang `NUMERIC(19,4)`; unit cost/average cost `NUMERIC(24,8)`; quantity `NUMERIC(20,6)`; rate `NUMERIC(12,8)`. Float/double dilarang.
- Waktu `timestamptz`; timezone tampilan dari company.
- Status `TEXT` dengan `CHECK`; perubahan daftar nilai lewat migration.
- Soft delete hanya untuk master data (produk, supplier, customer, kategori, konten). Dilarang untuk ledger, jurnal, movement, payment event, outbox, audit log, dan `tax_point_entries`.
- Index tenant/company pada semua jalur query; index `(status, created_at)`, referensi eksternal, `expires_at`, dan `(tenant_id, company_id, warehouse_id, sku_id, id)` pada kedua ledger inventory.

### 9.2 ERD inti

```mermaid
erDiagram
  TENANTS ||--o{ COMPANIES : memiliki
  COMPANIES ||--o{ STOREFRONTS : memiliki
  STOREFRONTS ||--o{ STOREFRONT_DOMAINS : "dilayani di"
  COMPANIES ||--o{ CUSTOMER_ACCOUNTS : memiliki
  COMPANIES ||--o{ WAREHOUSES : memiliki
  COMPANIES ||--o{ SKUS : memiliki
  CUSTOMER_ACCOUNTS ||--o{ ORDERS : membuat
  ORDERS ||--|{ ORDER_LINES : berisi
  ORDERS ||--|| PAYMENTS : dibayar
  PAYMENTS ||--o{ PAYMENT_RECEIPTS : menerima
  PAYMENT_RECEIPTS ||--o{ TAX_POINT_ENTRIES : menghasilkan
  ORDERS ||--o{ FULFILLMENTS : dipenuhi
  FULFILLMENTS ||--o{ SHIPMENTS : dikirim
  ORDERS ||--o{ SHIPPING_PASS_THROUGH_ENTRIES : "titipan ongkir"
  ORDER_LINES ||--o{ INVENTORY_RESERVATIONS : menahan
  WAREHOUSES ||--o{ INVENTORY_BALANCES : proyeksi
  INVENTORY_POSTINGS ||--|{ INVENTORY_MOVEMENTS : menulis
  INVENTORY_MOVEMENTS ||--o| INVENTORY_COST_LEDGER : dinilai
  INVENTORY_POSTINGS ||--o| JOURNAL_ENTRIES : menjurnal
  JOURNAL_ENTRIES ||--|{ JOURNAL_LINES : berisi
```

### 9.3 Katalog tabel

| Modul | Tabel | Scope |
|---|---|---|
| Platform | `tenants`, `plans`, `tenant_entitlements`, `platform_role_assignments`, `support_access_grants`, `break_glass_events`, `platform_databases` [R6], `storefront_domains` | Platform |
| Identity | `users`, `user_credentials`, `mfa_recovery_codes`, `sessions`, `tenant_memberships`, `company_memberships`, `roles`, `role_permissions`, `role_assignments` | Platform/Tenant |
| Organisasi | `companies`, `branches`, `business_units` [R4], `channels`, `storefronts`, `module_settings`, `config_parameters`, `document_sequences` | Tenant/Company |
| Katalog | `products`, `product_variants`, `skus`, `sku_barcodes`, `categories`, `brands`, `product_media`, `uoms` | Company |
| Pricing/Promosi | `price_lists`, `price_list_items`, `pricing_rules`, `price_change_requests` [R2], `customer_groups` [R2], `promotions`, `promotion_rules`, `vouchers`, `voucher_redemptions` | Company |
| Pajak | `company_tax_profiles`, `company_tax_profile_history`, `tax_point_entries`, `tax_exports` | Company |
| Customer | `customer_accounts`, `customer_credentials`, `customer_addresses`, `carts`, `cart_lines`, `checkout_identity_counters`, `data_subject_requests` | Company |
| Order | `orders`, `order_lines`, `order_status_history`, `order_promotions`, `order_attributions` | Company |
| Pembayaran | `payments`, `payment_receipts`, `payment_proofs`, `payment_events`, `bank_statement_imports`, `bank_statement_lines`, `refunds` | Company |
| Fulfillment | `fulfillments`, `fulfillment_lines`, `shipping_methods`, `shipping_quotes`, `shipments`, `shipment_lines`, `shipment_events`, `shipping_pass_through_entries` | Company |
| Retur | `return_requests`, `return_lines`, `sales_credit_notes` | Company |
| Inventory & costing | 9.6, ditambah `warehouse_locations`, `inventory_lots` [R2], `stock_counts`, `stock_count_lines`, `inventory_reservations`, `cost_snapshots`, `landed_costs` [R2], `landed_cost_allocations` [R2] | Company |
| Purchasing | `suppliers`, `purchase_orders`, `purchase_order_lines`, `goods_receipts`, `goods_receipt_lines`, `supplier_bills`, `supplier_bill_lines`, `supplier_payments`, `supplier_returns`, `supplier_return_lines` | Company |
| Akuntansi | `accounts`, `account_mappings`, `accounting_periods`, `journal_entries`, `journal_lines`, `cash_bank_accounts`, `sales_invoices`, `sales_invoice_lines`, `posting_policy_versions`, `opening_balances`, `opening_balance_lines` | Company |
| Notifikasi | `notification_templates`, `notification_deliveries` | Company |
| CMS & SEO | `content_items`, `content_revisions`, `media_assets`, `media_renditions`, `redirects` | Company |
| Analytics | `consent_records`, `analytics_deliveries` | Company |
| Integrasi | `integration_connections`, `integration_external_ids`, `accounting_sync_jobs` [R3] | Company |
| Infrastruktur | `outbox_events`, `inbox_processed_events`, `idempotency_records`, `job_runs`, `audit_logs`, `export_jobs` | Tenant/Company |
| Manufacturing [R5] | `bom_headers`, `bom_components`, `production_orders`, `production_material_consumptions`, `production_output_lots` | Company |

### 9.4 Tabel organisasi dan storefront

```text
tenants(
  id PK, slug UNIQUE, name, plan_id FK,
  status CHECK (status IN ('PROVISIONING','ACTIVE','SUSPENDED','OFFBOARDING','CLOSED')),
  deployment_mode CHECK (deployment_mode IN ('SAAS_SHARED','SAAS_DEDICATED','SELF_HOSTED')) DEFAULT 'SAAS_SHARED',
  created_at, updated_at
)

companies(
  id PK, tenant_id FK, legal_name, display_name, registration_no NULL, tax_id NULL,
  base_currency CHAR(3) NOT NULL DEFAULT 'IDR', timezone NOT NULL DEFAULT 'Asia/Jakarta',
  fiscal_year_start_month SMALLINT NOT NULL DEFAULT 1, cut_over_date DATE NULL, status,
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, legal_name)
)

company_memberships(
  id PK, tenant_id, company_id, user_id, status,
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  UNIQUE (tenant_id, company_id, user_id)
)

storefronts(
  id PK, tenant_id, company_id, channel_id, name, status,
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id),
  UNIQUE (tenant_id, company_id, id)
)

storefront_domains(
  id PK, tenant_id, company_id, storefront_id,
  domain TEXT NOT NULL UNIQUE,                       -- unik global, lower-case
  domain_type CHECK (domain_type IN ('PLATFORM_SUBDOMAIN','CUSTOM')),
  status CHECK (status IN ('PENDING_VERIFICATION','VERIFIED','ACTIVE','FAILED','DISABLED')),
  is_primary BOOLEAN NOT NULL DEFAULT false, verified_at NULL, activated_at NULL,
  FOREIGN KEY (tenant_id, company_id, storefront_id)
    REFERENCES storefronts(tenant_id, company_id, id),
  UNIQUE (storefront_id) WHERE is_primary                   -- partial unique index
)

module_settings(
  id PK, tenant_id, company_id NULL, module_key, state, config JSONB, updated_by, updated_at,
  UNIQUE (tenant_id, company_id, module_key) NULLS NOT DISTINCT
)
```

Resolver storefront membaca tenant/company dari `storefronts` lewat FK di atas, bukan dari kolom `storefront_domains`.

### 9.5 Unique key utama

- `skus (tenant_id, company_id, sku_code)`; `orders (tenant_id, company_id, order_number)`.
- `journal_entries (tenant_id, company_id, journal_number)` dan source posting key (3.1.15.6).
- `supplier_bills (tenant_id, company_id, supplier_id, bill_number)`.
- `customer_accounts (tenant_id, company_id, email_normalized)`.
- `idempotency_records (tenant_id, operation, idempotency_key)`.
- `integration_external_ids (tenant_id, company_id, provider, external_object_type, external_id)`.
- `price_list_items`: exclusion constraint rentang efektif.
- `opening_balances`: satu baris `POSTED` per `(tenant_id, company_id)` (partial unique index).
- `payment_proofs (tenant_id, company_id, sha256)` non-unik dengan index untuk deteksi duplikat.
- `bank_statement_lines (tenant_id, company_id, cash_bank_account_id, line_hash)` unik.
- `redirects (tenant_id, company_id, storefront_id, from_path)` unik.

### 9.6 Physical schema dan migration

Nama kolom dapat mengikuti konvensi Drizzle, tetapi tipe, constraint, dan semantik wajib sama.

```text
warehouses(
  id PK, tenant_id, company_id, code, name, branch_id NULL, address NULL, status,
  warehouse_type TEXT NOT NULL DEFAULT 'PHYSICAL'
      CHECK (warehouse_type IN ('PHYSICAL','IN_TRANSIT')),
  is_sellable BOOLEAN NOT NULL DEFAULT true,
  CHECK (warehouse_type = 'PHYSICAL' OR is_sellable = false),   -- IN_TRANSIT selalu non-sellable
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id) WHERE warehouse_type = 'IN_TRANSIT'   -- partial unique index
)

inventory_postings(
  id PK, tenant_id, company_id,
  posting_type TEXT NOT NULL,          -- RECEIPT, ISSUE, TRANSFER_DISPATCH, TRANSFER_RECEIPT,
                                       -- TRANSFER_DISCREPANCY, TRANSFER_RECALL, ADJUSTMENT, STOCK_COUNT, OPENING_BALANCE,
                                       -- RETURN, SUPPLIER_RETURN, REVERSAL
  source_type, source_id, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
  journal_entry_id NULL, journal_skip_reason NULL,
  posted_at timestamptz NOT NULL, document_date date NOT NULL, effective_period_id NOT NULL,   -- 3.1.14.8
  created_by NULL, correlation_id NOT NULL,
  UNIQUE (tenant_id, company_id, posting_type, idempotency_key),
  FK (tenant_id, company_id) → companies(tenant_id, id)
)

inventory_movements(
  id PK, tenant_id, company_id, inventory_posting_id NOT NULL,
  warehouse_id, location_id NOT NULL, sku_id, lot_id NULL, stock_transfer_id NULL,
  stock_transfer_line_id NULL,
  movement_type TEXT NOT NULL,         -- OPENING_IN, RECEIPT_IN, ISSUE_OUT, TRANSFER_DISPATCH_OUT, TRANSFER_DISPATCH_IN,
                                       -- TRANSFER_RECEIPT_OUT, TRANSFER_RECEIPT_IN, TRANSFER_DISCREPANCY_OUT,
                                       -- TRANSFER_RECALL_OUT, TRANSFER_RECALL_IN, ADJUSTMENT_IN, ADJUSTMENT_OUT,
                                       -- RETURN_IN, SUPPLIER_RETURN_OUT, REVERSAL
  quantity_delta NUMERIC(20,6) NOT NULL CHECK (quantity_delta <> 0),
  reversal_of_id NULL REFERENCES inventory_movements(id),
  source_type, source_id, source_line_id, posted_at, document_date, created_by, correlation_id,
  FK (tenant_id, company_id, warehouse_id) → warehouses(tenant_id, company_id, id),
  UNIQUE (inventory_posting_id, warehouse_id, sku_id, lot_id, stock_transfer_line_id, movement_type)
    NULLS NOT DISTINCT
)

inventory_balances(
  tenant_id, company_id, warehouse_id, sku_id,
  quantity_on_hand  NUMERIC(20,6) NOT NULL DEFAULT 0 CHECK (quantity_on_hand >= 0),
  quantity_reserved NUMERIC(20,6) NOT NULL DEFAULT 0 CHECK (quantity_reserved >= 0),
  quantity_available NUMERIC(20,6) GENERATED ALWAYS AS (quantity_on_hand - quantity_reserved) STORED,
  version BIGINT NOT NULL DEFAULT 0, updated_at,
  CHECK (quantity_reserved <= quantity_on_hand),
  PRIMARY KEY (tenant_id, company_id, warehouse_id, sku_id),
  FK (tenant_id, company_id, warehouse_id) → warehouses(tenant_id, company_id, id)
)

inventory_balance_details(
  tenant_id, company_id, warehouse_id, location_id, sku_id, lot_id NULL, stock_transfer_id NULL,
  quantity_on_hand NUMERIC(20,6) NOT NULL CHECK (quantity_on_hand >= 0),
  UNIQUE (tenant_id, company_id, warehouse_id, location_id, sku_id, lot_id, stock_transfer_id)
    NULLS NOT DISTINCT
)

inventory_cost_balances(
  tenant_id, company_id, warehouse_id, sku_id,
  inventory_value NUMERIC(19,4) NOT NULL DEFAULT 0 CHECK (inventory_value >= 0),
  average_cost NUMERIC(24,8) NOT NULL DEFAULT 0 CHECK (average_cost >= 0),
  last_cost_ledger_id NULL, version BIGINT NOT NULL DEFAULT 0, updated_at,
  PRIMARY KEY (tenant_id, company_id, warehouse_id, sku_id),
  FK (tenant_id, company_id, warehouse_id, sku_id) → inventory_balances(...)   -- 1:1
  -- TIDAK ADA kolom quantity
)

inventory_cost_ledger(
  id PK (bigint identity; urutan id = urutan posting per pool),
  tenant_id, company_id, warehouse_id, sku_id, inventory_posting_id NOT NULL,
  inventory_movement_id NULL UNIQUE REFERENCES inventory_movements(id),
  quantity_delta NUMERIC(20,6) NOT NULL, value_delta NUMERIC(19,4) NOT NULL,
  unit_cost NUMERIC(24,8), balance_quantity_after NUMERIC(20,6) NOT NULL,
  balance_value_after NUMERIC(19,4) NOT NULL, average_cost_after NUMERIC(24,8) NOT NULL,
  transaction_type, reversal_of_id NULL, posted_at, created_by,
  CHECK ((inventory_movement_id IS NULL) = (quantity_delta = 0))   -- value-only ⇔ tanpa movement
)

stock_transfers(
  id PK, tenant_id, company_id, transfer_number,
  source_warehouse_id, destination_warehouse_id,
  status TEXT NOT NULL CHECK (status IN ('DRAFT','DISPATCHED','PARTIALLY_RECEIVED','COMPLETED','CANCELLED')),
  dispatched_at NULL, completed_at NULL, version,
  CHECK (source_warehouse_id <> destination_warehouse_id),
  FK (tenant_id, company_id, source_warehouse_id) → warehouses(tenant_id, company_id, id),
  FK (tenant_id, company_id, destination_warehouse_id) → warehouses(tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, transfer_number)
)

stock_transfer_lines(
  id PK, tenant_id, company_id, stock_transfer_id, sku_id, lot_id NULL,
  planned_qty NUMERIC(20,6) NOT NULL CHECK (planned_qty > 0),
  dispatched_qty, received_qty, discrepancy_qty, recalled_qty   NUMERIC(20,6) NOT NULL DEFAULT 0,
  dispatched_value, received_value, discrepancy_value, recalled_value NUMERIC(19,4) NOT NULL DEFAULT 0,
  outstanding_qty   GENERATED ALWAYS AS (dispatched_qty - received_qty - discrepancy_qty - recalled_qty) STORED,
  outstanding_value GENERATED ALWAYS AS (dispatched_value - received_value - discrepancy_value - recalled_value) STORED,
  CHECK (outstanding_qty >= 0), CHECK (outstanding_value >= 0),
  CHECK (outstanding_qty > 0 OR outstanding_value = 0)
)

stock_transfer_discrepancies(
  id PK, tenant_id, company_id, stock_transfer_line_id, quantity NUMERIC(20,6) NOT NULL CHECK (quantity > 0),
  reason TEXT NOT NULL CHECK (reason IN ('LOST','SHORT_SHIPPED','DAMAGED_IN_TRANSIT')), note,
  status TEXT NOT NULL CHECK (status IN ('PENDING_APPROVAL','APPROVED','REJECTED')),
  reported_by NOT NULL, approved_by NULL, inventory_posting_id NULL,
  CHECK (approved_by IS NULL OR approved_by <> reported_by OR <parameter discrepancy_requires_approval = false>)
  -- syarat terakhir ditegakkan application service karena bergantung parameter company
)

inventory_reconciliation_runs(id, tenant_id, company_id, trigger, status, started_at, finished_at, checked_pools, exception_count)
inventory_reconciliation_exceptions(id, run_id, check_code, warehouse_id, sku_id, expected, actual, detail JSONB)
```

Trigger wajib (di luar check constraint):

- `inventory_movements`, `inventory_cost_ledger`, `inventory_postings`: tolak `UPDATE` dan `DELETE`.
- `inventory_reservations` dan `inventory_balances`: tolak reservasi atau `quantity_reserved > 0` pada warehouse `IN_TRANSIT`.
- `inventory_movements`: tolak `movement_type` di luar daftar 3.1.12.6 butir 6 untuk warehouse `IN_TRANSIT`; tolak `stock_transfer_id` NULL untuk warehouse `IN_TRANSIT` dan non-NULL untuk warehouse fisik.
- `stock_transfers`: tolak gudang asal/tujuan bertipe `IN_TRANSIT`; tolak transisi status di luar 3.1.12.7.1.

```text
inventory_period_snapshots(
  tenant_id, company_id, warehouse_id, sku_id, accounting_period_id,
  quantity NUMERIC(20,6), value NUMERIC(19,4), last_movement_id, last_cost_ledger_id, created_at,
  PRIMARY KEY (tenant_id, company_id, warehouse_id, sku_id, accounting_period_id)
)
-- Index wajib: (tenant_id, company_id, warehouse_id, sku_id, id) pada inventory_movements dan inventory_cost_ledger
```

Data struktural (warehouse `IN_TRANSIT` dan lokasi sistemnya) dibuat oleh service provisioning company (3.1.1.5), bukan seed. Aturan migration dan schema lint: 9.8.


### 9.7 Tabel tambahan (pajak, saldo awal, pembayaran, ongkir, analytics, notifikasi, kebijakan posting)

```text
company_tax_profiles(
  tenant_id, company_id PK-pair, vat_state CHECK (vat_state IN ('DISABLED','ACTIVE')),   -- DRAINING ditambahkan bersama lifecycle modul penuh [R3]
  vat_rate NUMERIC(12,8) NULL, vat_base_ratio NUMERIC(12,8) NULL, prices_include_tax BOOLEAN,
  effective_from DATE NULL, tax_identity_no NULL, version BIGINT
)
company_tax_profile_history(… salinan setiap versi profil, actor, alasan, created_at)

tax_point_entries(
  id PK, tenant_id, company_id, order_id, payment_receipt_id NULL, credit_note_id NULL, refund_id NULL,
  entry_type CHECK (entry_type IN ('SALE','CANCELLATION','RETURN')),
  tax_point_date DATE NOT NULL, dpp NUMERIC(19,4) NOT NULL, vat NUMERIC(19,4) NOT NULL,
  vat_rate_applied NUMERIC(12,8), buyer_tax_identity NULL, exported_in_id NULL, created_at
)

opening_balances(id PK, tenant_id, company_id, cut_over_date DATE, status, approved_by, posted_at, inventory_posting_id, journal_entry_id)
opening_balance_lines(
  id PK, opening_balance_id, line_type CHECK (line_type IN ('STOCK','AP_OPEN','GRNI_OPEN','CUSTOMER_DEPOSIT','CASH_BANK','OTHER')),
  warehouse_id NULL, sku_id NULL, lot_id NULL, qty NULL, unit_cost NULL,
  supplier_id NULL, external_ref NULL, due_date NULL, order_id NULL,
  account_id NULL, cash_bank_account_id NULL, amount NUMERIC(19,4), side CHECK (side IN ('DR','CR')), source_row INT
)

payment_proofs(id PK, tenant_id, company_id, payment_id, object_key, sha256 CHAR(64), uploaded_by_type, review_status, checklist JSONB)
bank_statement_imports(id PK, tenant_id, company_id, cash_bank_account_id, file_object_key, imported_by, row_count)
bank_statement_lines(id PK, import_id, tenant_id, company_id, cash_bank_account_id, txn_date, amount, description,
  line_hash CHAR(64), match_status CHECK (match_status IN ('UNMATCHED','SUGGESTED','CONFIRMED','IGNORED')), payment_receipt_id NULL)

shipping_pass_through_entries(
  id PK, tenant_id, company_id, order_id, shipment_id NULL,
  entry_type CHECK (entry_type IN ('COLLECTED','COURIER_BILLED','REFUNDED','SURPLUS_CLOSED')),
  amount NUMERIC(19,4) NOT NULL, source_type, source_id, created_at
)   -- saldo titipan per order = SUM(COLLECTED) − SUM(lainnya) ≥ 0

order_attributions(order_id PK, tenant_id, company_id, utm_source, utm_medium, utm_campaign, utm_content, utm_term,
  gclid, fbclid, ttclid, fbp, fbc, ttp, landing_path, referrer, consent_state JSONB, client_ip_hash, user_agent)
consent_records(id PK, tenant_id, company_id, storefront_id, subject_ref, categories JSONB, policy_version, granted_at, withdrawn_at NULL)
analytics_deliveries(id PK, tenant_id, company_id, event_id, destination CHECK (destination IN ('GA4','META','TIKTOK')),
  status, attempts, last_error, UNIQUE (event_id, destination))

notification_templates(id PK, tenant_id, company_id, storefront_id NULL, template_key, channel, subject, body, version, active)
notification_deliveries(id PK, tenant_id, company_id, event_id, template_key, recipient_hash, channel, status, attempts,
  provider_message_id NULL, UNIQUE (event_id, template_key, recipient_hash))

checkout_identity_counters(tenant_id, company_id, storefront_id, identity_type CHECK (identity_type IN ('EMAIL','DEVICE','IP','CUSTOMER')),
  identity_hash, unpaid_count INT CHECK (unpaid_count >= 0), PRIMARY KEY (tenant_id, company_id, storefront_id, identity_type, identity_hash))

redirects(id PK, tenant_id, company_id, storefront_id, from_path, to_path NULL, status_code CHECK (status_code IN (301,410)), source CHECK (source IN ('AUTO_SLUG','AUTO_DELETE','MANUAL')))
data_subject_requests(id PK, tenant_id, company_id, customer_id, request_type CHECK (request_type IN ('ACCESS','CORRECTION','DELETION')), status, due_at, completed_at)
posting_policy_versions(
  id PK, version_no INT UNIQUE, effective_from, content_ref, 
  review_status CHECK (review_status IN ('NOT_REVIEWED','ACCOUNTANT_REVIEWED')) DEFAULT 'NOT_REVIEWED',
  accountant_name NULL, accountant_reviewed_at NULL, accountant_report_ref NULL
)   -- platform-scoped: satu kebijakan berlaku untuk semua tenant
company_policy_approvals(tenant_id, company_id, policy_version_id, approved_by, approved_at, checklist_ref,
  PRIMARY KEY (tenant_id, company_id, policy_version_id))
mfa_recovery_codes(id PK, user_id, code_hash, used_at NULL)
break_glass_events(id PK, tenant_id, target_user_id, requested_by, approved_by, verification_evidence_ref, action, created_at)
```

### 9.8 Migration governance

- Setiap perubahan schema lewat migration berversi, review, rencana rollback/forward-fix, dan test otomatis. `drizzle-kit push`/schema sync di production dilarang.
- Perubahan berpotensi destruktif memakai expand → migrate (backfill resumable dan idempotent) → contract.
- Seed data terpisah dari migration; data struktural company dibuat service provisioning.
- Backup sebelum migration berisiko; uji migration dan restore di staging.
- **Schema lint di CI wajib gagal** bila: tabel bisnis tanpa `tenant_id`; tabel transaksi tanpa `company_id`; **tabel apa pun** yang membawa `tenant_id` + `company_id` dan memiliki FK ke tabel company-scoped tanpa FK komposit; kolom `quantity*` di `inventory_cost_balances`; kolom float/double untuk uang atau quantity.

### 9.9 Retensi

- Log aplikasi 30 hari (NFR-015). Data transaksi, jurnal, dan audit log mengikuti OD-12.
- Bukti transfer disimpan sepanjang retensi transaksi, di bucket privat dengan versioning; akses hanya lewat signed URL berumur ≤ 5 menit.
- Data pribadi customer yang dihapus atas permintaan dianonimkan; dokumen transaksi tetap ada (12.5).

---

## 10. API <!-- → api/openapi.yaml -->

### 10.1 Batas API

- **tRPC** untuk storefront, admin, dan platform console first-party; router tipis, logika di application service.
- **REST + OpenAPI** (`/api/v1/...`) untuk partner [R3]: API key/OAuth client credentials, scope, rate limit, idempotency, paginasi cursor, kebijakan deprecation.
- **HTTP route biasa** untuk webhook provider, OAuth callback, health/readiness, signed upload/download, dan endpoint `ask` TLS.
- Entity Drizzle tidak diekspos langsung sebagai DTO.

### 10.2 Jenis procedure

| Procedure | Konteks |
|---|---|
| `storefrontProcedure` | Publik; storefront dari `Host` (3.1.3.1) |
| `customerProcedure` | Session customer yang cocok dengan storefront |
| `tenantProcedure` | Membership tenant aktif |
| `companyProcedure` | Tenant + company terverifikasi |
| `permission(...)` | Tambahan permission dan scope |
| `platformProcedure` | Operator dengan role platform |

### 10.3 Kode error

`UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `BAD_REQUEST`, `VALIDATION_FAILED`, `MODULE_DISABLED`, `ENTITLEMENT_LIMIT_REACHED`, `TENANT_SUSPENDED`, `INTEGRATION_NOT_CONFIGURED`, `PROVIDER_UNAVAILABLE`, `IDEMPOTENCY_CONFLICT`, `INSUFFICIENT_STOCK`, `PERIOD_CLOSED`, `ACCOUNT_MAPPING_MISSING`, `CONTROL_ACCOUNT_LOCKED`, `INVALID_STATE_TRANSITION`, `OVER_RECEIPT`, `REVERSAL_NOT_ALLOWED`, `CONCURRENCY_RETRY_EXHAUSTED`, `PRICE_CHANGED`, `POLICY_REVIEW_REQUIRED`, `POLICY_APPROVAL_REQUIRED`, `UNPAID_ORDER_LIMIT_REACHED`, `QTY_LIMIT_EXCEEDED`, `OPENING_BALANCE_NOT_ALLOWED`, `TAX_ACTIVATION_INCOMPLETE`, `PROOF_REQUIRED`.

Pesan error tidak membocorkan secret, payload provider mentah, atau keberadaan data tenant lain.

### 10.4 Idempotency

- Setiap mutation yang menyentuh uang, stok, jurnal, atau status dokumen wajib membawa `idempotencyKey` (UUID dari klien). Key sama + payload sama → hasil asal; key sama + payload berbeda → `IDEMPOTENCY_CONFLICT`.
- Checkout memakai key per sesi checkout.

### 10.5 Procedure utama per modul

| Procedure | Peran | FR |
|---|---|---|
| `platform.tenant.provision` (CLI R0, console R1b) | Platform Super Admin | FR-002 |
| `platform.tenant.setStatus` | Platform Super Admin | FR-003 |
| `platform.entitlement.set` | Platform Billing | FR-004 |
| `platform.supportGrant.request` / `.approve` | Platform Support / Owner | FR-019 |
| `platform.breakGlass.resetMfa` | Dua Platform Super Admin | FR-015 |
| `modules.setState`, `config.setParameter` | Owner, Tenant Administrator | FR-006, FR-007 |
| `export.create` | Owner | FR-008 |
| `audit.list` | Owner, Tenant Administrator, Auditor | FR-009 |
| `auth.mfa.enroll` / `.useRecoveryCode` | Staf | FR-013, FR-014 |
| `storefront.domain.add` / `.verify` | Tenant Administrator | FR-022 |
| `catalog.search`, `catalog.bySlug` | Publik | FR-023, FR-024 |
| `cart.*`, `order.checkout` | Publik/customer | FR-026–FR-029 |
| `customer.dataRequest.create` | Customer | FR-032 |
| `pricing.priceList.*`, `pricing.calculate` | Marketing, Finance | FR-040, FR-043 |
| `promotion.voucher.*` | Marketing | FR-048 |
| `tax.vat.activate` / `.deactivate`, `tax.export.create` | Finance (maker-checker) | FR-052, FR-055 |
| `order.cancelLines`, `order.admin.createManual` | Customer Support | FR-059, FR-063 |
| `payment.uploadProof` | Customer, admin | FR-030, FR-066 |
| `payment.recordReceipt`, `payment.rejectProof` | Finance | FR-066–FR-068 |
| `payment.bankStatement.import` / `.confirmMatch` | Finance | FR-071 |
| `fulfillment.allocate` / `.pack` / `.handOver` | Warehouse Operator | FR-074 |
| `shipment.book` / `.markDelivered` | Warehouse Operator, Support | FR-076, FR-077 |
| `returns.request` / `.approve` / `.receive` / `.inspect` | Customer, Support | FR-083 |
| `refunds.approve` / `.markPaid` | Finance | FR-082, FR-086 |
| `purchasing.po.*`, `purchasing.receipt.post` | Purchasing | FR-099 |
| `purchasing.bill.*`, `purchasing.bill.approveVariance`, `purchasing.payment.record` | Finance | FR-100, FR-101 |
| `accounting.journal.createManual` / `.approve` / `.reverse` | Finance | FR-112 |
| `accounting.period.startClosing` / `.close` / `.reopen` | Finance, Owner | FR-115 |
| `accounting.openingBalance.import` / `.approve` / `.post` | Finance (maker-checker) | FR-121–FR-123 |
| `accounting.export.create` | Finance | FR-119 |
| `notifications.template.*` | Tenant Administrator | FR-125 |
| `cms.content.*` | Content Editor | FR-129 |
| `analytics.consent.record` | Publik | FR-139 |

### 10.6 API contract (tRPC)

| Procedure | Input utama | Permission | Catatan |
|---|---|---|---|
| `inventory.transfer.create` / `.update` | sumber, tujuan, baris (sku, lot, planned_qty) | `inventory.transfer.manage` | Hanya `DRAFT` |
| `inventory.transfer.cancel` | `transferId`, `reason` | `inventory.transfer.manage` | Hanya `DRAFT` |
| `inventory.transfer.dispatch` | `transferId`, `idempotencyKey` | `inventory.transfer.dispatch` | 3.1.12.7.3 |
| `inventory.transfer.receive` | `transferId`, `lines[{lineId, quantity}]`, `idempotencyKey` | `inventory.transfer.receive` | 3.1.12.7.4 |
| `inventory.transfer.reportDiscrepancy` | `transferId`, `lines[{lineId, quantity, reason, note}]`, `idempotencyKey` | `inventory.transfer.discrepancy.report` | Membuat discrepancy `PENDING_APPROVAL` |
| `inventory.transfer.approveDiscrepancy` / `.rejectDiscrepancy` | `discrepancyId`, `idempotencyKey` | `inventory.transfer.discrepancy.approve` | Posting terjadi saat approve |
| `inventory.transfer.recall` | `transferId`, `lines[{lineId, quantity}]`, `reason`, `idempotencyKey` | `inventory.transfer.recall` | 3.1.12.7.5 |
| `inventory.transfer.reverseReceipt` | `inventoryPostingId`, `reason`, `idempotencyKey` | `inventory.transfer.receipt.reverse` | Syarat 3.1.12.7.5 |
| `inventory.getBalance` | `warehouseId`, `skuId` | `inventory.read` | Mengembalikan `onHand`, `reserved`, `available`; `inventoryValue` dan `averageCost` hanya jika user punya `inventory.cost.read` |
| `inventory.getAvailability` | `skuId`, channel | publik/terbatas | Hanya warehouse `PHYSICAL` dengan `is_sellable = true` |
| `inventoryCosting.getBalance` | `warehouseId`, `skuId` | `inventory.cost.read` | `quantity` diambil dari `inventory_balances` |
| `inventory.reconciliation.run` / `.getRun` / `.listExceptions` | `companyId` dari context | `inventory.reconciliation.run` / `.read` | Run berjalan sebagai job; kembalikan `runId` |
| `inventory.admin.rebuildProjections` | `warehouseId`, `skuId`, `reason`, `idempotencyKey` | `inventory.projection.rebuild` (default hanya Owner) | 3.1.12.10 |

Procedure adjustment dan stock opname (`inventory.adjustment.create/approve`, `inventory.stockCount.create/submit/approve/post`) mengikuti aturan idempotency dan permission yang sama.

Seluruh kode error yang dipakai terdaftar di 10.3.

Seluruh mutation di atas wajib membawa `idempotencyKey` (UUID dari klien) kecuali `create`/`update`/`cancel` draft. Tenant dan company diambil dari context server (3.1.2.2), tidak dari input.


### 10.7 Route HTTP eksternal

| Route | Fungsi | Validasi |
|---|---|---|
| `GET /internal/tls/ask?domain=` | Izin penerbitan sertifikat Caddy | Hanya domain `VERIFIED`/`ACTIVE`; hanya dari jaringan internal |
| `POST /webhooks/<provider>` [R3] | Webhook gateway, marketplace, kurir | Signature, replay protection, idempotent per ID event provider |
| `GET /oauth/<provider>/callback` [R3] | OAuth Accurate/Mekari/marketplace | `state` + PKCE |
| `GET /healthz`, `GET /readyz` | Health check | Tanpa data tenant |
| `POST /uploads/sign` | Signed upload bukti/media | Session, tipe dan ukuran file |

Setiap route menerapkan rate limit, mencatat correlation ID, dan menyimpan payload mentah yang di-redact untuk audit.

---

## 11. Integrasi Eksternal <!-- → docs/integrations/<nama>.md -->

### 11.1 Kontrak adapter

Setiap adapter wajib mendefinisikan: capability matrix; lifecycle autentikasi (refresh, revoke, rotasi secret); mapping DTO berversi terpisah dari domain; timeout dan klasifikasi error retryable/non-retryable dengan backoff + jitter; penanganan rate limit dan `Retry-After`; paginasi; verifikasi signature webhook, proteksi replay, idempotency; correlation ID dan log yang di-redact; rekonsiliasi data hilang/terlambat; sandbox, contract test, dan status kesehatan.

Kemampuan provider tidak boleh diasumsikan sama antar-plan atau versi. Semua endpoint, nama event, batas, dan format **wajib dicek ke dokumentasi resmi saat implementasi**; blueprint ini tidak menetapkan angka provider.

### 11.2 Daftar integrasi

| Integrasi | Rilis | Tujuan dan arah data | Autentikasi | Kegagalan | Pengujian |
|---|---|---|---|---|---|
| Provider email transaksional (OD-15) | R1a | Keluar: email notifikasi | API key per deployment | Retry, dead-letter, status per pengiriman | Sandbox provider; inbox uji |
| GA4 Measurement Protocol | R1a | Keluar: `purchase` dan event server-side | API secret per properti | Retry 24 jam, lalu dead-letter | DebugView, properti staging |
| Meta Conversions API | R1a | Keluar: event server-side dengan `event_id` | Access token per pixel | Sama | Test Events |
| TikTok Events API | R1a | Keluar: event server-side dengan `event_id` | Access token per pixel | Sama | Test events |
| Ekspor data faktur DJP | R1b | File keluar untuk diimpor Finance ke sistem DJP | — (file) | Validasi skema sebelum ekspor | Contoh file dari dokumentasi resmi |
| RajaOngkir | R3 | Keluar: tarif, booking; masuk: tracking | API key | Fallback ke `FLAT_RATE` bila tarif gagal | Akun dan plan aktual (OD-08) |
| Payment gateway | R3 | Keluar: payment session, refund; masuk: webhook | Kredensial + signature webhook | Rekonsiliasi harian | Sandbox provider (OD-08) |
| Accurate Online / Mekari Jurnal | R3 | Keluar: jurnal/dokumen | OAuth 2.0 (state/PKCE bila didukung) | Retry, dead-letter, rekonsiliasi harian | Sandbox/akun uji (OD-08) |
| Marketplace pertama | R3 | Dua arah: order, stok, harga, settlement | OAuth/app key provider | Reservasi `STOCK_EXCEPTION`, retry | Contract test (OD-07) |
| WhatsApp | R3 | Keluar: notifikasi | Provider resmi | Fallback ke email | Nomor uji |

### 11.3 Marketplace connector pertama [R3]

Dipilih Product Owner (OD-07) berdasarkan target pengguna, volume, akses API, order import, SKU mapping, sync stok/harga, pembatalan, fulfillment, retur/refund, settlement, dan webhook. Connector tidak boleh diklaim mendukung kapabilitas yang belum lulus contract test. Order marketplace tidak terlacak pixel web dan dilaporkan terpisah per channel (Bagian 16).

---

## 12. Keamanan & Kepatuhan <!-- → docs/security.md -->

### 12.1 Kontrol

- Isolasi tenant adalah batas keamanan utama; company adalah batas otorisasi bisnis berikutnya.
- Session aman dengan rotasi; Argon2id untuk password; MFA wajib role privileged (3.1.2.5).
- Least privilege; RBAC + scope + pemeriksaan kepemilikan record.
- TLS di semua endpoint; enkripsi at rest (managed database, object storage); backup terenkripsi; secret di secrets manager/variabel terenkripsi CI; kredensial integrasi terenkripsi dan tidak pernah dikembalikan ke klien atau log.
- Rate limit login, checkout, upload, API, webhook.
- CSRF protection untuk session cookie; CORS ketat.
- Upload: validasi tipe/ukuran, scan malware bila tersedia; bukti bayar di bucket privat.
- Vulnerability, dependency, dan secret scanning di CI; penetration test sebelum SaaS GA.

### 12.2 Audit log

```text
audit_logs(
  id, tenant_id, company_id NULL, actor_type (USER|SYSTEM|PLATFORM_OPERATOR|CUSTOMER),
  actor_id, action, resource_type, resource_id, before_snapshot, after_snapshot,
  flags (SELF_APPROVED, SUPPORT_GRANT, BREAK_GLASS, LATE_REDEMPTION, …),
  ip_address, user_agent, correlation_id, created_at
)
```

Append-only; snapshot sensitif di-redact. Wajib untuk aksi sensitif (3.1.2.4), perubahan modul/parameter/entitlement/status tenant, akses support, break-glass, dan export.

### 12.3 Support grant dan break-glass

- Support grant: 3.1.2.6.
- **Break-glass [R1b]** (DA-017) — hanya untuk reset MFA saat Owner kehilangan semua faktor dan recovery code:
  1. Owner mengajukan lewat kanal resmi.
  2. Verifikasi identitas terdokumentasi (mis. panggilan video dengan dokumen identitas yang cocok dengan data kontrak); bukti disimpan di `break_glass_events`.
  3. Disetujui **dua** Platform Super Admin yang berbeda.
  4. Aksi terbatas pada reset faktor MFA user tersebut; tidak memberi akses data.
  5. Email notifikasi ke semua Owner dan Tenant Administrator; tercatat di audit log tenant dengan flag `BREAK_GLASS`.

### 12.4 Klasifikasi data

| Kelas | Contoh | Perlakuan |
|---|---|---|
| Rahasia | Kredensial integrasi, secret, recovery code | Terenkripsi/di-hash; tidak pernah ditampilkan ulang |
| Pribadi sensitif finansial | Bukti transfer (nama, nomor rekening), rekening bank customer untuk refund | Bucket privat, signed URL ≤ 5 menit, akses diaudit |
| Pribadi | Nama, email, telepon, alamat, IP | Akses sesuai role; di-hash sebelum dikirim ke platform iklan |
| Bisnis | Order, harga, stok, jurnal | Isolasi tenant/company |
| Publik | Katalog, konten | — |

### 12.5 UU PDP (DA-018)

- **Peran:** dalam SaaS shared/dedicated, tenant adalah **pengendali** data customer-nya dan vendor Solva adalah **prosesor**. Untuk bisnis pemilik produk (A-01), entitas yang sama berperan sebagai pengendali. Untuk self-hosted [R6], pelanggan adalah pengendali sekaligus operator.
- **Perjanjian pemrosesan data (DPA):** template wajib disiapkan dan ditandatangani tenant sebelum SaaS GA; ditinjau legal (OD-16).
- **Hak subjek data [R1b]:** customer dapat meminta salinan data (ekspor JSON/CSV), koreksi, dan penghapusan (anonimisasi data identitas; dokumen transaksi tetap disimpan sesuai kewajiban retensi). Permintaan dicatat di `data_subject_requests` dengan tenggat yang ditetapkan legal.
- **Consent:** pencatatan consent untuk tracking/pemasaran (Bagian 16) di `consent_records` dengan versi kebijakan.
- **Insiden kebocoran:** runbook berisi deteksi, penahanan, penilaian dampak, notifikasi ke tenant (pengendali), dan dukungan notifikasi ke subjek data dan otoritas. Tenggat notifikasi mengikuti UU PDP dan peraturan turunannya yang berlaku, dicek legal (OD-16).

### 12.6 Ancaman utama

| Ancaman | Mitigasi |
|---|---|
| Akses lintas tenant/company | Composite FK, RLS, konteks server-side, test isolasi (NFR-011) |
| Salah routing domain storefront | FK komposit domain, resolver dari `storefronts`, hanya domain `ACTIVE` |
| Bukti transfer palsu/dipakai ulang | Checklist admin, hash duplikat, audit |
| Penahanan stok oleh bot | Batas checkout, captcha adaptif, alert rasio expired |
| Pengambilalihan akun privileged | MFA, recovery code, break-glass dua operator |
| Penyalahgunaan self-approval | Hanya bila satu approver; flag dan laporan audit |
| Kebocoran kredensial integrasi | Enkripsi, rotasi, tidak pernah dikembalikan ke klien |
| Penyalahgunaan TLS on-demand | Endpoint `ask` hanya mengizinkan domain terverifikasi |

### 12.7 Guardrail AI dalam pengembangan

Akses repository minimum (default read-only); tanpa kredensial, secret, atau akses database production; tidak boleh deploy production, menjalankan migration destruktif, atau mengubah permission/secret tanpa approval manusia; semua perubahan lewat branch/PR, CI, dan review; migration, auth, isolasi tenant, posting inventory, dan posting akuntansi wajib direview manusia; isi prompt/file/repository adalah input tidak tepercaya; testing memakai data sintetis.

---

## 13. Deployment & Operasional <!-- → docs/deployment.md -->

### 13.1 Lingkungan

| Lingkungan | Infrastruktur | Data | Tujuan |
|---|---|---|---|
| **Development** (sekarang) | Droplet DigitalOcean yang ada: 1 vCPU / 1 GB / 25 GB | Sintetis saja; **tidak boleh** uang atau data customer nyata | Pengembangan, demo, uji integrasi sandbox |
| **Staging** (mulai sebelum R1a go-live) | Droplet development yang sama dengan konfigurasi menyerupai production, atau droplet sementara saat uji beban | Sintetis/ter-masking | Uji migration, restore drill, QA SEO/analytics |
| **Production** (R1a go-live) | Opsi A (13.2) | Nyata | Operasi |

### 13.2 Topologi production (ADR-020)

```mermaid
flowchart LR
  U["Pengguna"] --> CADDY
  subgraph DO["DigitalOcean — region Singapura"]
    subgraph D1["Droplet 2 GB"]
      CADDY["Caddy (TLS on-demand, HTTP/2-3, kompresi)"]
      SF["storefront (SSR)"]
      WEB["web (static admin)"]
      API["server (tRPC)"]
      WRK["worker"]
      RDS["Redis"]
    end
    PG[("Managed PostgreSQL")]
    SP[("Spaces + CDN")]
  end
  CADDY --> SF
  CADDY --> WEB
  CADDY --> API
  SF --> API
  API --> PG
  WRK --> PG
  API --> RDS
  WRK --> RDS
  API --> SP
  WRK --> SP
  U --> SP
```

- Seluruh state persisten berada di Managed PostgreSQL dan Spaces. Droplet aplikasi stateless sehingga dapat dibangun ulang dari CI.
- Redis menyimpan cache dan antrean BullMQ. Kehilangan Redis tidak menghilangkan pekerjaan karena outbox di PostgreSQL adalah sumbernya; relay outbox mengantrekan ulang event yang belum diproses.

### 13.3 Topologi development (droplet 1 GB yang ada)

- `docker compose` all-in-one: PostgreSQL (`shared_buffers` 128 MB, `max_connections` 20), Redis (`maxmemory` 64 MB), server + worker, storefront, Caddy.
- Swap 2 GB diaktifkan; build image dilakukan di CI, bukan di droplet.
- Backup `pg_dump` harian ke Spaces hanya untuk kenyamanan development; ini **bukan** strategi backup production.
- Saat memori tidak cukup untuk uji tertentu, droplet boleh di-resize sementara tanpa menaikkan disk (agar bisa diturunkan kembali).

### 13.4 CI/CD dan rilis

- CI (mis. GitHub Actions): lint, typecheck, unit test, integration test dengan PostgreSQL nyata, schema lint (9.8), build image, push ke container registry.
- Deploy: tarik image di droplet, jalankan migration (forward-only, expand/contract), restart layanan dengan health check; rollback = deploy image sebelumnya + forward-fix bila migration sudah berjalan.
- Checklist rilis dan approval manusia untuk production; agen AI tidak men-deploy production (12.7).

### 13.5 Backup dan DR

| Komponen | Mekanisme | Target |
|---|---|---|
| PostgreSQL | Backup otomatis Managed PostgreSQL dengan point-in-time recovery; masa retensi dicek ke paket yang dipilih | RPO ≤ 15 menit (NFR-007) |
| Bukti transfer dan media | Spaces dengan versioning; lifecycle sesuai retensi | Tidak ada kehilangan file |
| Droplet aplikasi | Dibangun ulang dari CI + konfigurasi di repo | RTO ≤ 2 jam (NFR-008) |
| Restore drill | Per kuartal: pulihkan PITR ke cluster baru, jalankan rekonsiliasi, catat waktu | NFR-009 |

### 13.6 Konfigurasi performa web

- Caddy: HTTP/2 dan HTTP/3, kompresi gzip dan zstd (brotli lewat plugin bila diperlukan).
- `Cache-Control`: aset ber-hash `public, max-age=31536000, immutable`; HTML storefront `public, max-age=0, must-revalidate` (cache HTML ada di aplikasi, 7.8); halaman admin dan akun `private, no-store`.
- Gambar: worker mengonversi unggahan ke WebP dan AVIF dalam beberapa lebar (mis. 320/640/960/1280/1920) dan menyimpannya sebagai `media_renditions`; dilayani lewat CDN Spaces.
- Staging dan admin mengirim `X-Robots-Tag: noindex`.

### 13.7 Observability dan alert

- Log JSON terstruktur dengan correlation ID; OpenTelemetry ke stack Grafana-compatible; uptime check eksternal untuk storefront, admin, dan `readyz`.
- Metrik: latency, error rate, pool DB, kedalaman antrean, dead-letter, waktu verifikasi pembayaran, status rekonsiliasi, kegagalan posting, kegagalan notifikasi/analytics.
- Alert: SLA review terlampaui, rasio order kedaluwarsa melonjak, rekonsiliasi `FAILED`, dead-letter bertambah, upaya jurnal tidak seimbang, memori droplet > 85%, koneksi DB > 80%, sertifikat/custom domain gagal, token integrasi akan kedaluwarsa.

### 13.8 Estimasi biaya bulanan

Harga per Desember 2026 dan wajib dicek ulang sebelum membeli.

| Tahap | Komponen | Perkiraan |
|---|---|---|
| Development | Droplet 1 GB yang sudah ada | Sudah berjalan |
| Production tahap 1 | Droplet 2 GB (±$12) + Managed PostgreSQL paket terkecil (mulai ±$15) + Spaces dengan CDN (±$5) + provider email (bergantung volume, OD-15) | ±$32–40 |
| Production tahap 2 (pemicu: 13.9) | Droplet 4 GB (±$24) + Managed PostgreSQL lebih besar + read replica bila laporan berat | Dihitung ulang saat pemicu tercapai |

### 13.9 Pemicu naik kelas

CPU droplet rata-rata > 60% atau memori > 80% selama 7 hari; p95 API melampaui NFR-001/002; koneksi DB > 80% secara rutin; atau kebutuhan availability > 99,5% (menambah node aplikasi kedua di belakang load balancer).

---

## 14. UX & Design System (benih) <!-- → docs/design-system.md -->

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

### 14.3 Komponen inti

Tabel data dengan filter tersimpan dan paginasi cursor; panel ringkasan dampak posting; badge status per state machine; penampil bukti dengan zoom dan checklist; uploader CSV dengan laporan error per baris; input uang/qty desimal tanpa float; dialog maker-checker; banner modul nonaktif.

---

## 15. SEO <!-- → docs/seo.md -->

Hanya untuk halaman publik storefront. Admin, akun customer, checkout, dan staging mengirim `noindex`.

### 15.1 Teknis

- **Rendering:** SSR untuk semua halaman publik (7.8); isi utama dan metadata ada di HTML awal.
- **Struktur URL:**

| Halaman | Pola | Catatan |
|---|---|---|
| Beranda | `/` | — |
| Kategori | `/kategori/{slug}` | Slug unik per storefront |
| Produk | `/produk/{slug}` | Varian memakai parameter `?varian=`, canonical ke produk |
| Konten | `/blog/{slug}`, `/halaman/{slug}` | — |
| Pencarian | `/cari?q=` | `noindex, follow` |

- **Slug:** huruf kecil, angka, tanda hubung; dibuat dari nama; dapat diubah. Perubahan slug **otomatis** membuat redirect 301 dari path lama (`redirects.source = AUTO_SLUG`) di R1a; rantai redirect diratakan menjadi satu langkah.
- **Metadata per jenis halaman:** title, meta description, Open Graph, Twitter card. Template default: produk `{nama} – {harga} | {nama toko}`; kategori `{nama kategori} | {nama toko}`; artikel `{judul} | {nama toko}`. Editor dapat menimpa.
- **Structured data (JSON-LD):** `Product` + `Offer` (harga, `priceCurrency` IDR, `availability`), `BreadcrumbList`, `Organization`, `WebSite` (dengan `SearchAction`), `Article` untuk blog. `Review`/`AggregateRating` hanya dari verified review [R2].
- **Canonical:** varian, filter, sort, dan paginasi canonical ke URL dasar; parameter `utm_*`, `gclid`, `fbclid`, `ttclid`, `sort`, `filter` tidak di-index.
- **sitemap.xml** per storefront, otomatis, dipecah per 10.000 URL, hanya URL 200 yang boleh di-index. **robots.txt** per storefront dari template.
- **Produk habis stok:** tetap HTTP 200 dengan `availability: OutOfStock` dan tombol "beri tahu saya" dinonaktifkan di v1.
- **Produk tidak dapat dijual (tanpa harga) atau diarsipkan:** 301 ke kategori utamanya bila ada; jika tidak, 410.
- **Produk dihapus:** 301 ke kategori utama (`redirects.source = AUTO_DELETE`), atau 410 bila kategori tidak ada.
- Google Search Console diverifikasi per domain storefront oleh tenant; panduan ada di admin.

### 15.2 Performa

- Target CWV di NFR-005.
- Gambar: konversi WebP/AVIF dan `srcset` (13.6); `width`/`height` eksplisit; lazy-load di bawah layar; gambar utama produk (kandidat LCP) di-preload dan tidak di-lazy-load.
- Kompresi, HTTP/2–3, dan `Cache-Control`: 13.6.
- Font di-preload dengan `font-display: swap`; skrip pihak ketiga (tag manager, pixel, chat) dimuat setelah interaksi pertama atau setelah consent.

### 15.3 Konten

- Bahasa Indonesia saja (A-04); tanpa hreflang di v1.
- Alt text wajib di form media; default otomatis `{nama produk} {varian/warna}`.
- Blog `/blog/{slug}` dengan kategori, penulis, schema `Article`, dan tautan internal ke produk/kategori.
- Halaman kategori mendukung teks pengantar unik; form produk menampilkan peringatan bila deskripsi identik dengan produk lain di storefront yang sama.

### 15.4 Visibilitas di AI search

- Nama, harga, ketersediaan, informasi ongkir, dan kebijakan retur ada di HTML awal.
- Kebijakan crawler AI: **default mengizinkan** crawler pencarian dan AI di robots.txt; tenant dapat memblokir per storefront lewat pengaturan robots. Nama user-agent crawler AI dicek ke dokumentasi resmi setiap kali template robots diperbarui.
- Proteksi bot di Caddy/CDN tidak boleh memblokir crawler yang diizinkan.
- `llms.txt` opsional per storefront [R2].

### 15.5 Checklist QA SEO

**Produk**
- [ ] `curl` URL produk tanpa JavaScript menampilkan nama, harga, dan ketersediaan.
- [ ] `<title>`, meta description, canonical, dan JSON-LD ada di view-source; JSON-LD lolos Rich Results Test.
- [ ] Produk stok 0 mengembalikan 200 dengan `OutOfStock`.
- [ ] Mengubah slug menghasilkan 301 dari URL lama ke URL baru dalam satu langkah.
- [ ] Produk dihapus mengembalikan 301 ke kategori atau 410.

**Kategori dan artikel**
- [ ] Parameter filter/sort memiliki canonical ke URL dasar.
- [ ] Artikel memiliki schema `Article` yang valid.

**Global**
- [ ] Lighthouse mobile memenuhi NFR-005 untuk beranda, kategori, dan produk.
- [ ] Semua gambar punya alt, ukuran eksplisit, dan format WebP/AVIF.
- [ ] `sitemap.xml` hanya berisi URL 200 yang boleh di-index (validator sitemap).
- [ ] Admin, akun, checkout, dan staging mengirim `noindex`.
- [ ] `robots.txt` tidak memblokir halaman publik; request dengan user-agent crawler yang diizinkan mendapat 200.

---

## 16. Analytics & Tracking <!-- → docs/analytics.md -->

### 16.1 Tujuan dan KPI

Conversion rate (sesi → `purchase`), rasio order dibayar (`order_placed` → `purchase`), AOV, ROAS per kampanye, CAC, dan pendapatan per channel. ROAS **wajib** dihitung dari `purchase` server-side (ADR-022).

### 16.2 Arsitektur

- Browser: data layer `window.dataLayer` yang kompatibel dengan Google Tag Manager; tag pihak ketiga hanya aktif setelah consent.
- Server: worker mengirim event penting lewat GA4 Measurement Protocol, Meta Conversions API, dan TikTok Events API (modul `analytics.server_side`), idempotent per `(event_id, destination)`.
- **`purchase` hanya dikirim dari server** saat `payment.paid` (termasuk late payment yang dipulihkan). Halaman terima kasih mengirim `order_placed`, bukan `purchase`.
- `refund` dikirim dari server saat refund `PAID`.

### 16.3 Kamus event

Nama event platform iklan berubah dari waktu ke waktu dan **wajib dicek ke dokumentasi resmi** saat implementasi.

| Event internal | Pemicu | Parameter | GA4 | Meta | TikTok | Sumber | FR |
|---|---|---|---|---|---|---|---|
| `view_item_list` | Listing kategori/pencarian tampil | `items[]`, `item_list_id` | `view_item_list` | — | — | Browser | FR-136 |
| `view_item` | Halaman produk tampil | `items[]`, `value`, `currency` | `view_item` | `ViewContent` | `ViewContent` | Browser | FR-136 |
| `search` | Pencarian dijalankan | `search_term` | `search` | `Search` | `Search` | Browser | FR-136 |
| `add_to_cart` | Item ditambahkan | `items[]`, `value`, `currency` | `add_to_cart` | `AddToCart` | `AddToCart` | Browser | FR-136 |
| `begin_checkout` | Checkout dibuka | `items[]`, `value`, `currency` | `begin_checkout` | `InitiateCheckout` | `InitiateCheckout` | Browser | FR-136 |
| `order_placed` | Order `PLACED` | `order_id`, `items[]`, `value`, `currency`, `payment_type` | `order_placed` (custom) | `AddPaymentInfo` | `AddPaymentInfo` | Browser | FR-136 |
| `purchase` | `payment.paid` | `transaction_id`=`order_id`, `items[]`, `value`, `tax`, `shipping`, `currency`, `coupon` | `purchase` | `Purchase` | Event pembelian selesai (cek nama resmi) | **Server** | FR-137 |
| `sign_up` | Akun customer terverifikasi | `method` | `sign_up` | `CompleteRegistration` | `CompleteRegistration` | Browser | FR-136 |
| `refund` | Refund `PAID` | `transaction_id`, `value`, `items[]` | `refund` | — | — | Server | FR-137 |

Aturan parameter: `item_id` = kode SKU; `value` = nilai barang setelah diskon termasuk PPN, **tanpa** ongkir dan kode unik; `currency` = `IDR`; `shipping` = ongkir titipan; `tax` = PPN.

Contoh payload di bawah untuk company non-PKP (`tax` = 0); untuk company PKP, `tax` diisi PPN dari `tax_point_entries`.

Contoh payload data layer:

```json
{ "event": "add_to_cart", "event_id": "atc:7f3c…", "ecommerce": { "currency": "IDR", "value": 116700,
  "items": [{ "item_id": "KOPI-250-ROB", "item_name": "Kopi 250 g Robusta", "price": 116700, "quantity": 1 }] } }
```

```json
{ "event_name": "purchase", "event_id": "purchase:ORD-2026-000123", "transaction_id": "ORD-2026-000123",
  "currency": "IDR", "value": 233400, "tax": 0, "shipping": 20000,
  "items": [{ "item_id": "KOPI-250-ROB", "item_name": "Kopi 250 g Robusta", "price": 116700, "quantity": 2 }] }
```

### 16.4 Deduplikasi dan atribusi

- Setiap event memiliki `event_id` deterministik (`purchase:<order_number>`, `refund:<refund_id>`); event yang mungkin terkirim dari browser dan server memakai `event_id` yang sama.
- Saat checkout, order menyimpan atribusi di `order_attributions`: UTM, `gclid`, `fbclid`, `ttclid`, cookie `_fbp`, `_fbc`, `_ttp`, landing path, referrer, consent state, hash IP, dan user agent. Event server-side memakai data ini untuk pencocokan.
- Order marketplace [R3] tidak terlacak pixel web dan dilaporkan terpisah per channel.

### 16.5 Privasi

- Banner consent sebelum tag analytics/iklan aktif; kategori: diperlukan, analytics, pemasaran. Consent Mode diterapkan untuk GA4.
- Email dan telepon di-normalisasi lalu di-hash SHA-256 sebelum dikirim ke platform iklan; tidak ada PII mentah di parameter event.
- Event server-side untuk customer tanpa consent pemasaran tidak dikirim ke Meta/TikTok; GA4 mengikuti Consent Mode.

### 16.6 Lingkungan dan QA

ID properti GA4 dan pixel terpisah untuk staging dan production, disimpan per storefront. QA lewat GA4 DebugView, Meta Test Events, dan mode uji TikTok; checklist: setiap event di 16.3 terlihat sekali dengan parameter lengkap, dan `purchase` tidak muncul untuk order yang belum dibayar.

---

## 17. Roadmap & Risiko <!-- → docs/roadmap.md -->

### 17.1 Fase

| Rilis | Tujuan | FR |
|---|---|---|
| **R0** — Fondasi | Tenancy, identitas, isolasi, fondasi posting | FR-001, FR-002, FR-006, FR-007, FR-013, FR-014, FR-016, FR-017, FR-020, FR-051 |
| **R1a** — Bisa berjualan | Transaksi D2C pertama dengan stok, HPP, dan jurnal benar | FR-008, FR-009, FR-018, FR-021–FR-030, FR-034–FR-036, FR-038, FR-040–FR-042, FR-058–FR-063, FR-065–FR-070, FR-074–FR-080, FR-082, FR-086, FR-088–FR-092, FR-094, FR-096, FR-098, FR-099, FR-101, FR-104–FR-106, FR-108, FR-110–FR-114, FR-116, FR-119, FR-121–FR-127, FR-129–FR-133, FR-136–FR-140 |
| **R1b** — Back-office | Purchasing penuh, transfer, retur, pajak, period close, SaaS operasional | FR-003–FR-005, FR-010, FR-015, FR-019, FR-031, FR-032, FR-043, FR-044, FR-048, FR-049, FR-052–FR-055, FR-071, FR-072, FR-083–FR-085, FR-093, FR-097, FR-100, FR-102, FR-107, FR-115 |
| **R2** — Growth & finance | Pricing/promo lanjutan, lot/expiry, landed cost, laporan keuangan | FR-033, FR-037, FR-039, FR-045, FR-046, FR-050, FR-109, FR-117, FR-134 |
| **R3** — Integrasi | Marketplace, gateway, RajaOngkir, Accurate/Mekari, WhatsApp | FR-047, FR-073, FR-081, FR-087, FR-095, FR-118, FR-128 |
| **R4** — Business management | Kredit/COD, approval matrix, AI customer care | FR-064, FR-103, FR-135 |
| **R5** — Manufacturing | Produksi | FR-141 |
| **R6** — Enterprise & otomasi SaaS | Signup/billing, dedicated/self-hosted, e-Faktur, PPh, intercompany, multi-currency, rekonsiliasi bank otomatis | FR-011, FR-012, FR-056, FR-057, FR-120, FR-142, FR-143 |

### 17.2 Urutan dan dependensi

1. R0: tenancy + identity → registry modul/parameter → outbox/idempotency → mesin pajak nol → schema lint.
2. R1a vertical slice: katalog → price list → storefront + resolver + cache → checkout + reservasi → pembayaran manual + notifikasi → fulfillment/handover (inventory issue, costing, invoice, jurnal) → saldo awal → rekonsiliasi → analytics server-side → SEO QA.
3. R1b: supplier bill + baris kurir → transfer `IN_TRANSIT` → retur/credit note → modul PPN + ekspor faktur → period close + R-10 → console platform + entitlement.
4. R3 memerlukan OD-07/OD-08; aktivasi pajak R1b memerlukan OD-11 dan review akuntan; go-live R1a memerlukan pengesahan internal (OD-04, 3.1.15.11).

### 17.3 Kriteria selesai per rilis

Seluruh test dijalankan di CI terhadap PostgreSQL nyata. **[K]** = kritis; rilis tidak boleh go-live bila gagal.

**R0**
- [K] Tenant A tidak dapat membaca/mengubah resource Tenant B meskipun ID diketahui (seluruh procedure dan repository).
- [K] User tanpa membership Company A tidak dapat mengakses Company A dalam tenant yang sama.
- [K] `tenantId`/`companyId` palsu di payload diabaikan; worker menolak job dengan pasangan tenant/company yang tidak cocok.
- Provisioning idempotent membentuk COA, periode, mapping, warehouse `IN_TRANSIT`, storefront subdomain.
- Recovery code memulihkan login; peringatan Owner tunggal tampil.
- Schema lint (9.8) aktif dan menolak FK non-komposit ke tabel company-scoped.

**R1a**
- [K] Request ke domain storefront Company A tidak pernah menampilkan atau menerima order untuk Company B; domain `VERIFIED` (belum `ACTIVE`) tidak dilayani.
- [K] Order dapat dibuat tanpa payment gateway; mode `NONE` tidak dapat `PAID` tanpa bukti (`PROOF_REQUIRED`).
- [K] Unggah bukti tidak mengubah payment menjadi `PAID`; receipt ganda dengan idempotency key sama tidak menggandakan payment maupun jurnal.
- [K] Order `UNDER_REVIEW` tidak di-expire; late payment memulihkan order bila stok cukup dan membuat refund bila tidak (US-009).
- [K] Expiry melepas reservasi dan voucher tepat satu kali walau job berjalan paralel.
- [K] Batas checkout guest menolak order ke-(n+1) per email, perangkat, dan IP; dua checkout paralel tidak sama-sama lolos.
- Mode `ADD_1_999`: transfer tanpa kode tetap lunas; pembatalan mengembalikan kode penuh dan saldo `UNIQUE_CODE_CLEARING` order kembali 0.
- File bukti duplikat memicu peringatan.
- [K] Handover adalah satu-satunya titik issue: movement, cost snapshot, invoice, dan jurnal P-02/P-03 terbentuk dalam satu transaksi; kegagalan di tengah tidak meninggalkan sisa (US-010).
- Shipment manual otomatis `DELIVERED` (`ASSUMED`) sesuai parameter; order menjadi `COMPLETED`.
- Titipan ongkir: P-01 mengkredit `SHIPPING_PASS_THROUGH`; refund pembatalan sebelum `BOOKED` mendebitnya (S-03); tagihan kurir menutup titipan order, kelebihan tagihan ke `SHIPPING_EXPENSE_SELLER`, sisa titipan ke `SHIPPING_PASS_THROUGH_SURPLUS`; contoh Lampiran C.3 tereproduksi tepat.
- [K] Checkout dan posting ditolak `POLICY_APPROVAL_REQUIRED` pada company production tanpa pengesahan internal; aktivasi `tax.vat` dan provisioning tenant kedua ditolak sebelum `ACCOUNTANT_REVIEWED`.
- [K] Saldo awal terposting sekali ke tanggal cut-over dan ditolak bila sudah ada transaksi operasional (US-016).
- [K] Jurnal manual ke control account ditolak `CONTROL_ACCOUNT_LOCKED`.
- [K] Setiap jurnal seimbang, company-scoped, dan source posting key mencegah duplikasi.
- [K] AT-INV R1a di 17.4 lulus.
- [K] `purchase` server-side hanya terkirim untuk order `PAID`, sekali per order.
- Checklist QA SEO (15.5) lulus; redirect otomatis saat slug berubah.
- Export per company lengkap; signed URL kedaluwarsa dalam 24 jam.

**R1b**
- [K] AT-INV R1b di 17.4 lulus.
- [K] Aktivasi `tax.vat` ditolak `TAX_ACTIVATION_INCOMPLETE` bila syarat 3.1.7.2 belum lengkap.
- [K] PPN keluaran tercatat di tanggal receipt (tax point), bukan handover; receipt parsial mengalokasikan PPN proporsional dan receipt pelunasan mengambil sisa tepat.
- Pembatalan setelah pembayaran membalik PPN; ekspor faktur memuat penjualan dan koreksinya.
- Order yang ditempatkan sebelum aktivasi tetapi dibayar sesudahnya dihitung ulang komposisinya tanpa mengubah jumlah bayar.
- Retur `RESTOCK` masuk dengan unit cost issue asal; refund ongkir setelah dikirim ke `SHIPPING_EXPENSE_SELLER`; `REFUND_PAYABLE` kembali 0 setelah refund dibayar.
- Bill dengan varians harga tertahan sampai disetujui; average cost tidak berubah.
- [K] Period close ditolak bila rekonsiliasi inventory/control account tidak `PASSED`; posting ke periode `CLOSED` ditolak.
- Posting cut-off ke periode `CLOSING` hanya oleh user berizin dan menghasilkan jurnal di periode tersebut.
- Break-glass memerlukan dua operator berbeda dan tercatat di audit tenant.
- Impor mutasi bank idempotent; usulan pencocokan tidak mengubah status tanpa konfirmasi admin.

**R2–R6:** acceptance rinci disusun sebagai bagian Definition of Ready modul. Minimal: approval harga tidak memublikasikan harga sebelum disetujui (R2); landed cost membagi persediaan vs COGS sesuai 3.1.14.9 (R2); kegagalan provider tidak membatalkan transaksi internal dan kredensial tidak pernah dikembalikan ke klien (R3).

### 17.4 Acceptance test

Test dijalankan di CI terhadap PostgreSQL nyata (bukan mock). **R1a:** AT-INV-01 s.d. AT-INV-07, AT-INV-24, AT-INV-25 (skenario AT-INV-04 tanpa langkah transfer). **R1b:** seluruh test, termasuk AT-INV-08 s.d. AT-INV-23 dan AT-INV-26.

**Satu sumber kebenaran quantity**

- **AT-INV-01** Schema `inventory_cost_balances` tidak memiliki kolom quantity, dan lint schema gagal jika kolom tersebut ditambahkan.
- **AT-INV-02** Seluruh logika posting membaca quantity hanya dari `inventory_balances` di bawah lock (diverifikasi dengan test yang sengaja membuat `inventory_cost_ledger.balance_quantity_after` berbeda: posting berikutnya tetap memakai `inventory_balances`, dan rekonsiliasi R-06 melaporkan exception).
- **AT-INV-03** Mencoba `UPDATE` atau `DELETE` pada `inventory_movements`, `inventory_cost_ledger`, dan `inventory_postings` gagal, baik dari role aplikasi maupun langsung via SQL.

**Rekonstruksi dan rekonsiliasi**

- **AT-INV-04** Setelah skenario campuran (receipt, issue, reservasi, transfer penuh, transfer sebagian, discrepancy, recall, adjustment, reversal), proyeksi dikosongkan lalu dibangun ulang dari ledger; hasilnya identik dengan proyeksi sebelum dikosongkan.
- **AT-INV-05** Rekonsiliasi R-01 s.d. R-11 `PASSED` setelah skenario AT-INV-04 (R-10 hanya diperiksa mulai R1b).
- **AT-INV-06** Mengubah `inventory_balances.quantity_on_hand` langsung (simulasi korupsi dengan role superuser) membuat run `FAILED` dengan exception R-01 dan memblokir period close.
- **AT-INV-07** Pembulatan: receipt 3 unit senilai Rp1.000, lalu tiga kali issue 1 unit. Saldo akhir qty 0 dan value tepat Rp0; R-08 lulus di setiap langkah.

**Transfer dan IN_TRANSIT**

- **AT-INV-08** Dispatch memindahkan quantity dan nilai dari pool asal ke pool `IN_TRANSIT` sesuai 3.1.12.7.3; total nilai persediaan company tidak berubah; jurnal Dr In-Transit / Cr Inventory terbentuk.
- **AT-INV-09** Receipt penuh memindahkan quantity dan nilai dari `IN_TRANSIT` ke pool tujuan; saldo in-transit transfer tersebut menjadi 0; status `COMPLETED`.
- **AT-INV-10** Average cost tujuan dihitung ulang dengan benar, mereproduksi contoh 3.1.12.7.6 tepat sampai desimal.
- **AT-INV-11** Receipt sebagian dua kali (misalnya 30 = 10 + 20) dengan nilai dispatch yang tidak habis dibagi; total nilai diterima = nilai dispatch tepat, tanpa residu.
- **AT-INV-12** Over-receipt ditolak dengan `OVER_RECEIPT`.
- **AT-INV-13** Discrepancy yang belum disetujui tidak mengubah saldo; setelah disetujui oleh user lain, nilai keluar ke akun transfer loss. Approval oleh user pelapor ditolak (default).
- **AT-INV-14** Recall mengembalikan quantity dan nilai outstanding ke gudang asal; average cost asal dihitung ulang.
- **AT-INV-15** Reversal receipt berhasil jika belum ada movement keluar dari pool tujuan; ditolak dengan `REVERSAL_NOT_ALLOWED` jika sudah ada.
- **AT-INV-16** Reservasi pada warehouse `IN_TRANSIT` ditolak; availability storefront tidak menghitung stok `IN_TRANSIT`.
- **AT-INV-17** Membuat transfer dengan gudang tujuan milik company lain gagal di level database (composite FK), bukan hanya validasi aplikasi.
- **AT-INV-18** Pembatalan dokumen `DISPATCHED` lewat `cancel` ditolak dengan `INVALID_STATE_TRANSITION`.

**Idempotency, concurrency, dan kegagalan**

- **AT-INV-19** Dispatch dan receipt yang dikirim ulang dengan idempotency key sama mengembalikan hasil asal dan tidak menggandakan quantity, nilai, maupun jurnal. Key sama dengan payload berbeda ditolak `IDEMPOTENCY_CONFLICT`.
- **AT-INV-20** 20 request dispatch paralel dengan key yang sama menghasilkan tepat satu posting.
- **AT-INV-21** Dispatch paralel dari gudang yang sama dengan total melebihi `available` menghasilkan sebagian berhasil dan sisanya `INSUFFICIENT_STOCK`; saldo tidak pernah negatif.
- **AT-INV-22** Transfer A→B dan B→A untuk SKU yang sama diposting bersamaan 50 kali tanpa deadlock yang lolos ke klien, dan rekonsiliasi `PASSED`.
- **AT-INV-23** Receipt bersamaan ke pool tujuan yang sama menghasilkan average cost identik dengan hasil eksekusi serial.
- **AT-INV-24** Fault injection: kegagalan dipaksa setelah insert movement, setelah update balance, dan setelah insert jurnal. Setiap kasus menghasilkan rollback penuh tanpa movement, cost ledger, jurnal, maupun outbox event yang tertinggal; pengulangan dengan key yang sama kemudian berhasil.
- **AT-INV-25** Rekonsiliasi berbasis checkpoint menghasilkan status dan exception yang sama dengan rekonsiliasi seluruh histori pada data yang sama, termasuk setelah period close dan saldo awal.
- **AT-INV-26** Stock opname yang diposting ke periode `CLOSING` oleh user berizin menghasilkan movement, cost ledger, dan jurnal di periode tersebut; user tanpa izin atau periode `CLOSED` ditolak.


### 17.5 Definition of Ready dan Definition of Done

**Definition of Ready** — modul tidak masuk sprint sebelum tersedia: problem statement dan pemilik; FR/NFR dan rilis; domain model, state machine, invariant; kontrak API dan event; physical schema dengan constraint tenant/company; matriks permission dan audit; perilaku kegagalan/retry/rekonsiliasi; acceptance test termasuk test negatif; layar (SCR) dengan semua state UI; parameter baru terdaftar di 3.3; keputusan terbuka yang memblokir sudah disahkan.

**Definition of Done** — domain rule dan validasi; procedure tRPC/route HTTP; schema dan migration teruji dan lolos lint; RBAC, scope, dan isolasi teruji; unit dan integration test lulus; audit dan observability untuk operasi sensitif; idempotency dan konkurensi teruji untuk uang/stok/integrasi; UI dengan semua state; modul dapat dinonaktifkan tanpa menghapus histori; dokumentasi, runbook, dan acceptance test diperbarui.

### 17.6 Panduan implementasi kontraktor

1. Kerjakan R0 lebih dulu dan demonstrasikan isolasi tenant/company sebelum modul commerce.
2. Turunkan Bagian 3, 7, 9, dan 10 menjadi ERD fisik, Drizzle schema, migration, kontrak API, kontrak event, dan test sebelum implementasi penuh.
3. Kerjakan vertical slice R1a end-to-end (17.2); jangan membangun semua modul paralel.
4. Setiap sprint menghasilkan kode, migration, test, dokumentasi, demo, dan daftar keterbatasan.
5. Penyimpangan dari dokumen ini memerlukan ADR; ambiguitas dilaporkan sebagai defect dokumen.
6. Tidak ada kredensial atau data production untuk agen AI/kontraktor (12.7).
7. Go-live memerlukan semua test **[K]** lulus dan keputusan yang memblokir di Bagian 18 disahkan.

### 17.7 Risiko

| ID | Risiko | Dampak | Mitigasi |
|---|---|---|---|
| RK-01 | API Accurate/Mekari berubah atau dibatasi | Sync gagal | Adapter, contract test, retry, rekonsiliasi |
| RK-02 | Capability plan RajaOngkir berbeda | Tarif/tracking tidak tersedia | Capability flag; fallback flat rate |
| RK-03 | Bukti transfer palsu | Fraud | Checklist, hash duplikat, audit; mode `ADD_1_999` dengan impor mutasi |
| RK-04 | Race condition stok | Oversell | Reservasi atomik dengan row lock |
| RK-05 | Kebijakan posting/pajak salah | Laporan dan SPT keliru | Kebijakan berversi; pengesahan internal untuk R1a; review akuntan wajib sebelum PPN, tenant kedua, dan laporan tahunan; konsultan pajak untuk PKP |
| RK-06 | Salah routing domain | Order ke company lain | FK komposit, resolver dari `storefronts`, test kritis |
| RK-07 | Bot menahan stok | Kehilangan penjualan | Batas checkout, captcha, alert |
| RK-08 | Verifikasi admin lambat | Pelanggan kecewa, stok tertahan | SLA review, notifikasi, impor mutasi |
| RK-09 | Proyeksi inventory menyimpang | Stok/valuasi salah | Rekonsiliasi checkpoint, period close diblokir, rebuild terkontrol |
| RK-10 | Droplet tunggal mati | Downtime | Stateless app, rebuild dari CI, availability target 99,5% |
| RK-11 | Agen AI salah tafsir aturan | Bug data | Aturan normatif per modul, ADR, test kritis, review manusia |
| RK-12 | Data iklan salah | Budget iklan salah alokasi | `purchase` server-side saat pembayaran terverifikasi |
| RK-13 | Ketidakpatuhan UU PDP | Sanksi, reputasi | DPA, klasifikasi data, runbook insiden, review legal |
| RK-14 | Retur pasca-handover selama R1a ditangani di luar platform | Selisih stok/jurnal sementara | Pencatatan manual terkontrol; R1b diprioritaskan setelah R1a |
| RK-15 | Penilaian agen/prinsipal ongkir berbeda dari asumsi, terutama dengan tarif flat | Restatement pendapatan | Review akuntan (3.1.15.11); laporan selisih ongkir per bulan; tarif aktual kurir di R3 |

---

## 18. Pertanyaan Terbuka <!-- → tetap di peta -->

Setiap keputusan memiliki **default** yang dipakai sampai disahkan. Kolom "Memblokir" menunjukkan aktivasi yang tertahan; pengembangan tetap berjalan.

| ID | Keputusan | Default | Owner | Memblokir |
|---|---|---|---|---|
| OD-01 | Master data dibagi lintas company? | Tidak; company-scoped | Product Owner + Finance | — (perubahan perlu ADR) |
| OD-02 | Keunikan SKU | Per company | Product Owner | — |
| OD-03 | Base currency, fiscal year, timezone | IDR, Januari, Asia/Jakarta | Finance | Go-live company |
| OD-04 | Pengesahan kebijakan posting, COA template (Lampiran B), dan perilaku WAC pada posting cut-off | **Diputuskan bertahap:** pengesahan internal untuk R1a non-PKP; review akuntan sebelum PPN, tenant kedua, dan laporan tahunan (3.1.15.11) | Owner/Finance; akuntan untuk review | Internal: go-live R1a. Review: aktivasi `tax.vat`, tenant kedua, laporan tahunan |
| OD-05 | Dasar alokasi landed cost | `VALUE`; rumus 3.1.14.9 | Finance + Inventory | Landed cost (R2) |
| OD-06 | Siapa yang boleh reopen periode | Owner atau Finance dengan izin | Finance | — |
| OD-07 | Marketplace connector pertama | Belum dipilih | Product Owner | R3 marketplace |
| OD-08 | Provider dan plan RajaOngkir, gateway, Accurate/Mekari | Belum dipilih | Integration Owner | R3 terkait |
| OD-09 | Target beban, jumlah tenant, SLA kontraktual | NFR 3.2 dan A-03 | Product Owner + DevOps | SaaS GA |
| OD-10 | Isi dan harga paket SaaS | Plan catalog kosong | Business Owner | Peluncuran komersial |
| OD-11 | Tarif PPN, faktor DPP, perlakuan PPN ongkir titipan dan kode unik, tax point order prabayar | Wajib diisi; struktur 3.1.7 | Finance + konsultan pajak | Aktivasi `tax.vat` |
| OD-12 | Masa retensi data transaksi dan akuntansi | Usulan 10 tahun untuk catatan akuntansi; konfirmasi hukum | Legal + Finance | Penghapusan data pertama |
| OD-13 | Lisensi dan mekanisme update self-hosted | Belum ditentukan | Business Owner | R6 |
| OD-14 | Perlakuan ongkir bila memakai tarif flat, dan perlakuan surplus titipan | **Diputuskan pemilik produk (11 Des 2026):** tarif flat boleh; selisih lewat S-05/S-06; surplus menjadi pendapatan lain-lain dan tidak dikembalikan. Penilaian agen/prinsipal ikut review akuntan | Pemilik produk | — |
| OD-15 | Provider email transaksional | Belum dipilih | Product Owner + DevOps | Go-live R1a |
| OD-16 | Template DPA, tenggat notifikasi kebocoran, tenggat hak subjek data menurut UU PDP | Belum ditinjau | Legal | SaaS GA (tenant di luar bisnis pemilik) |
| OD-17 | Saat Tahap 2, apakah 17.4–17.6 (acceptance, DoR/DoD, panduan kontraktor) menjadi file sendiri (`docs/acceptance.md`, `docs/delivery-process.md`) atau tetap di `docs/roadmap.md` | Tetap di `docs/roadmap.md` | Product Owner | — |
| OD-18 | Standar akuntansi yang dipakai company (SAK EMKM atau SAK EP) | Belum dipilih; COA template netral terhadap keduanya | Owner + akuntan | Laporan keuangan tahunan pertama |

---

## Lampiran A — Riwayat Versi dan Penyelesaian Temuan <!-- → tetap di peta -->

### A.1 Riwayat

| Versi | Tanggal | Isi |
|---|---|---|
| v.1 | 2026-12-11 | Versi pertama |

### A.2 Penyelesaian register DA-2026-12-11

| Temuan | Keputusan | Perubahan |
|---|---|---|
| DA-001 Order dibayar kedaluwarsa | Diterima | Batas waktu untuk transfer/unggah bukti; `UNDER_REVIEW` tidak di-expire; SLA review; late payment (3.1.8.3, 3.1.9.3, FR-060, FR-061, FR-070) |
| DA-002 Tidak ada saldo awal | Diterima | Modul saldo awal (3.1.16, FR-121–FR-124, P-16, ADR-017) |
| DA-003 Tax point PPN | Diterima | PPN saat receipt, alokasi proporsional, `tax_point_entries` (3.1.7.5, P-01/P-02/P-04, ADR-016) |
| DA-004 Kode unik merusak deposit | Diterima | Kode bukan tagihan, `UNIQUE_CODE_CLEARING`, toleransi kurang bayar (3.1.9.2, ADR-024) |
| DA-005 Refund ongkir tanpa jurnal | Diterima | Ongkir titipan dan S-01–S-08; refund ongkir di credit note (3.1.10.5, 3.1.11.4, 3.1.15.4, ADR-018) |
| DA-006 Jurnal manual ke akun kontrol | Diterima | Control account dan `CONTROL_ACCOUNT_LOCKED` (3.1.15.5, ADR-019) |
| DA-007 Cut-off tanpa backdating | Diterima | Periode `CLOSING` dan posting cut-off (3.1.14.8, 3.1.15.7, ADR-017) |
| DA-008 FK domain tidak komposit | Diterima | FK komposit, resolver dari `storefronts`, hanya `ACTIVE`, lint diperluas (3.1.3.1, 9.4, 9.8) |
| DA-009 Guest menahan stok | Diterima | Parameter batas guest/customer, captcha, alert (3.1.3.4, 3.3) |
| DA-010 SSR Vite kustom | Diterima | React Router v7 framework mode, cache HTML, Caddy on-demand TLS (7.8, ADR-015) |
| DA-011 R0+R1 terlalu besar | Diterima | R1a/R1b; dedicated/self-hosted ke R6 (2.2, 17.1, ADR-021) |
| DA-012 Analytics tidak ada | Diterima | Bagian 16, FR-136–FR-140, ADR-022 |
| DA-013 SEO R1 bolong | Diterima | Redirect otomatis R1a, perlakuan stok habis/dihapus, NFR-005, kebijakan crawler AI (15) |
| DA-014 `DELIVERED` tak pernah diisi | Diterima | `ASSUMED` delivery (3.1.10.3, FR-077) |
| DA-015 Verifikasi tidak berskala; notifikasi | Diterima | Impor mutasi (3.1.9.5), modul notifikasi (3.1.17) |
| DA-016 Topologi deployment | Diterima opsi A; development memakai droplet yang ada | Bagian 13, ADR-020, NFR-006–NFR-009 |
| DA-017 MFA Owner hilang | Diterima | Recovery code, peringatan Owner tunggal, break-glass (3.1.2.5, 12.3) |
| DA-018 UU PDP tipis | Diterima | 12.4–12.5, FR-032, OD-16 |
| DA-019 Rekonsiliasi seluruh histori | Diterima | Checkpoint `inventory_period_snapshots` (3.1.12.10, ADR-025, NFR-012) |
| DA-020 PKP tanpa ekspor faktur | Diterima | Ekspor data faktur R1b sebagai syarat aktivasi PPN (3.1.7.7, A-07) |
| DA-021 FTS tanpa stemmer Indonesia | Diterima | `simple` + `unaccent` + `pg_trgm` (3.1.3.2, ADR-023) |

### A.3 Keputusan pemilik produk dalam versi ini

| Keputusan | Bagian |
|---|---|
| Pajak modular dan dapat diaktifkan/dinonaktifkan per company | 3.1.7, 3.1.1.7 |
| Kode unik on/off; saat off verifikasi hanya bersumber dari bukti transfer | 3.1.9.2 |
| Ongkir sebagai beban penerusan (titipan, agen menurut PSAK 115, dahulu PSAK 72) dengan jurnal S-01–S-08 | 3.1.10.5, 3.1.15.4, ADR-018 |
| Batas guest checkout dapat dikonfigurasi (jumlah dan lama waktu) | 3.1.3.4, 3.3 |
| Deployment opsi A untuk production; development memakai droplet 1 GB yang ada | 13, ADR-020 |
| Tarif flat boleh; selisih dengan tagihan kurir ditangani lewat jurnal (opsi b) — disahkan 11 Des 2026 | 3.1.10.4, OD-14 |
| PO, goods receipt, dan pembayaran supplier untuk utang saldo awal di R1a — disahkan; tagihan kurir ikut R1a agar titipan dapat ditutup | 2.2, 3.1.13, FR-080, FR-101 |
| Company PKP baru didukung mulai R1b karena modul pajak `tax.vat` rilis di R1b — disahkan | A-07, 3.1.7 |
| Toleransi kurang bayar default 0 — disahkan | 3.1.9.3, 3.3 |
| OD-04 dipecah: pengesahan internal untuk R1a, review akuntan sebelum PPN/tenant kedua/laporan tahunan; COA template dibuat sendiri | 3.1.15.11, Lampiran B, Lampiran C |

---

## Lampiran B — COA Template (Seed Provisioning) <!-- → docs/accounting/coa-template.md -->

COA template dibuat sendiri oleh pemilik produk dan dipasang otomatis saat provisioning company (3.1.1.5). Template netral terhadap SAK EMKM maupun SAK EP (OD-18); pilihan standar memengaruhi penyajian laporan, bukan struktur akun dasar.

### B.1 Aturan

- Kode akun: `K-NNNN`, digit pertama menunjukkan kelompok (1 Aset, 2 Liabilitas, 3 Ekuitas, 4 Pendapatan, 5 HPP, 6 Beban, 8 Pendapatan/Beban Lain). Kode unik per company.
- Akun **header** (ditandai H) tidak dapat diposting; hanya akun detail yang menerima jurnal.
- Tenant boleh mengganti nama dan menambah akun detail di bawah header yang sama tipenya. Akun yang sudah memiliki journal line tidak dapat dihapus, hanya dinonaktifkan.
- Status **control account** (3.1.15.5) melekat otomatis pada akun yang dipetakan ke purpose control; kolom "Control" di bawah hanya informasi.
- Satu akun bank per `cash_bank_account`; template membuat satu akun bank contoh yang wajib diganti nama sesuai rekening nyata.

### B.2 Daftar akun

| Kode | Nama | Tipe | Saldo normal | Mapping purpose | Control | Rilis |
|---|---|---|---|---|---|---|
| 1-0000 | Aset (H) | Aset | D | — | — | R1a |
| 1-1100 | Kas | Aset | D | `BANK` (kas) | — | R1a |
| 1-1201 | Bank — (isi nama bank dan nomor rekening) | Aset | D | `BANK` | — | R1a |
| 1-1300 | Piutang Usaha | Aset | D | `ACCOUNTS_RECEIVABLE` | Ya | R4 |
| 1-1400 | Persediaan Barang Dagang | Aset | D | `INVENTORY` | Ya | R1a |
| 1-1410 | Persediaan dalam Perjalanan | Aset | D | `INVENTORY_IN_TRANSIT` | Ya | R1b |
| 1-1500 | PPN Masukan | Aset | D | `VAT_INPUT` | — | R1b |
| 1-1600 | Uang Muka Pembelian | Aset | D | — | — | R1a |
| 1-1700 | Kliring Payment Gateway | Aset | D | `PAYMENT_CLEARING` | — | R3 |
| 1-1800 | Biaya Dibayar di Muka | Aset | D | — | — | R1a |
| 1-2100 | Peralatan | Aset | D | — | — | R1a |
| 1-2190 | Akumulasi Penyusutan Peralatan | Aset (kontra) | K | — | — | R1a |
| 2-0000 | Liabilitas (H) | Liabilitas | K | — | — | R1a |
| 2-1100 | Utang Usaha | Liabilitas | K | `ACCOUNTS_PAYABLE` | Ya | R1a |
| 2-1200 | Barang Diterima Belum Ditagih | Liabilitas | K | `GRNI` | Ya | R1a |
| 2-1300 | Uang Muka Pelanggan | Liabilitas | K | `CUSTOMER_DEPOSIT` | Ya | R1a |
| 2-1310 | Penampung Kode Unik | Liabilitas | K | `UNIQUE_CODE_CLEARING` | Ya | R1a |
| 2-1320 | Titipan Ongkos Kirim | Liabilitas | K | `SHIPPING_PASS_THROUGH` | Ya | R1a |
| 2-1330 | Utang Refund Pelanggan | Liabilitas | K | `REFUND_PAYABLE` | Ya | R1a |
| 2-1400 | PPN Keluaran | Liabilitas | K | `VAT_OUTPUT` | — | R1b |
| 2-1410 | Utang Pajak Lainnya | Liabilitas | K | — | — | R1a |
| 2-1500 | Akrual Biaya Landed Cost | Liabilitas | K | `LANDED_COST_ACCRUAL` | — | R2 |
| 2-1600 | Kliring Marketplace | Liabilitas | K | `MARKETPLACE_CLEARING` | — | R3 |
| 2-1900 | Utang Lain-lain | Liabilitas | K | — | — | R1a |
| 3-0000 | Ekuitas (H) | Ekuitas | K | — | — | R1a |
| 3-1000 | Modal Disetor | Ekuitas | K | — | — | R1a |
| 3-2000 | Ekuitas Saldo Awal | Ekuitas | K | `OPENING_BALANCE_EQUITY` | — | R1a |
| 3-3000 | Laba Ditahan | Ekuitas | K | — | — | R1a |
| 3-4000 | Prive / Dividen | Ekuitas (kontra) | D | — | — | R1a |
| 4-0000 | Pendapatan (H) | Pendapatan | K | — | — | R1a |
| 4-1000 | Penjualan | Pendapatan | K | `SALES_REVENUE` | — | R1a |
| 4-1100 | Retur Penjualan | Pendapatan (kontra) | D | `SALES_RETURNS` | — | R1b |
| 5-0000 | Harga Pokok Penjualan (H) | HPP | D | — | — | R1a |
| 5-1000 | Harga Pokok Penjualan | HPP | D | `COGS` | — | R1a |
| 5-1100 | Penyesuaian HPP Landed Cost | HPP | D | `COGS_LANDED_COST_ADJUSTMENT` | — | R2 |
| 6-0000 | Beban (H) | Beban | D | — | — | R1a |
| 6-1100 | Beban Pengiriman Ditanggung Penjual | Beban | D | `SHIPPING_EXPENSE_SELLER` | — | R1a |
| 6-1200 | Beban Komisi dan Biaya Marketplace | Beban | D | `MARKETPLACE_FEES` | — | R3 |
| 6-1300 | Beban Iklan dan Promosi | Beban | D | — | — | R1a |
| 6-2100 | Beban Selisih Persediaan | Beban | D | `INVENTORY_ADJUSTMENT` | — | R1a |
| 6-2200 | Beban Kehilangan Persediaan dalam Perjalanan | Beban | D | `INVENTORY_TRANSFER_LOSS` | — | R1b |
| 6-2300 | Beban Selisih Harga Pembelian | Beban | D | `PURCHASE_PRICE_VARIANCE` | — | R1b |
| 6-3100 | Beban Gaji | Beban | D | — | — | R1a |
| 6-3200 | Beban Sewa | Beban | D | — | — | R1a |
| 6-3300 | Beban Listrik, Air, dan Internet | Beban | D | — | — | R1a |
| 6-3400 | Beban Administrasi Bank | Beban | D | — | — | R1a |
| 6-3500 | Beban Selisih Pembayaran | Beban | D | `PAYMENT_DIFFERENCE` | — | R1a |
| 6-3600 | Beban Penyusutan | Beban | D | — | — | R1a |
| 6-3900 | Beban Lain-lain | Beban | D | — | — | R1a |
| 8-0000 | Pendapatan dan Beban Lain (H) | Lain-lain | — | — | — | R1a |
| 8-1100 | Pendapatan Kode Unik | Pendapatan lain | K | `PAYMENT_UNIQUE_CODE_INCOME` | — | R1a |
| 8-1200 | Surplus Titipan Ongkos Kirim | Pendapatan lain | K | `SHIPPING_PASS_THROUGH_SURPLUS` | — | R1a |
| 8-1300 | Pendapatan Bunga Bank | Pendapatan lain | K | — | — | R1a |
| 8-1900 | Selisih Pembulatan | Pendapatan/beban lain | D/K | `ROUNDING_DIFFERENCE` | — | R1a |

Catatan: Beban gaji, sewa, penyusutan, dan sejenisnya dicatat dengan jurnal manual karena payroll dan fixed asset berada di luar scope v1.

---

## Lampiran C — Checklist Pengesahan Internal dan Contoh Jurnal <!-- → docs/accounting/posting-signoff-checklist.md -->

Dipakai Owner/Finance untuk pengesahan internal (3.1.15.11) dan sebagai bahan review akuntan. Hasil checklist disimpan sebagai `company_policy_approvals.checklist_ref`.

### C.1 Checklist pengesahan internal

- [ ] Nama akun bank dan kas di COA sesuai rekening nyata; seluruh mapping purpose R1a terisi.
- [ ] Saya memahami dan menerima keputusan perlakuan berikut:
  - pendapatan dan HPP diakui saat barang diserahkan ke kurir/customer, bukan saat dibayar;
  - pembayaran sebelum pengiriman dicatat sebagai Uang Muka Pelanggan;
  - ongkir adalah titipan; selisih dengan tagihan kurir menjadi beban penjual atau surplus pendapatan lain-lain;
  - kode unik (bila dipakai) menjadi pendapatan lain-lain saat invoice pertama dan dikembalikan bila order batal;
  - selisih harga beli menjadi beban, tidak menyesuaikan nilai persediaan;
  - persediaan dinilai dengan rata-rata tertimbang per gudang, dihitung menurut urutan posting;
  - jurnal manual tidak dapat menyentuh akun kontrol; koreksi lewat dokumen.
- [ ] Contoh C.3 diuji di staging dan saldo akhir setiap akun sama dengan tabel.
- [ ] Saldo awal (bila ada) diimpor di staging; trial balance seimbang dan nilai Ekuitas Saldo Awal masuk akal.
- [ ] Seluruh test akuntansi R1a di 17.3 lulus pada build yang akan dirilis.
- [ ] Company berstatus non-PKP; modul `tax.vat` `DISABLED`.
- [ ] Jadwal review akuntan dicatat (paling lambat sebelum pemicu 3.1.15.11).

Penanda tangan, jabatan, tanggal, versi kebijakan, dan nomor build dicatat di `company_policy_approvals`.

### C.2 Cakupan review akuntan

Kebijakan posting 3.1.15.4, COA Lampiran B, perlakuan ongkir titipan dengan tarif flat (ADR-018), perilaku WAC pada posting cut-off (3.1.14.8), perlakuan selisih harga beli, saldo awal, dan contoh C.3. Hasil review (catatan, perubahan yang diminta, nama akuntan, tanggal) disimpan di `posting_policy_versions`. Perubahan yang diminta menghasilkan versi kebijakan baru.

### C.3 Contoh jurnal (company non-PKP, kode unik `NONE`, tarif flat)

Order 1 unit seharga Rp116.700 + ongkir flat Rp20.000 = Rp136.700. Average cost persediaan Rp70.000.

| Langkah | Debit | Kredit |
|---|---|---|
| 1. Pembayaran diverifikasi (P-01) | Bank 136.700 | Uang Muka Pelanggan 116.700; Titipan Ongkos Kirim 20.000 |
| 2. Handover — invoice (P-02) | Uang Muka Pelanggan 116.700 | Penjualan 116.700 |
| 3. Handover — HPP (P-03) | Harga Pokok Penjualan 70.000 | Persediaan Barang Dagang 70.000 |
| 4a. Tagihan kurir Rp18.000 (P-09, S-02) | Titipan Ongkos Kirim 18.000 | Utang Usaha 18.000 |
| 4b. Penutupan sisa titipan (P-15, S-06) | Titipan Ongkos Kirim 2.000 | Surplus Titipan Ongkos Kirim 2.000 |
| 5. Pembayaran kurir (P-10) | Utang Usaha 18.000 | Bank 18.000 |

Saldo akhir: Uang Muka Pelanggan 0; Titipan Ongkos Kirim 0; Utang Usaha 0; Bank +118.700; Persediaan −70.000; Penjualan 116.700; HPP 70.000; Surplus Titipan 2.000; laba Rp48.700.

**Variasi tagihan kurir Rp23.000** (menggantikan 4a–4b): Debit Titipan Ongkos Kirim 20.000 dan Beban Pengiriman Ditanggung Penjual 3.000; Kredit Utang Usaha 23.000.

**Variasi order dibatalkan sebelum resi dibuat** (menggantikan langkah 2–5): P-04 Debit Uang Muka Pelanggan 116.700 dan Titipan Ongkos Kirim 20.000; Kredit Utang Refund Pelanggan 136.700. P-07 saat refund dibayar: Debit Utang Refund Pelanggan 136.700; Kredit Bank 136.700. Semua akun kontrol kembali 0.

**Variasi kode unik `ADD_1_999`** (kode 437, customer mentransfer Rp137.137): P-01 Debit Bank 137.137; Kredit Uang Muka Pelanggan 116.700, Titipan Ongkos Kirim 20.000, Penampung Kode Unik 437. Saat invoice pertama: Debit Penampung Kode Unik 437; Kredit Pendapatan Kode Unik 437.
