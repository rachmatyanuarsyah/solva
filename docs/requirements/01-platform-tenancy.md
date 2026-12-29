# Kebutuhan 3.1.1 Platform & Tenancy
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Platform & Tenancy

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
| Storefront | Situs publik milik satu company dan satu channel `WEBSITE` (3.1.3); pengecualian: storefront internal "Order manual" di channel `MANUAL`, tanpa domain (DEC-R1A-34) | Company |
| User | Identitas login staf, global | Platform |
| Customer | Pembeli; identitas terpisah dari User | Company |

##### 3.1.1.2 Kepemilikan data

- **Company-scoped (wajib):** order, pembayaran, fulfillment, inventory, costing, purchasing, jurnal, periode, pajak.
- **Company-scoped (default v1):** produk/SKU, customer, supplier, price list, promosi, storefront. Sharing tenant-level tidak didukung (OD-01/OD-02, diputuskan v.1.2); perubahan memerlukan ADR.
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
- **Provisioning tenant** memberi Owner role `OWNER` dengan assignment `TENANT` (DEC-R1A-123), dan keanggotaan di company yang dibuat. Assignment `TENANT` tidak menggantikan keanggotaan company: data operasional sebuah company tetap hanya terbuka bagi anggotanya.
- **Provisioning company** membuat: COA dari template, accounting period tahun fiskal berjalan, sequence penomoran, warehouse `IN_TRANSIT` dan lokasi sistemnya, mapping akun default, profil pajak (modul `tax.vat` `DISABLED`), modul default, satu storefront dengan subdomain platform, serta channel `MANUAL` dengan storefront internal "Order manual" tanpa domain (DEC-R1A-34).

##### 3.1.1.6 Paket dan entitlement [R1b]

| Batas | Penegakan |
|---|---|
| `max_companies`, `max_users`, `max_warehouses`, `max_storefronts`, `max_custom_domains` | Hard limit; pembuatan ditolak `ENTITLEMENT_LIMIT_REACHED`. Storefront internal "Order manual" tidak dihitung `max_storefronts` (DEC-R1A-34) |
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
| `analytics.server_side` | Company | R1a | DISABLED | Diaktifkan pemegang `module.manage` setelah kredensial platform iklan/GA4 diisi (DEC-R1A-129) |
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

- Owner dapat meng-export data per company (master data, order, pembayaran, inventory movement, cost ledger, jurnal) dalam CSV + manifest JSON sebagai job; hasilnya kedaluwarsa dalam 24 jam dan diunduh lewat signed URL berumur ≤ 5 menit yang dibuat setiap kali mengunduh (12.4); setiap export dan unduhan diaudit. Role lain yang memegang `export.create` hanya meng-export jenis data yang boleh ia baca (DEC-R1A-83, kontrak R1a `16`).
- Owner, Tenant Administrator, dan Read-only Auditor dapat membaca audit log tenant, termasuk aktivitas support platform dan break-glass; Finance membaca audit log company-nya (ADR-0041). Rincian perubahan mengikuti izin baca modulnya (kontrak R1a `16` §3.2).
